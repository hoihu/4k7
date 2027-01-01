/**
 * The ops on the part cards a design carries: how a part is drawn, its footprint, what it mates
 * with, its polarity, what its pins do, the name of a part, and the defaults generic parts are
 * chosen by.
 */
import { closestPackages, crossCheckKicadMod, type ParsedKicadMod, footprintFor, generatedLayout, isBoxSymbol, isTwoPin, layoutText, packageOf, parseKicadMod, planUnits, standardPackage, symbolFor, toTopView } from '@4k7/parts';
import { type Component, type Design, type EditOp, type ESeries, type IngestIssue, type OpResult, type PackageInfo, type PartCard, type PartPin, type SymbolLayout, type ValueSeries } from '@4k7/schema';
import { hash } from './board.ts';
import type { ImportSources } from './importops.ts';
import { boardNameOf, boardOf, multiBoard } from './boards.ts';
import { cardOf, findComponent, natCmp, reject, RejectError, resolveComponent, resolveUnitRef } from './doc.ts';
import { remakeSymbols } from './drawing.ts';
import { readModel, sha256 } from './spice.ts';
import { polarityOf } from './marks.ts';

/**
 * How a part's symbol is drawn: one symbol or units (style), or the pins where the agent wants them
 * (layout, e.g. as in a reference drawing). Changes the design's copy of the part card only.
 */
export function setSymbol(d: Design, op: Extract<EditOp, { op: 'set_symbol' }>): OpResult {
  const comp = resolveComponent(d, op.ref);
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (op.layout !== undefined) return setPinLayout(d, comp, card, users, op);
  const style = op.style;
  if (!style) reject({ code: 'INVALID_OP', message: 'set_symbol needs style ("single" or "units") or layout (the pins on each side).' });
  if (style === 'units' && (isTwoPin(card) || card.pins.length < 12)) {
    reject({ code: 'SYMBOL_STYLE', message: `${comp.refdes} (${card.id}) has ${card.pins.length} pins; only large ICs can be split into units.` });
  }
  const copy: PartCard = structuredClone(card);
  if (style === 'units') copy.units = planUnits(copy.pins);
  else delete copy.units;
  d.parts[card.id] = copy;
  const what = style === 'units' ? `${copy.units!.length} units (${copy.units!.map((u) => `${u.name}: ${u.title}`).join('; ')})` : 'one symbol';
  return { op: 'set_symbol', effect: `${users.join(', ')} drawn as ${what}`, ids: [card.id] };
}

function setPinLayout(d: Design, comp: Component, card: PartCard, users: string[], op: Extract<EditOp, { op: 'set_symbol' }>): OpResult {
  if (op.style === 'units') reject({ code: 'SYMBOL_STYLE', message: 'A layout arranges one symbol: give style "units" or a layout, not both.' });
  if (!isBoxSymbol(card)) {
    reject({ code: 'SYMBOL_STYLE', message: `${comp.refdes} (${card.id}) has a symbol of its own kind (a two-pin part, transistor, crystal or bridge) whose pins cannot be moved; only ICs, connectors and modules drawn as a box take a layout. place_symbol mirror draws it the other way round.` });
  }
  const copy: PartCard = structuredClone(card);
  delete copy.units;
  if (op.layout) {
    copy.symbolLayout = resolveLayout(comp.refdes, card, op.layout);
    copy.customSymbol = true;
  } else {
    const generated = generatedLayout(copy);
    if (generated) copy.symbolLayout = generated;
    else delete copy.symbolLayout;
    delete copy.customSymbol;
  }
  d.parts[card.id] = copy;
  const sheets = remakeSymbols(d, card.id);
  const how = copy.symbolLayout ? layoutText(copy, copy.symbolLayout) : 'by pin type';
  return {
    op: 'set_symbol',
    effect:
      `${users.join(', ')}: ${op.layout ? 'pins arranged' : 'generated arrangement'} (${how})` +
      (card.units?.length ? `, one symbol instead of ${card.units.length} units` : '') +
      (sheets.length ? `. Redrawn where it stood on your drawing of ${sheets.join(', ')}: wires to pins that moved were cut back and show as labels until you wire them again` : ''),
    ids: [card.id],
  };
}

/** The agent's layout (pin names or numbers per side) as pin numbers; every pin exactly once, only like pins stacked. */
function resolveLayout(refdes: string, card: PartCard, given: NonNullable<Extract<EditOp, { op: 'set_symbol' }>['layout']>): SymbolLayout {
  const label = (p: PartPin) => (p.name === p.number ? p.number : `${p.number} ${p.name}`);
  const byNumber = new Map(card.pins.map((p) => [p.number, p]));
  const byName = new Map<string, PartPin[]>();
  for (const p of card.pins) byName.set(p.name.toUpperCase(), [...(byName.get(p.name.toUpperCase()) ?? []), p]);
  const problems: string[] = [];
  const seen = new Set<string>();
  const out: SymbolLayout = { left: [], right: [], top: [], bottom: [] };
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    for (const entry of given[side] ?? []) {
      if (entry === null) {
        out[side].push(null);
        continue;
      }
      const stack = (Array.isArray(entry) ? entry : [entry]).flatMap((key) => {
        const pins = byNumber.has(key) ? [byNumber.get(key)!] : byName.get(key.toUpperCase());
        if (!pins) problems.push(`no pin "${key}"`);
        return pins ?? [];
      });
      if (!stack.length) continue;
      for (const p of stack) {
        if (seen.has(p.number)) problems.push(`pin ${label(p)} is given twice`);
        seen.add(p.number);
      }
      if (new Set(stack.map((p) => p.name.toUpperCase())).size > 1 && !stack.every((p) => p.type === 'nc')) {
        problems.push(`${stack.map(label).join(', ')} cannot share one position (only pins of one name, or NC pins, stack)`);
      }
      out[side].push(stack.map((p) => p.number));
    }
  }
  const missing = card.pins.filter((p) => !seen.has(p.number));
  if (missing.length) problems.push(`missing ${missing.map(label).join(', ')} (every pin is drawn)`);
  if (problems.length) {
    reject({ code: 'SYMBOL_LAYOUT', message: `Pin layout for ${refdes} (${card.id}): ${[...new Set(problems)].join('; ')}.`, candidates: card.pins.map(label) });
  }
  return out;
}

/**
 * Give a part an explicit land pattern (read off its datasheet drawing). Changes the design's copy
 * of the part card, so every component of that part gets it; a library part shared by components
 * that differ (generic resistors, caps …) is refused.
 */
export function setFootprint(d: Design, op: Extract<EditOp, { op: 'set_footprint' }>): OpResult {
  const comp = resolveComponent(d, op.ref);
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (card.id.startsWith('generic:') && users.length > 1) {
    reject({ code: 'FOOTPRINT_INVALID', message: `${card.id} is a generic part used by ${users.join(', ')}; its footprint follows each component's package parameter (set_param package).` });
  }
  // the op's pads (and mating) as drawn, mirrored once if the drawing is a bottom view; a mating kept from before is top view already
  const pkg: PackageInfo = toTopView({
    name: op.name,
    family: 'other',
    pins: card.pins.length,
    pads: op.pads,
    ...(op.view ? { pads_view: op.view } : {}),
    ...(op.body_mm ? { body_mm: op.body_mm } : {}),
    ...(op.round ? { body_shape: 'round' as const } : {}),
    ...(op.height_mm ? { height_mm: op.height_mm } : {}),
    ...(op.page ? { page: op.page } : {}),
    ...(op.mating ? { mating: op.mating } : {}),
  });
  if (!op.mating && card.packageInfo?.mating) pkg.mating = card.packageInfo.mating;
  const fp = footprintFor(pkg, card.pins.map((p) => p.number));
  if (!fp.ok) reject({ code: 'FOOTPRINT_INVALID', message: `${op.name} for ${comp.refdes}: ${fp.reason}.`, candidates: card.pins.map((p) => `${p.number} ${p.name}`) });
  const copy: PartCard = structuredClone(card);
  copy.packageInfo = pkg;
  copy.package = op.name;
  d.parts[card.id] = copy;
  const f = fp.footprint;
  return { op: 'set_footprint', effect: `${users.join(', ')}: footprint ${op.name}, ${f.pads.length} pads${op.view === 'bottom' ? ' (mirrored from the bottom view)' : ''}, ${f.courtyard.w} × ${f.courtyard.h} mm courtyard`, ids: [card.id] };
}

/**
 * Change some pads of a part's explicit land pattern (by number, every pad with it, or by index),
 * only the fields given; the rest of the footprint stays. Like set_footprint it changes the design's
 * copy of the part card, so every component of that part follows. See docs/design/ops-api.md.
 */
export function editPads(d: Design, op: Extract<EditOp, { op: 'edit_pads' }>): OpResult {
  const comp = resolveComponent(d, op.ref);
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  const info = card.packageInfo;
  if (!info?.pads?.length) {
    reject({ code: 'FOOTPRINT_INVALID', message: `${comp.refdes} (${card.id}) has no explicit pads${card.package ? ` (its ${card.package} footprint is generated from the package)` : ''}: give it a land pattern with set_footprint.` });
  }
  if (card.id.startsWith('generic:') && users.length > 1) {
    reject({ code: 'FOOTPRINT_INVALID', message: `${card.id} is a generic part used by ${users.join(', ')}; its footprint follows each component's package parameter (set_param package).` });
  }
  const pads = structuredClone(info.pads);
  const numbers = [...new Set(pads.map((p) => p.number))];
  const problems: string[] = [];
  const changed = new Set<number>();
  for (const patch of op.pads) {
    const { number, index, ...fields } = patch;
    const which = number !== undefined ? `pad ${number}` : `pad index ${index}`;
    if ((number === undefined) === (index === undefined)) {
      problems.push(`give each entry number or index (one of them)${number !== undefined ? ` (${which})` : ''}`);
      continue;
    }
    if (!Object.keys(fields).length) {
      problems.push(`${which}: no field to change (x, y, w, h, shape, drill, slot)`);
      continue;
    }
    const at = number !== undefined ? pads.flatMap((p, i) => (p.number === number ? [i] : [])) : index! < pads.length ? [index!] : [];
    if (!at.length) {
      problems.push(number !== undefined ? `no pad numbered "${number}"` : `no pad at index ${index} (${pads.length} pads, 0–${pads.length - 1})`);
      continue;
    }
    for (const i of at) {
      const p = pads[i]!;
      if (fields.drill !== undefined && p.drill === undefined) problems.push(`${which} (index ${i}) has no round drill${p.slot ? ' (a slot: give slot)' : ' (an SMD pad)'}`);
      if (fields.slot !== undefined && p.slot === undefined) problems.push(`${which} (index ${i}) has no slot${p.drill !== undefined ? ' (a round drill: give drill)' : ' (an SMD pad)'}`);
      Object.assign(p, fields);
      changed.add(i);
    }
  }
  if (problems.length) {
    reject({ code: 'FOOTPRINT_INVALID', message: `edit_pads on ${comp.refdes} (${card.id}): ${[...new Set(problems)].join('; ')}. To add or remove pads or change a pad's kind, use set_footprint.`, candidates: numbers });
  }
  const pkg: PackageInfo = { ...structuredClone(info), pads };
  const fp = footprintFor(pkg, card.pins.map((p) => p.number));
  if (!fp.ok) reject({ code: 'FOOTPRINT_INVALID', message: `${info.name} for ${comp.refdes}: ${fp.reason}.`, candidates: numbers });
  const copy: PartCard = structuredClone(card);
  copy.packageInfo = pkg;
  d.parts[card.id] = copy;
  const list = [...changed].sort((a, b) => a - b).map((i) => pads[i]!.number);
  return { op: 'edit_pads', effect: `${users.join(', ')}: ${changed.size} pad${changed.size === 1 ? '' : 's'} of ${info.name} changed (${[...new Set(list)].join(', ')}); the other ${pads.length - changed.size} as before`, ids: [card.id] };
}

/** A KiCad footprint held against a part: the card, its components, the parsed file and what disagrees. */
export interface KicadFootprintCheck {
  card: PartCard;
  comps: Component[];
  mod: ParsedKicadMod;
  /** The datasheet's package it was held against, if there is one. */
  was?: PackageInfo;
  /** Pads against the part's pins (errors: a footprint for another variant). */
  pinIssues: IngestIssue[];
  /** Pads against the datasheet's package (errors: position, drill; warnings: size). */
  sheetIssues: IngestIssue[];
}

/**
 * The check use_kicad_footprint runs, changing nothing: the part named by `ref` or `part`, the file
 * parsed, its pads against the part's pins and against the datasheet's package (the one a KiCad footprint
 * replaced before, else the card's, else the standard package of its name). Rejects an unknown part or a
 * file that does not parse. See docs/design/kicad-import.md §3.
 */
export function checkKicadFootprint(d: Design, target: { ref?: string; part?: string }, text: string, what = 'use_kicad_footprint'): KicadFootprintCheck {
  const card = target.ref !== undefined ? cardOf(d, resolveComponent(d, target.ref).part)! : d.parts[target.part!];
  if (!card) reject({ code: 'PART_UNKNOWN', message: `This design carries no part "${target.part}".`, candidates: Object.keys(d.parts).filter((id) => !id.startsWith('generic:')).slice(0, 8) });
  const comps = Object.values(d.components).filter((c) => c.part === card.id).sort((a, b) => natCmp(a.refdes, b.refdes));
  const parsed = parseKicadMod(text);
  if (!parsed.ok) reject({ code: 'KICAD_INVALID', message: `${what} for ${card.id}: ${parsed.reason}.` });
  const mod = parsed.mod;
  const pinIssues = crossCheckKicadMod(mod, { pins: card.pins });
  const was = card.kicad?.footprint?.was ?? card.packageInfo ?? (card.package ? (standardPackage(card.package, card.pins.length) ?? undefined) : undefined);
  const sheetIssues = was ? crossCheckKicadMod(mod, { pins: card.pins, package: was }).slice(pinIssues.length) : [];
  return { card, comps, mod, ...(was ? { was } : {}), pinIssues, sheetIssues };
}

/** Who uses a part: its refdes, with the board of each on a design of several. */
const usersOf = (d: Design, comps: Component[]) => (!comps.length ? 'no component uses it yet' : multiBoard(d) ? comps.map((c) => `${c.refdes} (${boardNameOf(d, boardOf(d, c))})`).join(', ') : comps.map((c) => c.refdes).join(', '));

/**
 * What use_kicad_footprint would make of a footprint for a part, without changing the design (the
 * kicad_library tool's `show against`): the part and who uses it, the package it is held against, the
 * errors and warnings, and whether the op would take it as it is, only with accept, or not at all.
 * `against` is a part id the design carries, else a component's refdes. `take` says the same as `verdict` for
 * the Parts view's dialog: yes, only with a reason (accept), or no.
 */
export function kicadFootprintVerdict(d: Design, against: string, text: string):
  | { part: string; used_by: string; checked_against: string | null; errors: string[]; warnings: string[]; take: 'yes' | 'with_reason' | 'no'; verdict: string }
  | { error: string; candidates?: string[] } {
  try {
    const c = checkKicadFootprint(d, d.parts[against] ? { part: against } : { ref: against }, text, 'kicad_library show');
    const all = [...c.pinIssues, ...c.sheetIssues];
    const pinErrors = c.pinIssues.some((i) => i.severity === 'error');
    const sheetErrors = c.sheetIssues.some((i) => i.severity === 'error');
    const shared = c.card.id.startsWith('generic:') && c.comps.length > 1;
    const verdict = shared
      ? `use_kicad_footprint refuses it: ${c.card.id} is a generic part shared by several components (their footprint follows set_param package)`
      : pinErrors
        ? 'use_kicad_footprint refuses it: a pin error (another variant, or wrong pin numbers), which accept does not take'
        : sheetErrors
          ? "use_kicad_footprint refuses it unless accept gives the reason: read the datasheet's land pattern first"
          : `use_kicad_footprint takes it${all.length ? ', with the warnings kept' : ''}`;
    return {
      part: c.card.id,
      used_by: usersOf(d, c.comps),
      checked_against: c.was?.name ?? null,
      errors: all.filter((i) => i.severity === 'error').map((i) => i.message),
      warnings: all.filter((i) => i.severity !== 'error').map((i) => i.message),
      take: shared || pinErrors ? 'no' : sheetErrors ? 'with_reason' : 'yes',
      verdict,
    };
  } catch (e) {
    if (e instanceof RejectError) return { error: e.rejection.message, ...(e.rejection.candidates?.length ? { candidates: e.rejection.candidates } : {}) };
    throw e;
  }
}

/**
 * Use a KiCad footprint file for a part: parsed, then held against the part's pins and the
 * datasheet's package (checkKicadFootprint). Pin errors refuse; pads off the datasheet refuse unless `accept` gives a
 * reason; warnings apply and are kept with where the footprint came from (`PartCard.kicad`).
 * See docs/design/kicad-import.md §3.
 */
export function useKicadFootprint(d: Design, op: Extract<EditOp, { op: 'use_kicad_footprint' }>, sources?: ImportSources): OpResult {
  if ((op.ref === undefined) === (op.part === undefined)) reject({ code: 'INVALID_OP', message: 'use_kicad_footprint needs ref (a component using the part) or part (its id), one of them.' });
  if ((op.footprint === undefined) === (op.text === undefined)) reject({ code: 'INVALID_OP', message: 'use_kicad_footprint needs footprint (a KiCad lib id, "<Library>:<Name>") or text (the .kicad_mod file), one of them.' });
  // a lib id was read by the app through the 4k7 server before the transaction (App.readSources)
  let text = op.text!;
  if (op.footprint !== undefined) {
    const got = sources?.kicad?.[op.footprint];
    if (!got) reject({ code: 'KICAD_UNKNOWN', message: `KiCad footprint ${op.footprint}: the KiCad libraries are read by the 4k7 server, which is not connected. Pass the .kicad_mod file as text, or connect the server.` });
    if ('error' in got) reject({ code: 'KICAD_UNKNOWN', message: `KiCad footprint ${op.footprint}: ${got.error}.`, ...(got.candidates?.length ? { candidates: got.candidates } : {}) });
    text = got.text;
  }
  const { card, comps, mod, was, pinIssues, sheetIssues } = checkKicadFootprint(d, op, text);
  const users = comps.map((c) => c.refdes);
  if (card.id.startsWith('generic:') && users.length > 1) {
    reject({ code: 'FOOTPRINT_INVALID', message: `${card.id} is a generic part used by ${users.join(', ')}; its footprint follows each component's package parameter (set_param package).` });
  }
  const said = (issues: IngestIssue[]) => issues.map((i) => i.message).join(' ');

  // the pins first: a footprint for another variant, or wrong pin numbers, is never taken
  const pinErrors = pinIssues.filter((i) => i.severity === 'error');
  if (pinErrors.length) {
    reject({ code: 'KICAD_MISMATCH', message: `KiCad footprint ${mod.name} does not fit ${card.id}'s pins: ${said(pinErrors)} It is for another variant or the pin numbers are wrong: fix the part's pins or pick another footprint (accept does not take a pin error).`, candidates: card.pins.map((p) => p.number) });
  }
  // then against the datasheet's package
  const sheetErrors = sheetIssues.filter((i) => i.severity === 'error');
  if (sheetErrors.length && !op.accept) {
    const pads = [...new Set(sheetErrors.flatMap((i) => /^Pad (\S+):/.exec(i.message)?.[1] ?? []))];
    reject({ code: 'KICAD_MISMATCH', message: `KiCad footprint ${mod.name} disagrees with ${card.id}'s datasheet package ${was!.name}: ${said(sheetErrors)} Read the datasheet's land pattern (read_datasheet); if KiCad is right, give accept with the reason and the page.`, candidates: pads });
  }

  const old = card.packageInfo;
  const pkg: PackageInfo = {
    ...structuredClone(mod.packageInfo),
    ...(old?.height_mm && !mod.packageInfo.height_mm ? { height_mm: old.height_mm } : {}),
    ...(old?.mating ? { mating: old.mating } : {}),
  };
  const fp = footprintFor(pkg, card.pins.map((p) => p.number));
  if (!fp.ok) reject({ code: 'FOOTPRINT_INVALID', message: `${mod.name} for ${card.id}: ${fp.reason}.`, candidates: card.pins.map((p) => `${p.number} ${p.name}`) });
  const issues = [...pinIssues, ...sheetIssues];
  const copy: PartCard = structuredClone(card);
  copy.packageInfo = pkg;
  copy.package = mod.name;
  copy.kicad = {
    ...copy.kicad,
    footprint: {
      from: op.footprint ?? `${mod.name}.kicad_mod`,
      hash: `fnv1a:${hash(text)}`,
      issues,
      ...(sheetErrors.length ? { accepted: op.accept! } : {}),
      ...(was ? { was: structuredClone(was) } : {}),
    },
  };
  d.parts[card.id] = copy;

  // what differs, and what does not carry over
  const lines = [...issues.map((i) => i.message), ...mod.notes];
  if (mod.mountingHoles.length) lines.push(`${mod.mountingHoles.length} hole(s) without a pin are not on the part (its footprint has no field for them): add them to the board with add_hole where needed.`);
  const c1 = fp.footprint.courtyard;
  const c2 = mod.footprint.courtyard;
  if (Math.abs(c1.w - c2.w) > 0.05 || Math.abs(c1.h - c2.h) > 0.05) lines.push(`KiCad's ${c2.w} × ${c2.h} mm courtyard is not kept: 4k7 draws ${c1.w} × ${c1.h} mm round the body and pads.`);
  const who = usersOf(d, comps);
  const accepted = sheetErrors.length ? ` Taken although it disagrees with the datasheet (accepted: ${op.accept}).` : '';
  return {
    op: 'use_kicad_footprint',
    effect: `${card.id}, ${who}: KiCad footprint ${mod.name}, ${fp.footprint.pads.length} pads${was ? `, checked against the datasheet's ${was.name}` : ', no datasheet package to check it against'}.${accepted}${lines.length ? ` ${lines.join(' ')}` : ''}`,
    ids: [card.id],
  };
}

/**
 * Where a part is plugged from (its package's mating face), kept with the part card like its
 * footprint. A generic card shared by several components follows each one's package, so it cannot
 * take one.
 */
export function setMating(d: Design, op: Extract<EditOp, { op: 'set_mating' }>): OpResult {
  const comp = resolveComponent(d, op.ref);
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  const pkg = packageOf(card, comp.params, d.packageDefaults);
  if (!pkg) reject({ code: 'FOOTPRINT_INVALID', message: `${comp.refdes} has no footprint yet: give it one with set_footprint (with mating) first.` });
  if (card.id.startsWith('generic:') && users.length > 1) {
    reject({ code: 'FOOTPRINT_INVALID', message: `${card.id} is a generic part used by ${users.join(', ')}; give ${comp.refdes} its own footprint with set_footprint (with mating) instead.` });
  }
  const copy: PartCard = structuredClone(card);
  const info: PackageInfo = { ...structuredClone(pkg) };
  if (op.face === null) delete info.mating;
  else {
    info.mating = {
      face: op.face,
      ...(op.plug_mm ? { plug_mm: op.plug_mm } : {}),
      ...(op.axis_mm !== undefined ? { axis_mm: op.axis_mm } : {}),
      ...(op.along_mm !== undefined ? { along_mm: op.along_mm } : {}),
    };
  }
  copy.packageInfo = info;
  copy.package ??= info.name;
  d.parts[card.id] = copy;
  const m = info.mating;
  return {
    op: 'set_mating',
    effect: m ? `${users.join(', ')}: plugged from ${m.face === 'up' ? 'above' : `the ${m.face} of the footprint`}${m.plug_mm ? `, plug ${m.plug_mm[0]} × ${m.plug_mm[1]} mm` : ''}` : `${users.join(', ')}: not plugged`,
    ids: [card.id],
  };
}

/** Which way round a part goes (set_polarity): what its silkscreen marks, on the design's copy of its card. */
export function setPolarity(d: Design, op: Extract<EditOp, { op: 'set_polarity' }>): OpResult {
  const comp = resolveComponent(d, op.ref);
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (card.id.startsWith('generic:')) {
    const said = polarityOf(card);
    reject({ code: 'PARAM_INVALID', message: `${card.id} is a generic part: its pins' names say ${said === null ? 'it fits either way round' : said === 'unknown' ? 'nothing' : `which pin to mark (${said.kind === 'pin1' ? 'pin 1' : `the ${said.kind === 'plus' ? 'plus terminal' : 'cathode'}, pin ${said.pin}`})`}, for ${users.join(', ')} alike. Connect the pins the other way round instead, or use a part of its own.` });
  }
  if (op.pin !== undefined && !card.pins.some((p) => p.number.toUpperCase() === op.pin!.toUpperCase())) {
    reject({ code: 'PARAM_INVALID', message: `${comp.refdes} has no pin "${op.pin}" (pins: ${card.pins.map((p) => p.number).join(', ')}).` });
  }
  const copy: PartCard = structuredClone(card);
  if (op.mark === 'auto') delete copy.polarity;
  else copy.polarity = { mark: op.mark, ...(op.pin !== undefined && op.mark !== 'none' ? { pin: card.pins.find((p) => p.number.toUpperCase() === op.pin!.toUpperCase())!.number } : {}) };
  d.parts[card.id] = copy;
  const now = polarityOf(copy);
  const said = now === null ? 'no mark (it fits either way round)' : now === 'unknown' ? 'no mark: its pins do not say which is the cathode' : now.kind === 'pin1' ? `a dot by pin ${now.pin}` : now.kind === 'cathode' ? `a band at the cathode, pin ${now.pin}` : `a "+" by the plus terminal, pin ${now.pin}`;
  return { op: 'set_polarity', effect: `${users.join(', ')}: ${said}`, ids: [card.id] };
}

/** The alternate functions an import noted behind a pin's text ("GPIO · alt: SPI0_RX, UART0_TX"). */
const altOf = (text: string | undefined) => /(?:^| · )(alt: .*)$/.exec(text ?? '')?.[1];

/**
 * What a part's pins do (the pin table in Parts, unconnected-pin errors), on the design's copy of
 * its card; marked, so it goes back to the library part once committed. A generic card is shared by
 * components that differ, so its pins take no text.
 */
export function setPinDescriptions(d: Design, op: Extract<EditOp, { op: 'set_pin_descriptions' }>): OpResult {
  const comp = resolveUnitRef(d, op.ref).comp;
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (card.id.startsWith('generic:')) {
    reject({ code: 'PARAM_INVALID', message: `${card.id} is a generic part, one card for ${users.join(', ')} alike, so its pins take no text: their nets say what each does here. Give ${comp.refdes} a part of its own (import_part, sourcing) to describe its pins.` });
  }
  const copy: PartCard = structuredClone(card);
  const changed = new Set<string>();
  const unknown: string[] = [];
  for (const { pin, description } of op.pins) {
    const key = pin.trim().toUpperCase();
    const numbered = copy.pins.filter((p) => p.number.toUpperCase() === key);
    const pins = numbered.length ? numbered : copy.pins.filter((p) => p.name.toUpperCase() === key);
    if (!pins.length) unknown.push(`"${pin}"`);
    for (const p of pins) {
      const alt = altOf(description) ? undefined : altOf(p.description);
      const text = alt ? `${description} · ${alt}` : description;
      if (text === p.description) continue;
      p.description = text;
      changed.add(p.number);
    }
  }
  if (unknown.length) reject({ code: 'PIN_UNKNOWN', message: `${comp.refdes} (${card.id}) has no pin ${unknown.join(', ')}.`, candidates: card.pins.map((p) => `${p.number} ${p.name}`) });
  if (!changed.size) return { op: 'set_pin_descriptions', effect: `${users.join(', ')}: the pins already say this`, ids: [] };
  copy.customPinText = true;
  d.parts[card.id] = copy;
  // a switch is drawn from what its pins say is joined inside
  const redrawn = JSON.stringify(symbolFor(card)) !== JSON.stringify(symbolFor(copy));
  const sheets = redrawn ? remakeSymbols(d, card.id) : [];
  return {
    op: 'set_pin_descriptions',
    effect:
      `${users.join(', ')}: ${changed.size} pin description${changed.size === 1 ? '' : 's'}` +
      (redrawn ? '. Its symbol is drawn differently now: its pins\' texts say which of them are joined inside' : '') +
      (sheets.length ? `. Redrawn where it stood on your drawing of ${sheets.join(', ')}: wires to pins that moved were cut back and show as labels until you wire them again` : ''),
    ids: [card.id],
  };
}

/**
 * The voltage a pin holds, with its spread (set_regulation): a feedback pin's reference or a fixed
 * regulator's output, on the design's copy of its card, which goes back to the library part once
 * committed (adoptParts). See docs/design/tolerances.md.
 */
export function setRegulation(d: Design, op: Extract<EditOp, { op: 'set_regulation' }>): OpResult {
  const comp = resolveUnitRef(d, op.ref).comp;
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (card.id.startsWith('generic:')) {
    reject({ code: 'PARAM_INVALID', message: `${card.id} is a generic part, one card for ${users.join(', ')} alike: it regulates nothing. Give ${comp.refdes} a part of its own (import_part, sourcing).` });
  }
  const key = op.pin.trim().toUpperCase();
  const pin = card.pins.find((p) => p.number.toUpperCase() === key) ?? card.pins.find((p) => p.name.toUpperCase() === key);
  if (!pin) reject({ code: 'PIN_UNKNOWN', message: `${comp.refdes} (${card.id}) has no pin "${op.pin}".`, candidates: card.pins.map((p) => `${p.number} ${p.name}`) });
  const { v, min, max } = op;
  if (min !== undefined && max !== undefined && min > max) reject({ code: 'PARAM_INVALID', message: `${comp.refdes}.${pin.name}: min ${min} V is above max ${max} V. Give the table's minimum as min and its maximum as max.` });
  if ((min !== undefined && min > v) || (max !== undefined && max < v)) reject({ code: 'PARAM_INVALID', message: `${comp.refdes}.${pin.name}: ${v} V is outside its own min/max (${min ?? '–'} to ${max ?? '–'} V). Give the typical value as v.` });
  const copy: PartCard = structuredClone(card);
  const p = copy.pins.find((q) => q.number === pin.number)!;
  p.regulates = { v, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}), ...(op.page !== undefined ? { page: op.page } : {}) };
  d.parts[card.id] = copy;
  const spread = min !== undefined || max !== undefined ? ` (${min ?? '?'}–${max ?? '?'} V)` : ', no spread given: it is taken as exact';
  return { op: 'set_regulation', effect: `${users.join(', ')}: pin ${pin.number} ${pin.name} holds ${v} V${spread}`, ids: [card.id] };
}

/**
 * A SPICE model for a part (set_model), on the design's copy of its card: its text checked by
 * readModel, each instance's pins on the model's ports. It goes back to the library part once
 * committed (adoptParts); a built-in card keeps it in the design. See docs/design/simulation-netlist.md.
 */
export function setModel(d: Design, op: Extract<EditOp, { op: 'set_model' }>, today = new Date().toISOString().slice(0, 10)): OpResult {
  const comp = resolveUnitRef(d, op.ref).comp;
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (card.id.startsWith('generic:') && users.length > 1) {
    reject({ code: 'PARAM_INVALID', message: `${card.id} is a generic part used by ${users.join(', ')}, whose values differ: one model cannot fit them all. Its value is modelled from its params in the netlist; give ${comp.refdes} a part of its own for a model.` });
  }
  const read = readModel(op.text);
  if ('error' in read) reject({ code: 'PARAM_INVALID', message: `The model for ${comp.refdes}: ${read.error}` });
  const names = read.defines.map((m) => `${m.name} (${m.kind})`);
  const chosen = op.name === undefined ? (read.defines.length === 1 ? read.defines[0] : undefined) : read.defines.find((m) => m.name.toLowerCase() === op.name!.trim().toLowerCase());
  if (!chosen) {
    reject({ code: 'PARAM_INVALID', message: op.name === undefined ? `The text defines ${names.join(', ')}: give name, the one ${comp.refdes} is.` : `The text defines no "${op.name}": it defines ${names.join(', ')}.`, candidates: read.defines.map((m) => m.name) });
  }
  const pinOf = (given: string): PartPin | undefined => {
    const key = given.trim().toUpperCase();
    const named = card.pins.filter((p) => p.name.toUpperCase() === key);
    return card.pins.find((p) => p.number.toUpperCase() === key) ?? (named.length === 1 ? named[0] : undefined);
  };
  const on = new Map<string, number>();
  const instances = op.instances.map((row, r) => {
    if (row.length !== chosen.ports.length) {
      reject({ code: 'PARAM_INVALID', message: `Instance ${r + 1} gives ${row.length} pins; ${chosen.name} has ${chosen.ports.length} ports (${chosen.ports.join(' ')}): one pin (or null) per port, in that order.` });
    }
    return row.map((given, i) => {
      if (given === null) return null;
      const pin = pinOf(given);
      if (!pin) reject({ code: 'PIN_UNKNOWN', message: `${comp.refdes} (${card.id}) has no pin "${given}" for port ${chosen.ports[i]} of instance ${r + 1}.`, candidates: card.pins.map((p) => `${p.number} ${p.name}`) });
      const was = on.get(pin.number);
      if (was !== undefined && was !== i && pin.type !== 'pwr_in' && pin.type !== 'pwr_out') {
        reject({ code: 'PARAM_INVALID', message: `Pin ${pin.number} ${pin.name} is on port ${chosen.ports[was]} and on port ${chosen.ports[i]}: only a supply or ground pin may be on several ports.` });
      }
      on.set(pin.number, i);
      return pin.number;
    });
  });
  const copy: PartCard = structuredClone(card);
  copy.model = {
    text: op.text,
    name: chosen.name,
    kind: chosen.kind,
    ports: chosen.ports,
    instances,
    dialect: op.dialect ?? 'spice3',
    from: { ...op.from, hash: `sha256:${sha256(op.text)}`, got: today },
  };
  d.parts[card.id] = copy;
  const where = op.from.url ?? op.from.file;
  return {
    op: 'set_model',
    effect: `${users.join(', ')}: SPICE model ${chosen.name} (${chosen.kind === 'subckt' ? `subckt, ports ${chosen.ports.join(' ')}` : chosen.kind}), ${instances.length} instance${instances.length === 1 ? '' : 's'}, ${op.from.kind}${where ? ` from ${where}` : ''}${op.from.licence ? `, under ${op.from.licence}` : ', no licence given'}`,
    ids: [card.id],
  };
}

/** Takes a part's SPICE model off the design's copy of its card (remove_model). */
export function removeModel(d: Design, op: Extract<EditOp, { op: 'remove_model' }>): OpResult {
  const comp = resolveUnitRef(d, op.ref).comp;
  const card = cardOf(d, comp.part)!;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  if (!card.model) return { op: 'remove_model', effect: `${users.join(', ')}: no model to remove`, ids: [] };
  const copy: PartCard = structuredClone(card);
  delete copy.model;
  d.parts[card.id] = copy;
  return { op: 'remove_model', effect: `${users.join(', ')}: model ${card.model.name} removed`, ids: [card.id] };
}

/** Packages for generic parts without their own: per kind, and automatic sizing. */
export function setPackageDefaults(d: Design, op: Extract<EditOp, { op: 'set_package_defaults' }>): OpResult {
  const next = { ...(d.packageDefaults ?? {}) };
  const slots = ['resistor', 'capacitor', 'electrolytic', 'inductor', 'diode', 'led'] as const;
  const given: Partial<Record<(typeof slots)[number], string | null>> = {};
  if (op.passives) Object.assign(given, { resistor: op.passives, capacitor: op.passives, led: op.passives });
  for (const s of slots) if (op[s] !== undefined) given[s] = op[s];
  const changes: string[] = [];
  for (const [slot, name] of Object.entries(given) as [(typeof slots)[number], string | null][]) {
    if (name === null || name === '') {
      delete next[slot];
      changes.push(`${slot}: library default`);
      continue;
    }
    const pkg = standardPackage(name);
    if (!pkg) {
      const near = closestPackages(name);
      reject({ code: 'PARAM_INVALID', message: `Unknown package "${name}" for ${slot}s. Closest known: ${near.join(', ')}. Known e.g.: 0402, 0603, 0805, 1206, 2512, AXIAL-0.4, RADIAL-D8, CAP-8x10, IND-6x6, SOD-123, SMA, DO-41, LED-5mm, LED-3535.`, candidates: near });
    }
    next[slot] = pkg.name;
    changes.push(`${slot}: ${pkg.name}`);
  }
  if (op.auto_size !== undefined) {
    if (op.auto_size) delete next.autoSize;
    else next.autoSize = false;
    changes.push(`automatic sizing ${op.auto_size ? 'on' : 'off'}`);
  }
  if (Object.keys(next).length) d.packageDefaults = next;
  else delete d.packageDefaults;
  return { op: 'set_package_defaults', effect: `package defaults: ${changes.join(', ') || 'unchanged'}`, ids: ['packages'] };
}

/** Standard-value series per kind of generic passive; null clears one (any value). */
export function setValueSeries(d: Design, op: Extract<EditOp, { op: 'set_value_series' }>): OpResult {
  const next = { ...(d.valueSeries ?? {}) };
  const pick = (one: ESeries | null | undefined) => (one !== undefined ? one : op.all);
  const given: [keyof ValueSeries, ESeries | null | undefined][] = [
    ['resistor', pick(op.resistors)],
    ['capacitor', pick(op.capacitors)],
    ['inductor', pick(op.inductors)],
  ];
  const changes: string[] = [];
  for (const [kind, series] of given) {
    if (series === undefined) continue;
    if (series === null) delete next[kind];
    else next[kind] = series;
    changes.push(`${kind}s ${series ?? 'any value'}`);
  }
  if (Object.keys(next).length) d.valueSeries = next;
  else delete d.valueSeries;
  return { op: 'set_value_series', effect: `value series: ${changes.join(', ') || 'unchanged'}`, ids: ['series'] };
}

/** A part's shown name (part number); its id, which components refer to, stays. Changes the design's copy. */
export function renamePart(d: Design, op: Extract<EditOp, { op: 'rename_part' }>): OpResult {
  const byRef = findComponent(d, op.part);
  const card = cardOf(d, byRef?.part ?? op.part);
  if (!card) reject({ code: 'PART_UNKNOWN', message: `No part or component "${op.part}".`, candidates: Object.keys(d.parts).slice(0, 8) });
  if (card.id.startsWith('generic:')) reject({ code: 'PART_UNKNOWN', message: `${card.id} is a generic part; give a component its part number with set_param mpn instead.` });
  if (op.mpn === undefined && op.title === undefined) reject({ code: 'PART_UNKNOWN', message: 'rename_part needs mpn or title.' });
  const copy: PartCard = structuredClone(card);
  const changes: string[] = [];
  if (op.mpn !== undefined && op.mpn.trim()) {
    changes.push(`${card.mpn ?? card.id} → ${op.mpn.trim()}`);
    copy.mpn = op.mpn.trim();
  }
  if (op.title !== undefined) {
    changes.push(`title "${op.title.trim()}"`);
    if (op.title.trim()) copy.title = op.title.trim();
    else delete copy.title;
  }
  d.parts[card.id] = copy;
  const users = Object.values(d.components).filter((c) => c.part === card.id).map((c) => c.refdes).sort(natCmp);
  return { op: 'rename_part', effect: `${card.id}: ${changes.join(', ')}${users.length ? ` (${users.join(', ')})` : ''}`, ids: [card.id] };
}
