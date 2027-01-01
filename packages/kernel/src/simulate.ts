/**
 * A simulation bench's deck: P2's netlist of the selection with the bench's sources, loads, analysis and .save
 * lines, and what the answer needs to read the vectors back (nodes, probes, the period, what was taken, warnings).
 * Pure; it runs nothing. The rules (one driver per net, a held rail is not measured, the step, ten periods, the
 * point limit) are those of docs/design/simulator.md §3.
 */
import { Bench, formatQuantity, type BenchInput, type BenchMeasure, type BenchSource, type Design, type QueryError } from '@4k7/schema';
import { closest, findNet, isGroundNet, natCmp, queryError } from './doc.ts';
import { spiceNetlist, spiceValue, type SpiceCrossing, type SpiceNetlist } from './spice.ts';

/** A transient may take at most this many points (stop / step). */
export const SIM_MAX_POINTS = 2e6;
/** A periodic source needs this many periods in a transient before anything is measured on it. */
export const SIM_MIN_PERIODS = 10;
/** The rise and fall of a pulse when the bench gives none. */
const RISE = 10e-9;

export interface BenchProbe {
  /** As the bench names it: "+5V", "I(L1)". */
  probe: string;
  /** ngspice's vector: v(p5v), i(l1), @r4[i], i(vb_sw). */
  vector: string;
  net?: string;
  unit: 'V' | 'A';
}

export interface BenchDeck {
  deck: string;
  nodes: SpiceNetlist['nodes'];
  /** P2's ports, with the outputs among them (free). */
  ports: SpiceNetlist['ports'];
  probes: BenchProbe[];
  measures: BenchMeasure[];
  /** The fastest periodic source's period (s), for measure windows. */
  period?: number;
  /** What the deck assumes, in the design's words. */
  taken: string[];
  warnings: string[];
  /** P2's notes on the netlist. */
  notes: string[];
}

const ascii = (v: number, unit: string) => {
  const s = spiceValue(v).replace('meg', 'M');
  const at = s.search(/[a-zA-Z]/);
  return at < 0 ? `${s} ${unit}` : `${s.slice(0, at)} ${s.slice(at)}${unit}`;
};
const q = formatQuantity;
/** Where a net crosses to, in the answer's words: "on Main, through J2–J3". */
const across = (x?: SpiceCrossing) => (x ? `on ${x.boards.join(', ')}${x.mates.length ? `, through ${x.mates.join(', ')}` : ''}` : '');
const periodOf = (s: BenchSource) => ((s.kind === 'pulse' || s.kind === 'sine') && s.freq ? 1 / s.freq : undefined);

/** A bench's deck, or why it cannot be written (QueryError; unmodelled parts as SIM_UNMODELLED with their list). */
export function benchDeck(d: Design, input: BenchInput, opts: { values?: Record<string, number> } = {}): BenchDeck | (QueryError & { unmodelled?: SpiceNetlist['unmodelled'] }) {
  const parsed = Bench.safeParse(input);
  if (!parsed.success) return queryError(`The bench does not read: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'bench'}: ${i.message}`).join('; ')}.`, 'INVALID_OP', []);
  const b = parsed.data;
  const sel = { ...(b.block !== undefined ? { block: b.block } : {}), ...(b.refs ? { refs: b.refs } : {}), ...(b.board !== undefined ? { board: b.board } : {}) };
  const plain = spiceNetlist(d, sel, opts);
  if ('error' in plain) return plain;
  if (plain.unmodelled.length) {
    const list = plain.unmodelled.map((u) => `${u.ref} (${u.part}: ${u.why})`).join(', ');
    return queryError(`Not simulated: ${list} ${plain.unmodelled.length > 1 ? 'have' : 'has'} no model. Select fewer parts with refs and drive the net they make with a bench source, or give the parts a model (set_model).`, 'SIM_UNMODELLED', [], { unmodelled: plain.unmodelled });
  }

  // Nets of the deck by name; ground is node 0.
  const inDeck = (name: string, what: string) => {
    const n = findNet(d, name);
    const hit = n && plain.nodes.find((x) => x.netId === n.id);
    return hit ?? queryError(`${what}: no net "${name}" in this deck.`, 'NET_UNKNOWN', closest(name, plain.nodes.map((x) => x.net)));
  };
  const held = new Map(plain.sources.map((s) => [s.net, s]));
  const portOf = new Map(plain.ports.map((p) => [p.net, p]));
  const free: string[] = [];
  const taken: string[] = [];
  for (const name of b.outputs ?? []) {
    const n = inDeck(name, 'outputs');
    if ('error' in n) return n;
    if (!held.has(n.net)) return queryError(`outputs: ${n.net} is not held by an ideal source in this deck (only a supply with a declared voltage that no selected part drives is); leave it out.`, 'INVALID_OP', plain.sources.map((s) => s.net));
    free.push(n.netId);
    taken.push(`${n.net} left free (outputs): no ideal ${held.get(n.net)!.volts} V source holds it`);
  }

  // Sources: one per net, on a port or a supply (which it replaces), never on an internal net or ground.
  const lines: string[] = [];
  const driven = new Map<string, string>();
  const names = new Set(plain.elements.flatMap((e) => e.names.map((x) => x.toLowerCase())));
  const claim = (name: string) => {
    if (names.has(name.toLowerCase())) return queryError(`The bench's element ${name} would have the name of an element already in the deck; rename the part.`, 'INVALID_OP', []);
    names.add(name.toLowerCase());
    return undefined;
  };
  const other = (to: string | undefined, what: string) => (to === undefined ? { node: '0', net: 'ground' } : inDeck(to, what));
  let fastest: { period: number; net: string } | undefined;
  for (const s of b.sources) {
    const n = inDeck(s.net, 'sources');
    if ('error' in n) return n;
    const net = d.nets[n.netId]!;
    if (n.node === '0' || isGroundNet(net)) return queryError(`sources: ${n.net} is ground; a source drives a net against ground (to), not ground itself.`, 'INVALID_OP', plain.ports.map((p) => p.net));
    if (driven.has(n.net)) return queryError(`sources: ${n.net} has two sources; a net gets one driver.`, 'INVALID_OP', []);
    const port = portOf.get(n.net);
    const supply = held.get(n.net);
    if (!port && !supply) return queryError(`sources: ${n.net} is internal to the selection (no pin outside it, not a supply): a source there would short what the circuit does. Drive a port: ${plain.ports.map((p) => p.net).join(', ') || 'none'}.`, 'INVALID_OP', plain.ports.map((p) => p.net));
    if (free.includes(n.netId)) return queryError(`sources: ${n.net} is in outputs, so the selection makes it; it cannot also be driven.`, 'INVALID_OP', []);
    const t = other(s.to, 'sources to');
    if ('error' in t) return t;
    if (t.node === n.node) return queryError(`sources: ${n.net} is driven against itself.`, 'INVALID_OP', []);
    const vb = `VB_${n.node}`;
    const clash = claim(vb) ?? (s.r !== undefined ? claim(`RB_${n.node}`) : undefined);
    if (clash) return clash;
    const p = periodOf(s);
    if (p && (!fastest || p < fastest.period)) fastest = { period: p, net: n.net };
    const rise = s.kind === 'pulse' ? (s.rise ?? Math.min(RISE, p ? p / 100 : RISE)) : 0;
    const [value, what, whatAscii] =
      s.kind === 'dc' ? [`DC ${spiceValue(s.v)}`, `ideal ${q(s.v, 'V')} DC`, `${ascii(s.v, 'V')} DC`]
      : s.kind === 'sine' ? [`SIN(${spiceValue(s.offset)} ${spiceValue(s.amplitude)} ${spiceValue(s.freq)})`, `ideal sine ${q(s.offset, 'V')} ± ${q(s.amplitude, 'V')} at ${q(s.freq, 'Hz')}`, `sine ${ascii(s.offset, 'V')} +/- ${ascii(s.amplitude, 'V')} ${ascii(s.freq, 'Hz')}`]
      : s.kind === 'ac' ? [`DC ${spiceValue(s.dc ?? 0)} AC ${spiceValue(s.magnitude)}`, `ideal AC ${q(s.magnitude, 'V')}${s.dc ? ` on ${q(s.dc, 'V')} DC` : ''}`, `AC ${ascii(s.magnitude, 'V')}${s.dc ? ` on ${ascii(s.dc, 'V')} DC` : ''}`]
      : p
        ? [`PULSE(${[s.low, s.high, s.delay ?? 0, rise, rise, (s.duty ?? 0.5) * p - rise, p].map(spiceValue).join(' ')})`, `ideal ${q(s.low, 'V')}–${q(s.high, 'V')} ${q(s.freq!, 'Hz')} duty ${s.duty ?? 0.5}, rise and fall ${q(rise, 's')}`, `${spiceValue(s.low)}-${ascii(s.high, 'V')} ${ascii(s.freq!, 'Hz')} duty ${s.duty ?? 0.5}`]
        : [`PULSE(${[s.low, s.high, s.delay ?? 0, rise, rise, 1e6, 2e6].map(spiceValue).join(' ')})`, `ideal step ${q(s.low, 'V')}–${q(s.high, 'V')} at ${q(s.delay ?? 0, 's')}, rise ${q(rise, 's')}`, `step ${spiceValue(s.low)}-${ascii(s.high, 'V')} at ${ascii(s.delay ?? 0, 's')}`];
    const via = s.r !== undefined ? `x_b_${n.node}` : n.node;
    const against = t.node === '0' ? '' : ` against ${t.net}`;
    lines.push(`* bench: ${n.net} driven ${whatAscii}${s.r !== undefined ? ` through ${ascii(s.r, 'Ohm')}` : ''}${against}`, `${vb} ${via} ${t.node} ${value}`);
    if (s.r !== undefined) lines.push(`RB_${n.node} ${via} ${n.node} ${spiceValue(s.r)}`);
    const inDesign = [port?.outside.join(', '), across(port?.crosses ?? supply?.crosses)].filter(Boolean).join(' ');
    const design = inDesign ? ` (in the design: ${inDesign})` : '';
    taken.push(`${n.net} driven by the bench, ${what}${s.r !== undefined ? ` through ${q(s.r, 'Ω')}` : ''}${against}${supply ? `, in place of its declared ${supply.volts} V` : ''}${design}`);
    driven.set(n.net, vb);
    if (supply) free.push(n.netId);
  }

  // Loads: anywhere in the deck but on ground.
  for (const l of b.loads) {
    const n = inDeck(l.net, 'loads');
    if ('error' in n) return n;
    if (n.node === '0') return queryError(`loads: ${n.net} is ground; load a net against ground (to).`, 'INVALID_OP', []);
    const t = other(l.to, 'loads to');
    if ('error' in t) return t;
    if (t.node === n.node) return queryError(`loads: ${n.net} is loaded against itself.`, 'INVALID_OP', []);
    const parts: [string, string, string, string][] = [];
    if (l.r !== undefined) parts.push(['RL', spiceValue(l.r), `${ascii(l.r, 'Ohm')}`, q(l.r, 'Ω')]);
    if (l.c !== undefined) parts.push(['CL', spiceValue(l.c), `${ascii(l.c, 'F')}`, q(l.c, 'F')]);
    if (l.i !== undefined) parts.push(['IL', `DC ${spiceValue(l.i)}`, `${ascii(l.i, 'A')} drawn`, `${q(l.i, 'A')} drawn`]);
    for (const [letter, value, a, u] of parts) {
      const clash = claim(`${letter}_${n.node}`);
      if (clash) return queryError(`loads: ${n.net} has two loads of one kind (${letter}_${n.node}); give it one.`, 'INVALID_OP', []);
      lines.push(`* bench: ${n.net} loaded ${a}${t.node === '0' ? '' : ` to ${t.net}`}`, `${letter}_${n.node} ${n.node} ${t.node} ${value}`);
      taken.push(`${n.net} loaded with ${u}${t.node === '0' ? '' : ` to ${t.net}`}`);
    }
  }

  const nl = free.length ? spiceNetlist(d, sel, { ...opts, free }) : plain;
  if ('error' in nl) return nl;
  const stillHeld = new Map(nl.sources.map((s) => [s.net, s]));

  // Probes: a net, I(<an R, C or L>) or I(<a bench-driven net>).
  const probe = (name: string, what: string): BenchProbe | QueryError => {
    const cur = /^i\((.+)\)$/i.exec(name.trim());
    if (!cur) {
      const n = inDeck(name, what);
      if ('error' in n) return n;
      return { probe: n.net, vector: n.node === '0' ? 'v(0)' : `v(${n.node})`, net: n.net, unit: 'V' };
    }
    const x = cur[1]!.trim();
    const el = nl.elements.find((e) => e.ref.toUpperCase() === x.toUpperCase());
    if (el) {
      const own = el.names.filter((m) => !/_(esr|dcr)$/.test(m));
      const letter = own[0]![0]!.toUpperCase();
      if (el.model !== 'params' || own.length !== 1 || !'RCL'.includes(letter)) return queryError(`${what}: I(${el.ref}) is not a current the bench can read; only that of a resistor, capacitor or inductor, or of a bench source (I(<net>)).`, 'INVALID_OP', []);
      return { probe: `I(${el.ref})`, vector: letter === 'L' ? `i(${own[0]!.toLowerCase()})` : `@${own[0]!.toLowerCase()}[i]`, unit: 'A' };
    }
    const src = [...driven].find(([n]) => n.toUpperCase() === x.toUpperCase());
    if (src) return { probe: `I(${src[0]})`, vector: `i(${src[1].toLowerCase()})`, net: src[0], unit: 'A' };
    return queryError(`${what}: I(${x}) names no part in the deck and no bench-driven net.`, 'REF_UNKNOWN', closest(x, [...nl.elements.map((e) => e.ref), ...driven.keys()]));
  };
  const measures = [...b.measures];
  const kinds: Record<string, string[]> = { op: ['value'], tran: ['pp', 'avg', 'rms', 'min', 'max', 'at', 'when'], ac: ['at', 'when', 'f_3db', 'gain'] };
  const seen = new Set<string>();
  const probes: BenchProbe[] = [];
  const add = (p: BenchProbe) => { if (!probes.some((x) => x.vector === p.vector)) probes.push(p); };
  const warnings: string[] = [];
  const warnHeld = (p: BenchProbe) => {
    const s = p.unit === 'V' && p.net ? stillHeld.get(p.net) : undefined;
    const w = s && `${s.net} is held at ${s.volts} V by an ideal source, so it cannot move in this bench (its ripple is 0 by construction); list it in outputs if the selection makes it.`;
    if (w && !warnings.includes(w)) warnings.push(w);
  };
  for (const m of measures) {
    if (seen.has(m.name)) return queryError(`measures: the name ${m.name} is given twice.`, 'INVALID_OP', []);
    seen.add(m.name);
    if (!kinds[b.analysis.kind]!.includes(m.kind)) return queryError(`measures: ${m.name} is a ${m.kind}, which a ${b.analysis.kind} analysis does not give (it gives ${kinds[b.analysis.kind]!.join(', ')}).`, 'INVALID_OP', kinds[b.analysis.kind]!);
    const need = m.kind === 'at' ? (b.analysis.kind === 'ac' ? 'freq' : 'time') : m.kind === 'when' ? 'value' : m.kind === 'gain' ? 'freq' : undefined;
    if (need && m[need as keyof BenchMeasure] === undefined) return queryError(`measures: ${m.name} (${m.kind}) needs ${need}.`, 'INVALID_OP', []);
    const p = probe(m.of, `measures ${m.name}`);
    if ('error' in p) return p;
    warnHeld(p);
    add(p);
  }
  for (const name of b.probes ?? []) {
    const p = probe(name, 'probes');
    if ('error' in p) return p;
    warnHeld(p);
    add(p);
  }
  for (const net of driven.keys()) add({ probe: net, vector: `v(${nl.nodes.find((n) => n.net === net)!.node})`, net, unit: 'V' });

  // The analysis, with its limits.
  const a = b.analysis;
  let analysis: string;
  if (a.kind === 'op') analysis = '.op';
  else if (a.kind === 'ac') {
    if (!(a.to > a.from)) return queryError(`analysis: ac from ${q(a.from, 'Hz')} must be below to ${q(a.to, 'Hz')}.`, 'INVALID_OP', []);
    if (!b.sources.some((s) => s.kind === 'ac')) return queryError('analysis: an ac analysis needs a source of kind ac (its stimulus); without one every node answers 0.', 'INVALID_OP', []);
    analysis = `.ac dec ${a.per_decade} ${spiceValue(a.from)} ${spiceValue(a.to)}`;
  } else {
    if (a.start !== undefined && !(a.start < a.stop)) return queryError(`analysis: tran start ${q(a.start, 's')} must be before stop ${q(a.stop, 's')}.`, 'INVALID_OP', []);
    for (const s of b.sources) {
      const p = periodOf(s);
      if (p && a.stop < SIM_MIN_PERIODS * p * (1 - 1e-9)) return queryError(`analysis: tran to ${q(a.stop, 's')} is ${Number((a.stop / p).toPrecision(3))} periods of ${s.net} (${q(1 / p, 'Hz')}); a periodic source needs ${SIM_MIN_PERIODS}: stop ≥ ${q(SIM_MIN_PERIODS * p, 's')}.`, 'INVALID_OP', []);
    }
    const auto = Math.min(a.stop / 2000, fastest ? fastest.period / 50 : Infinity);
    const step = a.step ?? Number(auto.toPrecision(3));
    if (!(step < a.stop)) return queryError(`analysis: tran step ${q(step, 's')} must be below stop ${q(a.stop, 's')}.`, 'INVALID_OP', []);
    const points = a.stop / step;
    if (points > SIM_MAX_POINTS) return queryError(`analysis: tran to ${q(a.stop, 's')} at a step of ${q(step, 's')} is ${Math.round(points).toLocaleString('en')} points; at most ${SIM_MAX_POINTS.toLocaleString('en')}: step ≥ ${q(a.stop / SIM_MAX_POINTS, 's')}, or a shorter stop.`, 'INVALID_OP', []);
    if (a.step === undefined) taken.push(`tran step ${q(step, 's')} (the default: ${fastest ? `the smaller of stop/2000 and 1/50 of ${fastest.net}'s period` : 'stop/2000'}), from the operating point`);
    analysis = `.tran ${spiceValue(step)} ${spiceValue(a.stop)}${a.start ? ` ${spiceValue(a.start)}` : ''}`;
  }

  // P2's text with the bench's lines before .options.
  const text = nl.text!.trimEnd().split('\n');
  const at = text.indexOf('.options rshunt=1e12');
  text.splice(at, 0, ...lines, ...(probes.length ? [`.save ${probes.map((p) => p.vector).join(' ')}`] : []), analysis);
  for (const s of nl.sources) taken.push(`${s.net} held at ${s.volts} V by an ideal source (declared${s.crosses ? `, made ${across(s.crosses)}` : ''})`);
  for (const e of nl.elements) taken.push(`${e.ref}: ${e.taken}`);
  const outside = [...new Set(nl.ports.flatMap((p) => p.outside.map((o) => o.split('.')[0]!)))].sort(natCmp);
  if (outside.length) taken.push(`not simulated (not selected): ${outside.join(', ')}`);
  return { deck: `${text.join('\n')}\n`, nodes: nl.nodes, ports: nl.ports, probes, measures, ...(fastest ? { period: fastest.period } : {}), taken, warnings, notes: nl.notes };
}
