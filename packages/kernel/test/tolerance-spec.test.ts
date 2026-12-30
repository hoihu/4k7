import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design, SpecAnswer, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';

/** P1 step 4: the spec's band verifiers (docs/design/tolerances.md §3, "The spec and the finding"). */

const tasks = new URL('../../agent/eval/tasks/', import.meta.url);
const json = <T>(f: string) => JSON.parse(readFileSync(new URL(f, tasks), 'utf8')) as T;
/** A golden brief's design with its scripted design_edit transactions applied, without the ops in `skip`. */
function brief(file: string, strip: (op: Record<string, unknown>) => Record<string, unknown> = (op) => op): Kernel {
  const task = json<{ design?: string; script?: { type: string; name?: string; input?: Transaction }[][] }>(file);
  const k = new Kernel(task.design ? json<Design>(task.design) : undefined);
  for (const turn of task.script ?? []) {
    for (const b of turn) {
      if (b.type !== 'tool_use' || b.name !== 'design_edit') continue;
      const input = { ...b.input!, ops: b.input!.ops.map((op) => strip(op as never)) } as Transaction;
      expect(k.transact(input).status).not.toBe('rejected');
    }
  }
  k.accept();
  return k;
}
const edit = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'edit', ops } as never);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const spec = (k: Kernel) => k.query({ op: 'get_spec' }) as SpecAnswer;
const item = (k: Kernel, text: string) => spec(k).items.find((x) => x.text === text)!;
/** The buck brief as its script stood before this step: no tolerance on R1 and R2. */
const buck = () =>
  brief('buck-12v.json', (op) => {
    if (op.op !== 'add_part' || (op.refdes !== 'R1' && op.refdes !== 'R2')) return op;
    const { tolerance: _t, ...params } = op.params as Record<string, string>;
    return { ...op, params };
  });
const rail = (min: number, max: number, extra: Record<string, unknown> = {}) => ({ op: 'specify', text: '5 V rail ±2 %', quote: '5 V rail ±2 %', verify: [{ kind: 'measure', of: 'net.voltage', net: '+5V', min, max, ...extra }] });
const tol = (t: string) => [{ op: 'set_param', ref: 'R1', params: { tolerance: t } }, { op: 'set_param', ref: 'R2', params: { tolerance: t } }];
const vref = (min?: number, max?: number) => ({ op: 'set_regulation', ref: 'U1', pin: 'VSNS', v: 0.8, ...(min !== undefined ? { min, max } : {}) });

describe('the buck golden brief', () => {
  it('holds its 5 V rail item with R1 and R2 at 0.5 % and the TPS54331\'s reference from its card', () => {
    const it = item(brief('buck-12v.json'), 'A 5 V rail');
    expect(it.status).toBe('verified');
    expect(it.verify[0]!.why).toMatch(/^\+5V is 4\.77–5\.2 V worst case/);
  });
});

describe('net.voltage with the band of the divider that makes the rail', () => {
  it('the done-when: 5 % resistors against 4.90–5.10 V are flagged, and the message names 1 %', () => {
    const k = buck();
    edit(k, [vref(), ...tol('5%'), rail(4.9, 5.1)]);
    const it = item(k, '5 V rail ±2 %');
    expect(it.status).toBe('violated');
    const why = it.verify[0]!.why;
    expect(why).toContain('+5V is 4.59–5.42 V worst case (RSS 4.69–5.28 V)');
    expect(why).toContain('U1.VSNS 0.8 V (U1.VSNS has no min/max on its card (set_regulation): taken as exact)');
    expect(why).toContain('R1 52.3 kΩ ±5 % (stated)');
    expect(why).toContain('wanted 4.9–5.1 V');
    expect(why).toContain('with R1 and R2 at 1 % (set_param tolerance) it is 4.9–5.07 V, then still to be confirmed: U1.VSNS taken as exact (set_regulation from the datasheet)');
    const f = k.diagnostics().find((x) => x.code === 'SPEC.VIOLATED' && x.entities[0] === it.id)!;
    expect(f.entities).toEqual([it.id, 'net:+5V', 'U1', 'R1', 'R2']);
  });

  it('at 1 % holds with a reference given, and is unknown with the reference taken as exact', () => {
    const k = buck();
    edit(k, [...tol('1%'), vref(0.792, 0.808)]);
    const it = item(k, 'A 5 V rail');
    expect(it.status).toBe('verified');
    expect(it.verify[0]!.why).toMatch(/^\+5V is 4\.85–5\.12 V worst case .* inside 4\.75–5\.25 V$/);
    edit(k, [vref()]);
    const now = item(k, 'A 5 V rail');
    expect(now.status).toBe('unverified');
    expect(now.verify[0]).toMatchObject({ result: 'unknown', why: expect.stringContaining('but U1.VSNS taken as exact (set_regulation from the datasheet)') });
  });

  it('names a tolerance taken from the series, where none is set', () => {
    const k = buck();
    const it = item(k, 'A 5 V rail');
    // the card's 0.772–0.828 V and R1 at 1 % (E96), R2 at 5 % (E24): 4.58–5.43 V
    expect(it.status).toBe('violated');
    expect(it.verify[0]!.why).toContain('U1.VSNS 0.8 V ±3.5 % (its card)');
    expect(it.verify[0]!.why).toContain('R2 10 kΩ ±5 % (no tolerance set: 10k is in E24, so taken at 5 %)');
    expect(it.verify[0]!.why).toContain('with R1 and R2 at 0.5 % (set_param tolerance) it is 4.77–5.2 V');
  });

  it('on basis rss gives the narrower verdict', () => {
    const k = buck();
    edit(k, tol('1%'));
    expect(item(k, 'A 5 V rail').status).toBe('violated');
    const id = item(k, 'A 5 V rail').id;
    edit(k, [{ op: 'specify', id, quote: 'RSS is fine for the rail', verify: [{ kind: 'measure', of: 'net.voltage', net: '+5V', min: 4.75, max: 5.25, basis: 'rss' }] }]);
    const it = item(k, 'A 5 V rail');
    expect(it.status).toBe('verified');
    expect(it.verify[0]).toMatchObject({ basis: 'rss', why: expect.stringContaining('RSS (worst case 4.73–5.25 V)') });
  });

  it('refuses basis on a measure without a band, and a changed basis on a user\'s item without their words', () => {
    const k = buck();
    const r = k.transact({ summary: 'x', ops: [{ op: 'specify', text: 'Board width', verify: [{ kind: 'measure', of: 'board.width_mm', max: 50, basis: 'rss' }] }] } as never);
    expect(r.rejection?.message).toContain('basis is only for net.voltage, led.current, net.rc_time');
    const id = item(k, 'A 5 V rail').id;
    const r2 = k.transact({ summary: 'x', ops: [{ op: 'specify', id, verify: [{ kind: 'measure', of: 'net.voltage', net: '+5V', min: 4.75, max: 5.25, basis: 'rss' }] }] } as never);
    expect(r2.status).toBe('rejected');
  });
});

describe('led.current and net.rc_time', () => {
  function bench(): Kernel {
    const k = new Kernel();
    edit(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '150', tolerance: '5%' } },
      { op: 'add_part', part: 'generic:LED', refdes: 'D1', params: { vf: '2V' } },
      { op: 'connect', pins: ['R1.1'], net: '+5V' },
      { op: 'connect', pins: ['R1.2', 'D1.A'], net: 'LED_A' },
      { op: 'connect', pins: ['D1.K'], net: 'GND' },
      { op: 'set_net', net: '+5V', voltage: 5 },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '100k', tolerance: '1%' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '1uF', dielectric: 'X7R' } },
      { op: 'connect', pins: ['R2.1'], net: '+5V' },
      { op: 'connect', pins: ['R2.2', 'C1.1'], net: 'EN' },
      { op: 'connect', pins: ['C1.2'], net: 'GND' },
    ]);
    return k;
  }

  it('holds an LED\'s current, unknown with its supply taken as exact, and keeps the verifier through a rename', () => {
    const k = bench();
    edit(k, [{ op: 'specify', text: 'Status LED at 15–25 mA', quote: 'the status LED at 15–25 mA', verify: [{ kind: 'measure', of: 'led.current', part: 'D1', min: 0.015, max: 0.025 }] }]);
    let it = item(k, 'Status LED at 15–25 mA');
    expect(it.status).toBe('unverified');
    expect(it.verify[0]!.why).toContain("D1's current is 17.8–22.5 mA worst case");
    expect(it.verify[0]!.why).toContain('D1 2 V ±10 % (no tolerance set: Vf taken at 10 %)');
    expect(it.verify[0]!.why).toContain('+5V has no regulator band: its declared 5 V taken as exact');
    edit(k, [{ op: 'rename', ref: 'D1', refdes: 'D7' }]);
    it = item(k, 'Status LED at 15–25 mA');
    expect(it.verify[0]).toMatchObject({ part: 'D7', why: expect.stringContaining("D7's current is") });
    const r = k.transact({ summary: 'x', ops: [{ op: 'specify', text: 'R as LED', verify: [{ kind: 'measure', of: 'led.current', part: 'R1', min: 0.01 }] }] } as never);
    expect(r.rejection?.message).toContain('R1 is not an LED');
  });

  it('flags an RC node outside its range and names a 10 % capacitor', () => {
    const k = bench();
    edit(k, [{ op: 'specify', text: 'EN rises after at least 80 ms', quote: 'EN rises after at least 80 ms', verify: [{ kind: 'measure', of: 'net.rc_time', net: 'EN', min: 0.08 }] }]);
    const it = item(k, 'EN rises after at least 80 ms');
    expect(it.status).toBe('violated');
    expect(it.verify[0]!.why).toContain("EN's time constant is 79.2–121 ms worst case");
    expect(it.verify[0]!.why).toContain('C1 1 µF ±20 % (no tolerance set: taken at 20 %)');
    expect(it.verify[0]!.why).toContain('with C1 at 10 % (set_param tolerance) it is 89.1–111 ms');
    expect(it.verify[0]!.why).toContain('DC bias is not counted');
  });

  it('is unknown on a net that is not an RC node', () => {
    const k = bench();
    edit(k, [{ op: 'specify', text: 'tau', verify: [{ kind: 'measure', of: 'net.rc_time', net: 'LED_A', max: 1 }] }]);
    expect(item(k, 'tau').verify[0]).toMatchObject({ result: 'unknown', why: expect.stringContaining('LED_A is not an RC node') });
  });
});

describe('band verifiers on the two-board stack', () => {
  it('evaluates an led.current item on D1 (LED board) from +3V3\'s band on the main board', () => {
    const k = brief('two-board-stack.json');
    edit(k, [{ op: 'specify', text: 'LED1 at 2–6 mA', quote: 'LED1 at 2–6 mA', verify: [{ kind: 'measure', of: 'led.current', part: 'D1', min: 0.002, max: 0.006 }] }]);
    expect(item(k, 'LED1 at 2–6 mA').verify[0]).toMatchObject({ result: 'unknown', why: "D1 has no vf: set it from the LED's datasheet" });
    edit(k, [{ op: 'set_param', ref: 'D1', params: { vf: '2V', tolerance: '5%' } }, { op: 'set_param', ref: 'R4', params: { tolerance: '1%' } }]);
    const it = item(k, 'LED1 at 2–6 mA');
    expect(it.status).toBe('verified');
    expect(it.verify[0]!.why).toContain("U2.PB0 3.3 V ±2 % (driven from U2.PB0, on U2's supply: +3V3's band from U1)");
    expect(it.verify[0]!.why).toContain("U2.PB0's own drop is not counted");
    // the brief's own rail item still holds: the MCP1700's 3.234–3.366 V inside 3.135–3.465 V
    expect(spec(k).items.find((x) => x.text.startsWith('The main board'))!.status).toBe('verified');
  });
});
