import { describe, expect, it } from 'vitest';
import { mustFix, type EditOp } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { reviewScopes } from '../src/review.ts';
import { buck, twoBoards } from './fixtures.ts';

// Fresh review findings in the one list: waivers, mustFix, the scorecard's REV family, the evidence
// with the diagnostic (docs/design/reviewers.md §3).

function ok(k: Kernel, ops: EditOp[]) {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}
const blocks = [{ title: 'Regulator', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1'] }, { title: 'Feedback', refs: ['R1', 'R2'] }];
const FEEDBACK = 'schematic:block:Feedback';
const LED = 'schematic:block:LED';
const evidence = [{ kind: 'query' as const, query: { op: 'get_net' as const, net: 'FB' } }];
const finding = { code: 'REV.SCHEMATIC', severity: 'warning' as const, message: 'The divider sets 3.0 V, not the 3.3 V the rail is named for.', entities: ['R1', 'net:FB'], evidence };
const record = (k: Kernel, key = FEEDBACK, findings: object[] = [finding]): EditOp =>
  ({ op: 'record_review', scope: key, fingerprint: reviewScopes(k.draftDesign()).find((s) => s.key === key)!.fingerprint, findings, cost: { tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }, ms: 1, engine: 'eval' } }) as EditOp;
const rev = (k: Kernel) => k.diagnostics().filter((x) => x.code.startsWith('REV.'));
const waive = (entities: string[]): EditOp => ({ op: 'add_waiver', code: 'REV.SCHEMATIC', entities, reason: 'the rail is 3.0 V on purpose' });
const reviewed = () => ok(buck(), [{ op: 'describe', blocks }]);

describe('review findings in the one list', () => {
  it('a fresh finding is waived with its code and entities, and shows as waived', () => {
    const k = reviewed();
    ok(k, [record(k)]);
    expect(rev(k)[0]!.waivedBy).toBeUndefined();
    ok(k, [waive(['R1', 'net:FB'])]);
    expect(rev(k)).toEqual([expect.objectContaining({ code: 'REV.SCHEMATIC', waivedBy: expect.any(String) })]);
    expect(k.scorecard().findings.REV).toBeUndefined();
    k.undo();
    expect(rev(k)[0]!.waivedBy).toBeUndefined();
  });

  it('mustFix leaves REV.* out, as it leaves SPEC.* out', () => {
    const k = reviewed();
    ok(k, [record(k)]);
    const d = rev(k)[0]!;
    expect(mustFix({ ...d, severity: 'error' })).toBe(false);
    expect(mustFix({ ...d, code: 'ERC.X', severity: 'error' })).toBe(true);
  });

  it('the scorecard counts the fresh findings in a REV family; without them it is unchanged', () => {
    const k = reviewed();
    const before = k.scorecard();
    expect(before.findings).not.toHaveProperty('REV');
    ok(k, [record(k, FEEDBACK, [finding, { ...finding, severity: 'info', message: 'R2 is 1 %.', entities: ['R2'] }])]);
    expect(k.scorecard().findings.REV).toEqual({ errors: 0, warnings: 1, infos: 1 });
    expect({ ...k.scorecard(), findings: { ...k.scorecard().findings, REV: undefined } }).toEqual({ ...before, findings: { ...before.findings, REV: undefined } });
  });

  it('a REV diagnostic carries its evidence; no other diagnostic has the key', () => {
    const k = reviewed();
    ok(k, [record(k)]);
    expect(rev(k)[0]!.evidence).toEqual(evidence);
    const listed = (k.query({ op: 'get_diagnostics', code: 'REV.SCHEMATIC' }) as { diagnostics: { evidence?: unknown }[] }).diagnostics;
    expect(listed[0]!.evidence).toEqual(evidence);
    const others = k.diagnostics().filter((x) => !x.code.startsWith('REV.'));
    expect(others.length).toBeGreaterThan(0);
    for (const x of others) expect(x).not.toHaveProperty('evidence');
  });

  it('on two boards: a record of a block on the second board counts in the scorecard and is waivable', () => {
    const k = twoBoards();
    ok(k, [{ op: 'describe', blocks: [...blocks, { title: 'LED', refs: ['J3', 'R4', 'D2'] }] }]);
    ok(k, [record(k, LED, [{ ...finding, entities: ['R4'], message: 'R4 sets 1 mA.' }])]);
    expect(k.scorecard().findings.REV).toEqual({ errors: 0, warnings: 1, infos: 0 });
    ok(k, [waive(['R4'])]);
    expect(rev(k)).toEqual([expect.objectContaining({ entities: ['R4'], waivedBy: expect.any(String) })]);
    expect(k.scorecard().findings.REV).toBeUndefined();
    expect(k.scorecard().waived).toBeGreaterThan(0);
  });
});
