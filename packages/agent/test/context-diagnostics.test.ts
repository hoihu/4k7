import { describe, expect, it } from 'vitest';
import { countDiagnostics, type Diagnostic, type Transaction } from '@4k7/schema';
import type { Kernel } from '@4k7/kernel';
import { Gates, formatDesignContext } from '../src/index.ts';
import { kernelPort } from '../eval/run.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// get_context says what get_diagnostics says: the board's copper shorts and the assembly's checks
// too, not only the schematic's. In 0.6.x a board with two pad-to-pad shorts had them in
// get_diagnostics while get_context said 0 errors.

const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'x', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
};

/** The context the agent reads, its diagnostics line and what get_diagnostics answers, for `k`. */
async function both(k: Kernel) {
  const port = kernelPort(k);
  const snap = await port.snapshot();
  const context = formatDesignContext({ ...snap, selection: [] });
  const all = (await port.query({ op: 'get_diagnostics', limit: 200 })) as { diagnostics: Diagnostic[] };
  return { snap, context, all };
}

async function expectSame(k: Kernel, code: string) {
  const { snap, context, all } = await both(k);
  expect(all.diagnostics.some((x) => x.code === code)).toBe(true);
  const key = (ds: Diagnostic[]) => ds.map((x) => JSON.stringify(x)).sort();
  expect(key(snap.diagnostics)).toEqual(key(all.diagnostics));
  expect(snap.counts).toEqual(countDiagnostics(all.diagnostics));
  const c = snap.counts;
  expect(context).toContain(`diagnostics: ${c.errors} errors, ${c.warnings} warnings, ${c.waived} waived, and ${c.drawing} drawing findings`);
  for (const x of all.diagnostics.filter((d) => d.code === code)) expect(context).toContain(`ERROR ${x.code} ${x.entities.join(',')}: ${x.message}`);
}

describe('get_context and get_diagnostics', () => {
  it('agree on a pad-to-pad short on a single board', async () => {
    const k = buck();
    ok(k, [
      { op: 'place', ref: 'R2', x_mm: 16.8, y_mm: 15.486, rot: 90, lock: true },
      { op: 'place', ref: 'R1', x_mm: 16.3, y_mm: 15.486, rot: 270, lock: true },
    ]);
    await expectSame(k, 'DRC.SHORT');
  });

  it('agree on a short on the second board of two', async () => {
    const k = twoBoards();
    ok(k, [
      { op: 'place', ref: 'R4', x_mm: 10, y_mm: 10, rot: 0, lock: true },
      { op: 'place', ref: 'D2', x_mm: 11.2, y_mm: 10, rot: 0, lock: true },
    ]);
    await expectSame(k, 'DRC.SHORT');
  });

  it('agree on a part of a stack running into the other board', async () => {
    const k = twoBoards();
    ok(k, [
      { op: 'add_part', part: 'generic:C', refdes: 'C9', params: { capacitance: '100uF', voltage: '25V', package: 'RADIAL-D8-P3.5-H12' } },
      { op: 'connect', pins: ['C9.1', 'J2.1'] },
      { op: 'connect', pins: ['C9.2', 'J2.2'] },
      { op: 'place', ref: 'C9', x_mm: 19, y_mm: 9, lock: true },
      { op: 'mate', a: 'J2', b: 'J3', kind: 'stack', height_mm: 11 },
    ]);
    await expectSame(k, 'ASM.COLLIDES');
  });

  it('leave the schematic\'s count in the app\'s state alone (the board\'s issues are counted beside it)', () => {
    const k = buck();
    const before = k.state().counts;
    ok(k, [
      { op: 'place', ref: 'R2', x_mm: 16.8, y_mm: 15.486, rot: 90, lock: true },
      { op: 'place', ref: 'R1', x_mm: 16.3, y_mm: 15.486, rot: 270, lock: true },
    ]);
    expect(k.state().diagnostics.some((x) => x.code === 'DRC.SHORT')).toBe(false);
    expect(k.state().counts.errors).toBe(before.errors);
  });

  it('a gate\'s card lists the short its count has', async () => {
    const k = buck();
    ok(k, [
      { op: 'place', ref: 'R2', x_mm: 16.8, y_mm: 15.486, rot: 90, lock: true },
      { op: 'place', ref: 'R1', x_mm: 16.3, y_mm: 15.486, rot: 270, lock: true },
    ]);
    const out = await new Gates().reach(kernelPort(k), { gate: 'placement' });
    if ('error' in out) throw new Error(out.error);
    expect(out.card.snapshot.errors).toBeGreaterThan(0);
    expect(out.card.findings.shown.some((x) => x.startsWith('DRC.SHORT'))).toBe(true);
  });
});
