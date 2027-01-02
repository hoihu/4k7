/**
 * P3 step 2b: the headless eval's simulate on the native ngspice (packages/agent/eval/ngspice.ts), held against the
 * committed native fixtures' .meas within 1b's 0.5 % (docs/design/simulator.md §3 "The engine in the app", §4.1).
 * The real-engine tests need ngspice on the PATH and are skipped without it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runBench } from '@4k7/kernel';
import type { Design, SimulateInput } from '@4k7/schema';
import { SIMULATE_UNAVAILABLE } from '../src/index.ts';
import { headlessCalls } from '../eval/headless.ts';
import type { EvalTask } from '../eval/run.ts';
import { findNgspice } from '../eval/ngspice.ts';

const tasks = new URL('../eval/tasks/', import.meta.url);
const fx = (name: string) => readFileSync(new URL(`../../kernel/test/simulate/fixtures/${name}`, import.meta.url), 'utf8');
/** ngspice's .meas value of `name` in a fixture. */
const meas = (file: string, name: string) => Number(new RegExp(`^${name}\\s+=\\s+(\\S+)`, 'm').exec(fx(file))![1]);
/** A number of the answer's text in SI ("2.55028mV" → 2.55028e-3). */
const si = (s: string) => Number(/^[\d.e+-]+/.exec(s)![0]) * ({ m: 1e-3, k: 1e3, µ: 1e-6 }[s.replace(/^[\d.e+-]+/, '')[0]!] ?? 1);
const near = (got: number, want: number) => expect(Math.abs(got - want)).toBeLessThanOrEqual(5e-3 * Math.abs(want));

/** The headless calls on an eval task's design, its scripted edits applied through them. */
async function headless(file: string, opts: { ngspice?: string } = {}) {
  const t = JSON.parse(readFileSync(new URL(file, tasks), 'utf8')) as EvalTask;
  const h = headlessCalls(t.design ? (JSON.parse(readFileSync(new URL(t.design, tasks), 'utf8')) as Design) : undefined, t, opts);
  for (const turn of t.script ?? []) for (const b of turn) if (b.type === 'tool_use' && b.name === 'design_edit') expect((await h.call('design_edit', b.input)).isError).toBe(false);
  return h;
}
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? '').join('');

const RIPPLE: SimulateInput = {
  refs: ['L1', 'C7', 'C8'],
  outputs: ['+5V'],
  sources: [{ net: 'SW', kind: 'pulse', low: 0, high: 12, freq: 570e3, duty: 0.41667 }],
  loads: [{ net: '+5V', r: 5 }],
  analysis: { kind: 'tran', stop: 10e-3 },
  measures: [{ name: 'ripple', of: '+5V', kind: 'pp' }],
};
const native = findNgspice();

describe.skipIf(!native)(`the headless simulate on native ngspice (${native?.name ?? 'skipped: no ngspice on the PATH'})`, () => {
  it('story 1 at 10 ms: the ripple, settled, the switch node named', async () => {
    const r = await (await headless('buck-12v.json')).call('simulate', RIPPLE);
    expect(r.isError, text(r)).toBe(false);
    const [head, ripple] = text(r).split('\n');
    expect(head).toMatch(/^simulate tran 0–10ms · ngspice-[\w.]+ \(native\) · /);
    const m = /^ripple = (\S+) pp on \+5V \(9\.9982–10ms, the last period; settled\)$/.exec(ripple!);
    expect(m, ripple).not.toBeNull();
    near(si(m![1]!), meas('buck-ripple-10ms.meas', 'ripple'));
    expect(text(r)).toMatch(/SW driven by the bench, ideal 0V–12V 570kHz duty 0\.41667.*\(in the design: C3\.2, D1\.K, U1\.PH\)/);
  }, 30_000);

  it('story 2: the anti-alias filter\'s f-3dB', async () => {
    const r = await (await headless('opamp-frontend.json')).call('simulate', { block: 'Anti-alias filter', sources: [{ net: 'AMP_OUT', kind: 'ac' }], analysis: { kind: 'ac', from: 10, to: 10e6 }, measures: [{ name: 'f3db', of: 'ADC_IN', kind: 'f_3db' }] });
    const m = /\nf3db = (\S+) on ADC_IN\n/.exec(text(r));
    expect(m, text(r)).not.toBeNull();
    near(si(m![1]!), meas('anti-alias-ac.meas', 'f3db'));
  });

  it('story 7, two boards: the answer names the pin on the other board and the mate', async () => {
    const h = await headless('two-board-stack.json');
    expect((await h.call('design_edit', { summary: 'vf', ops: [{ op: 'set_param', ref: 'D1', params: { vf: '2V', current: '20mA' } }] })).isError).toBe(false);
    const r = await h.call('simulate', { refs: ['R4', 'D1'], sources: [{ net: 'LED1', kind: 'dc', v: 3.3, r: 25 }], analysis: { kind: 'op' }, measures: [{ name: 'i_led', of: 'I(R4)', kind: 'value' }] });
    expect(text(r)).toMatch(/\ni_led = 3\.86\d*mA on I\(R4\)\n/);
    expect(text(r)).toMatch(/LED1 driven by the bench, ideal 3\.3V DC through 25Ω \(in the design: J2\.2, J3\.2, U2\.PB0 on Main, through J2–J3\)/);
  });

  it('ngspice\'s own error comes back mapped: a source shorted through an inductor at DC', async () => {
    // +5V keeps its declared 5 V source, so L1 joins two sources at the operating point
    const r = await (await headless('buck-12v.json')).call('simulate', { refs: ['L1'], sources: [{ net: 'SW', kind: 'dc', v: 1 }], analysis: { kind: 'op' } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(text(r))).toMatchObject({ code: 'SIM_SOURCES_SHORTED', log: expect.arrayContaining([expect.stringMatching(/singular matrix: +check node l1#branch/)]) });
  });

  it('past its limit the process is killed and the answer is SIM_TIMEOUT', async () => {
    const h = await headless('buck-12v.json');
    const built = h.kernel.simulateDeck(RIPPLE);
    if ('error' in built) throw new Error(built.error);
    const t0 = Date.now();
    const a = await runBench(built, native!, { timeoutMs: 50 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(a).toMatchObject({ code: 'SIM_TIMEOUT', error: expect.stringMatching(/^The simulation ran past its limit of 50ms \(tran to 10ms/) });
  });
});

describe('the headless simulate without ngspice', () => {
  it('gives the unavailable answer when the binary is not found', async () => {
    expect(findNgspice('/nonexistent/ngspice')).toBeUndefined();
    const r = await (await headless('buck-12v.json', { ngspice: '/nonexistent/ngspice' })).call('simulate', RIPPLE);
    expect(r).toEqual({ isError: true, content: [{ type: 'text', text: SIMULATE_UNAVAILABLE }] });
  });
});
