/**
 * The SPICE netlist of a selection of parts: a block or a list of refdes, written as a flat deck
 * that ngspice reads. Pure: the same design gives the same text. Generic resistors, resistor arrays,
 * capacitors (with esr), inductors (with dcr), LEDs and diodes (from vf at current) are modelled from
 * their params; a part whose card has a model (set_model) by that model, which takes precedence; anything
 * else is unmodelled, and then there is no text. See docs/design/simulation-netlist.md.
 */
import { diodeKind } from '@4k7/parts';
import { formatQuantity, parseAs, type Component, type Design, type Net, type PartCard, type PartModel, type QueryError } from '@4k7/schema';
import { boardList, boardNameOf, boardOf, findBoard, multiBoard } from './boards.ts';
import { findBlock } from './blocklayout.ts';
import { polarityOf } from './marks.ts';
import { cardOf, closest, findComponent, isGroundNet, isPowerNet, natCmp, netMembers, paramsOf, queryError, type NetPin } from './doc.ts';
import { reviewScopes } from './review.ts';
import { halfWidth, valueTolerance } from './tolerance.ts';

/** What to export: a block by its title (with the parts the schematic guesses into it) or parts by refdes, not both. */
export interface SpiceSelection {
  block?: string;
  refs?: string[];
  /** With block: only its parts on this board (name or id). */
  board?: string;
}

export interface SpiceOptions {
  /** Component id → a value (Ω, F, H) that replaces its nominal resistance, capacitance or inductance; an array's resistors all take it. */
  values?: Record<string, number>;
  /** Net ids of rails the selection makes (a bench's outputs): ports, not held by an ideal source. See docs/design/simulator.md §3. */
  free?: string[];
}

export interface SpiceCrossing {
  /** The boards the net's outside pins or its source are on, other than the selection's own. */
  boards: string[];
  /** The mates carrying the net, "J2–J3". */
  mates: string[];
}

export interface SpiceNetlist {
  /** The deck; absent when a part is unmodelled. */
  text?: string;
  nodes: { node: string; net: string; netId: string }[];
  /** free: a rail that would be a supply, left free by opts.free. */
  ports: { node: string; net: string; outside: string[]; crosses?: SpiceCrossing; free?: true }[];
  sources: { node: string; net: string; volts: number; from: 'declared'; crosses?: SpiceCrossing }[];
  /** model: 'params' from the component's values, 'card' from the card's model (set_model), with its source in taken. */
  elements: { ref: string; part: string; board?: string; model: 'params' | 'card'; names: string[]; taken: string }[];
  unmodelled: { ref: string; part: string; why: string }[];
  notes: string[];
}

/** A number as SPICE writes it: 4700 → 4.7k, 1e6 → 1meg, 1e-7 → 100n. Never M (milli in SPICE) or µ. */
export function spiceValue(v: number): string {
  if (v === 0) return '0';
  const n = Number(v.toPrecision(6));
  const [scale, suffix] = SUFFIXES.find(([s]) => Math.abs(n) >= s * (1 - 1e-12)) ?? SUFFIXES[SUFFIXES.length - 1]!;
  return `${Number((n / scale).toPrecision(6))}${suffix}`;
}
const SUFFIXES: [number, string][] = [[1e12, 't'], [1e9, 'g'], [1e6, 'meg'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'u'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f']];

/** A net's name as a node: lowercased, + → p, - → n, anything else outside [a-z0-9_] → _, and n_ before 0, gnd, nc_…, x_…. */
export function spiceNodeName(name: string): string {
  const s = name.toLowerCase().replace(/\+/g, 'p').replace(/-/g, 'n').replace(/[^a-z0-9_]/g, '_') || '_';
  return s === '0' || s === 'gnd' || /^(nc|x)_/.test(s) ? `n_${s}` : s;
}

/** A generic element's letter, value param, unit, what it is called and its series loss param. */
const GENERIC: Partial<Record<PartCard['category'], { letter: string; param: string; unit: string; what: string; loss?: string }>> = {
  resistor: { letter: 'R', param: 'resistance', unit: 'Ω', what: 'resistor' },
  capacitor: { letter: 'C', param: 'capacitance', unit: 'F', what: 'capacitor', loss: 'esr' },
  inductor: { letter: 'L', param: 'inductance', unit: 'H', what: 'inductor', loss: 'dcr' },
};

/** A diode's emission coefficient by kind, as no second point gives its slope (§5 question 7). */
const SLOPE: Record<string, number> = { led: 2, standard: 1.8, schottky: 1.05 };
/** The thermal voltage kT/q at 25 °C. */
const VT = (1.380649e-23 * 298.15) / 1.602176634e-19;

/** A diode's saturation current from one point of its forward curve: IS = I / (exp(Vf / (N·Vt)) − 1) at 25 °C. */
export function diodeIs(vf: number, current: number, n: number): number {
  return current / Math.expm1(vf / (n * VT));
}

/** The selected component ids, or the query's error. */
function select(d: Design, sel: SpiceSelection): string[] | QueryError {
  if (!!sel.block === !!sel.refs) return queryError('Give either block (a title) or refs (a list of refdes), not both.', 'INVALID_OP', []);
  if (sel.refs && sel.board !== undefined) return queryError('board filters a block; refs already name the parts, so leave board out.', 'INVALID_OP', []);
  if (sel.refs) {
    const ids: string[] = [];
    for (const r of sel.refs) {
      const c = findComponent(d, r);
      if (!c) return queryError(`No component "${r}".`, 'REF_UNKNOWN', closest(r, Object.values(d.components).map((x) => x.refdes)));
      ids.push(c.id);
    }
    return [...new Set(ids)];
  }
  const b = findBlock(d, sel.block!);
  const scope = b && reviewScopes(d).find((s) => 'block' in s.scope && s.scope.block === b.title);
  if (!scope) return queryError(`No block "${sel.block}".`, 'INVALID_OP', closest(sel.block!, (d.description?.blocks ?? []).map((x) => x.title)));
  if (sel.board === undefined) return scope.parts;
  const on = findBoard(d, sel.board);
  const boards = [...new Set(scope.parts.map((id) => boardNameOf(d, boardOf(d, d.components[id]!))))].sort(natCmp);
  if (!on) return queryError(`No board "${sel.board}".`, 'BOARD_UNKNOWN', closest(sel.board, boardList(d).map((x) => x.name)), { boards });
  const parts = scope.parts.filter((id) => boardOf(d, d.components[id]!) === on.id);
  return parts.length ? parts : queryError(`Block "${b!.title}" has no parts on board "${on.name}".`, 'BOARD_UNKNOWN', boards, { boards });
}

/**
 * The netlist of a selection, with its nodes, ports, sources, elements, the parts it cannot model and notes.
 * `opts.values` replaces nominal values (P4's corners); an override the deck cannot take is an error, not a note,
 * so a corner is never silently written at nominal.
 */
export function spiceNetlist(d: Design, sel: SpiceSelection, opts: SpiceOptions = {}): SpiceNetlist | QueryError {
  const picked = select(d, sel);
  if (!Array.isArray(picked)) return picked;
  const comps = picked.map((id) => d.components[id]!).filter((c) => !c.dnp).sort((a, b) => natCmp(a.refdes, b.refdes));
  const inSel = new Set(comps.map((c) => c.id));
  const values = opts.values ?? {};
  for (const [id, v] of Object.entries(values).sort(([a], [b]) => natCmp(a, b))) {
    const c = d.components[id];
    const g = c && GENERIC[cardOf(d, c.part)?.category ?? 'other'];
    if (!c || !inSel.has(id)) return queryError(`values: ${c ? `${c.refdes} is not in the deck${c.dnp ? ' (dnp)' : ''}` : `no component with id "${id}"`}.`, 'REF_UNKNOWN', comps.map((x) => x.id));
    if (!g) return queryError(`values: ${c.refdes} has no value to replace (only a resistor, capacitor or inductor has).`, 'INVALID_OP', []);
    if (typeof v !== 'number' || !Number.isFinite(v) || !(v > 0)) return queryError(`values: ${c.refdes}'s ${g.param} ${JSON.stringify(v)} is not a number above 0.`, 'INVALID_OP', []);
  }
  const members = netMembers(d);
  const multi = multiBoard(d);
  const notes: string[] = [];
  const dnp = picked.map((id) => d.components[id]!).filter((c) => c.dnp).map((c) => c.refdes).sort(natCmp);
  if (dnp.length) notes.push(`Left out, not fitted (dnp): ${dnp.join(', ')}.`);

  // Elements: [name, terminals as net ids or nc nodes, value] per component; connectors and pad-only parts have none.
  const unmodelled: SpiceNetlist['unmodelled'] = [];
  const elements: SpiceNetlist['elements'] = [];
  // A pin is a net id, or a node of its own ({ nc }: an unconnected pin, or a node inside a model).
  const lines: { name: string; pins: (string | { nc: string })[]; value: string; comment?: string }[] = [];
  const models: string[] = [];
  // Each subckt or .model name in the deck, with the text that defines it and the part it came with: a name
  // defined twice by different text is refused, the same text goes in once.
  const defined = new Map<string, { text: string; who: string }>();
  const define = (names: { name: string; kind: PartModel['kind'] }[], text: string, who: string): QueryError | undefined => {
    const known = names.map((n) => defined.get(`${n.kind === 'subckt' ? 'subckt' : 'model'} ${n.name.toLowerCase()}`));
    const clash = known.find((k) => k && k.text !== text);
    if (clash) {
      const n = names[known.indexOf(clash)]!;
      return queryError(`${clash.who} and ${who} both define ${n.kind === 'subckt' ? 'subckt' : '.model'} ${n.name}, with different text: one deck cannot hold both. Export them apart with refs, or rename one model (set_model).`, 'PARAM_INVALID', []);
    }
    if (known.every((k) => k)) return undefined;
    for (const n of names) defined.set(`${n.kind === 'subckt' ? 'subckt' : 'model'} ${n.name.toLowerCase()}`, { text, who });
    models.push(text);
    return undefined;
  };
  const partNotes: string[] = [];
  const nets = new Set<string>();
  for (const c of comps) {
    const card = cardOf(d, c.part);
    const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const term = (p: string) => c.pins[p] ?? { nc: `nc_${slug(c.refdes)}_${slug(p)}` };
    const num = (param: string, unit: string) => parseAs(c.params[param], paramsOf(card!)[param]?.unit ?? unit);
    const named = (letter: string) => (c.refdes.toUpperCase().startsWith(letter) ? c.refdes : `${letter}${c.refdes}`);
    const board = multi ? { board: boardNameOf(d, boardOf(d, c)) } : {};
    for (const n of Object.values(c.pins)) nets.add(n);
    if (!card) { unmodelled.push({ ref: c.refdes, part: c.part, why: 'its part card is missing' }); continue; }
    if (card.category === 'connector' || card.padOnly) continue;
    const m = card.model;
    if (m) {
      // the card's model: its text once, one X line per instance (or one D, Q or M line), before any generic model
      const read = readModel(m.text);
      if ('error' in read) { unmodelled.push({ ref: c.refdes, part: c.part, why: `its model does not read: ${read.error}` }); continue; }
      const clash = define(read.defines, m.text.trimEnd(), `${c.refdes} (${c.part})`);
      if (clash) return clash;
      const letter = m.kind === 'subckt' ? 'X' : m.kind === 'D' ? 'D' : m.kind === 'NPN' || m.kind === 'PNP' ? 'Q' : 'M';
      const base = named(letter);
      const names = m.instances.map((_, i) => (m.instances.length > 1 ? `${base}_${i + 1}` : base));
      // a port left open (null) gets a node of its own: nc_<ref>_<instance>_<port>
      m.instances.forEach((row, i) => lines.push({ name: names[i]!, pins: row.map((p, j) => (p === null ? { nc: `nc_${slug(c.refdes)}_${i + 1}_${slug(m.ports[j]!)}` } : term(p))), value: m.name }));
      const where = m.from.url ?? m.from.file ?? 'no source given';
      const over = GENERIC[card.category] || card.category === 'led' || card.category === 'diode' ? ', used instead of its params' : '';
      const taken = `${m.from.kind} model ${m.name} (${m.kind === 'subckt' ? 'subckt' : `.model ${m.kind}`}, ${where}, ${m.from.licence ?? 'no licence given'}, set ${m.from.got}), ${m.instances.length} instance${m.instances.length === 1 ? '' : 's'}${over}, not checked against the datasheet`;
      elements.push({ ref: c.refdes, part: c.part, ...board, model: 'card', names, taken });
      continue;
    }
    if (card.category === 'led' || card.category === 'diode') {
      const kind = card.category === 'led' ? 'led' : diodeKind(card, c.params);
      const what = kind === 'led' ? 'LED' : kind === 'schottky' ? 'Schottky diode' : `${kind.replace('_', ' ')} diode`;
      const pol = polarityOf(card);
      const vf = num('vf', 'V');
      const i = num('current', 'A');
      const why =
        card.pins.length !== 2 ? `a diode with ${card.pins.length} pins (a bridge)`
        : !SLOPE[kind] ? `a ${what}: its breakdown is not modelled`
        : !pol || pol === 'unknown' || pol.kind !== 'cathode' ? 'its pins do not say which is the cathode (set_polarity)'
        : !(vf !== null && vf > 0) ? `no vf (forward voltage at current)`
        : !(i !== null && i > 0) ? 'no current (the current vf is stated at)'
        : '';
      if (why) { unmodelled.push({ ref: c.refdes, part: c.part, why }); continue; }
      const k = (pol as { pin: string }).pin;
      const a = card.pins.find((p) => p.number !== k)!.number;
      const model = `dm_${slug(c.refdes)}`;
      const name = named('D');
      const clash = define([{ name: model, kind: 'D' }], `.model ${model} D (IS=${diodeIs(vf!, i!, SLOPE[kind]!).toExponential(4)} N=${SLOPE[kind]})`, `${c.refdes} (${c.part})`);
      if (clash) return clash;
      lines.push({ name, pins: [term(a), term(k)], value: model });
      const taken = `${what} from vf ${formatQuantity(vf!, 'V')} at ${formatQuantity(i!, 'A')}, slope not known (N = ${SLOPE[kind]} taken)`;
      elements.push({ ref: c.refdes, part: c.part, ...board, model: 'params', names: [name], taken });
      partNotes.push(`${c.refdes}: ${taken}.`);
      continue;
    }
    const g = GENERIC[card.category];
    const pairs = card.swapGroups?.find((s) => s.name === 'resistors' && s.members.every((m) => m.length === 2))?.members;
    const two = card.pins.length === 2 ? [card.pins.map((p) => p.number).sort(natCmp) as [string, string]] : undefined;
    const ends = card.category === 'resistor' ? (pairs ?? two) : two;
    if (!g || !ends) {
      unmodelled.push({ ref: c.refdes, part: c.part, why: g ? `a ${g.what} with ${card.pins.length} pins` : `${card.category}: no model on its card (set_model)` });
      continue;
    }
    const text = c.params[g.param];
    const nominal = num(g.param, g.unit);
    const set = values[c.id];
    const v = set ?? nominal;
    if (v === null || !(v > 0)) { unmodelled.push({ ref: c.refdes, part: c.part, why: text ? `${g.param} "${text}" is not a value` : `no ${g.param}` }); continue; }
    const loss = g.loss ? num(g.loss, 'Ω') : null;
    if (g.loss && c.params[g.loss] && !(loss !== null && loss > 0)) { unmodelled.push({ ref: c.refdes, part: c.part, why: `${g.loss} "${c.params[g.loss]}" is not a value above 0` }); continue; }
    const base = named(g.letter);
    const names = ends.map((_, i) => (ends.length > 1 ? `${base}_${i + 1}` : base));
    // the tolerance as a trailing comment, ASCII; an override says the nominal it replaced
    const tol = valueTolerance(c, card.category);
    const spread = tol ? `+/-${Number(halfWidth(tol).toPrecision(4))} % ${tol.from}` : '';
    const comment = set === undefined ? spread : `set, nominal ${nominal === null ? 'none' : spiceValue(nominal)}${spread && ` ${spread}`}`;
    const withComment = comment ? { comment } : {};
    if (loss !== null) {
      // the series loss on a node inside the model: C a x, R x b
      const [a, b] = ends[0]!;
      const x = { nc: `x_${slug(c.refdes)}_1` };
      names.push(`R${c.refdes}_${g.loss}`);
      lines.push({ name: names[0]!, pins: [term(a!), x], value: spiceValue(v), ...withComment }, { name: names[1]!, pins: [x, term(b!)], value: spiceValue(loss) });
    } else ends.forEach(([a, b], i) => lines.push({ name: names[i]!, pins: [term(a!), term(b!)], value: spiceValue(v), ...withComment }));
    if (set !== undefined) partNotes.push(`${c.refdes}: ${g.param} set to ${spiceValue(set)}${nominal === null ? '' : `, not its nominal ${spiceValue(nominal)}`} (${g.unit}).`);
    const taken = loss !== null ? `${g.what} ${formatQuantity(v, g.unit)} with ${g.loss} ${formatQuantity(loss, 'Ω')}` : `ideal ${g.what}${ends.length > 1 ? `s, ${ends.length} ×` : ''} ${formatQuantity(v, g.unit)}${g.loss ? ` (no ${g.loss})` : ''}`;
    elements.push({ ref: c.refdes, part: c.part, ...board, model: 'params', names, taken });
    if (g.loss && loss === null) partNotes.push(`${c.refdes}: ideal, no ${g.loss}.`);
  }

  // Roles: one ground is node 0; a declared rail no selected part drives is a supply; a net reaching outside is a port.
  const live = (m: NetPin) => !m.comp.dnp;
  const netList = [...nets].filter((id) => d.nets[id]).sort(natCmp).map((id) => d.nets[id]!);
  const grounds = netList.filter(isGroundNet);
  const pinCount = (n: Net) => (members.get(n.id) ?? []).filter(live).length;
  const ground = grounds.find((n) => n.name.toUpperCase() === 'GND') ?? [...grounds].sort((a, b) => pinCount(b) - pinCount(a))[0];
  if (grounds.length > 1) notes.push(`Several grounds: ${ground!.name} is node 0, ${grounds.filter((n) => n !== ground).map((n) => n.name).join(', ')} a port.`);
  const label = (m: NetPin) => `${m.comp.refdes}.${m.pin.name}`;
  const node = new Map<string, string>();
  const used = new Set<string>(['0']);
  for (const n of netList) {
    if (n === ground) { node.set(n.id, '0'); continue; }
    const base = spiceNodeName(n.name);
    let name = base;
    for (let k = 2; used.has(name); k++) name = `${base}_${k}`;
    used.add(name);
    node.set(n.id, name);
  }
  const crossing = (n: Net, outside: NetPin[]): SpiceCrossing | undefined => {
    if (!multi) return undefined;
    const own = new Set(comps.filter((c) => Object.values(c.pins).includes(n.id)).map((c) => boardOf(d, c)));
    const boards = [...new Set(outside.map((m) => boardOf(d, m.comp)))].filter((b) => !own.has(b));
    if (!boards.length) return undefined;
    const on = (id: string) => Object.values(d.components[id]?.pins ?? {}).includes(n.id);
    const mates = Object.values(d.mates ?? {}).filter((m) => on(m.a) && on(m.b)).map((m) => `${d.components[m.a]!.refdes}–${d.components[m.b]!.refdes}`).sort(natCmp);
    return { boards: boards.map((b) => boardNameOf(d, b)), mates };
  };
  // The deck stays ASCII: J2-J3 in its comments, J2–J3 in the answer.
  const via = (x?: SpiceCrossing) => (x ? `; on ${x.boards.join(', ')}${x.mates.length ? `, through ${x.mates.join(', ').replace(/–/g, '-')}` : ''}` : '');
  const ports: SpiceNetlist['ports'] = [];
  const sources: SpiceNetlist['sources'] = [];
  const role = new Map<string, string>();
  const free = new Set(opts.free ?? []);
  for (const n of netList) {
    if (n === ground) continue;
    const all = (members.get(n.id) ?? []).filter(live);
    const outside = all.filter((m) => !inSel.has(m.comp.id));
    const x = crossing(n, outside);
    const driven = all.some((m) => inSel.has(m.comp.id) && m.pin.type === 'pwr_out');
    if (!isGroundNet(n) && isPowerNet(n) && n.attrs.voltage !== undefined && !driven && free.has(n.id)) {
      ports.push({ node: node.get(n.id)!, net: n.name, outside: outside.map(label), ...(x ? { crosses: x } : {}), free: true });
      role.set(n.id, `left free, declared ${n.attrs.voltage} V, not held${via(x)}`);
      notes.push(`${n.name}: left free: no ideal source holds it at its declared ${n.attrs.voltage} V, the circuit around it sets it.`);
    } else if (!isGroundNet(n) && isPowerNet(n) && n.attrs.voltage !== undefined && !driven) {
      sources.push({ node: node.get(n.id)!, net: n.name, volts: n.attrs.voltage, from: 'declared', ...(x ? { crosses: x } : {}) });
      role.set(n.id, `supply ${n.attrs.voltage} V, declared${via(x)}`);
    } else if (outside.length || isGroundNet(n) || n.attrs.external || isPowerNet(n) || all.some((m) => inSel.has(m.comp.id) && (cardOf(d, m.comp.part)?.category === 'connector' || cardOf(d, m.comp.part)?.padOnly))) {
      ports.push({ node: node.get(n.id)!, net: n.name, outside: outside.map(label), ...(x ? { crosses: x } : {}) });
      role.set(n.id, `port${outside.length ? `: ${outside.map(label).join(', ')}` : ''}${via(x)}`);
    }
  }

  // The node list in the order the elements first use them, then the nets only a connector touches.
  const order: string[] = [];
  for (const l of lines) for (const p of l.pins) if (typeof p === 'string' && !order.includes(p)) order.push(p);
  for (const n of netList) if (!order.includes(n.id)) order.push(n.id);
  const nodes = order.map((id) => ({ node: node.get(id)!, net: d.nets[id]!.name, netId: id }));
  notes.push(...partNotes);
  if (comps.some((c) => ['capacitor', 'inductor'].includes(cardOf(d, c.part)?.category ?? ''))) notes.push("Not modelled: a ceramic capacitor's loss under DC bias, an inductor's saturation, temperature coefficients.");
  notes.push(`${Object.keys(values).length ? 'Nominal values, except those set above.' : 'Nominal values.'} .options rshunt=1e12 puts 1 TΩ from every node to ground, so a node only a capacitor holds still has a DC path.`);
  if (unmodelled.length) notes.push(`Not written: ${unmodelled.length} part${unmodelled.length > 1 ? 's are' : ' is'} not modelled. Export a smaller set with refs, or give the parts a model.`);
  const answer: SpiceNetlist = { nodes, ports, sources, elements, unmodelled, notes };
  if (unmodelled.length) return answer;

  const on = sel.board === undefined ? '' : ` on board "${findBoard(d, sel.board)!.name}"`;
  const what = sel.block ? `block "${findBlock(d, sel.block)!.title}"${on}` : 'parts';
  const text = [
    `* 4k7: ${d.name}, ${what} (${comps.map((c) => c.refdes).join(' ')})`,
    ...nodes.map((n) => `* node ${n.node} = net ${n.net}${role.has(n.netId) ? ` (${role.get(n.netId)})` : ''}`),
    ...models,
    ...lines.map((l) => `${l.name} ${l.pins.map((p) => (typeof p === 'string' ? node.get(p)! : p.nc)).join(' ')} ${l.value}${l.comment ? ` ; ${l.comment}` : ''}`),
    ...sources.map((s) => `V_${s.node} ${s.node} 0 DC ${spiceValue(s.volts)}`),
    '.options rshunt=1e12',
    '.end',
  ];
  return { text: `${text.join('\n')}\n`, ...answer };
}

/** What a model's text defines (readModel): the subckt or .model a part uses, and every name it could use. */
export interface ModelRead {
  /** Top-level subckts with their ports, then top-level .model lines of the kinds a part can be (D, Q, M). */
  defines: { name: string; kind: PartModel['kind']; ports: string[] }[];
}

/** A model may be no longer than this (bytes of UTF-8). */
export const MODEL_MAX_BYTES = 256 * 1024;
const TERMINALS: Record<string, { kind: PartModel['kind']; ports: string[] }> = {
  D: { kind: 'D', ports: ['A', 'K'] },
  NPN: { kind: 'NPN', ports: ['C', 'B', 'E'] },
  PNP: { kind: 'PNP', ports: ['C', 'B', 'E'] },
  NMOS: { kind: 'NMOS', ports: ['D', 'G', 'S', 'B'] },
  PMOS: { kind: 'PMOS', ports: ['D', 'G', 'S', 'B'] },
};
const ANALYSES = new Set(['op', 'tran', 'ac', 'dc', 'noise', 'tf', 'pz', 'sens', 'disto', 'four', 'meas', 'measure', 'pss', 'sp', 'step', 'print', 'plot', 'probe', 'save']);

/**
 * Reads a SPICE model as set_model takes it, line by line (with + continuations and comments), and
 * refuses what must not run in a deck: scripts, files, analyses and deck settings, encrypted text.
 * Each refusal names its line. See docs/design/simulation-netlist.md ("The model slot on the card").
 */
export function readModel(text: string): ModelRead | { error: string } {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MODEL_MAX_BYTES) return { error: `The model is ${Math.ceil(bytes / 1024)} kB: at most ${MODEL_MAX_BYTES / 1024} kB is taken.` };
  // logical lines: a + line continues the one before; * starts a comment line, ; and $ one at the end of a line
  const lines: { at: number; words: string[] }[] = [];
  const raw = text.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    if (/\$CDNENCSTART/i.test(raw[i]!)) return { error: `Line ${i + 1}: the model is encrypted ($CDNENCSTART); only PSpice can read it. Ask the vendor for an unencrypted model.` };
    const body = raw[i]!.replace(/(;|\s\$).*$/, '').trim();
    if (!body || body.startsWith('*')) continue;
    if (body.startsWith('+')) {
      const last = lines.at(-1);
      if (!last) return { error: `Line ${i + 1}: a + continuation with no line before it.` };
      last.words.push(...body.slice(1).trim().split(/\s+/).filter(Boolean));
    } else lines.push({ at: i + 1, words: body.split(/\s+/) });
  }
  const defines: ModelRead['defines'] = [];
  const models: ModelRead['defines'] = [];
  const open: number[] = [];
  for (const { at, words } of lines) {
    const w = words[0]!.toLowerCase();
    const refuse = (why: string) => ({ error: `Line ${at}: ${words[0]} ${why}` });
    if (!w.startsWith('.')) {
      if (!open.length) return refuse('is an element outside a .subckt: a part\'s model is one .subckt … .ends or one .model line.');
      continue;
    }
    if (w === '.subckt') {
      if (words.length < 2) return refuse('has no name.');
      if (!open.length) {
        const ports = words.slice(2);
        const end = ports.findIndex((p) => p.includes('=') || /^params:/i.test(p));
        defines.push({ name: words[1]!, kind: 'subckt', ports: end < 0 ? ports : ports.slice(0, end) });
      }
      open.push(at);
    } else if (w === '.ends') {
      if (!open.pop()) return refuse('has no .subckt it ends.');
    } else if (w === '.model') {
      const type = TERMINALS[(words[2] ?? '').replace(/\(.*$/, '').toUpperCase()];
      if (!open.length && words[1] && type) models.push({ name: words[1], ...type, ports: [...type.ports] });
    } else if (w === '.param' || w === '.func') {
      if (!open.length) return refuse('is outside a .subckt: it would change the whole deck.');
    } else if (w === '.control' || w === '.endc') return refuse('is a script: ngspice scripts can run commands, so a model may not carry one.');
    else if (w === '.include' || w === '.inc' || w === '.lib') return refuse('reads a file: a model is taken as text only, with everything it needs in it.');
    else if (ANALYSES.has(w.slice(1))) return refuse('is an analysis: it belongs to the deck, not to a part.');
    else if (/^\.opt(ion|ions)?$/.test(w) || w === '.temp' || w === '.end') return refuse('is a setting of the deck, not of a part.');
    else return refuse('is not taken in a part\'s model (only .subckt/.ends, .model, .param and .func inside a subckt, elements, comments).');
  }
  if (open.length) return { error: `Line ${open.at(-1)}: .subckt without its .ends.` };
  if (!defines.length && !models.length) return { error: 'The text defines no .subckt and no .model of a diode, transistor or MOSFET.' };
  return { defines: [...defines, ...models] };
}

// the first 32 bits of the fractional parts of the cube roots of the first 64 primes
const PRIMES: number[] = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);
const K = PRIMES.map((p) => ((Math.cbrt(p) % 1) * 2 ** 32) >>> 0);

/** SHA-256 of a text's UTF-8 bytes, as hex: synchronous, for the kernel (set_model's hash). */
export function sha256(text: string): string {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const data = new TextEncoder().encode(text);
  const len = ((data.length + 9 + 63) >> 6) << 6;
  const m = new Uint8Array(len);
  m.set(data);
  m[data.length] = 0x80;
  const view = new DataView(m.buffer);
  view.setUint32(len - 4, (data.length * 8) >>> 0);
  view.setUint32(len - 8, Math.floor(data.length / 2 ** 29));
  const w = new Uint32Array(64);
  const rotr = (x: number, r: number) => (x >>> r) | (x << (32 - r));
  for (let o = 0; o < len; o += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(o + t * 4);
    for (let t = 16; t < 64; t++) {
      const a = w[t - 15]!, b = w[t - 2]!;
      w[t] = w[t - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[t - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = [...H];
    for (let t = 0; t < 64; t++) {
      const t1 = (h! + (rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25)) + ((e! & f!) ^ (~e! & g!)) + K[t]! + w[t]!) >>> 0;
      const t2 = ((rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22)) + ((a! & b!) ^ (a! & c!) ^ (b! & c!))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d! + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    [a, b, c, d, e, f, g, h].forEach((x, i) => (H[i] = H[i]! + x!));
  }
  return [...H].map((x) => x.toString(16).padStart(8, '0')).join('');
}
