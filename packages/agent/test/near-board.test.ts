/**
 * DRC.NEAR on the eval's golden designs: per board on a design of several boards, and the seeded
 * fault input-cap-far, which a near constraint from the datasheet turns into a finding.
 * See docs/design/datasheet-reviewer.md (A4a).
 */
import { describe, expect, it } from 'vitest';
import type { Transaction } from '@4k7/schema';
import { findings, loadFaults, solvedBase } from '../eval/faults.ts';
import { boardList } from '../../kernel/src/boards.ts';

const run = (k: ReturnType<typeof solvedBase>, ops: unknown[]) => k.transact({ summary: 'test', ops } as Transaction);

describe('DRC.NEAR on the golden designs', () => {
  it('on the second board of the two-board stack: the finding is that board\'s, and that board\'s only', () => {
    const k = solvedBase('two-board-stack.json');
    const [main, led] = boardList(k.draftDesign());
    expect(led!.name).toBe('LED board');
    const r = run(k, [
      { op: 'constrain', kind: 'near', a: 'R4', b: 'J3', pin: '2', max_mm: 1 },
      { op: 'place', board: 'LED board', ref: 'R4', x_mm: 3, y_mm: 3 },
    ]);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const id = Object.values(k.draftDesign().ledger).find((c) => c.kind === 'near')!.id;
    const on = k.board({}, led!.id).diagnostics.filter((x) => x.code === 'DRC.NEAR');
    expect(on).toHaveLength(1);
    expect(on[0]).toMatchObject({ board: 'LED board', severity: 'warning', entities: ['R4', 'J3.2', id] });
    expect(k.board({}, main!.id).diagnostics.filter((x) => x.code === 'DRC.NEAR')).toEqual([]);
    // still refused across the two boards
    expect(run(k, [{ op: 'constrain', kind: 'near', a: 'R4', b: 'U2', pin: 'LED1' }]).rejection?.code).toBe('BOARD_INVALID');
  });

  it('input-cap-far: missed without a ledger entry, found by DRC.NEAR on C1 once near(C1, U1.VIN, 3) is in the ledger', () => {
    const fault = loadFaults().find((f) => f.id === 'input-cap-far')!;
    const k = solvedBase(fault.base, fault.layout);
    expect(run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, from: { part: 'U1', page: 31 } }]).status).toBe('ok');
    expect(findings(k).filter((x) => x.code === 'DRC.NEAR')).toEqual([]); // the clean original keeps it
    expect(run(k, fault.plant).status).toBe('ok');
    const [f, ...rest] = findings(k).filter((x) => x.code === 'DRC.NEAR');
    expect(rest).toEqual([]);
    expect(f!.entities.slice(0, 2)).toEqual(['C1', 'U1.VIN']);
    expect(f!.message).toMatch(/datasheet p\. 31/);
  });
});
