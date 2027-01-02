/**
 * A bench: what a simulation drives, loads, runs and measures on a selection of the design, as data, so that
 * a tool call and a stored check (P4) share it. Numbers are SI (V, A, Ω, F, s, Hz). See docs/design/simulator.md §3.
 */
import { z } from 'zod';

const net = z.string().min(1);
const to = net.optional().describe('The other end: a net in the deck; default ground');
const positive = z.number().finite().positive();
const real = z.number().finite();

export const BenchSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('dc'), net, v: real, r: positive.optional(), to }),
  z.object({
    kind: z.literal('pulse'), net, low: real, high: real,
    freq: positive.optional().describe('Repeats at this frequency; absent: one step at delay'),
    duty: z.number().gt(0).lt(1).optional().describe('With freq: the share of a period at high; default 0.5'),
    rise: positive.optional().describe('Rise and fall time; default 10 ns, at most 1 % of a period'),
    delay: z.number().finite().min(0).optional(),
    r: positive.optional(), to,
  }),
  z.object({ kind: z.literal('sine'), net, offset: real, amplitude: real, freq: positive, r: positive.optional(), to }),
  z.object({ kind: z.literal('ac'), net, magnitude: positive.default(1), dc: real.optional(), r: positive.optional(), to }),
]);
export type BenchSource = z.infer<typeof BenchSource>;

export const BenchLoad = z
  .object({ net, r: positive.optional(), c: positive.optional(), i: real.optional().describe('A DC current drawn from the net'), to })
  .refine((l) => l.r !== undefined || l.c !== undefined || l.i !== undefined, { message: 'A load needs r, c or i.' });
export type BenchLoad = z.infer<typeof BenchLoad>;

export const BenchAnalysis = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('op') }),
  z.object({ kind: z.literal('tran'), stop: positive, step: positive.optional(), start: z.number().finite().min(0).optional() }),
  z.object({ kind: z.literal('ac'), from: positive, to: positive, per_decade: z.number().int().positive().default(50) }),
]);
export type BenchAnalysis = z.infer<typeof BenchAnalysis>;

/** A measure, taken from the vectors (not .meas); see the doc's "Measures" table. */
export const BenchMeasure = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  of: z.string().min(1).describe('A net ("+5V") or a current ("I(L1)")'),
  kind: z.enum(['value', 'pp', 'avg', 'rms', 'min', 'max', 'at', 'when', 'f_3db', 'gain']),
  from_time: z.number().finite().min(0).optional(),
  to_time: z.number().finite().min(0).optional(),
  time: z.number().finite().min(0).optional(),
  freq: positive.optional(),
  value: real.optional(),
  edge: z.enum(['rise', 'fall', 'cross']).optional(),
  n: z.number().int().positive().optional(),
  ref_freq: positive.optional(),
});
export type BenchMeasure = z.infer<typeof BenchMeasure>;

export const Bench = z.object({
  block: z.string().min(1).optional().describe('A block by its title, as get_netlist; give block or refs'),
  refs: z.array(z.string().min(1)).min(1).optional().describe('Parts by refdes, as get_netlist'),
  board: z.string().min(1).optional().describe('With block: only its parts on this board'),
  outputs: z.array(net).optional().describe('Rails the selection makes: not held by an ideal source'),
  sources: z.array(BenchSource).default([]),
  loads: z.array(BenchLoad).default([]),
  analysis: BenchAnalysis,
  probes: z.array(z.string().min(1)).optional().describe('Nets and currents to keep; default every measured and bench-driven one'),
  measures: z.array(BenchMeasure).default([]),
});
/** A bench as given (defaults not yet applied). */
export type BenchInput = z.input<typeof Bench>;
export type Bench = z.infer<typeof Bench>;
