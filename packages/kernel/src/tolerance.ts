/**
 * Tolerances: how far a circuit's result can move when its parts sit anywhere in their bands.
 * Pure arithmetic, no Design. See docs/design/tolerances.md (Worst case and RSS).
 */
import { parseTolerance } from '@4k7/parts';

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
