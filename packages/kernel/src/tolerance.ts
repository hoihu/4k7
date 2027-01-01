/**
 * Tolerances: how far a circuit's result can move when its parts sit anywhere in their bands.
 * `band` and the circuit functions are pure arithmetic; `recognise` finds the circuits in a Design.
 * See docs/design/tolerances.md (Worst case and RSS; The circuits, and how they are found).
 */
import { parseTolerance } from '@4k7/parts';
import { formatQuantity, inSeries, parseAs, type Component, type Design, type ESeries, type PartPin } from '@4k7/schema';
import { capToGround, regulatorNets, twoPinNets } from './checks.ts';
import { cardOf, closest, componentsSorted, isGroundNet, isPowerNet, natCmp, netMembers, queryError, type NetPin } from './doc.ts';
import { boardList, boardNameOf, boardOf, findBoard, multiBoard } from './boards.ts';

export { parseTolerance };

/** One input of a circuit: its typical value and the band it can lie in (lo ≤ typ ≤ hi, asymmetric allowed). */
export interface BandInput {
  typ: number;
  lo: number;
  hi: number;
}

export interface Band {
  typ: number;
  /** Min and max of f over every corner of the inputs' bands. */
  worst: [number, number];
  /** typ × (1 ± √Σ(Sᵢ·tᵢ)²), Sᵢ the log-sensitivity at typ, tᵢ the input's relative half-width; never outside `worst`. */
  rss: [number, number];
  inputs: BandInput[];
}

/** An input `typ` with a symmetric tolerance of `pct` percent. */
export function pctBand(typ: number, pct = 0): BandInput {
  return { typ, lo: typ * (1 - pct / 100), hi: typ * (1 + pct / 100) };
}

/**
 * The band of f over its inputs: worst case from every corner (2ⁿ evaluations; exact for a monotonic
 * f), RSS from numeric log-sensitivities at typ.
 */
export function band(f: (...x: number[]) => number, inputs: BandInput[]): Band {
  const typs = inputs.map((i) => i.typ);
  const typ = f(...typs);
  let lo = Infinity;
  let hi = -Infinity;
  for (let mask = 0; mask < 1 << inputs.length; mask++) {
    const v = f(...inputs.map((i, k) => (mask & (1 << k) ? i.hi : i.lo)));
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  let sum = 0;
  inputs.forEach((input, k) => {
    if (input.hi === input.lo || input.typ === 0) return;
    const h = 1e-6;
    const at = (s: number) => f(...typs.map((t, j) => (j === k ? t * s : t)));
    const sens = (Math.log(Math.abs(at(1 + h))) - Math.log(Math.abs(at(1 - h)))) / (Math.log(1 + h) - Math.log(1 - h));
    const t = (input.hi - input.lo) / 2 / input.typ;
    sum += (sens * t) ** 2;
  });
  const r = Math.sqrt(sum);
  // linear about typ, so on a curved f (1/RC with a 20 % capacitor) it can pass a corner: held inside the worst case
  const rss: [number, number] = typ >= 0 ? [typ * (1 - r), typ * (1 + r)] : [typ * (1 + r), typ * (1 - r)];
  rss[0] = Math.max(rss[0], lo);
  rss[1] = Math.min(rss[1], hi);
  return { typ, worst: [lo, hi], rss, inputs };
}

/** A feedback divider's output: Vref × (1 + Rt/Rb). */
export const dividerBand = (vref: BandInput, rt: BandInput, rb: BandInput): Band => band((v, t, b) => v * (1 + t / b), [vref, rt, rb]);

/** An LED's current through its resistor: (Vs − Vf)/R. */
export const ledBand = (vs: BandInput, vf: BandInput, r: BandInput): Band => band((s, f, rr) => (s - f) / rr, [vs, vf, r]);

/** An RC's time constant τ = R × C. */
export const rcBand = (r: BandInput, c: BandInput): Band => band((rr, cc) => rr * cc, [r, c]);

/** An RC node's τ = R × ΣC, inputs [R, C…]; the capacitors' sum is one input past three, so a band stays at most 16 corners. */
function rcNodeBand(inputs: BandInput[]): Band {
  const [r, ...cs] = inputs as [BandInput, ...BandInput[]];
  if (cs.length <= 3) return band((rr, ...cc) => rr * cc.reduce((s, x) => s + x, 0), inputs);
  const sum = { typ: 0, lo: 0, hi: 0 };
  for (const x of cs) (sum.typ += x.typ), (sum.lo += x.lo), (sum.hi += x.hi);
  return { ...band((rr, cc) => rr * cc, [r, sum]), inputs };
}

/* ------------------------------- the recogniser ------------------------------- */

/** Where an input's tolerance came from, in the order it is looked for (docs/design/tolerances.md, "Where a tolerance comes from"). */
export type TolFrom = 'stated' | 'card' | 'series' | 'default' | 'exact';

export interface TolInput extends BandInput {
  /** Its role: Vref, Rt, Rb, Vs, Vf, R, C. */
  name: string;
  /** The part or pin it is read from ("R1", "U1.VSNS"). */
  ref: string;
  unit: string;
  from: TolFrom;
  /** In words, where the band came from. */
  why: string;
}

export interface Circuit {
  kind: 'divider' | 'regulator' | 'led' | 'rc';
  /** The net it sets (divider, regulator, rc), or the LED's refdes. */
  at: string;
  /** The id of the net it sets (divider, regulator, rc). */
  net?: string;
  parts: Component[];
  quantity: 'voltage' | 'current' | 'tau';
  unit: 'V' | 'A' | 's';
  band: Band;
  inputs: TolInput[];
  notes: string[];
}

export interface NotAnalysed {
  kind: Circuit['kind'];
  at: string;
  parts: Component[];
  why: string;
}

export interface Recognised {
  circuits: Circuit[];
  skipped: NotAnalysed[];
  /** Net id → the divider or fixed regulator that makes it. */
  rails: Map<string, Circuit>;
}

/** A resistor value's series and the grade IEC 60063 pairs with it: a value only in E96 is not sold coarser than 1 %. */
const GRADES: [ESeries, number][] = [['E24', 5], ['E48', 2], ['E96', 1], ['E192', 0.5]];
const DRIVES = new Set(['out', 'bidir', 'tri']);

function pct(name: string, ref: string, typ: number, unit: string, t: number, from: TolFrom, why: string): TolInput {
  return { ...pctBand(typ, t), name, ref, unit, from, why };
}

function resistorInput(name: string, c: Component): TolInput | string {
  const r = parseAs(c.params.resistance, 'Ω');
  if (!r || r <= 0) return `${c.refdes} has no resistance`;
  const stated = parseTolerance(c.params.tolerance);
  if (stated !== undefined) return pct(name, c.refdes, r, 'Ω', stated, 'stated', `tolerance ${c.params.tolerance}`);
  const g = GRADES.find(([s]) => inSeries(r, s));
  if (!g) return pct(name, c.refdes, r, 'Ω', 5, 'default', `no tolerance set, ${formatQuantity(r)} is in no E series: taken at 5 %`);
  return pct(name, c.refdes, r, 'Ω', g[1], 'series', `no tolerance set: ${formatQuantity(r)} is ${g[0] === 'E24' ? 'in E24' : `only in ${g[0]}`}, so taken at ${g[1]} %`);
}

function capacitorInput(c: Component): TolInput {
  const v = parseAs(c.params.capacitance, 'F') ?? 0;
  const stated = parseTolerance(c.params.tolerance);
  if (stated !== undefined) return pct('C', c.refdes, v, 'F', stated, 'stated', `tolerance ${c.params.tolerance}`);
  const c0g = /c0g|np0/i.test(c.params.dielectric ?? '');
  return pct('C', c.refdes, v, 'F', c0g ? 5 : 20, 'default', `no tolerance set: taken at ${c0g ? '5 % (C0G)' : '20 %'}`);
}

/**
 * A component's value tolerance and where it came from, as the recogniser reads it: a resistor's or capacitor's
 * input, an inductor's stated tolerance (P1 takes no default for inductors); undefined when there is none.
 * The SPICE netlist writes it as a comment (docs/design/simulation-netlist.md, "What tolerance does here").
 */
export function valueTolerance(c: Component, category: string): TolInput | undefined {
  if (category === 'resistor') {
    const r = resistorInput('R', c);
    return typeof r === 'string' ? undefined : r;
  }
  if (category === 'capacitor') return parseAs(c.params.capacitance, 'F') ? capacitorInput(c) : undefined;
  const stated = category === 'inductor' ? parseTolerance(c.params.tolerance) : undefined;
  const l = parseAs(c.params.inductance, 'H');
  return stated === undefined || !l ? undefined : pct('L', c.refdes, l, 'H', stated, 'stated', `tolerance ${c.params.tolerance}`);
}

function pinInput(ref: string, reg: NonNullable<PartPin['regulates']>): TolInput {
  const exact = reg.min === undefined && reg.max === undefined;
  const lo = reg.min ?? reg.v;
  const hi = reg.max ?? reg.v;
  const why = exact ? `${ref} has no min/max on its card (set_regulation): taken as exact` : `${ref}'s card: ${lo}–${hi} V${reg.page ? ` (datasheet p. ${reg.page})` : ''}`;
  return { typ: reg.v, lo, hi, name: 'Vref', ref, unit: 'V', from: exact ? 'exact' : 'card', why };
}

/**
 * The circuits of a design whose result has a closed-form band: feedback dividers, fixed regulators,
 * an LED with its resistor, RC nodes; and the ones seen but not analysed, with why. One pass over the
 * parts and their nets. See docs/design/tolerances.md §3.
 */
export function recognise(d: Design): Recognised {
  const members = netMembers(d);
  const on = (net: string) => (members.get(net) ?? []).filter((p) => !p.comp.dnp);
  const ground = (net?: string) => !!net && !!d.nets[net] && isGroundNet(d.nets[net]!);
  const cat = (c: Component) => cardOf(d, c.part)?.category;
  const name = (id: string) => d.nets[id]?.name ?? id;
  const far = (r: Component, net: string) => {
    const [a, b] = twoPinNets(d, r, cardOf(d, r.part)!);
    return a === net ? b : a;
  };
  const resistorsOn = (net: string) => [...new Set(on(net).filter((p) => cat(p.comp) === 'resistor').map((p) => p.comp))];
  const circuits: Circuit[] = [];
  const skipped: NotAnalysed[] = [];
  const rails = new Map<string, Circuit>();
  const done = new Set<string>();

  /** The divider round feedback node n: Rt to the output, Rb to ground, at most one other pin (the IC's) besides capacitors. */
  const shape = (n: string): { rt: Component; rb: Component; out: string; fb?: NetPin } | { why: string; rs: Component[]; fb?: NetPin } => {
    const rs = resistorsOn(n);
    const others = on(n).filter((p) => cat(p.comp) !== 'resistor' && cat(p.comp) !== 'capacitor');
    const fb = others.length === 1 ? others[0] : undefined;
    if (others.length > 1) return { why: `${name(n)} has other parts on it (${others.map((p) => `${p.comp.refdes}.${p.pin.name}`).join(', ')})`, rs };
    if (rs.length !== 2) return { why: `${name(n)} has ${rs.length} resistor${rs.length === 1 ? '' : 's'}: only a divider of two (one to the output, one to ground) is analysed`, rs, fb };
    const rb = rs.find((r) => ground(far(r, n)));
    const rt = rs.find((r) => r !== rb && far(r, n) && !ground(far(r, n)));
    if (!rb || !rt) return { why: `${name(n)} needs one resistor to ground and one to the output`, rs, fb };
    return { rt, rb, out: far(rt, n)!, ...(fb ? { fb } : {}) };
  };
  const divider = (n: string, vref: TolInput, ic: Component[]) => {
    done.add(n);
    const s = shape(n);
    if ('why' in s) return void skipped.push({ kind: 'divider', at: name(n), parts: [...ic, ...s.rs], why: s.why });
    const rt = resistorInput('Rt', s.rt);
    const rb = resistorInput('Rb', s.rb);
    if (typeof rt === 'string' || typeof rb === 'string') return void skipped.push({ kind: 'divider', at: name(s.out), parts: [...ic, s.rt, s.rb], why: [rt, rb].filter((x) => typeof x === 'string').join('; ') });
    const c: Circuit = { kind: 'divider', at: name(s.out), net: s.out, parts: [...ic, s.rt, s.rb], quantity: 'voltage', unit: 'V', band: dividerBand(vref, rt, rb), inputs: [vref, rt, rb], notes: [] };
    circuits.push(c);
    rails.set(s.out, c);
  };

  // a feedback divider from its pin's regulates; a fixed regulator's output after, where no divider makes it
  const fixed: [Component, PartPin, string][] = [];
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card || c.dnp) continue;
    for (const p of card.pins) {
      const net = c.pins[p.number];
      if (!p.regulates || !net || ground(net)) continue;
      if (p.type === 'pwr_out') fixed.push([c, p, net]);
      else if (!done.has(net)) divider(net, pinInput(`${c.refdes}.${p.name}`, p.regulates), [c]);
    }
  }
  // a card without it: a recorded calc divider on one of the resistors gives Vref, taken as exact
  for (const c of componentsSorted(d)) {
    const calc = c.calc?.resistance;
    if (c.dnp || calc?.fn !== 'divider' || cat(c) !== 'resistor') continue;
    const v = typeof calc.args.vref === 'number' ? calc.args.vref : parseAs(String(calc.args.vref), 'V');
    const n = twoPinNets(d, c, cardOf(d, c.part)!).find((x) => x && !ground(x) && !done.has(x) && !('why' in shape(x)));
    if (!n || !v) continue;
    const s = shape(n) as { fb?: NetPin };
    const at = s.fb ? `${s.fb.comp.refdes}.${s.fb.pin.name}` : c.refdes;
    divider(n, { ...pctBand(v), name: 'Vref', ref: at, unit: 'V', from: 'exact', why: `from the calc divider recorded on ${c.refdes}; no regulates on ${at === c.refdes ? 'a pin' : `${at}'s card`} (set_regulation): taken as exact` }, s.fb ? [s.fb.comp] : []);
  }
  for (const [c, p, net] of fixed) {
    if (rails.has(net)) continue;
    const vin = pinInput(`${c.refdes}.${p.name}`, p.regulates!);
    const r: Circuit = { kind: 'regulator', at: name(net), net, parts: [c], quantity: 'voltage', unit: 'V', band: band((v) => v, [vin]), inputs: [{ ...vin, name: 'Vout' }], notes: [] };
    circuits.push(r);
    rails.set(net, r);
  }
  // a regulator's feedback pin without either: seen, not analysed
  for (const n of Object.keys(d.nets).sort((a, b) => natCmp(name(a), name(b)))) {
    const s = done.has(n) || ground(n) ? undefined : shape(n);
    if (!s || 'why' in s || !s.fb || !isPowerNet(d.nets[s.out]!)) continue;
    const card = cardOf(d, s.fb.comp.part)!;
    if (card.category !== 'ic' || !regulatorNets(d, s.fb.comp, card).outs.length) continue;
    done.add(n);
    skipped.push({ kind: 'divider', at: name(s.out), parts: [s.fb.comp, s.rt, s.rb], why: `${s.fb.comp.refdes}.${s.fb.pin.name} has no reference voltage on its card and no calc divider is recorded on ${s.rt.refdes}/${s.rb.refdes}: set_regulation from the datasheet` });
  }

  /** A supply net's voltage band: its own regulator's, else the declared voltage taken as exact. */
  const railInput = (net: string, ref: string, why = ''): TolInput | undefined => {
    const r = rails.get(net);
    if (r) {
      const exact = r.inputs.some((i) => i.from === 'exact');
      return { typ: r.band.typ, lo: r.band.worst[0], hi: r.band.worst[1], name: 'Vs', ref, unit: 'V', from: exact ? 'exact' : 'card', why: `${why}${name(net)}'s band from ${r.parts[0]!.refdes}${exact ? ' (with an input taken as exact)' : ''}` };
    }
    const v = d.nets[net]?.attrs.voltage;
    return v === undefined ? undefined : { ...pctBand(v), name: 'Vs', ref, unit: 'V', from: 'exact', why: `${why}${name(net)} has no regulator band: its declared ${v} V taken as exact` };
  };
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card || c.dnp || card.category !== 'led') continue;
    const pin = (re: RegExp) => card.pins.find((p) => re.test(p.name));
    const a = c.pins[pin(/^A/i)?.number ?? ''];
    const k = c.pins[pin(/^(K|C)/i)?.number ?? ''];
    const alone = (net: string) => {
      const o = on(net).filter((p) => p.comp !== c);
      return o.length === 1 && cat(o[0]!.comp) === 'resistor' ? o[0]!.comp : undefined;
    };
    let r: Component | undefined;
    let s: string | undefined;
    if (a && ground(k)) {
      r = alone(a);
      s = r && far(r, a);
    } else if (a && k && !ground(a)) {
      r = alone(k);
      s = r && ground(far(r, k)) ? a : undefined;
    }
    const parts = r ? [c, r] : [c];
    if (!r || !s || ground(s)) {
      skipped.push({ kind: 'led', at: c.refdes, parts, why: `${c.refdes} is not one LED in series with one resistor between a supply and ground (strings, drivers and current sources are not analysed)` });
      continue;
    }
    const vf = parseAs(c.params.vf, 'V');
    if (!vf) {
      skipped.push({ kind: 'led', at: c.refdes, parts, why: `${c.refdes} has no vf: set it from the LED's datasheet` });
      continue;
    }
    const stated = parseTolerance(c.params.tolerance);
    const vfIn = pct('Vf', c.refdes, vf, 'V', stated ?? 10, stated !== undefined ? 'stated' : 'default', stated !== undefined ? `tolerance ${c.params.tolerance}` : 'no tolerance set: Vf taken at 10 %');
    const rIn = resistorInput('R', r);
    // a pin of an IC drives it: the IC's supply rail, the pin's own drop not counted
    const drv = on(s).find((p) => DRIVES.has(p.pin.type) && cat(p.comp) === 'ic');
    const supply = drv ? regulatorNets(d, drv.comp, cardOf(d, drv.comp.part)!).ins[0] : s;
    const at = drv ? `${drv.comp.refdes}.${drv.pin.name}` : name(s);
    const vs = supply ? railInput(supply, at, drv ? `driven from ${at}, on ${drv.comp.refdes}'s supply: ` : '') : undefined;
    if (!vs || typeof rIn === 'string') {
      skipped.push({ kind: 'led', at: c.refdes, parts, why: typeof rIn === 'string' ? rIn : `${supply ? name(supply) : `${at}'s supply`} has no voltage (set_net voltage)` });
      continue;
    }
    circuits.push({ kind: 'led', at: c.refdes, parts, quantity: 'current', unit: 'A', band: ledBand(vs, vfIn, rIn), inputs: [vs, vfIn, rIn], notes: drv ? [`${at}'s own drop is not counted`] : [] });
  }
  // RC nodes: one resistor and capacitors to ground on a signal net
  for (const n of Object.keys(d.nets).sort((a, b) => natCmp(name(a), name(b)))) {
    if (done.has(n) || isPowerNet(d.nets[n]!) || on(n).some((p) => p.pin.type === 'pwr_out')) continue;
    const rs = resistorsOn(n);
    const { caps } = capToGround(d, n);
    if (rs.length !== 1 || !caps.length || !far(rs[0]!, n) || ground(far(rs[0]!, n))) continue;
    const rIn = resistorInput('R', rs[0]!);
    if (typeof rIn === 'string') continue;
    const cIns = caps.map(capacitorInput);
    const bias = caps.some((c) => !/c0g|np0/i.test(c.params.dielectric ?? ''));
    circuits.push({ kind: 'rc', at: name(n), net: n, parts: [rs[0]!, ...caps], quantity: 'tau', unit: 's', band: rcNodeBand([rIn, ...cIns]), inputs: [rIn, ...cIns], notes: bias ? ['a ceramic capacitor\'s loss under DC bias is not counted'] : [] });
  }
  return { circuits, skipped, rails };
}

const sig = (v: number) => Number(v.toPrecision(4));

/** design_query get_tolerances: every recognised circuit with its band and inputs, and what was seen but not analysed. */
export function tolerancesAnswer(d: Design, board?: string): unknown {
  const b = board === undefined ? undefined : findBoard(d, board);
  if (board !== undefined && !b) {
    const boards = boardList(d).map((x) => x.name);
    return queryError(`No board "${board}".`, 'BOARD_UNKNOWN', closest(board, boards), { boards });
  }
  const t = recognise(d);
  const multi = multiBoard(d);
  const keep = (cs: Component[]) => !b || cs.some((c) => boardOf(d, c) === b.id);
  const where = (cs: Component[]) => (multi ? { boards: [...new Set(cs.map((c) => boardNameOf(d, boardOf(d, c))))] } : {});
  const circuits = t.circuits.filter((c) => keep(c.parts)).map((c) => ({
    kind: c.kind,
    at: c.at,
    parts: c.parts.map((p) => p.refdes),
    ...where(c.parts),
    [c.quantity]: { typ: sig(c.band.typ), worst: c.band.worst.map(sig), rss: c.band.rss.map(sig), unit: c.unit },
    inputs: c.inputs.map((i) => ({ name: i.name, ref: i.ref, value: sig(i.typ), min: sig(i.lo), max: sig(i.hi), unit: i.unit, from: i.from, why: i.why })),
    ...(c.inputs.some((i) => i.from === 'exact') ? { exact: c.inputs.filter((i) => i.from === 'exact').map((i) => i.ref) } : {}),
    ...(c.notes.length ? { notes: c.notes } : {}),
  }));
  const skipped = t.skipped.filter((s) => keep(s.parts)).map((s) => ({ kind: s.kind, at: s.at, parts: s.parts.map((p) => p.refdes), ...where(s.parts), why: s.why }));
  return {
    circuits,
    not_analysed: skipped,
    note: 'Worst case over every corner of the inputs (it gates), RSS beside it. Initial tolerances at 25 °C: temperature, ageing, load and line regulation and a feedback pin\'s bias current are not counted. An input taken as exact (exact) narrows the band: give it its spread (set_param tolerance, set_regulation).',
  };
}

/* ------------------------------- the fix ------------------------------- */

/** The band of a recognised circuit with other inputs (in the circuit's input order). */
export function circuitBand(kind: Circuit['kind'], inputs: BandInput[]): Band {
  switch (kind) {
    case 'divider':
      return dividerBand(inputs[0]!, inputs[1]!, inputs[2]!);
    case 'regulator':
      return band((v) => v, inputs);
    case 'led':
      return ledBand(inputs[0]!, inputs[1]!, inputs[2]!);
    case 'rc':
      return rcNodeBand(inputs);
  }
}

/** An input's half-width in percent of its typical value. */
export const halfWidth = (i: BandInput) => (i.typ ? ((i.hi - i.lo) / 2 / Math.abs(i.typ)) * 100 : 0);

/** The next grades a part is bought in, coarse to fine (docs/design/tolerances.md, "The spec and the finding"). */
const NEXT_GRADES = { resistor: [2, 1, 0.5, 0.1], capacitor: [10, 5] } as const;
const gradedAs = (i: TolInput): keyof typeof NEXT_GRADES | undefined => (i.unit === 'Ω' ? 'resistor' : i.unit === 'F' ? 'capacitor' : undefined);

export interface GradeFix {
  /** resistor or capacitor. */
  parts: keyof typeof NEXT_GRADES;
  /** The grade, in percent. */
  pct: number;
  /** The parts set to it (those coarser than it now). */
  refs: string[];
  worst: [number, number];
  rss: [number, number];
}

/**
 * The circuit's band with its resistors (then its capacitors) at each finer grade than they are now:
 * what a spec item's message names as the fix when the band leaves it.
 */
export function gradeFixes(c: Circuit): GradeFix[] {
  const out: GradeFix[] = [];
  for (const parts of ['resistor', 'capacitor'] as const) {
    for (const pct of NEXT_GRADES[parts]) {
      const refs = c.inputs.filter((i) => gradedAs(i) === parts && halfWidth(i) > pct + 1e-9).map((i) => i.ref);
      if (!refs.length) continue;
      const b = circuitBand(c.kind, c.inputs.map((i) => (refs.includes(i.ref) && gradedAs(i) === parts ? pctBand(i.typ, pct) : i)));
      out.push({ parts, pct, refs, worst: b.worst, rss: b.rss });
    }
  }
  return out;
}
