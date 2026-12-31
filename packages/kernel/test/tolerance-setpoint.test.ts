import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design, Diagnostic, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';

/** P1 step 7: SEM.SETPOINT, a rail declared outside the band its own divider or regulator makes (docs/design/tolerances.md §3). */

const tasks = new URL('../../agent/eval/tasks/', import.meta.url);
const json = <T>(f: string) => JSON.parse(readFileSync(new URL(f, tasks), 'utf8')) as T;
/** A golden brief's design with its scripted design_edit transactions applied. */
function brief(file: string): Kernel {
  const task = json<{ design?: string; script?: { type: string; name?: string; input?: Transaction }[][] }>(file);
  const k = new Kernel(task.design ? json<Design>(task.design) : undefined);
  for (const turn of task.script ?? []) for (const b of turn) if (b.type === 'tool_use' && b.name === 'design_edit') expect(k.transact(b.input!).status).not.toBe('rejected');
  k.accept();
  return k;
}
const edit = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'edit', ops } as never);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const setpoint = (k: Kernel): Diagnostic[] => k.state().diagnostics.filter((x) => x.code === 'SEM.SETPOINT');

describe('SEM.SETPOINT on the buck brief (TPS54331, R1/R2 on +5V)', () => {
  it('warns when R1/R2 make 3.3 V on a net declared 5 V, naming the parts, the band and each input\'s source', () => {
    const k = brief('buck-12v.json');
    edit(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k', tolerance: '1%' } }, { op: 'set_param', ref: 'R2', params: { tolerance: '1%' } }]);
    const [w, ...more] = setpoint(k);
    expect(more).toEqual([]);
    expect(w).toMatchObject({ severity: 'warning', entities: ['net:+5V', 'U1', 'R1', 'R2'] });
    expect(w!.message).toBe(
      "+5V is declared 5 V, but R1/R2 with U1's 0.8 V reference make 3.33 V (3.16–3.5 V worst case) from U1.VSNS 0.8 V ±3.5 % (its card), R1 31.6 kΩ ±1 % (stated) and R2 10 kΩ ±1 % (stated). " +
        'Change the divider for 5 V (calc divider vout 5 vref 0.8), or correct the declared voltage (set_net voltage) if +5V really is 3.33 V.',
    );
  });

  it('gives none inside the band: the brief at 5 % (4.43–5.61 V), at 0.5 %, and a net with no voltage declared', () => {
    const k = brief('buck-12v.json');
    expect(setpoint(k)).toEqual([]);
    edit(k, [{ op: 'set_param', ref: 'R1', params: { tolerance: '5%' } }, { op: 'set_param', ref: 'R2', params: { tolerance: '5%' } }]);
    expect(setpoint(k)).toEqual([]);
    // the wrong divider, but nothing declared to hold it against
    edit(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' } }, { op: 'set_net', net: '+5V', voltage: null }]);
    expect(setpoint(k)).toEqual([]);
  });

  it('a reference with no spread still compares its band, and the message says it was taken as exact', () => {
    const k = brief('buck-12v.json');
    const d = k.committedDesign();
    const card = d.parts['ti:TPS54331DR']!;
    d.parts['ti:TPS54331DR'] = { ...card, pins: card.pins.map((p) => (p.regulates ? { ...p, regulates: { v: 0.8 } } : p)) };
    k.load(d);
    edit(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' } }]);
    const [w] = setpoint(k);
    expect(w!.message).toContain('from U1.VSNS 0.8 V (U1.VSNS has no min/max on its card (set_regulation): taken as exact)');
  });
});

describe('SEM.SETPOINT on a fixed regulator and with no circuit', () => {
  function ldo(): Kernel {
    const k = new Kernel();
    edit(k, [
      { op: 'add_part', part: 'ams:AMS1117-3.3', refdes: 'U1' },
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } },
      { op: 'connect', pins: ['U1.VIN'], net: '+12V' },
      { op: 'connect', pins: ['U1.VOUT', 'R1.1'], net: '+3V3' },
      { op: 'connect', pins: ['U1.GND', 'R1.2'], net: 'GND' },
      { op: 'set_net', net: '+12V', voltage: 12 },
      { op: 'set_net', net: '+3V3', voltage: 3.3 },
    ]);
    return k;
  }

  it('warns on an AMS1117-3.3 whose output is declared 5 V', () => {
    const k = ldo();
    expect(setpoint(k)).toEqual([]);
    edit(k, [{ op: 'set_net', net: '+3V3', voltage: 5 }]);
    const [w] = setpoint(k);
    expect(w).toMatchObject({ entities: ['net:+3V3', 'U1'] });
    expect(w!.message).toBe(
      '+3V3 is declared 5 V, but U1 makes 3.3 V (3.25–3.35 V worst case) from U1.VOUT 3.3 V ±1.5 % (its card). ' +
        'Use a regulator that makes 5 V, or correct the declared voltage (set_net voltage) if +3V3 really is 3.3 V.',
    );
  });

  it('gives none on a declared net that no recognised circuit makes', () => {
    const k = ldo();
    edit(k, [{ op: 'set_net', net: '+12V', voltage: 24 }]);
    expect(setpoint(k)).toEqual([]);
  });
});

describe('SEM.SETPOINT on the two-board stack', () => {
  it('warns once on +3V3, made by U1 on the main board and declared across the mate, naming the board', () => {
    const k = brief('two-board-stack.json');
    expect(setpoint(k)).toEqual([]);
    edit(k, [{ op: 'set_net', net: '+3V3', voltage: 5 }]);
    const ws = setpoint(k);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.message).toMatch(/^\+3V3 is declared 5 V, but U1 \(on Main\) makes 3\.3 V \(3\.23–3\.37 V worst case\)/);
  });
});
