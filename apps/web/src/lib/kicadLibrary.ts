/**
 * The kicad_library agent tool: the user's KiCad libraries as the 4k7 server finds them (libraries), a search
 * over their footprints or symbols (search), one footprint's pads with, given a component or part, the check
 * use_kicad_footprint would run (show), and a part for the user's library from a KiCad symbol and its
 * footprint (add_part). It never changes the design. See docs/design/kicad-import.md §3.
 */
import { KicadLibraryInput, r3, type Design, type IngestIssue, type PartCard } from '@4k7/schema';
import { kicadPartCard, kicadSymbol, parseKicadMod, parseKicadSym, type ParsedKicadMod } from '@4k7/parts';
import { kicadFootprintVerdict } from '@4k7/kernel';
import type { ToolOutcome } from '@4k7/agent';

/** What the server answers (tools/server/src/kicad.ts), as far as the tool reads it. */
interface Libraries {
  version: string | null;
  configDir: string | null;
  libraries: { name: string; kind: string; path: string; descr: string; from: string }[];
  skipped: { name: string; kind: string; uri: string; reason: string; from: string }[];
  errors: string[];
}
export interface KicadSearchResult {
  query: string;
  footprints: { id: string }[];
  total: number;
  libraries: number;
}
interface KicadSymbolSearchResult {
  query: string;
  symbols: { id: string }[];
  total: number;
  libraries: number;
}
type FootprintFile = { text: string } | { error: string; candidates?: string[] };
type SymbolFile = { text: string; name: string } | { error: string; candidates?: string[] };

/** How the tool reaches the server and the design (the app's; a test's). Null from the server: an older one. */
export interface KicadLibraryPort {
  /** Whether the 4k7 server is connected. */
  connected(): boolean;
  libraries(): Promise<unknown>;
  /** Footprints, or with kind 'symbol' symbols; an older server ignores the kind and answers footprints. */
  search(text: string, limit: number, kind?: 'footprint' | 'symbol'): Promise<unknown>;
  footprint(id: string): Promise<FootprintFile | null>;
  /** One symbol by lib id, cut from its library by the server. */
  symbol(id: string): Promise<SymbolFile | null>;
  /** The design as the agent sees it (the working copy); only read. */
  design(): Promise<Design>;
  /** Whether a part of this id is in the library already (built in, or the user's). */
  hasPart(id: string): boolean;
  /** Save a part to the user's library and register it, as a clean datasheet import is. */
  addPart(card: PartCard): Promise<void>;
}

export const KICAD_NO_SERVER =
  'The KiCad libraries are read by the 4k7 server, which is not connected: connect the server (start 4k7 on this computer), or pass the .kicad_mod file to design_edit use_kicad_footprint as text.';
const OLD_SERVER = 'This 4k7 server does not read KiCad libraries: update it.';
export const KICAD_NO_SERVER_PART =
  "The part library and the KiCad libraries are kept by the 4k7 server, which is not connected: connect the server (start 4k7 on this computer) to add a part from KiCad.";

/** Pads listed one by one up to this many; a bigger footprint is summed up. */
const MAX_PADS = 40;

export async function kicadLibraryTool(input: unknown, port: KicadLibraryPort): Promise<ToolOutcome> {
  const parsed = KicadLibraryInput.safeParse(input);
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return { content: `Invalid kicad_library input: ${why}`, isError: true, label: 'kicad', detail: 'invalid input' };
  }
  const a = parsed.data;
  const label = `kicad · ${a.action}${a.action === 'search' ? `${a.kind === 'symbol' ? ' symbols' : ''} "${a.text}"` : a.action === 'show' ? ` ${a.footprint}${a.against ? ` against ${a.against}` : ''}` : a.action === 'add_part' ? ` ${a.symbol ?? a.name ?? 'file'}` : ''}`;
  const fail = (content: string, detail = content): ToolOutcome => ({ content, isError: true, label, detail: detail.slice(0, 120) });
  if (a.action === 'add_part') return addPart(a, port, label, fail);
  if (!port.connected()) return fail(KICAD_NO_SERVER, 'the 4k7 server is not connected');
  try {
    if (a.action === 'libraries') {
      const l = (await port.libraries()) as Libraries | null;
      if (!l) return fail(OLD_SERVER);
      const fp = l.libraries.filter((x) => x.kind === 'footprint');
      const sym = l.libraries.filter((x) => x.kind === 'symbol');
      const skipped = l.skipped;
      const libs = (n: number, kind: string) => `${n} ${kind} librar${n === 1 ? 'y' : 'ies'}`;
      const row = (x: Libraries['libraries'][number]) => `- ${x.name}${x.descr ? ` (${x.descr})` : ''} · ${x.path} · from ${x.from}`;
      const lines = [
        l.version ? `KiCad ${l.version}, settings in ${l.configDir}.` : 'No KiCad settings found; stock libraries only.',
        `${libs(fp.length, 'footprint')}:`,
        ...fp.map(row),
        ...(sym.length ? [`${libs(sym.length, 'symbol')} (for add_part symbol: "<Library>:<Symbol>"):`, ...sym.map(row)] : []),
        ...(skipped.length ? [`Skipped ${skipped.length}:`, ...skipped.map((x) => `- ${x.kind} ${x.name} · ${x.uri} · ${x.reason}`)] : []),
        ...(l.errors.length ? ['Not read:', ...l.errors.map((e) => `- ${e}`)] : []),
      ];
      return { content: lines.join('\n'), isError: false, label, detail: `${libs(fp.length, 'footprint')}${sym.length ? `, ${libs(sym.length, 'symbol')}` : ''}${skipped.length ? `, ${skipped.length} skipped` : ''}` };
    }
    if (a.action === 'search' && a.kind === 'symbol') {
      const r = (await port.search(a.text, a.limit, 'symbol')) as KicadSymbolSearchResult | { error: string } | null;
      if (!r || !('error' in r || Array.isArray(r.symbols))) return fail(OLD_SERVER);
      if ('error' in r) return fail(r.error);
      if (!r.symbols.length) {
        return { content: `No symbol of the ${r.libraries} KiCad symbol librar${r.libraries === 1 ? 'y' : 'ies'} found holds every word of "${r.query}". Try fewer or other words (the part number as KiCad writes it, e.g. "LM358", "Conn_01x04", or the library's name).`, isError: false, label, detail: 'none' };
      }
      const more = r.total > r.symbols.length ? ` (${r.total} match; the first ${r.symbols.length} here: give more words or a higher limit)` : '';
      const lines = [`${r.symbols.length} KiCad symbol(s) for "${r.query}"${more}:`, ...r.symbols.map((s) => `- ${s.id}`), 'Make a part of one with kicad_library add_part symbol: "<lib id>".'];
      return { content: lines.join('\n'), isError: false, label, detail: `${r.total} result(s)` };
    }
    if (a.action === 'search') {
      const r = (await port.search(a.text, a.limit)) as KicadSearchResult | { error: string } | null;
      if (!r) return fail(OLD_SERVER);
      if ('error' in r) return fail(r.error);
      if (!r.footprints.length) {
        return { content: `No footprint of the ${r.libraries} KiCad librar${r.libraries === 1 ? 'y' : 'ies'} found holds every word of "${r.query}". Try fewer or other words (the package name as KiCad writes it, e.g. "SOIC-8", "SOT-23-5", "QFN-32 5x5").`, isError: false, label, detail: 'none' };
      }
      const more = r.total > r.footprints.length ? ` (${r.total} match; the first ${r.footprints.length} here: give more words or a higher limit)` : '';
      const lines = [`${r.footprints.length} KiCad footprint(s) for "${r.query}"${more}:`, ...r.footprints.map((f) => `- ${f.id}`), 'Look at one with kicad_library show (against the component to check it), then take it with design_edit use_kicad_footprint footprint: "<lib id>".'];
      return { content: lines.join('\n'), isError: false, label, detail: `${r.total} result(s)` };
    }
    const got = await port.footprint(a.footprint);
    if (!got) return fail(OLD_SERVER);
    if ('error' in got) return fail(`KiCad footprint ${a.footprint}: ${got.error}.${got.candidates?.length ? ` Closest: ${got.candidates.join(', ')}.` : ''}`, got.error);
    const mod = parseKicadMod(got.text);
    if (!mod.ok) return fail(`KiCad footprint ${a.footprint}: ${mod.reason}.`);
    const lines = describeFootprint(a.footprint, mod.mod);
    if (!a.against) return { content: lines.join('\n'), isError: false, label, detail: `${mod.mod.footprint.pads.length} pads` };
    const v = kicadFootprintVerdict(await port.design(), a.against, got.text);
    if ('error' in v) return fail(`${lines.join('\n')}\n\nNot checked: ${v.error}${v.candidates?.length ? ` (${v.candidates.join(', ')})` : ''}`, v.error);
    lines.push(
      '',
      `Against ${v.part} (${v.used_by}), ${v.checked_against ? `its datasheet package ${v.checked_against}` : 'its pins only: the part has no datasheet package to check the pads with'}:`,
      ...(v.errors.length ? ['Errors:', ...v.errors.map((m) => `- ${m}`)] : []),
      ...(v.warnings.length ? ['Warnings:', ...v.warnings.map((m) => `- ${m}`)] : []),
      ...(!v.errors.length && !v.warnings.length ? ['Every pin has its pad and every pad is where the datasheet puts it.'] : []),
      `So ${v.verdict}. The design is unchanged.`,
    );
    return { content: lines.join('\n'), isError: false, label, detail: v.errors.length ? `${v.errors.length} error(s)` : v.warnings.length ? `${v.warnings.length} warning(s)` : 'fits' };
  } catch (e) {
    return fail(`The 4k7 server could not read the KiCad libraries: ${(e as Error).message}`);
  }
}

type AddPart = Extract<KicadLibraryInput, { action: 'add_part' }>;

/** Where a part from KiCad comes from: add_part's input (the tool's, or the Parts view dialog's). */
export type KicadPartRequest = Pick<AddPart, 'symbol' | 'text' | 'name' | 'footprint' | 'footprint_text'>;

/**
 * A part from KiCad made ready to add: the card, or why it cannot be added. The symbol's text and the footprint
 * read so far come back either way, so the dialog can show the pins and which of them have no pad.
 */
export type KicadPartPrepared =
  | { ok: true; card: PartCard; issues: IngestIssue[]; notes: string[]; symbolText: string; footprint: { text: string; from: string } }
  | { ok: false; error: string; detail: string; symbolText?: string; footprint?: { text: string; from: string } };

/**
 * add_part's check, changing nothing: the symbol (by lib id from the server, or the file's text) and its
 * footprint (given, else the symbol's Footprint property, read by the server; or the file's text) made into a
 * card by kicadPartCard, which refuses a symbol and footprint that disagree; a part of that id already in the
 * library refused. Used by the tool and by the Parts view's "From KiCad" dialog. Never throws.
 */
export async function prepareKicadPart(a: KicadPartRequest, port: Pick<KicadLibraryPort, 'connected' | 'symbol' | 'footprint' | 'hasPart'>): Promise<KicadPartPrepared> {
  const fail = (error: string, detail = error, got: { symbolText?: string; footprint?: { text: string; from: string } } = {}): KicadPartPrepared => ({ ok: false, error, detail: detail.slice(0, 120), ...got });
  if ((a.symbol === undefined) === (a.text === undefined)) return fail('add_part needs symbol (a KiCad lib id, "<Library>:<Symbol>") or text (the .kicad_sym file), one of them.');
  if (a.footprint !== undefined && a.footprint_text !== undefined) return fail('add_part takes footprint (a lib id) or footprint_text (the .kicad_mod file), not both.');
  if (!port.connected()) return fail(KICAD_NO_SERVER_PART, 'the 4k7 server is not connected');
  try {
    let symbolText: string;
    let name = a.name;
    let symbolFrom: string | undefined;
    if (a.symbol !== undefined) {
      const got = await port.symbol(a.symbol);
      if (!got) return fail(OLD_SERVER);
      if ('error' in got) return fail(`KiCad symbol ${a.symbol}: ${got.error}.${got.candidates?.length ? ` Closest: ${got.candidates.join(', ')}.` : ''}`, got.error);
      symbolText = got.text;
      name = got.name;
      symbolFrom = `${a.symbol.slice(0, a.symbol.indexOf(':'))}:${got.name}`;
    } else {
      symbolText = a.text!;
    }
    // the footprint: given as a file, given by lib id, else the one the symbol names
    let footprint: { text: string; from: string } | undefined;
    if (a.footprint_text !== undefined) {
      const m = parseKicadMod(a.footprint_text);
      footprint = { text: a.footprint_text, from: m.ok ? `${m.mod.name}.kicad_mod` : 'a .kicad_mod file' };
    } else {
      const named = a.footprint ?? footprintOf(symbolText, name);
      if (named) {
        const got = await port.footprint(named);
        if (!got) return fail(OLD_SERVER, OLD_SERVER, { symbolText });
        if ('error' in got) return fail(`KiCad footprint ${named}${a.footprint ? '' : " (the symbol's Footprint property)"}: ${got.error}.${got.candidates?.length ? ` Closest: ${got.candidates.join(', ')}.` : ''} Give another with footprint.`, got.error, { symbolText });
        footprint = { text: got.text, from: named };
      }
    }
    const got = { symbolText, ...(footprint ? { footprint } : {}) };
    const r = kicadPartCard({ symbolText, ...(name ? { name } : {}), ...(symbolFrom ? { symbolFrom } : {}), ...(footprint ? { footprint } : {}) });
    if (!r.ok) return fail(withCandidates(r.reason, r.candidates), r.reason, got);
    if (port.hasPart(r.card.id)) return fail(`${r.card.id} is in the library already: place it with design_edit add_part, or remove it in Parts first to add it again.`, `${r.card.id} is in the library already`, got);
    return { ok: true, card: r.card, issues: r.issues, notes: r.notes, symbolText, footprint: footprint! };
  } catch (e) {
    return fail(`The 4k7 server could not read the KiCad libraries: ${(e as Error).message}`);
  }
}

/** add_part: prepareKicadPart, then the card saved to the user's library. The one path for the tool and the UI. */
export async function addKicadPart(a: KicadPartRequest, port: Pick<KicadLibraryPort, 'connected' | 'symbol' | 'footprint' | 'hasPart' | 'addPart'>): Promise<KicadPartPrepared> {
  const r = await prepareKicadPart(a, port);
  if (!r.ok) return r;
  try {
    await port.addPart(r.card);
  } catch (e) {
    return { ok: false, error: `${r.card.id} could not be saved to the library: ${(e as Error).message}`, detail: 'not saved' };
  }
  return r;
}

async function addPart(a: AddPart, port: KicadLibraryPort, label: string, fail: (content: string, detail?: string) => ToolOutcome): Promise<ToolOutcome> {
  const r = await addKicadPart(a, port);
  if (!r.ok) return fail(r.error, r.detail);
  const card = r.card;
  const units = card.units?.length ? ` in ${card.units.length} units (${card.units.map((u) => `${u.name}: ${u.title}`).join(', ')})` : '';
  const lines = [
    `Added ${card.id} to the library: ${card.description}; ${card.pins.length} pins${units}, footprint ${r.footprint.from} (${card.packageInfo?.pads?.length ?? 0} pads), every pin with its pad.`,
    `Pins: ${card.pins.map((p) => `${p.number} ${p.name} (${p.type})`).join(', ')}.`,
    ...r.issues.map((i) => `${i.severity === 'error' ? 'Error' : 'Warning'}: ${i.message}`),
    ...r.notes,
    `Pin types are KiCad's, not checked against a datasheet${card.datasheet ? ` (${card.datasheet})` : ''}. Place it with design_edit add_part part: "${card.id}".`,
  ];
  return { content: lines.join('\n'), isError: false, label, detail: `${card.id}, ${card.pins.length} pins` };
}

const withCandidates = (reason: string, candidates?: string[]) => `${reason}.${candidates?.length ? ` Candidates: ${candidates.join(', ')}.` : ''}`;

/** The Footprint property of the symbol `name` (or the file's only part symbol) where it is a lib id; else undefined (kicadPartCard says why). */
export function footprintOf(symbolText: string, name: string | undefined): string | undefined {
  const r = parseKicadSym(symbolText);
  if (!r.ok) return undefined;
  const parts = r.lib.symbols.filter((x) => !x.power);
  const sym = name ? kicadSymbol(r.lib, name) : parts.length === 1 ? parts[0] : undefined;
  return sym?.footprint && /^[^:]+:.+$/.test(sym.footprint) ? sym.footprint : undefined;
}

const mm = (v: number) => String(r3(v));

/** A footprint as the agent reads it: what it is, its pads, the closest two pads, body and courtyard. */
function describeFootprint(id: string, m: ParsedKicadMod): string[] {
  const f = m.footprint;
  const pads = f.pads;
  let closest = Infinity;
  for (let i = 0; i < pads.length; i++) for (let j = i + 1; j < pads.length; j++) closest = Math.min(closest, Math.hypot(pads[i]!.x - pads[j]!.x, pads[i]!.y - pads[j]!.y));
  const sizes = new Map<string, number>();
  for (const p of pads) {
    const k = `${mm(p.w)} × ${mm(p.h)} mm ${p.shape}${p.drill ? `, drill ${mm(p.drill)}${p.slot ? ` (slot ${mm(p.slot.w)} × ${mm(p.slot.h)})` : ''}` : ''}`;
    sizes.set(k, (sizes.get(k) ?? 0) + 1);
  }
  const padLine = (p: (typeof pads)[number]) => `- ${[p.number, ...(p.also ?? [])].join('/')} at (${mm(p.x)}, ${mm(p.y)}) ${mm(p.w)} × ${mm(p.h)} ${p.shape}${p.drill ? ` drill ${mm(p.drill)}` : ''}`;
  return [
    `${id}${m.description ? `: ${m.description}` : ''} (${m.attr === 'smd' ? 'SMD' : 'through-hole'})`,
    `${pads.length} pads${pads.length > 1 ? `, closest centres ${mm(closest)} mm apart` : ''}; ${[...sizes].map(([k, n]) => `${n} × ${k}`).join('; ')}.`,
    `Body ${mm(f.body.w)} × ${mm(f.body.h)} mm, courtyard ${mm(f.courtyard.w)} × ${mm(f.courtyard.h)} mm. Pads in mm from the body centre, top view, y down:`,
    ...pads.slice(0, MAX_PADS).map(padLine),
    ...(pads.length > MAX_PADS ? [`… and ${pads.length - MAX_PADS} more pads.`] : []),
    ...(m.mountingHoles.length ? [`${m.mountingHoles.length} hole(s) without a pin (not carried over: add them with add_hole where needed).`] : []),
    ...m.notes,
  ];
}
