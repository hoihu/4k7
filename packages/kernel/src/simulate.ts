/**
 * A simulation bench's deck: P2's netlist of the selection with the bench's sources, loads, analysis and .save
 * lines, and what the answer needs to read the vectors back (nodes, probes, the period, what was taken, warnings).
 * Pure; it runs nothing. The rules (one driver per net, a held rail is not measured, the step, ten periods, the
 * point limit) are those of docs/design/simulator.md §3.
 */
import { Bench, formatQuantity, type BenchAnalysis, type BenchInput, type BenchMeasure, type BenchSource, type Design, type QueryError } from '@4k7/schema';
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
  analysis: BenchAnalysis;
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
  return { deck: `${text.join('\n')}\n`, nodes: nl.nodes, ports: nl.ports, probes, measures, analysis: a, ...(fastest ? { period: fastest.period } : {}), taken, warnings, notes: nl.notes };
}

// Reading what ngspice returns: the raw file, the measures, the settling rule, the trace and the errors
// (docs/design/simulator.md §3, "Measures", "The engine boundary", "What comes back").

/** One vector of a run: the scale (time, frequency) or a probe; `im` only in an ac plot. */
export interface SimVector {
  name: string;
  unit: 'time' | 'frequency' | 'voltage' | 'current' | 'notype';
  re: Float64Array;
  im?: Float64Array;
}
/** One analysis of a raw file. */
export interface RawPlot {
  title: string;
  plotname: string;
  complex: boolean;
  vectors: SimVector[];
}

const UNITS = new Set(['time', 'frequency', 'voltage', 'current']);
/** Reads ngspice's ASCII raw file (SPICE_ASCIIRAWFILE=1 ngspice -b -r out.raw), one plot per analysis; SIM_ENGINE when it does not read. */
export function readRaw(text: string): RawPlot[] | QueryError {
  const lines = text.split(/\r?\n/);
  let i = 0;
  const bad = (why: string) => queryError(`The raw file does not read: line ${Math.min(i + 1, lines.length)}: ${why}.`, 'SIM_ENGINE', []);
  const plots: RawPlot[] = [];
  for (;;) {
    while (i < lines.length && !lines[i]!.trim()) i++;
    if (i >= lines.length) break;
    const head = new Map<string, string>();
    for (; i < lines.length; i++) {
      const m = /^([A-Za-z. ]+):\s*(.*)$/.exec(lines[i]!);
      if (!m) return bad(`expected a header line, found "${lines[i]!.slice(0, 40)}"`);
      if (m[1] === 'Variables') break;
      if (m[1] === 'Binary' || m[1] === 'Values') return bad(`${m[1]} before Variables`);
      head.set(m[1]!, m[2]!.trim());
    }
    const nv = Number(head.get('No. Variables'));
    const np = Number(head.get('No. Points'));
    const flags = head.get('Flags') ?? '';
    if (!head.has('Plotname') || !(nv >= 1) || !(np >= 0) || !Number.isInteger(nv) || !Number.isInteger(np)) return bad('the header lacks Plotname, No. Variables or No. Points');
    const complex = /\bcomplex\b/.test(flags);
    if (!complex && !/\breal\b/.test(flags)) return bad(`Flags "${flags}" is neither real nor complex`);
    i++;
    const vectors: SimVector[] = [];
    for (let v = 0; v < nv; v++, i++) {
      const m = /^\s*(\d+)\s+(\S+)\s+(\S+)/.exec(lines[i] ?? '');
      if (!m || Number(m[1]) !== v) return bad(`expected variable ${v} of ${nv}`);
      vectors.push({ name: m[2]!.toLowerCase(), unit: (UNITS.has(m[3]!) ? m[3] : 'notype') as SimVector['unit'], re: new Float64Array(np), ...(complex ? { im: new Float64Array(np) } : {}) });
    }
    if (/^Binary:/.test(lines[i] ?? '')) return bad('a binary raw file (set SPICE_ASCIIRAWFILE=1)');
    if (!/^Values:\s*$/.test(lines[i] ?? '')) return bad(i >= lines.length ? 'the file ends before Values' : 'expected Values:');
    i++;
    for (let p = 0; p < np; p++) {
      for (let v = 0; v < nv; v++, i++) {
        while (i < lines.length && !lines[i]!.trim()) i++; // a .control write puts a blank line after each point
        if (i >= lines.length) return bad(`the file ends after ${p} of ${np} points`);
        const m = v === 0 ? /^\s*(\d+)\s+(\S+)\s*$/.exec(lines[i]!) : /^\s+(\S+)\s*$/.exec(lines[i]!);
        if (!m || (v === 0 && Number(m[1]) !== p)) return bad(`expected ${v === 0 ? `point ${p}` : `value ${v} of point ${p}`}`);
        const cell = m[v === 0 ? 2 : 1]!.split(',');
        const re = Number(cell[0]);
        const im = complex ? Number(cell[1]) : 0;
        if (cell.length !== (complex ? 2 : 1) || !Number.isFinite(re) || !Number.isFinite(im)) return bad(`"${m[v === 0 ? 2 : 1]}" is not a ${complex ? 'complex' : 'real'} number`);
        vectors[v]!.re[p] = re;
        if (complex) vectors[v]!.im![p] = im;
      }
    }
    plots.push({ title: head.get('Title') ?? '', plotname: head.get('Plotname')!, complex, vectors });
  }
  if (!plots.length) return bad('no plot');
  return plots;
}

/** A vector's name as ngspice writes it in a raw file and in .save: i(@r4[i]) is @r4[i], vb_sw#branch is i(vb_sw). */
const vectorKey = (name: string) => {
  const n = name.toLowerCase().replace(/\s/g, '');
  const at = /^i\((@.+)\)$/.exec(n);
  const br = /^(.+)#branch$/.exec(n);
  return at ? at[1]! : br ? `i(${br[1]})` : n;
};

export interface SimMeasure {
  name: string;
  of: string;
  kind: BenchMeasure['kind'];
  /** null when the measure finds nothing (why says what). */
  value: number | null;
  unit: string;
  /** The window of a tran measure (s), or the swept range of an ac one (Hz). */
  over?: [number, number];
  /** ac at: the phase in degrees. */
  phase?: number;
  /** Windowed measures with a periodic source: whether the run had settled. */
  settled?: boolean;
  note?: string;
  why?: string;
}

/** The 1 % of the settling rule. */
const SETTLE = 0.01;
const DB3 = 20 * Math.log10(Math.SQRT2);

/** Index of the last x ≤ t (xs ascending), -1 before the first. */
function below(xs: ArrayLike<number>, t: number): number {
  let lo = -1;
  let hi = xs.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}
function interp(xs: ArrayLike<number>, ys: ArrayLike<number>, t: number): number {
  const k = Math.max(0, Math.min(below(xs, t), xs.length - 2));
  if (xs.length < 2) return ys[0]!;
  const f = (t - xs[k]!) / (xs[k + 1]! - xs[k]!);
  return ys[k]! + f * (ys[k + 1]! - ys[k]!);
}
/** The samples in [a, b], with values interpolated at a and b. */
function windowOf(xs: ArrayLike<number>, ys: ArrayLike<number>, a: number, b: number) {
  const x = [a];
  const y = [interp(xs, ys, a)];
  for (let k = below(xs, a) + 1; k < xs.length && xs[k]! < b; k++) if (xs[k]! > a) x.push(xs[k]!), y.push(ys[k]!);
  x.push(b);
  y.push(interp(xs, ys, b));
  return { x, y };
}
/** pp, min, max, avg, rms over [a, b], the integrals by the trapezoid rule as ngspice's .meas does. */
function stats(xs: ArrayLike<number>, ys: ArrayLike<number>, a: number, b: number) {
  const { x, y } = windowOf(xs, ys, a, b);
  let min = Infinity, max = -Infinity, s = 0, s2 = 0;
  for (let k = 0; k < x.length; k++) {
    min = Math.min(min, y[k]!);
    max = Math.max(max, y[k]!);
    if (k) {
      const h = x[k]! - x[k - 1]!;
      s += (h * (y[k]! + y[k - 1]!)) / 2;
      s2 += (h * (y[k]! ** 2 + y[k - 1]! ** 2)) / 2;
    }
  }
  return { pp: max - min, min, max, avg: s / (b - a), rms: Math.sqrt(s2 / (b - a)) };
}
/** The n-th crossing of `level` at x ≥ from, interpolated; the crossings found when there are fewer. */
function crossing(xs: ArrayLike<number>, ys: ArrayLike<number>, level: number, edge: 'rise' | 'fall' | 'cross', n: number, from: number): number | { found: number } {
  let found = 0;
  for (let k = Math.max(0, below(xs, from)); k + 1 < xs.length; k++) {
    const y0 = ys[k]! - level;
    const y1 = ys[k + 1]! - level;
    const rise = y0 < 0 && y1 >= 0;
    const fall = y0 > 0 && y1 <= 0;
    if (!(edge === 'rise' ? rise : edge === 'fall' ? fall : rise || fall)) continue;
    const t = xs[k]! + ((xs[k + 1]! - xs[k]!) * -y0) / (y1 - y0);
    if (t < from || ++found < n) continue;
    return t;
  }
  return { found };
}

/**
 * The bench's measures from a run's vectors (§3 "Measures"), with the settling rule on windowed ones when a
 * periodic source drives a tran: the window against the period before it, and the one-period mean across the last
 * 10 % of the run (it catches a filter's slow ring, which the first test does not see).
 */
export function simMeasures(built: Pick<BenchDeck, 'probes' | 'measures' | 'analysis' | 'period'>, vectors: SimVector[]): SimMeasure[] {
  const a = built.analysis;
  const byKey = new Map(vectors.map((v) => [vectorKey(v.name), v]));
  const scale = vectors.find((v) => v.unit === (a.kind === 'ac' ? 'frequency' : 'time'))?.re;
  const T = built.period;
  return built.measures.map((m): SimMeasure => {
    const p = built.probes.find((x) => x.probe.toUpperCase() === m.of.toUpperCase() || x.net?.toUpperCase() === m.of.toUpperCase());
    const base = { name: m.name, of: p?.probe ?? m.of, kind: m.kind };
    const none = (why: string, unit = p?.unit ?? ''): SimMeasure => ({ ...base, value: null, unit, why });
    const vec = p && byKey.get(vectorKey(p.vector));
    if (!p || !vec) return none(`ngspice returned no vector ${p?.vector ?? m.of}`);
    const u = p.unit;
    if (a.kind === 'op') return { ...base, value: vec.re[0]!, unit: u };
    if (!scale || scale.length < 2) return none(`the run has no ${a.kind === 'ac' ? 'frequency' : 'time'} scale to measure on`);
    const x0 = scale[0]!;
    const x1 = scale[scale.length - 1]!;
    const ys = a.kind === 'ac' ? Float64Array.from(vec.re, (re, k) => 20 * Math.log10(Math.hypot(re, vec.im?.[k] ?? 0))) : vec.re;
    const q1 = (v: number, unit: string) => q(Number(v.toPrecision(3)), unit);
    if (m.kind === 'at' || m.kind === 'gain') {
      const at = (a.kind === 'ac' ? m.freq : m.time)!;
      if (at < x0 || at > x1) return none(`${q1(at, a.kind === 'ac' ? 'Hz' : 's')} is outside the run (${q1(x0, a.kind === 'ac' ? 'Hz' : 's')}–${q1(x1, a.kind === 'ac' ? 'Hz' : 's')})`);
      if (a.kind !== 'ac') return { ...base, value: interp(scale, ys, at), unit: u };
      const phase = Float64Array.from(vec.re, (re, k) => (Math.atan2(vec.im?.[k] ?? 0, re) * 180) / Math.PI);
      return { ...base, value: interp(scale, ys, at), unit: 'dB', ...(m.kind === 'at' ? { phase: interp(scale, phase, at) } : {}) };
    }
    if (m.kind === 'when' || m.kind === 'f_3db') {
      const xu = a.kind === 'ac' ? 'Hz' : 's';
      let level = m.value!;
      let from = m.from_time ?? x0;
      if (m.kind === 'f_3db') {
        from = m.ref_freq ?? x0;
        level = interp(scale, ys, from) - DB3;
      }
      const t = crossing(scale, ys, level, m.kind === 'f_3db' ? 'fall' : (m.edge ?? 'cross'), m.kind === 'f_3db' ? 1 : (m.n ?? 1), from);
      if (typeof t === 'number') return { ...base, value: m.from_time !== undefined ? t - m.from_time : t, unit: xu };
      const yu = a.kind === 'ac' ? 'dB' : u;
      const range = `${q1(Math.min(...ys), yu)}–${q1(Math.max(...ys), yu)}`;
      if (m.kind === 'f_3db') return none(`${p.probe} never falls 3 dB below its ${q1(ys[below(scale, from)] ?? ys[0]!, 'dB')} at ${q1(from, 'Hz')} up to ${q1(x1, 'Hz')}`, 'Hz');
      return none(t.found ? `${p.probe} crosses ${q1(level, yu)} only ${t.found} time${t.found > 1 ? 's' : ''}${m.edge && m.edge !== 'cross' ? ` (${m.edge})` : ''}` : `${p.probe} never reaches ${q1(level, yu)} (${range})`, xu);
    }
    // pp, avg, rms, min, max over the window: one period of the fastest periodic source, else the last 10 % of the run.
    const to = m.to_time ?? x1;
    const from = m.from_time ?? to - (T ?? 0.1 * (x1 - ((a.kind === 'tran' && a.start) || 0)));
    if (from < x0 - 1e-12 * x1 || to > x1 * (1 + 1e-12) || !(to > from)) return none(`the window ${q1(from, 's')}–${q1(to, 's')} is not inside the run (${q1(x0, 's')}–${q1(x1, 's')})`);
    const kind = m.kind as 'pp' | 'avg' | 'rms' | 'min' | 'max';
    const s = stats(scale, ys, from, to);
    const out: SimMeasure = { ...base, value: s[kind], unit: u, over: [from, to] };
    if (!T || a.kind !== 'tran') return out;
    const len = to - from;
    const longer = `run longer (stop ≥ ${q1(2 * x1, 's')})`;
    if (from - len < x0 - 1e-12 * x1) return { ...out, settled: false, note: `not settled: there is no period before the window to compare; ${longer}` };
    // Test 1: the same measure over the period before the window.
    const prev = stats(scale, ys, from - len, to - len)[kind];
    const tol1 = SETTLE * (kind === 'pp' || kind === 'rms' ? Math.abs(s[kind]) : s.pp) + 1e-15;
    if (Math.abs(prev - s[kind]) > tol1) return { ...out, settled: false, note: `not settled (${q1(prev, u)} over the period before): ${longer}` };
    // Test 2: the one-period mean, slid across the last 10 % of the run, moves by at most 1 % of the window's pp (or of 1 % of its mean).
    const span = Math.max(0.1 * (x1 - ((a.kind === 'tran' && a.start) || 0)), 2 * T);
    const cum = new Float64Array(scale.length);
    for (let k = 1; k < scale.length; k++) cum[k] = cum[k - 1]! + ((scale[k]! - scale[k - 1]!) * (ys[k]! + ys[k - 1]!)) / 2;
    let lo = Infinity, hi = -Infinity;
    for (let k = below(scale, Math.max(x1 - span, x0 + T)); k < scale.length; k++) {
      if (k < 0 || scale[k]! - T < x0) continue;
      const mean = (cum[k]! - interp(scale, cum, scale[k]! - T)) / T;
      lo = Math.min(lo, mean);
      hi = Math.max(hi, mean);
    }
    const tol2 = SETTLE * Math.max(s.pp, SETTLE * Math.abs(s.avg)) + 1e-15;
    if (hi - lo > tol2) return { ...out, settled: false, note: `not settled (the mean of ${p.probe} over one period still moves by ${q1(hi - lo, u)} across the last ${q1(span, 's')}: a slow ring or drift): ${longer}` };
    return { ...out, settled: true };
  });
}

export interface SimTrace {
  probe: string;
  /** V or A; an ac probe gives two traces, dB and °. */
  unit: string;
  /** Per bucket: its first x, and the probe's least and greatest value in it. */
  x: number[];
  min: number[];
  max: number[];
}
/** What a plot needs of a run: per probe at most `buckets` buckets of min/max over x (log-spaced for ac). */
export function simTrace(built: Pick<BenchDeck, 'probes' | 'analysis'>, vectors: SimVector[], buckets = 400): SimTrace[] {
  const ac = built.analysis.kind === 'ac';
  const scale = vectors.find((v) => v.unit === (ac ? 'frequency' : 'time'))?.re;
  if (!scale || scale.length < 2) return [];
  const byKey = new Map(vectors.map((v) => [vectorKey(v.name), v]));
  const pos = (x: number) => (ac ? Math.log10(x) : x);
  const x0 = pos(scale[0]!);
  const width = (pos(scale[scale.length - 1]!) - x0) / buckets || 1;
  const slot = scale.length <= buckets ? Array.from(scale, (_, k) => k) : Array.from(scale, (x) => Math.min(buckets - 1, Math.floor((pos(x) - x0) / width)));
  const out: SimTrace[] = [];
  const add = (probe: string, unit: string, ys: ArrayLike<number>) => {
    const t: SimTrace = { probe, unit, x: [], min: [], max: [] };
    let last = -1;
    for (let k = 0; k < scale.length; k++) {
      if (slot[k] !== last) t.x.push(scale[k]!), t.min.push(ys[k]!), t.max.push(ys[k]!), (last = slot[k]!);
      else (t.min[t.min.length - 1] = Math.min(t.min.at(-1)!, ys[k]!)), (t.max[t.max.length - 1] = Math.max(t.max.at(-1)!, ys[k]!));
    }
    out.push(t);
  };
  for (const p of built.probes) {
    const v = byKey.get(vectorKey(p.vector));
    if (!v) continue;
    if (!ac) add(p.probe, p.unit, v.re);
    else {
      add(p.probe, 'dB', Array.from(v.re, (re, k) => 20 * Math.log10(Math.hypot(re, v.im?.[k] ?? 0))));
      add(p.probe, '°', Array.from(v.re, (re, k) => (Math.atan2(v.im?.[k] ?? 0, re) * 180) / Math.PI));
    }
  }
  return out;
}

/** ngspice's log mapped to an error in the design's words (the table in §3), with its lines (at most 20); undefined when it reports none. */
export function engineError(log: string, nodes: BenchDeck['nodes']): (QueryError & { log: string[] }) | undefined {
  const lines = log.split(/\r?\n/).filter((l) => l.trim());
  const keep = [...new Set(lines)].filter((l) => /error|warning|singular|fail|too small|can't|abort/i.test(l)).slice(0, 20);
  const err = (msg: string, code: NonNullable<QueryError['code']>) => ({ ...queryError(msg, code, []), log: keep });
  const netOf = (node: string) => nodes.find((n) => n.node === node.toLowerCase())?.net;
  const singular = log.match(/singular matrix:\s*check node (\S+)/i)?.[1];
  const branch = singular && /^(\S+)#branch$/i.exec(singular)?.[1];
  if (branch) {
    const m = /^(vb|v)_(.+)$/i.exec(branch);
    const net = m && netOf(m[2]!);
    return err(`Two sources hold the same net${net ? `: ${net} (${m![1]!.toLowerCase() === 'vb' ? "the bench's source" : 'its declared supply'} and another)` : ` (ngspice: ${branch})`}; give the net one driver.`, 'SIM_SOURCES_SHORTED');
  }
  if (singular) {
    const net = netOf(singular);
    return err(`Net ${net ?? singular} has no DC path to ground in this bench: drive it, load it, or select the part that does.`, 'SIM_NO_DC_PATH');
  }
  const deck = lines.find((l) => /can't find model|Error on line|unknown (model|subckt|device)|could not find a valid/i.test(l));
  if (deck) return err(`ngspice refused the deck: ${deck.trim()}. This is a fault of 4k7's deck or of a part's model, not of the bench.`, 'SIM_DECK');
  // Failed gmin stepping alone is not an error: ngspice goes on to source stepping and the transient op.
  const failed = /^error|aborted/im.test(log);
  const stuck = lines.find((l) => /timestep too small|no convergence/i.test(l)) ?? lines.find((l) => /stepping failed/i.test(l));
  if (failed && stuck) return err(`ngspice found no solution: ${stuck.trim()}.`, 'SIM_NO_CONVERGENCE');
  return undefined;
}

// The engine boundary and the answer (docs/design/simulator.md §3, "The engine boundary", "What comes back").

/** One run has this long (ms), inside the minute the server and MCP clients wait for a tool. */
export const SIM_MS = 45_000;

/** An ngspice that runs a deck (the WASM one in the app, the native one in scripts, a fake in tests). It rejects when it cannot run; a TimeoutError when past timeoutMs. */
export interface SpiceEngine {
  readonly name: string;
  run(deck: string, opts: { signal?: AbortSignal; timeoutMs: number }): Promise<EngineResult>;
}
export interface EngineResult {
  vectors: SimVector[];
  /** stdout and stderr, for errors and notes. */
  log: string;
  ms: number;
}

export interface SimProbeStat {
  probe: string;
  unit: string;
  /** op: the operating point. */
  value?: number;
  min?: number;
  max?: number;
  avg?: number;
  /** The span the range is over: the last period of a periodic source, else the whole run. */
  over?: [number, number];
}
/** What a simulation answers: the numbers, the trace for a plot, and what the deck took. */
export interface SimAnswer {
  analysis: BenchAnalysis;
  /** The fastest periodic source's period (s): the default window. */
  period?: number;
  /** The measures as the bench asked them (their windows, times, frequencies). */
  asked: BenchMeasure[];
  engine: string;
  ms: number;
  measures: SimMeasure[];
  probes: SimProbeStat[];
  trace: SimTrace[];
  deck: string;
  taken: string[];
  warnings: string[];
  notes: string[];
}
export type SimError = QueryError & { log?: string[]; unmodelled?: SpiceNetlist['unmodelled'] };

const dB = (re: number, im = 0) => 20 * Math.log10(Math.hypot(re, im));

/** A built bench and an engine's result as the answer; ngspice's errors (engineError) in the design's words. Pure. */
export function simAnswer(built: BenchDeck, result: EngineResult, engine = ''): SimAnswer | SimError {
  const fault = engineError(result.log, built.nodes);
  if (fault) return fault;
  if (!result.vectors.length) return { ...queryError('ngspice returned no vectors and reported no error.', 'SIM_ENGINE', []), log: result.log.split(/\r?\n/).filter((l) => l.trim()).slice(-20) };
  const a = built.analysis;
  const byKey = new Map(result.vectors.map((v) => [vectorKey(v.name), v]));
  const scale = result.vectors.find((v) => v.unit === (a.kind === 'ac' ? 'frequency' : 'time'))?.re;
  const probes: SimProbeStat[] = [];
  for (const p of built.probes) {
    const v = byKey.get(vectorKey(p.vector));
    if (!v) continue;
    if (a.kind === 'op' || !scale || scale.length < 2) probes.push({ probe: p.probe, unit: p.unit, value: v.re[0]! });
    else if (a.kind === 'ac') {
      const ys = Array.from(v.re, (re, k) => dB(re, v.im?.[k]));
      probes.push({ probe: p.probe, unit: 'dB', min: Math.min(...ys), max: Math.max(...ys) });
    } else {
      const x1 = scale[scale.length - 1]!;
      const over: [number, number] = [built.period ? Math.max(scale[0]!, x1 - built.period) : scale[0]!, x1];
      const s = stats(scale, v.re, over[0], over[1]);
      probes.push({ probe: p.probe, unit: p.unit, min: s.min, max: s.max, avg: s.avg, over });
    }
  }
  return {
    analysis: a, ...(built.period ? { period: built.period } : {}), asked: built.measures, engine, ms: result.ms,
    measures: simMeasures(built, result.vectors), probes, trace: simTrace(built, result.vectors),
    deck: built.deck, taken: built.taken, warnings: built.warnings, notes: built.notes,
  };
}

/** Runs a built bench on an engine, within SIM_MS: the answer, or the error in the design's words. */
export async function runBench(built: BenchDeck, engine: SpiceEngine, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<SimAnswer | SimError> {
  const timeoutMs = opts.timeoutMs ?? SIM_MS;
  let result: EngineResult;
  try {
    result = await engine.run(built.deck, { ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if ((e as { name?: string })?.name === 'TimeoutError') {
      const a = built.analysis;
      const step = a.kind === 'tran' ? (a.step ?? Number(Math.min(a.stop / 2000, built.period ? built.period / 50 : Infinity).toPrecision(3))) : 0;
      const size = a.kind === 'tran' ? ` (tran to ${q(a.stop, 's')} at ${q(step, 's')}: ${Math.round(a.stop / step).toLocaleString('en')} points)` : '';
      return queryError(`The simulation ran past its limit of ${q(timeoutMs / 1000, 's')}${size} and was stopped: a shorter stop, a larger step or fewer parts.`, 'SIM_TIMEOUT', []);
    }
    return queryError(`The simulation engine (${engine.name}) failed: ${why}`, 'SIM_ENGINE', []);
  }
  return simAnswer(built, result, engine.name);
}

/** A number in the answer: 6 significant digits for a measure, 5 for a probe's range. */
const n6 = (v: number, unit: string) => formatQuantity(v, unit, 6);
const n5 = (v: number, unit: string) => formatQuantity(v, unit, 5);
/** "9.9982–10ms": a range whose ends share their prefix and unit gives them once. */
const span = (lo: number, hi: number, unit: string, n = n5) => {
  const [a, b] = [n(lo, unit), n(hi, unit)];
  const tail = (x: string) => /[^\d.]*$/.exec(x)![0];
  return tail(a) === tail(b) && tail(a) ? `${a.slice(0, -tail(a).length)}–${b}` : `${a}–${b}`;
};

/**
 * The answer as the agent reads it, numbers first (§3 "What comes back"). A measure that has not settled gives no
 * number, only the note that says to run longer; `deck` puts the whole deck in.
 */
export function simText(s: SimAnswer, deck = false): string {
  const a = s.analysis;
  const head = a.kind === 'op' ? 'op' : a.kind === 'ac' ? `ac ${q(a.from, 'Hz')}–${q(a.to, 'Hz')}` : `tran ${q(a.start ?? 0, '')}–${q(a.stop, 's')}`;
  const took = s.ms < 1000 ? `${Math.round(s.ms)} ms` : `${Number((s.ms / 1000).toPrecision(2))} s`;
  const lines = [`simulate ${head}${s.engine ? ` · ${s.engine}` : ''} · ${took}`];
  for (const m of s.measures) {
    if (m.value === null) { lines.push(`${m.name}: none (${m.why})`); continue; }
    if (m.settled === false) { lines.push(`${m.name}: ${m.note}; no number until it settles`); continue; }
    const asked = s.asked.find((x) => x.name === m.name);
    const val = m.kind === 'value' || m.kind === 'at' || m.kind === 'gain' || m.kind === 'when' || m.kind === 'f_3db' ? n6(m.value, m.unit) : `${n6(m.value, m.unit)} ${m.kind}`;
    const at = m.kind === 'at' || m.kind === 'gain' ? ` at ${asked?.freq !== undefined ? q(asked.freq, 'Hz') : q(asked?.time ?? 0, 's')}` : '';
    const phase = m.phase !== undefined ? `, ${n5(m.phase, '°')}` : '';
    const windowed = m.over && a.kind === 'tran';
    const which = asked?.from_time !== undefined || asked?.to_time !== undefined ? 'the window given' : s.period ? 'the last period' : 'the last 10 % of the run';
    const over = windowed ? ` (${span(m.over![0], m.over![1], 's')}, ${which}${m.settled ? '; settled' : ''})` : '';
    lines.push(`${m.name} = ${val}${phase} on ${m.of}${at}${over}`);
  }
  if (s.probes.length) {
    const last = a.kind === 'tran' && s.period ? ' (the last period)' : '';
    lines.push(`probes${last}: ${s.probes.map((p) => `${p.probe}: ${p.value !== undefined ? n5(p.value, p.unit) : `${p.avg !== undefined ? `${n5(p.avg, p.unit)} avg, ` : ''}${span(p.min!, p.max!, p.unit)}`}`).join(' · ')}`);
  }
  for (const w of s.warnings) lines.push(`warning: ${w}`);
  if (s.taken.length) lines.push(`taken: ${s.taken.join('; ')}`);
  for (const n of s.notes) lines.push(`note: ${n}`);
  lines.push(deck ? `deck:\n${s.deck.trimEnd()}` : 'deck: not shown (deck: true shows it)');
  return lines.join('\n');
}
