import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BenchInput, Design, Transaction } from '@4k7/schema';
import { Kernel, benchDeck, spiceNetlist, type BenchDeck } from '../src/index.ts';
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
