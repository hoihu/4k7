/**
 * P3 step 2a: the simulate tool through runKernelTool, answered by a fake SpiceEngine that returns the native
 * ngspice fixtures of step 1b (docs/design/simulator.md §3 "The engine boundary", "What comes back", §4.1).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Kernel, readRaw, runBench, type EngineResult, type SpiceEngine } from '@4k7/kernel';
import { TOOL_NAMES, type Design, type SimulateInput, type Transaction } from '@4k7/schema';
import { SIMULATE_UNAVAILABLE, runKernelTool, type KernelPort } from '../src/index.ts';

const fx = (name: string) => readFileSync(new URL(`../../kernel/test/simulate/fixtures/${name}`, import.meta.url), 'utf8');
const tasks = new URL('../eval/tasks/', import.meta.url);
/** An eval task's design from its scripted ops. */
function task(file: string): Kernel {
  const t = JSON.parse(readFileSync(new URL(file, tasks), 'utf8')) as { design?: string; script: { type: string; name?: string; input?: Transaction }[][] };
  const k = new Kernel(t.design ? (JSON.parse(readFileSync(new URL(t.design, tasks), 'utf8')) as Design) : undefined);
  for (const turn of t.script) for (const b of turn) if (b.type === 'tool_use' && b.name === 'design_edit') expect(k.transact(b.input!).status).not.toBe('rejected');
  k.accept();
  return k;
}

/** An engine that answers every deck with one fixture: a raw file's vectors, or a log. */
function fake(out: { raw?: string; log?: string; fail?: Error }): SpiceEngine & { decks: string[] } {
  const decks: string[] = [];
  return {
    name: 'fake ngspice',
    decks,
    async run(deck): Promise<EngineResult> {
      decks.push(deck);
      if (out.fail) throw out.fail;
      const plots = out.raw ? readRaw(fx(out.raw)) : [];
      if ('error' in plots) throw new Error(plots.error);
      return { vectors: plots[0]?.vectors ?? [], log: out.log ? fx(out.log) : '', ms: 1500 };
    },
  };
}
function port(k: Kernel, engine?: SpiceEngine): KernelPort {
  return {
    transact: async (tx) => k.transact(tx as never),
    query: async (q) => k.query(q),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger };
    },
    ...(engine ? { simulate: async (bench: unknown) => { const b = k.simulateDeck(bench); return 'error' in b ? b : runBench(b, engine); } } : {}),
  };
}
const simulate = async (k: Kernel, engine: SpiceEngine | undefined, bench: SimulateInput) => (await runKernelTool(port(k, engine), TOOL_NAMES.simulate, bench))!;

const RIPPLE = (stop: number): SimulateInput => ({
  refs: ['L1', 'C7', 'C8'],
  outputs: ['+5V'],
  sources: [{ net: 'SW', kind: 'pulse', low: 0, high: 12, freq: 570e3, duty: 0.41667 }],
  loads: [{ net: '+5V', r: 5 }],
  analysis: { kind: 'tran', stop },
  measures: [{ name: 'ripple', of: '+5V', kind: 'pp' }],
});

describe('the simulate tool through runKernelTool, on a fake engine', () => {
  it('story 1 at 10 ms: the ripple, settled, with the switch node named in taken', async () => {
    const engine = fake({ raw: 'buck-ripple-10ms.raw' });
    const out = await simulate(task('buck-12v.json'), engine, RIPPLE(10e-3));
    expect(out.isError, out.content).toBe(false);
    const lines = out.content.split('\n');
    expect(lines[0]).toBe('simulate tran 0–10ms · fake ngspice · 1.5 s');
    expect(lines[1]).toMatch(/^ripple = 2\.54\d*mV pp on \+5V \(9\.9982–10ms, the last period; settled\)$/);
    expect(out.content).toMatch(/taken: .*SW driven by the bench, ideal 0V–12V 570kHz duty 0\.41667/);
    expect(out.content).toContain('+5V left free (outputs)');
    expect(out.content).toMatch(/probes \(the last period\): \+5V: 5V avg, 4\.99\d+–5\.00\d+V\n/);
    expect(lines.at(-1)).toBe('deck: not shown (deck: true shows it)');
    expect(out.label).toBe('simulate · tran');
    expect(out.detail).toBe(lines[1]);
    expect(engine.decks[0]).toMatch(/^\.tran 35\.1n 10m$/m);
  });

  it('story 1 at 3 ms: not settled, no number, and how long to run', async () => {
    const out = await simulate(task('buck-12v.json'), fake({ raw: 'buck-ripple-3ms.raw' }), { ...RIPPLE(3e-3), deck: true });
    expect(out.isError).toBe(false);
    const ripple = out.content.split('\n')[1]!;
    expect(ripple).toMatch(/^ripple: not settled \(.*\): run longer \(stop ≥ 6ms\); no number until it settles$/);
    expect(ripple).not.toMatch(/ripple =/);
    expect(out.content).toMatch(/\ndeck:\n\* .*\n[\s\S]*\.tran 35\.1n 3m\n\.options rshunt=1e12\n\.end$/);
  });

  it('story 2: the anti-alias filter\'s f-3dB', async () => {
    const out = await simulate(task('opamp-frontend.json'), fake({ raw: 'anti-alias-ac.raw' }), { block: 'Anti-alias filter', sources: [{ net: 'AMP_OUT', kind: 'ac' }], analysis: { kind: 'ac', from: 10, to: 10e6 }, measures: [{ name: 'f3db', of: 'ADC_IN', kind: 'f_3db' }] });
    expect(out.content.split('\n').slice(0, 2)).toEqual(['simulate ac 10Hz–10MHz · fake ngspice · 1.5 s', 'f3db = 15.9155kHz on ADC_IN']);
  });

  it('story 7, two boards: the answer names the pin on the other board and the mate', async () => {
    const k = task('two-board-stack.json');
    expect(k.transact({ summary: 'vf', ops: [{ op: 'set_param', ref: 'D1', params: { vf: '2V', current: '20mA' } }] } as never).status).toBe('ok');
    k.accept();
    const out = await simulate(k, fake({ raw: 'two-board-led.raw' }), { refs: ['R4', 'D1'], sources: [{ net: 'LED1', kind: 'dc', v: 3.3, r: 25 }], analysis: { kind: 'op' }, measures: [{ name: 'i_led', of: 'I(R4)', kind: 'value' }] });
    expect(out.content.split('\n')[1]).toBe('i_led = 3.86375mA on I(R4)');
    expect(out.content).toMatch(/LED1 driven by the bench, ideal 3\.3V DC through 25Ω \(in the design: J2\.2, J3\.2, U2\.PB0 on Main, through J2–J3\)/);
  });

  it('engine errors come back as the mapped SIM_* errors, with ngspice\'s lines', async () => {
    const rc = task('opamp-frontend.json');
    const bench: SimulateInput = { block: 'Anti-alias filter', sources: [{ net: 'AMP_OUT', kind: 'dc', v: 1 }], analysis: { kind: 'op' } };
    const code = async (engine: SpiceEngine, k = rc, b = bench) => {
      const out = await simulate(k, engine, b);
      expect(out.isError).toBe(true);
      return JSON.parse(out.content) as { code: string; error: string; log?: string[] };
    };
    expect(await code(fake({ log: 'no-dc-path.log' }))).toMatchObject({ code: 'SIM_NO_DC_PATH', error: expect.stringMatching(/^Net AMP_OUT has no DC path/), log: expect.arrayContaining(['Warning: singular matrix:  check node amp_out']) });
    const div = task('buck-12v.json');
    const divBench: SimulateInput = { refs: ['R1', 'R2'], analysis: { kind: 'op' } };
    expect((await code(fake({ log: 'sources-shorted.log' }), div, divBench)).code).toBe('SIM_SOURCES_SHORTED');
    expect((await code(fake({ log: 'no-model.log' }), div, divBench)).code).toBe('SIM_DECK');
    expect(await code(fake({ fail: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }), div, RIPPLE(10e-3))).toMatchObject({ code: 'SIM_TIMEOUT', error: 'The simulation ran past its limit of 45s (tran to 10ms at 35.1ns: 284,900 points) and was stopped: a shorter stop, a larger step or fewer parts.' });
    expect(await code(fake({ fail: new Error('the chunk could not be fetched') }))).toMatchObject({ code: 'SIM_ENGINE', error: 'The simulation engine (fake ngspice) failed: the chunk could not be fetched' });
  });

  it('a bench refusal is benchDeck\'s error, and the engine never runs', async () => {
    const engine = fake({ raw: 'anti-alias-ac.raw' });
    const out = await simulate(task('opamp-frontend.json'), engine, { block: 'Anti-alias filter', sources: [{ net: 'GND', kind: 'dc', v: 1 }], analysis: { kind: 'op' } });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ code: 'INVALID_OP', error: expect.stringMatching(/^sources: GND is ground/) });
    expect(engine.decks).toEqual([]);
  });

  it('with no engine wired in, the clear unavailable answer', async () => {
    const out = await simulate(task('opamp-frontend.json'), undefined, RIPPLE(3e-3));
    expect(out).toEqual({ content: SIMULATE_UNAVAILABLE, isError: true, label: 'simulate', detail: 'no engine here' });
    expect(out.content).toMatch(/^simulate is not available here yet/);
  });
});
