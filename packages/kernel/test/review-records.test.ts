import { describe, expect, it } from 'vitest';
import type { EditOp } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { reviewScopes } from '../src/review.ts';
import { buck, twoBoards } from './fixtures.ts';

// Stored reviews: record_review, fresh findings in diagnostics(), stale ones out (docs/design/reviewers.md §3).

function tx(k: Kernel, ops: EditOp[]) {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status === 'ok') k.accept();
  return r;
}
function ok(k: Kernel, ops: EditOp[]) {
  const r = tx(k, ops);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return k;
}
const blocks: EditOp = { op: 'describe', blocks: [{ title: 'Regulator', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1'] }, { title: 'Feedback', refs: ['R1', 'R2'] }] };
const FEEDBACK = 'schematic:block:Feedback';
const finding = { code: 'REV.SCHEMATIC', severity: 'warning' as const, message: 'The divider sets 3.0 V, not the 3.3 V the rail is named for.', entities: ['R1', 'net:FB'], evidence: [{ kind: 'query' as const, query: { op: 'get_net' as const, net: 'FB' } }] };
const fingerprintOf = (k: Kernel, key: string) => reviewScopes(k.draftDesign()).find((s) => s.key === key)!.fingerprint;
const record = (k: Kernel, key = FEEDBACK, findings: object[] = [finding]): EditOp =>
  ({ op: 'record_review', scope: key, fingerprint: fingerprintOf(k, key), findings, cost: { tokens: { input: 1200, cacheRead: 0, cacheWrite: 0, output: 300 }, ms: 4000, engine: 'eval' } }) as EditOp;
const rev = (k: Kernel) => k.diagnostics().filter((x) => x.code.startsWith('REV.'));
const status = (k: Kernel, key: string) => (k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; review: string }[] }).scopes.find((s) => s.key === key)!.review;

describe('record_review', () => {
  it('stores the run and shows its findings while the block is unchanged; a change makes them stale, undo brings them back', () => {
    const k = ok(buck(), [blocks]);
    expect(status(k, FEEDBACK)).toBe('missing');
    ok(k, [record(k)]);
    const stored = k.committedDesign().reviews![FEEDBACK]!;
    expect(stored).toMatchObject({ kind: 'schematic', scope: { block: 'Feedback' }, fingerprint: fingerprintOf(k, FEEDBACK), findings: [finding] });
    expect(rev(k)).toEqual([expect.objectContaining({ code: 'REV.SCHEMATIC', severity: 'warning', message: finding.message, entities: ['R1', 'net:FB'] })]);
    expect(status(k, FEEDBACK)).toBe('fresh');

    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    expect(rev(k)).toEqual([]);
    expect(status(k, FEEDBACK)).toBe('stale');
    expect(k.committedDesign().reviews![FEEDBACK]).toBeDefined(); // kept, for undo

    k.undo();
    expect(rev(k)).toHaveLength(1);
    expect(status(k, FEEDBACK)).toBe('fresh');
  });

  it('leaves a block’s findings when another block changes', () => {
    const k = ok(buck(), [blocks]);
    ok(k, [record(k)]);
    ok(k, [{ op: 'place_symbol', ref: 'U1', page: 1, x: 3000, y: 3000 }]);
    ok(k, [{ op: 'set_param', ref: 'C1', params: { capacitance: '22u' } }]);
    expect(rev(k)).toHaveLength(1);
  });

  it('records a run with no findings, and replaces the record of the same scope', () => {
    const k = ok(buck(), [blocks]);
    ok(k, [record(k)]);
    ok(k, [record(k, FEEDBACK, [])]);
    expect(k.committedDesign().reviews![FEEDBACK]!.findings).toEqual([]);
    expect(rev(k)).toEqual([]);
    expect(status(k, FEEDBACK)).toBe('fresh');
  });

  it('refuses a finding the boundary check refuses, and a scope the design does not have', () => {
    const k = ok(buck(), [blocks]);
    const out = tx(k, [record(k, FEEDBACK, [{ ...finding, entities: ['U1'] }])]);
    expect(out.status).toBe('rejected');
    expect(out.rejection).toMatchObject({ code: 'OUT_OF_SCOPE', message: expect.stringContaining('U1') });
    expect(tx(k, [record(k, FEEDBACK, [{ ...finding, entities: ['R9'] }])]).rejection?.code).toBe('REF_UNKNOWN');
    expect(tx(k, [{ ...record(k), scope: 'schematic:block:Nope' } as EditOp]).rejection).toMatchObject({ code: 'REF_UNKNOWN', candidates: expect.arrayContaining([FEEDBACK]) });
    expect(k.committedDesign()).not.toHaveProperty('reviews');
  });

  it('keeps the records through save and load', () => {
    const k = ok(buck(), [blocks]);
    ok(k, [record(k)]);
    const saved = JSON.stringify(k.committedDesign());
    const k2 = new Kernel();
    k2.load(JSON.parse(saved));
    expect(JSON.stringify(k2.committedDesign())).toBe(saved);
    expect(rev(k2)).toHaveLength(1);
    expect(status(k2, FEEDBACK)).toBe('fresh');
  });

  it('leaves a design without reviews as it was: no field, the same file, the same diagnostics', () => {
    const k = ok(buck(), [blocks]);
    const saved = JSON.stringify(k.committedDesign());
    const before = k.diagnostics();
    const k2 = new Kernel();
    k2.load(JSON.parse(saved));
    expect(JSON.stringify(k2.committedDesign())).toBe(saved);
    expect(saved).not.toContain('"reviews"');
    ok(k, [record(k)]);
    k.undo();
    expect(JSON.stringify(k.committedDesign())).toBe(saved);
    expect(k.diagnostics()).toEqual(before);
  });

  it('on two boards: a record on the first board stays fresh after a change on the second', () => {
    const k = twoBoards();
    ok(k, [{ op: 'describe', blocks: [...(blocks as { blocks: object[] }).blocks, { title: 'LED', refs: ['J3', 'R4', 'D2'] }] } as EditOp]);
    ok(k, [record(k)]);
    const led = 'schematic:block:LED';
    ok(k, [record(k, led, [{ ...finding, entities: ['R4'], message: 'R4 sets 1 mA.' }])]);
    expect(rev(k)).toHaveLength(2);
    ok(k, [{ op: 'set_param', ref: 'R4', params: { resistance: '470' } }]);
    expect(status(k, FEEDBACK)).toBe('fresh');
    expect(status(k, led)).toBe('stale');
    expect(rev(k).map((x) => x.entities[0])).toEqual(['R1']);
  });
});

describe('record_review committed at once (docs/design/reviewers.md §3)', () => {
  const only = (k: Kernel, ops: EditOp[]) => k.transact({ summary: 'Review Feedback', ops });

  it('applies a transaction of record_review only as one history step, with nothing pending; undo takes it back', () => {
    const k = ok(buck(), [blocks]);
    const steps = k.state().history.length;
    expect(only(k, [record(k)])).toMatchObject({ status: 'ok', committed: true });
    expect(k.hasPending()).toBe(false);
    expect(k.committedDesign().reviews![FEEDBACK]).toBeDefined();
    expect(k.state().history).toHaveLength(steps + 1);
    expect(k.state().history[0]).toMatchObject({ summary: 'Review Feedback', by: 'agent' });
    expect(rev(k)).toHaveLength(1);
    k.undo();
    expect(k.committedDesign()).not.toHaveProperty('reviews');
    expect(rev(k)).toEqual([]);
  });

  it('leaves a transaction that mixes record_review with other ops pending, and a dry run unapplied', () => {
    const k = ok(buck(), [blocks]);
    expect(only(k, [record(k), { op: 'place_symbol', ref: 'U1', page: 1, x: 3000, y: 3000 }]).status).toBe('ok');
    expect(k.hasPending()).toBe(true);
    expect(k.committedDesign()).not.toHaveProperty('reviews');
    k.reject();
    expect(k.transact({ summary: 'dry', dry_run: true, ops: [record(k)] }).status).toBe('ok');
    expect(k.hasPending()).toBe(false);
    expect(k.committedDesign()).not.toHaveProperty('reviews');
  });

  it('adds the record to a change already pending, whose working copy it reviewed', () => {
    const k = ok(buck(), [blocks]);
    k.transact({ summary: 'move', ops: [{ op: 'place_symbol', ref: 'U1', page: 1, x: 3000, y: 3000 }] });
    expect(only(k, [record(k)]).status).toBe('ok');
    expect(k.proposal()!.hunks.map((h) => h.kind)).toContain('review');
    expect(k.committedDesign()).not.toHaveProperty('reviews');
  });

  it('on two boards: a scope on the second board is committed at once too', () => {
    const k = twoBoards();
    ok(k, [{ op: 'describe', blocks: [...(blocks as { blocks: object[] }).blocks, { title: 'LED', refs: ['J3', 'R4', 'D2'] }] } as EditOp]);
    expect(only(k, [record(k, 'schematic:block:LED', [{ ...finding, entities: ['R4'], message: 'R4 sets 1 mA.' }])]).status).toBe('ok');
    expect(k.hasPending()).toBe(false);
    expect(status(k, 'schematic:block:LED')).toBe('fresh');
  });
});
