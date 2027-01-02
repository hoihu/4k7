import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BenchInput, Design, Transaction } from '@4k7/schema';
import { Kernel, benchDeck, engineError, readRaw, simMeasures, simTrace, spiceNetlist, type BenchDeck, type RawPlot, type SimVector } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';
import { lint } from './spice-lint.ts';

/** P3 step 1a: a bench's deck (docs/design/simulator.md §3, §4.1). */

const tasks = new URL('../../agent/eval/tasks/', import.meta.url);
/** An eval task's design from its scripted ops (on its .twd.json where it has one), named as the task. */
function task(file: string): Kernel {
  const t = JSON.parse(readFileSync(new URL(file, tasks), 'utf8')) as { design?: string; script: { type: string; name?: string; input?: Transaction }[][] };
  const k = new Kernel(t.design ? (JSON.parse(readFileSync(new URL(t.design, tasks), 'utf8')) as Design) : undefined);
  for (const turn of t.script) for (const b of turn) if (b.type === 'tool_use' && b.name === 'design_edit') expect(k.transact(b.input!).status).not.toBe('rejected');
  k.accept();
  return k;
}
const named = (k: Kernel, name: string): Design => ({ ...k.committedDesign(), name });
const edit = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'edit', ops } as never);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  k.accept();
};
const deck = (d: Design, b: BenchInput): BenchDeck => {
  const a = benchDeck(d, b);
  if ('error' in a) throw new Error(a.error);
  expect(lint({ text: a.deck, nodes: a.nodes, ports: a.ports })).toEqual([]);
  return a;
};
const refused = (d: Design, b: BenchInput) => {
  const a = benchDeck(d, b);
  if (!('error' in a)) throw new Error(`not refused:\n${a.deck}`);
  return a;
};

/** Story 1: the 12 V buck's output filter, its switch node driven by the bench, +5V left free. */
const RIPPLE: BenchInput = {
  refs: ['L1', 'C7', 'C8'],
  outputs: ['+5V'],
  sources: [{ net: 'SW', kind: 'pulse', low: 0, high: 12, freq: 570e3, duty: 0.41667 }],
  loads: [{ net: '+5V', r: 5 }],
  analysis: { kind: 'tran', stop: 3e-3 },
  measures: [{ name: 'ripple', of: '+5V', kind: 'pp' }, { name: 'i_ripple', of: 'I(L1)', kind: 'pp' }],
};
const AC: BenchInput = { block: 'Anti-alias filter', sources: [{ net: 'AMP_OUT', kind: 'ac' }], analysis: { kind: 'ac', from: 10, to: 10e6 }, measures: [{ name: 'f3db', of: 'ADC_IN', kind: 'f_3db' }] };

describe('benchDeck goldens (the doc\'s five benches)', () => {
  it('story 1: the buck output filter, +5V free, SW driven and named, the load on +5V', async () => {
    const a = deck(named(task('buck-12v.json'), 'buck-12v'), RIPPLE);
    await expect(a.deck).toMatchFileSnapshot('./simulate/__snapshots__/buck-ripple.cir');
    expect(a.deck).not.toMatch(/^V_p5v /m);
    expect(a.deck).toContain('* node p5v = net +5V (left free, declared 5 V, not held)\n');
    expect(a.deck).toContain('* bench: SW driven 0-12 V 570 kHz duty 0.41667\nVB_sw sw 0 PULSE(0 12 0 10n 10n 721n 1.75439u)\n');
    expect(a.deck).toContain('RL_p5v p5v 0 5\n');
    expect(a.deck).toContain('.save v(p5v) i(l1) v(sw)\n.tran 35.1n 3m\n.options rshunt=1e12\n.end\n');
    expect(a.probes).toEqual([
      { probe: '+5V', vector: 'v(p5v)', net: '+5V', unit: 'V' },
      { probe: 'I(L1)', vector: 'i(l1)', unit: 'A' },
      { probe: 'SW', vector: 'v(sw)', net: 'SW', unit: 'V' },
    ]);
    expect(a.period).toBeCloseTo(1 / 570e3, 12);
    expect(a.warnings).toEqual([]);
    expect(a.taken).toEqual([
      '+5V left free (outputs): no ideal 5 V source holds it',
      'SW driven by the bench, ideal 0V–12V 570kHz duty 0.41667, rise and fall 10ns (in the design: C3.2, D1.K, U1.PH)',
      '+5V loaded with 5Ω',
      "tran step 35.1ns (the default: the smaller of stop/2000 and 1/50 of SW's period), from the operating point",
      'C7: ideal capacitor 22µF (no esr)',
      'C8: ideal capacitor 22µF (no esr)',
      'L1: ideal inductor 10µH (no dcr)',
      'not simulated (not selected): C3, D1, J2, R1, U1',
    ]);
    // the lint reads the bench's lines too
    expect(lint({ text: a.deck.replace('v(sw)', 'v(sx)').replace('.tran 35.1n', '.tran 35.1M'), nodes: a.nodes, ports: a.ports })).toEqual(['unknown line: .tran 35.1M 3m', '.save of nothing in the deck: v(sx)', '.save without an analysis']);
    expect(a.notes).toContain('+5V: left free: no ideal source holds it at its declared 5 V, the circuit around it sets it.');
  });

  it("story 2: the anti-alias filter's AC sweep", async () => {
    const a = deck(named(task('opamp-frontend.json'), 'opamp-frontend'), AC);
    await expect(a.deck).toMatchFileSnapshot('./simulate/__snapshots__/anti-alias-ac.cir');
    expect(a.deck).toContain('VB_amp_out amp_out 0 DC 0 AC 1\n.save v(adc_in) v(amp_out)\n.ac dec 50 10 10meg\n');
  });

  it("story 3: the buck fixture's divider at its operating point, +3V3 from P2's source", async () => {
    const a = deck(named(buck(), 'buck'), { refs: ['R1', 'R2'], analysis: { kind: 'op' }, measures: [{ name: 'fb', of: 'FB', kind: 'value' }] });
    await expect(a.deck).toMatchFileSnapshot('./simulate/__snapshots__/buck-divider-op.cir');
    expect(a.deck).toContain('V_p3v3 p3v3 0 DC 3.3\n.save v(fb)\n.op\n');
    expect(a.taken[0]).toBe('+3V3 held at 3.3 V by an ideal source (declared)');
  });

  it('story 4: the RC step, one step at 1 µs, a default step of stop/2000', async () => {
    const a = deck(named(task('opamp-frontend.json'), 'opamp-frontend'), {
      block: 'Anti-alias filter',
      sources: [{ net: 'AMP_OUT', kind: 'pulse', low: 0, high: 1, delay: 1e-6 }],
      analysis: { kind: 'tran', stop: 100e-6 },
      measures: [{ name: 'tau', of: 'ADC_IN', kind: 'when', value: 0.63212, edge: 'rise', from_time: 1e-6 }],
    });
    await expect(a.deck).toMatchFileSnapshot('./simulate/__snapshots__/anti-alias-step.cir');
    expect(a.deck).toContain('VB_amp_out amp_out 0 PULSE(0 1 1u 10n 10n 1meg 2meg)\n');
    expect(a.deck).toContain('.tran 50n 100u\n');
    expect(a.period).toBeUndefined();
  });

  it('story 7: two boards, LED1 driven through 25 Ω, the answer naming the pin on Main and the mate', async () => {
    const k = task('two-board-stack.json');
    edit(k, [{ op: 'set_param', ref: 'D1', params: { vf: '2V', current: '20mA' } }]);
    const a = deck(named(k, 'two-board-stack'), { refs: ['R4', 'D1'], sources: [{ net: 'LED1', kind: 'dc', v: 3.3, r: 25 }], analysis: { kind: 'op' }, measures: [{ name: 'i_led', of: 'I(R4)', kind: 'value' }] });
    await expect(a.deck).toMatchFileSnapshot('./simulate/__snapshots__/two-board-led.cir');
    expect(a.deck).toContain('* node led1 = net LED1 (port: J2.2, J3.2, U2.PB0; on Main, through J2-J3)\n');
    expect(a.deck).toContain('VB_led1 x_b_led1 0 DC 3.3\nRB_led1 x_b_led1 led1 25\n');
    expect(a.probes.map((p) => p.vector)).toEqual(['@r4[i]', 'v(led1)']);
    expect(a.taken[0]).toBe('LED1 driven by the bench, ideal 3.3V DC through 25Ω (in the design: J2.2, J3.2, U2.PB0 on Main, through J2–J3)');
  });
});

describe('benchDeck rules', () => {
  it('opts.free: without outputs P2 holds +5V, and probing it warns; with outputs the rail is a port', () => {
    const d = task('buck-12v.json').committedDesign();
    const { outputs: _, ...held } = RIPPLE;
    const a = deck(d, held);
    expect(a.deck).toMatch(/^V_p5v p5v 0 DC 5$/m);
    expect(a.warnings).toEqual(['+5V is held at 5 V by an ideal source, so it cannot move in this bench (its ripple is 0 by construction); list it in outputs if the selection makes it.']);
    const net = spiceNetlist(d, { refs: ['L1', 'C7', 'C8'] }, { free: [Object.values(d.nets).find((n) => n.name === '+5V')!.id] });
    if ('error' in net) throw new Error(net.error);
    expect(net.sources).toEqual([]);
    expect(net.ports.find((p) => p.net === '+5V')).toEqual({ node: 'p5v', net: '+5V', outside: ['J2.1', 'R1.1'], free: true });
  });

  it('a bench source on a supply replaces P2\'s source and says so', () => {
    const a = deck(buck().committedDesign(), { refs: ['R1', 'R2'], sources: [{ net: '+3V3', kind: 'dc', v: 3 }], analysis: { kind: 'op' } });
    expect(a.deck).not.toContain('V_p3v3');
    expect(a.deck).toContain('VB_p3v3 p3v3 0 DC 3\n');
    expect(a.taken[0]).toBe('+3V3 driven by the bench, ideal 3V DC, in place of its declared 3.3 V');
  });

  it('refuses a source on an internal net, on ground, twice on a net, and on an output', () => {
    const d = buck().committedDesign();
    const op = { kind: 'op' } as const;
    const internal = refused(d, { refs: ['R1', 'R2'], sources: [{ net: 'FB', kind: 'dc', v: 1 }, { net: 'X', kind: 'dc', v: 1 }], analysis: op });
    expect(internal.error).toBe('sources: no net "X" in this deck.');
    const buck12 = task('buck-12v.json').committedDesign();
    const inner = refused(d, { refs: ['R3', 'C5'], sources: [{ net: 'N$1', kind: 'dc', v: 1 }], analysis: op });
    expect(inner.error).toMatch(/^sources: N\$1 is internal to the selection .* a source there would short what the circuit does/);
    expect(refused(d, { refs: ['R1', 'R2'], sources: [{ net: 'GND', kind: 'dc', v: 1 }], analysis: op }).error).toMatch(/^sources: GND is ground/);
    expect(refused(d, { refs: ['R1', 'R2'], sources: [{ net: 'FB', kind: 'dc', v: 1 }, { net: 'fb', kind: 'dc', v: 2 }], analysis: op }).error).toBe('sources: FB has two sources; a net gets one driver.');
    expect(refused(buck12, { ...RIPPLE, sources: [...RIPPLE.sources!, { net: '+5V', kind: 'dc', v: 5 }] }).error).toMatch(/^sources: \+5V is in outputs/);
    expect(refused(d, { refs: ['R1', 'R2'], outputs: ['FB'], analysis: op }).error).toMatch(/^outputs: FB is not held/);
  });

  it('refuses too many points and fewer than ten periods, with the numbers', () => {
    const d = task('buck-12v.json').committedDesign();
    expect(refused(d, { ...RIPPLE, analysis: { kind: 'tran', stop: 3e-3, step: 1e-9 } }).error).toBe('analysis: tran to 3ms at a step of 1ns is 3,000,000 points; at most 2,000,000: step ≥ 1.5ns, or a shorter stop.');
    expect(refused(d, { ...RIPPLE, analysis: { kind: 'tran', stop: 10e-6 } }).error).toBe('analysis: tran to 10µs is 5.7 periods of SW (570kHz); a periodic source needs 10: stop ≥ 17.5µs.');
  });

  it('refuses unmodelled parts with get_netlist\'s list, under SIM_UNMODELLED', () => {
    const d = task('buck-12v.json').committedDesign();
    const a = refused(d, { ...RIPPLE, refs: ['U1', 'L1', 'C7', 'C8'] });
    expect(a.code).toBe('SIM_UNMODELLED');
    expect(a.unmodelled).toEqual([{ ref: 'U1', part: 'ti:TPS54331DR', why: 'ic: no model on its card (set_model)' }]);
    expect(a.error).toMatch(/^Not simulated: U1 \(ti:TPS54331DR: ic: no model on its card \(set_model\)\) has no model\./);
    // a block with a switch in it, on a design of two boards
    expect(refused(task('two-board-stack.json').committedDesign(), { block: 'LEDs and button', analysis: { kind: 'op' } })).toMatchObject({ code: 'SIM_UNMODELLED' });
  });

  it('refuses what does not read or does not fit the analysis', () => {
    const d = buck().committedDesign();
    expect(refused(d, { refs: ['R1'], analysis: { kind: 'tran' } } as never).error).toMatch(/^The bench does not read: analysis\.stop/);
    expect(refused(d, { refs: ['R1', 'R2'], analysis: { kind: 'op' }, measures: [{ name: 'r', of: 'FB', kind: 'pp' }] }).error).toMatch(/^measures: r is a pp, which a op analysis does not give/);
    expect(refused(d, { refs: ['R1', 'R2'], analysis: { kind: 'ac', from: 10, to: 1e3 } }).error).toMatch(/needs a source of kind ac/);
    expect(refused(d, { refs: ['R1', 'R2'], analysis: { kind: 'op' }, probes: ['I(R9)'] })).toMatchObject({ code: 'REF_UNKNOWN', candidates: expect.arrayContaining(['R1']) });
  });

  it('two boards by block: the LED board\'s block, +3V3 held from Main through the mate, named in nodes and taken', () => {
    const k = twoBoards();
    edit(k, [
      { op: 'mate', a: 'J2', b: 'J3', kind: 'cable' },
      { op: 'set_param', ref: 'D2', params: { vf: '2V', current: '20mA' } },
      { op: 'describe', blocks: [{ title: 'LED', refs: ['J3', 'R4', 'D2'] }] },
    ]);
    const a = deck(k.committedDesign(), { block: 'LED', board: 'LED board', analysis: { kind: 'op' }, probes: ['LED_A', '+3V3'] });
    expect(a.deck).toContain('* node p3v3 = net +3V3 (supply 3.3 V, declared; on Main, through J2-J3)\n');
    expect(a.taken).toContain('+3V3 held at 3.3 V by an ideal source (declared, made on Main, through J2–J3)');
    expect(a.warnings).toHaveLength(1);
    // driving it instead: the bench's source replaces Main's, and the answer still names the mate
    const b = deck(k.committedDesign(), { block: 'LED', board: 'LED board', sources: [{ net: '+3V3', kind: 'dc', v: 3 }], analysis: { kind: 'op' } });
    expect(b.taken[0]).toBe('+3V3 driven by the bench, ideal 3V DC, in place of its declared 3.3 V (in the design: on Main, through J2–J3)');
  });
});

/** P3 step 1b: reading ngspice's output (docs/design/simulator.md §3 "Measures", §4.1). Fixtures: simulate/fixtures/README.md. */
const fx = (name: string) => readFileSync(new URL(`./simulate/fixtures/${name}`, import.meta.url), 'utf8');
const plot = (name: string): RawPlot => {
  const r = readRaw(fx(name));
  if ('error' in r) throw new Error(r.error);
  expect(r).toHaveLength(1);
  return r[0]!;
};
/** ngspice's .meas results as printed ("ripple = 2.544373e-03 from= …"). */
const meas = (name: string) => Object.fromEntries(fx(name).trim().split('\n').map((l) => { const m = /^(\S+)\s+=\s+(\S+)/.exec(l)!; return [m[1]!, Number(m[2])]; }));
const golden = (name: string) => readFileSync(new URL(`./simulate/__snapshots__/${name}`, import.meta.url), 'utf8');
/** Agree within 0.5 %, the tolerance of these tests against ngspice's .meas (which prints 6–7 digits). */
const near = (got: number | null, want: number, rel = 5e-3) => expect(Math.abs(got! - want)).toBeLessThanOrEqual(rel * Math.abs(want));
const by = (ms: ReturnType<typeof simMeasures>) => Object.fromEntries(ms.map((m) => [m.name, m]));

describe('readRaw, the measures and the settling rule, on native ngspice output', () => {
  it('reads each fixture as made from its golden deck (title, plot, vectors)', () => {
    for (const [raw, cir, plotname] of [['buck-divider-op.raw', 'buck-divider-op.cir', 'Operating Point'], ['two-board-led.raw', 'two-board-led.cir', 'Operating Point'], ['anti-alias-ac.raw', 'anti-alias-ac.cir', 'AC Analysis'], ['anti-alias-step.raw', 'anti-alias-step.cir', 'Transient Analysis'], ['buck-ripple-3ms.raw', 'buck-ripple.cir', 'Transient Analysis']] as const) {
      const p = plot(raw);
      expect(p.title).toBe(golden(cir).split('\n')[0]!.toLowerCase());
      expect(p.plotname).toBe(plotname);
    }
    const ac = plot('anti-alias-ac.raw');
    expect(ac.complex).toBe(true);
    expect(ac.vectors.map((v) => [v.name, v.unit, v.re.length])).toEqual([['frequency', 'frequency', 301], ['v(adc_in)', 'voltage', 301], ['v(amp_out)', 'voltage', 301]]);
    expect(ac.vectors[1]!.im![0]).toBeCloseTo(-6.283182814112071e-4, 15);
  });

  it('story 3: the divider\'s operating point', () => {
    const a = deck(named(buck(), 'buck'), { refs: ['R1', 'R2'], analysis: { kind: 'op' }, measures: [{ name: 'fb', of: 'FB', kind: 'value' }] });
    expect(simMeasures(a, plot('buck-divider-op.raw').vectors)).toEqual([{ name: 'fb', of: 'FB', kind: 'value', value: 0.8052631516853489, unit: 'V' }]);
    expect(simTrace(a, plot('buck-divider-op.raw').vectors)).toEqual([]);
  });

  it('story 7, two boards: the LED\'s current and the mate-crossing net read back', () => {
    const k = task('two-board-stack.json');
    edit(k, [{ op: 'set_param', ref: 'D1', params: { vf: '2V', current: '20mA' } }]);
    const a = deck(named(k, 'two-board-stack'), { refs: ['R4', 'D1'], sources: [{ net: 'LED1', kind: 'dc', v: 3.3, r: 25 }], analysis: { kind: 'op' }, measures: [{ name: 'i_led', of: 'I(R4)', kind: 'value' }] });
    expect(a.deck).toBe(golden('two-board-led.cir'));
    const ms = by(simMeasures({ ...a, measures: [...a.measures, { name: 'v_led', of: 'LED1', kind: 'value' }] }, plot('two-board-led.raw').vectors));
    expect(ms.i_led).toMatchObject({ of: 'I(R4)', value: 3.863746086939672e-3, unit: 'A' });
    expect(ms.v_led).toMatchObject({ of: 'LED1', value: 3.203406347746423, unit: 'V' });
    // 3.3 V less 25 Ω × the current: the bench's series r is in the deck
    near(ms.v_led!.value, 3.3 - 25 * ms.i_led!.value!, 1e-9);
    expect(a.nodes.find((n) => n.node === 'led1')!.net).toBe('LED1');
    expect(a.ports.find((p) => p.net === 'LED1')!.crosses).toMatchObject({ boards: ['Main'], mates: ['J2–J3'] });
  });

  it('story 2: f-3dB and the gain at 1 kHz agree with ngspice\'s .meas; a trace in dB and degrees', () => {
    const a = deck(named(task('opamp-frontend.json'), 'opamp-frontend'), { ...AC, measures: [...AC.measures!, { name: 'g1k', of: 'ADC_IN', kind: 'gain', freq: 1e3 }, { name: 'p', of: 'ADC_IN', kind: 'at', freq: 15915.5 }, { name: 'never', of: 'ADC_IN', kind: 'when', value: 3 }] });
    const v = plot('anti-alias-ac.raw').vectors;
    const ms = by(simMeasures(a, v));
    const want = meas('anti-alias-ac.meas');
    near(ms.f3db!.value, want.f3db!, 1e-4);
    near(ms.f3db!.value, 1 / (2 * Math.PI * 1e3 * 10e-9), 1e-4);
    expect(ms.f3db!.unit).toBe('Hz');
    expect(Math.abs(ms.g1k!.value! - want.g1k!)).toBeLessThan(1e-5);
    expect(ms.p!.value).toBeCloseTo(-3.0103, 2);
    expect(ms.p!.phase).toBeCloseTo(-45, 0);
    expect(ms.never).toMatchObject({ value: null, why: 'ADC_IN never reaches 3dB (-56dB–-1.72µdB)' });
    const t = simTrace(a, v);
    expect(t.map((x) => [x.probe, x.unit, x.x.length])).toEqual([['ADC_IN', 'dB', 301], ['ADC_IN', '°', 301], ['AMP_OUT', 'dB', 301], ['AMP_OUT', '°', 301]]);
  });

  it('story 4: tau from t = 0 and from the step, and v at 51 µs, agree with ngspice\'s .meas; the trace is 400 buckets', () => {
    const a = deck(named(task('opamp-frontend.json'), 'opamp-frontend'), {
      block: 'Anti-alias filter',
      sources: [{ net: 'AMP_OUT', kind: 'pulse', low: 0, high: 1, delay: 1e-6 }],
      analysis: { kind: 'tran', stop: 100e-6 },
      measures: [
        { name: 'tau1', of: 'ADC_IN', kind: 'when', value: 0.63212, edge: 'rise', from_time: 1e-6 },
        { name: 'tau', of: 'ADC_IN', kind: 'when', value: 0.63212, edge: 'rise' },
        { name: 'v51', of: 'ADC_IN', kind: 'at', time: 51e-6 },
        { name: 'high', of: 'ADC_IN', kind: 'when', value: 5 },
        { name: 'second', of: 'ADC_IN', kind: 'when', value: 0.5, n: 2 },
        { name: 'final', of: 'ADC_IN', kind: 'avg' },
      ],
    });
    const v = plot('anti-alias-step.raw').vectors;
    const ms = by(simMeasures(a, v));
    const want = meas('anti-alias-step.meas');
    near(ms.tau!.value, want.tau!, 1e-4);
    near(ms.tau1!.value, want.tau1! - 1e-6, 1e-4); // ngspice's WHEN … FROM gives the absolute time; ours is from from_time
    near(ms.v51!.value, want.v51!, 1e-5);
    expect(ms.high).toMatchObject({ value: null, unit: 's', why: 'ADC_IN never reaches 5V (0V–1V)' });
    expect(ms.second).toMatchObject({ value: null, why: 'ADC_IN crosses 500mV only 1 time' });
    // no periodic source: the last 10 % of the run, and no settling verdict
    expect(ms.final!.over![0]).toBeCloseTo(90e-6, 15);
    expect(ms.final!.over![1]).toBeCloseTo(100e-6, 15);
    expect(ms.final!.settled).toBeUndefined();
    near(ms.final!.value, 1, 1e-3);
    const t = simTrace(a, v);
    expect(t.map((x) => [x.probe, x.unit, x.x.length])).toEqual([['ADC_IN', 'V', 400], ['AMP_OUT', 'V', 400]]);
    expect(Math.max(...t[1]!.max)).toBe(1);
    expect(t[1]!.min[0]).toBe(0);
  });

  it('story 1: at 3 ms the ripple agrees with .meas but the ring is not settled; at 10 ms it is, 2.55 mV', () => {
    const d = named(task('buck-12v.json'), 'buck-12v');
    const run = (stop: number, file: string) => {
      const a = deck(d, { ...RIPPLE, analysis: { kind: 'tran', stop }, measures: [...RIPPLE.measures!, { name: 'mean', of: '+5V', kind: 'avg' }, { name: 'vrms', of: '+5V', kind: 'rms' }] });
      const ms = by(simMeasures(a, plot(`${file}.raw`).vectors));
      const want = meas(`${file}.meas`);
      near(ms.ripple!.value, want.ripple!);
      near(ms.mean!.value, want.mean!, 1e-5); // 12 µV of 5 V at 3 ms: .meas prints 7 digits and its window starts 0.4 ns later
      near(ms.vrms!.value, want.vrms!, 1e-5);
      expect(ms.ripple!.over![1]! - ms.ripple!.over![0]!).toBeCloseTo(1 / 570e3, 12);
      // the fixture keeps +5V only
      expect(ms.i_ripple).toMatchObject({ value: null, why: 'ngspice returned no vector i(l1)' });
      return ms;
    };
    const at3 = run(3e-3, 'buck-ripple-3ms');
    // the period before agrees within 1 % (2.3227 mV against 2.3149 mV), so only the second test sees the ring
    expect(Math.abs(meas('buck-ripple-3ms.meas').ripple0! / meas('buck-ripple-3ms.meas').ripple! - 1)).toBeLessThan(0.01);
    expect(at3.ripple!.settled).toBe(false);
    expect(at3.ripple!.note).toMatch(/^not settled \(the mean of \+5V over one period still moves by \d+(\.\d+)?mV across the last 300µs: a slow ring or drift\): run longer \(stop ≥ 6ms\)$/);
    expect(at3.mean!.settled).toBe(false);
    const at10 = run(10e-3, 'buck-ripple-10ms');
    expect(at10.ripple!.settled).toBe(true);
    expect(at10.mean!.settled).toBe(true);
    near(at10.ripple!.value, 2.55e-3, 0.01);
  });

  it('the settling rule on a synthetic decaying sine', () => {
    const T = 1e-3;
    const built = (stop: number): Parameters<typeof simMeasures>[0] => ({ probes: [{ probe: 'X', vector: 'v(x)', net: 'X', unit: 'V' }], measures: [{ name: 'pp', of: 'X', kind: 'pp' }], analysis: { kind: 'tran', stop }, period: T });
    const run = (stop: number, f: (t: number) => number): ReturnType<typeof simMeasures>[0] => {
      const n = Math.round(stop / T) * 100;
      const time = Float64Array.from({ length: n + 1 }, (_, k) => (k * stop) / n);
      const v: SimVector[] = [{ name: 'time', unit: 'time', re: time }, { name: 'v(x)', unit: 'voltage', re: time.map(f) }];
      return simMeasures(built(stop), v)[0]!;
    };
    const w = (t: number) => 2 * Math.PI * (t / T);
    // the ripple itself still decays (tau 5 ms): at 20 ms the two periods differ by 20 %
    const decaying = (t: number) => 1 + 0.01 * (1 + 10 * Math.exp(-t / 5e-3)) * Math.sin(w(t));
    expect(run(20e-3, decaying)).toMatchObject({ settled: false, note: expect.stringMatching(/^not settled \(\d.* over the period before\): run longer \(stop ≥ 40ms\)$/) });
    expect(run(100e-3, decaying).settled).toBe(true);
    near(run(100e-3, decaying).value, 0.02, 1e-3);
    // a steady ripple on a slow ring (tau 20 ms, 30 ms period): each period's pp agrees, the mean moves
    const ring = (t: number) => 1 + 0.01 * Math.sin(w(t)) + 0.05 * Math.exp(-t / 20e-3) * Math.sin(t * 2 * Math.PI / 30e-3);
    const early = run(60e-3, ring);
    expect(early.value).toBeCloseTo(0.02, 3);
    expect(early).toMatchObject({ settled: false, note: expect.stringMatching(/the mean of X over one period still moves by/) });
    expect(run(400e-3, ring).settled).toBe(true);
    // a window with no period before it
    expect(simMeasures({ ...built(20e-3), measures: [{ name: 'pp', of: 'X', kind: 'pp', from_time: 0, to_time: 1e-3 }] }, [{ name: 'time', unit: 'time', re: Float64Array.from([0, 1e-3, 2e-3]) }, { name: 'v(x)', unit: 'voltage', re: Float64Array.from([0, 1, 0]) }])[0]).toMatchObject({ value: 1, settled: false, note: 'not settled: there is no period before the window to compare; run longer (stop ≥ 4ms)' });
  });

  it('readRaw refuses what does not read', () => {
    const text = fx('anti-alias-ac.raw');
    const refuse = (t: string) => {
      const r = readRaw(t);
      if (!('error' in r)) throw new Error('read');
      expect(r.code).toBe('SIM_ENGINE');
      return r.error;
    };
    const lines = text.split('\n');
    expect(refuse(lines.slice(0, 11 + 3 * 150 + 1).join('\n'))).toBe('The raw file does not read: line 462: the file ends after 150 of 301 points.');
    expect(refuse(lines.slice(0, 11 + 3 * 150 + 1).join('\n') + '\n1\t')).toMatch(/line 463: expected point 150/);
    expect(refuse(text.split('\n').slice(0, 8).join('\n'))).toMatch(/expected variable 0 of 3/);
    expect(refuse(text.replace('9.999996042159810e-01,-6.283182814112071e-04', '9.99x,-6.2e-04'))).toMatch(/line 14: "9\.99x,-6\.2e-04" is not a complex number/);
    expect(refuse(text.replace('Flags: complex', 'Flags: real'))).toMatch(/is not a real number/);
    expect(refuse(text.replace('Values:', 'Binary:'))).toMatch(/a binary raw file \(set SPICE_ASCIIRAWFILE=1\)/);
    expect(refuse(text.replace('No. Points: 301', 'No. Points: 302'))).toMatch(/ends after 301 of 302 points/);
    expect(refuse('')).toMatch(/no plot/);
    expect(refuse('hello')).toMatch(/expected a header line/);
    // two analyses: two plots
    const two = readRaw(fx('buck-divider-op.raw') + fx('two-board-led.raw'));
    expect('error' in two ? two.error : two.map((p) => p.vectors.map((v) => v.name))).toEqual([['v(fb)'], ['v(led1)', 'i(@r4[i])']]);
  });

  it('engineError maps ngspice\'s messages to the design\'s nets', () => {
    const op = { kind: 'op' } as const;
    const rc = deck(named(task('opamp-frontend.json'), 'opamp-frontend'), { ...AC, analysis: op, sources: [{ net: 'AMP_OUT', kind: 'dc', v: 1 }], measures: [] });
    expect(engineError(fx('no-dc-path.log'), rc.nodes)).toMatchObject({ code: 'SIM_NO_DC_PATH', error: 'Net AMP_OUT has no DC path to ground in this bench: drive it, load it, or select the part that does.', log: expect.arrayContaining(['Warning: singular matrix:  check node amp_out']) });
    const div = deck(named(buck(), 'buck'), { refs: ['R1', 'R2'], analysis: op });
    const short = engineError(fx('sources-shorted.log'), div.nodes)!;
    expect(short).toMatchObject({ code: 'SIM_SOURCES_SHORTED', error: 'Two sources hold the same net: +3V3 (its declared supply and another); give the net one driver.' });
    expect(short.log.length).toBeLessThanOrEqual(20);
    expect(engineError(fx('no-model.log'), div.nodes)).toMatchObject({ code: 'SIM_DECK', error: "ngspice refused the deck: warning, can't find model 'dm_nope' from line. This is a fault of 4k7's deck or of a part's model, not of the bench." });
    expect(engineError('Error: Transient op failed, timestep too small\nrun simulation(s) aborted', div.nodes)).toMatchObject({ code: 'SIM_NO_CONVERGENCE', error: 'ngspice found no solution: Error: Transient op failed, timestep too small.' });
    expect(engineError("Warning: can't parse 'vd': ignored\nNote: No compatibility mode selected!", div.nodes)).toBeUndefined();
  });
});
