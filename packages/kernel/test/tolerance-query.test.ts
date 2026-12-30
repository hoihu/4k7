import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design, Transaction } from '@4k7/schema';
import { Kernel, dividerBand, ledBand, pctBand, rcBand } from '../src/index.ts';

/** P1 step 3: the recogniser and get_tolerances (docs/design/tolerances.md §3). */

const tasks = new URL('../../agent/eval/tasks/', import.meta.url);
const json = <T>(f: string) => JSON.parse(readFileSync(new URL(f, tasks), 'utf8')) as T;
/** A golden brief's design with its scripted design_edit transactions applied. */
function brief(file: string): Kernel {
  const task = json<{ design?: string; script?: { type: string; name?: string; input?: Transaction }[][] }>(file);
  const k = new Kernel(task.design ? json<Design>(task.design) : undefined);
  // the buck brief as it was written before it set R1 and R2 to 0.5 %, so the series rule is what is read
  const bare = (op: Record<string, unknown>) => {
    if (op.op !== 'add_part' || !op.params || !/^R[12]$/.test(String(op.refdes))) return op;
    const { tolerance: _t, ...params } = op.params as Record<string, string>;
    return { ...op, params };
  };
  for (const turn of task.script ?? []) for (const b of turn) if (b.type === 'tool_use' && b.name === 'design_edit') expect(k.transact({ ...b.input!, ops: b.input!.ops.map((op) => bare(op as never)) } as Transaction).status).not.toBe('rejected');
  k.accept();
  return k;
}
const edit = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'edit', ops } as never);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};

interface Input { name: string; ref: string; value: number; min: number; max: number; from: string; why: string }
interface Answer {
  circuits: { kind: string; at: string; parts: string[]; boards?: string[]; voltage?: Value; current?: Value; tau?: Value; inputs: Input[]; exact?: string[]; notes?: string[] }[];
  not_analysed: { kind: string; at: string; parts: string[]; boards?: string[]; why: string }[];
}
interface Value { typ: number; worst: [number, number]; rss: [number, number] }
const tolerances = (k: Kernel, board?: string) => k.query({ op: 'get_tolerances', ...(board ? { board } : {}) }) as Answer;
const close = (got: number[], want: number[]) => got.forEach((g, i) => expect(g).toBeCloseTo(want[i]!, 3));

describe('get_tolerances on the buck brief', () => {
  it('finds the divider from U1.VSNS with its reference band; R1 at 1 % (E96 only), R2 at 5 % (E24)', () => {
    const k = brief('buck-12v.json');
    const div = tolerances(k).circuits.find((c) => c.kind === 'divider')!;
    expect(div).toMatchObject({ at: '+5V', parts: ['U1', 'R1', 'R2'] });
    expect(div.inputs.map((i) => [i.name, i.ref, i.from])).toEqual([['Vref', 'U1.VSNS', 'card'], ['Rt', 'R1', 'series'], ['Rb', 'R2', 'series']]);
    expect(div.inputs[1]!.why).toContain('only in E96, so taken at 1 %');
    expect(div.inputs[2]!.why).toContain('in E24, so taken at 5 %');
    expect(div.exact).toBeUndefined();
    const want = dividerBand({ typ: 0.8, lo: 0.772, hi: 0.828 }, pctBand(52.3e3, 1), pctBand(10e3, 5));
    expect(div.voltage!.typ).toBeCloseTo(4.984, 3);
    close(div.voltage!.worst, want.worst);
    // the band the power tree gives the rail it makes
    const rail = (k.query({ op: 'get_power_tree' }) as { rails: { net: string; band?: { min: number; max: number } }[] }).rails;
    expect(rail.find((r) => r.net === '+5V')!.band).toEqual({ typ: 4.984, min: Number(want.worst[0].toPrecision(4)), max: Number(want.worst[1].toPrecision(4)) });
    expect(rail.find((r) => r.net === '+12V')!.band).toBeUndefined();
  });

  it('takes a stated tolerance first', () => {
    const k = brief('buck-12v.json');
    edit(k, [{ op: 'set_param', ref: 'R2', params: { tolerance: '1%' } }]);
    const rb = tolerances(k).circuits.find((c) => c.kind === 'divider')!.inputs[2]!;
    expect(rb).toMatchObject({ from: 'stated', min: 9900, max: 10100 });
  });

  /** The brief's design with the TPS54331's VSNS card stripped of its reference. */
  function withoutRegulates(): Kernel {
    const d = brief('buck-12v.json').committedDesign();
    const card = d.parts['ti:TPS54331DR']!;
    d.parts['ti:TPS54331DR'] = { ...card, pins: card.pins.map(({ regulates: _r, ...p }) => p) };
    const k = new Kernel();
    k.load(d);
    return k;
  }

  it('without regulates, finds it from a recorded calc divider, its Vref taken as exact and flagged', () => {
    const k = withoutRegulates();
    const calc = { fn: 'divider', args: { vout: 5, vref: 0.8 }, result: { r_top: '52.3k', r_bottom: '10k', vout_actual: 4.984 } };
    edit(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '52.3k' }, calc }]);
    const div = tolerances(k).circuits.find((c) => c.kind === 'divider')!;
    expect(div.inputs[0]).toMatchObject({ name: 'Vref', ref: 'U1.VSNS', value: 0.8, min: 0.8, max: 0.8, from: 'exact' });
    expect(div.inputs[0]!.why).toContain('calc divider recorded on R1');
    expect(div.exact).toEqual(['U1.VSNS']);
    // the doc's mixed grades, the reference exact: 4.745–5.249 V
    close(div.voltage!.worst, dividerBand(pctBand(0.8), pctBand(52.3e3, 1), pctBand(10e3, 5)).worst);
  });

  it('without regulates or a calc, lists the divider as not analysed and says how to give it a reference', () => {
    const a = tolerances(withoutRegulates());
    expect(a.circuits.some((c) => c.kind === 'divider')).toBe(false);
    expect(a.not_analysed).toContainEqual({ kind: 'divider', at: '+5V', parts: ['U1', 'R1', 'R2'], why: expect.stringContaining('U1.VSNS has no reference voltage on its card') });
  });

  it('lists a divider of three resistors as not analysed, with why', () => {
    const k = brief('buck-12v.json');
    edit(k, [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '100k' } }, { op: 'connect', pins: ['R9.1', 'U1.VSNS'] }, { op: 'connect', pins: ['R9.2', 'R2.2'] }]);
    const a = tolerances(k);
    expect(a.circuits.some((c) => c.kind === 'divider')).toBe(false);
    expect(a.not_analysed).toContainEqual({ kind: 'divider', at: 'FB', parts: ['U1', 'R1', 'R2', 'R9'], why: 'FB has 3 resistors: only a divider of two (one to the output, one to ground) is analysed' });
  });
});

describe('get_tolerances: an LED and an RC node', () => {
  function bench(): Kernel {
    const k = new Kernel();
    edit(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '150' } },
      { op: 'add_part', part: 'generic:LED', refdes: 'D1', params: { vf: '2V' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '100k', tolerance: '1%' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '1uF', dielectric: 'X7R' } },
      { op: 'connect', pins: ['R1.1', 'R2.1'], net: '+5V' },
      { op: 'connect', pins: ['R1.2', 'D1.A'], net: 'LED_A' },
      { op: 'connect', pins: ['R2.2', 'C1.1'], net: 'EN' },
      { op: 'connect', pins: ['D1.K', 'C1.2'], net: 'GND' },
      { op: 'set_net', net: '+5V', voltage: 5 },
    ]);
    return k;
  }

  it('gives an LED\'s current band, the rail without a band of its own taken as exact', () => {
    const led = tolerances(bench()).circuits.find((c) => c.kind === 'led')!;
    expect(led).toMatchObject({ at: 'D1', parts: ['D1', 'R1'], exact: ['+5V'] });
    expect(led.inputs.map((i) => [i.name, i.from])).toEqual([['Vs', 'exact'], ['Vf', 'default'], ['R', 'series']]);
    const want = ledBand(pctBand(5), pctBand(2, 10), pctBand(150, 5));
    expect(led.current!.typ).toBeCloseTo(0.02, 6);
    close(led.current!.worst, want.worst);
  });

  it('gives an RC node\'s τ with its band, and says DC bias is not counted', () => {
    const rc = tolerances(bench()).circuits.find((c) => c.kind === 'rc')!;
    expect(rc).toMatchObject({ at: 'EN', parts: ['R2', 'C1'], notes: [expect.stringContaining('DC bias')] });
    expect(rc.tau!.typ).toBeCloseTo(0.1, 6);
    close(rc.tau!.worst, rcBand(pctBand(100e3, 1), pctBand(1e-6, 20)).worst); // 79.2–121 ms
    // a capacitor's stated tolerance is read
    const k = bench();
    edit(k, [{ op: 'set_param', ref: 'C1', params: { tolerance: '10%' } }]);
    close(tolerances(k).circuits.find((c) => c.kind === 'rc')!.tau!.worst, [0.0891, 0.1111]);
  });
});

describe('get_tolerances on the two-board stack', () => {
  it('lists D1 as not analysed without vf, and with it drives it from U2.PB0 at +3V3\'s band across the mate', () => {
    const k = brief('two-board-stack.json');
    expect(tolerances(k).not_analysed).toContainEqual({ kind: 'led', at: 'D1', parts: ['D1', 'R4'], boards: ['LED board'], why: "D1 has no vf: set it from the LED's datasheet" });
    edit(k, [{ op: 'set_param', ref: 'D1', params: { vf: '2V' } }]);
    const a = tolerances(k);
    const led = a.circuits.find((c) => c.at === 'D1')!;
    expect(led).toMatchObject({ kind: 'led', parts: ['D1', 'R4'], boards: ['LED board'], notes: ["U2.PB0's own drop is not counted"] });
    expect(led.inputs[0]).toMatchObject({ name: 'Vs', ref: 'U2.PB0', value: 3.3, min: 3.234, max: 3.366, from: 'card' });
    expect(led.inputs[0]!.why).toContain("+3V3's band from U1");
    close(led.current!.worst, ledBand({ typ: 3.3, lo: 3.234, hi: 3.366 }, pctBand(2, 10), pctBand(330, 5)).worst);
    expect(a.circuits.find((c) => c.kind === 'regulator')).toMatchObject({ at: '+3V3', parts: ['U1'], boards: ['Main'] });
  });

  it('board filters the list: the LED board\'s circuits, the main board\'s rail', () => {
    const k = brief('two-board-stack.json');
    edit(k, [{ op: 'set_param', ref: 'D1', params: { vf: '2V' } }]);
    const led = tolerances(k, 'LED board');
    expect(led.circuits.map((c) => c.at)).toEqual(['D1']);
    expect(led.not_analysed.map((c) => c.at)).toEqual(['D2']);
    const main = tolerances(k, 'Main');
    expect(main.circuits.map((c) => c.at)).toEqual(['+3V3']);
    expect(main.not_analysed).toEqual([]);
    expect(k.query({ op: 'get_tolerances', board: 'Nope' })).toMatchObject({ code: 'BOARD_UNKNOWN', boards: ['Main', 'LED board'] });
  });
});
