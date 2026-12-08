import { describe, expect, it } from 'vitest';
import type { BoardView, EditOp } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { checkFinding, reviewScopes, type ReviewSeen } from '../src/review.ts';
import { buck, twoBoards } from './fixtures.ts';

// REV.DATASHEET findings that propose a near constraint: refused at the boundary where they cannot
// hold, recorded, shown as a fix hint, left out once the ledger holds them (docs/design/datasheet-reviewer.md §2, A4c).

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
const QUOTE = 'Place the input capacitor as close as possible to the VIN pin.';
const near = { kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3 };
const finding = {
  code: 'REV.DATASHEET',
  severity: 'warning' as const,
  message: 'The datasheet asks for the input capacitor C1 within 3 mm of VIN.',
  entities: ['C1', 'U1.VIN'],
  evidence: [{ kind: 'datasheet' as const, part: 'U1', page: 31 }],
  constraint: { ...near, quote: QUOTE },
};
const scopeOf = (k: Kernel) => reviewScopes(k.draftDesign()).find((s) => s.key.startsWith('datasheet:'))!;
const record = (k: Kernel, findings: object[] = [finding]): EditOp => ({ op: 'record_review', scope: scopeOf(k).key, fingerprint: scopeOf(k).fingerprint, findings }) as EditOp;
const rev = (k: Kernel) => k.diagnostics().filter((x) => x.code.startsWith('REV.'));
const hint: EditOp = { op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, strength: 'soft', from: { part: 'U1', page: 31 }, quote: QUOTE };

const seen: ReviewSeen = { pages: [{ part: 'U1', page: 31 }], queries: [], calcs: [], pictures: [] };
const check = (k: Kernel, constraint: object | undefined, o: { code?: string; evidence?: object[] } = {}) =>
  checkFinding(k.draftDesign(), { ...finding, constraint, ...(o.evidence ? { evidence: o.evidence } : {}) }, { code: o.code ?? 'REV.DATASHEET', scope: scopeOf(k), seen, reported: [] });
const refusal = (k: Kernel, constraint: object | undefined, o: Parameters<typeof check>[2] = {}) => {
  const r = check(k, constraint, o);
  if (r.ok) throw new Error('accepted');
  return r.refusal;
};

describe('a datasheet finding’s proposed constraint', () => {
  it('is accepted on REV.DATASHEET and kept with the finding', () => {
    const r = check(buck(), { ...near, a: 'c1', b: 'u1' });
    expect(r).toMatchObject({ ok: true, finding: { constraint: { kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3 } } });
  });

  it.each([
    ['a kind other than near', { ...near, kind: 'left_of' }, 'CONSTRAINT_INVALID', 'only near'],
    ['b not the scope’s IC', { ...near, a: 'U1', b: 'C1' }, 'CONSTRAINT_INVALID', 'b must be the IC this review reads the datasheet of (U1)'],
    ['a pin that is not a pin of b', { ...near, pin: 'NOPE' }, 'PIN_UNKNOWN', 'pin must be a pin of U1'],
    ['a with no pin on the pin’s net', { ...near, pin: 'COMP' }, 'CONSTRAINT_INVALID', 'C1 has no pin on U1.COMP'],
    ['a with no pin on the pin’s net (another part)', { ...near, a: 'C2' }, 'CONSTRAINT_INVALID', 'C2 has no pin on U1.VIN'],
    ['max_mm of 0', { ...near, max_mm: 0 }, 'CONSTRAINT_INVALID', 'outside (0, 50]'],
    ['max_mm over 50', { ...near, max_mm: 51 }, 'CONSTRAINT_INVALID', 'outside (0, 50]'],
  ])('refuses %s', (_, constraint, code, text) => {
    expect(refusal(buck(), constraint)).toMatchObject({ code, message: expect.stringContaining(text) });
  });

  it('refuses a finding with no datasheet evidence on b', () => {
    const k = buck();
    const r = refusal(k, near, { evidence: [{ kind: 'datasheet', part: 'C1', page: 31 }] });
    expect(r.code).toBe('EVIDENCE_UNRESOLVED'); // C1's card has no datasheet: refused as evidence first
    const query = { kind: 'query', query: { op: 'get_net', net: '+12V' } };
    const run = { code: 'REV.DATASHEET', scope: scopeOf(k), seen: { ...seen, queries: [query.query] }, reported: [] };
    const out = checkFinding(k.draftDesign(), { ...finding, constraint: near, evidence: [query] }, run);
    expect(out.ok ? undefined : out.refusal).toMatchObject({ code: 'CONSTRAINT_INVALID', message: expect.stringContaining("page of U1's datasheet") });
  });

  it('refuses a constraint on REV.SCHEMATIC (a schematic scope)', () => {
    const k = buck();
    const design = reviewScopes(k.draftDesign()).find((s) => s.key === 'schematic:design')!;
    const r = checkFinding(k.draftDesign(), { ...finding, constraint: near }, { code: 'REV.SCHEMATIC', scope: design, seen, reported: [] });
    expect(r.ok ? undefined : r.refusal).toMatchObject({ code: 'CONSTRAINT_INVALID', message: expect.stringContaining('only a datasheet review') });
  });

  it('refuses a proposal across boards, as constrain does', () => {
    const k = ok(twoBoards(), [{ op: 'assign_board', board: 'LED board', refs: ['C1'] }]);
    expect(refusal(k, near)).toMatchObject({ code: 'BOARD_INVALID', message: expect.stringContaining('C1 is on board "LED board"') });
  });
});

describe('the code fits the scope', () => {
  it('refuses REV.SCHEMATIC on a datasheet scope', () => {
    expect(refusal(buck(), undefined, { code: 'REV.SCHEMATIC' })).toMatchObject({ code: 'INVALID_OP', message: 'REV.SCHEMATIC does not fit this scope: it is the datasheet review of U1, whose findings are REV.DATASHEET.' });
  });

  it('refuses REV.DATASHEET on a schematic scope', () => {
    const k = buck();
    const design = reviewScopes(k.draftDesign()).find((s) => s.key === 'schematic:design')!;
    const r = checkFinding(k.draftDesign(), { ...finding, constraint: undefined }, { code: 'REV.DATASHEET', scope: design, seen, reported: [] });
    expect(r.ok ? undefined : r.refusal).toMatchObject({ code: 'INVALID_OP', message: expect.stringContaining('REV.DATASHEET does not fit this scope') });
  });

  it('record_review refuses a finding whose code does not fit its scope, either way', () => {
    const k = buck();
    expect(tx(k, [record(k, [{ ...finding, code: 'REV.SCHEMATIC', constraint: undefined }])]).rejection).toMatchObject({ code: 'INVALID_OP', message: expect.stringContaining('Finding 1: REV.SCHEMATIC does not fit this scope') });
    const design = reviewScopes(k.draftDesign()).find((s) => s.key === 'schematic:design')!;
    const r = tx(k, [{ op: 'record_review', scope: design.key, fingerprint: design.fingerprint, findings: [{ ...finding, constraint: undefined }] } as EditOp]);
    expect(r.rejection).toMatchObject({ code: 'INVALID_OP', message: expect.stringContaining('Finding 1: REV.DATASHEET does not fit this scope') });
    expect(k.committedDesign().reviews).toBeUndefined();
  });
});

describe('a recorded datasheet review', () => {
  it('records the finding with its constraint; its diagnostic carries the constrain op as fix hint', () => {
    const k = buck();
    ok(k, [record(k)]);
    const stored = k.committedDesign().reviews![scopeOf(k).key]!;
    expect(stored).toMatchObject({ kind: 'datasheet', scope: scopeOf(k).scope });
    expect(stored.findings[0]!.constraint).toEqual({ ...near, quote: QUOTE });
    expect(rev(k)).toEqual([expect.objectContaining({ code: 'REV.DATASHEET', entities: ['C1', 'U1.VIN'], fixHints: [hint] })]);
  });

  it('omits quote from the hint when the finding gives none', () => {
    const k = buck();
    ok(k, [record(k, [{ ...finding, constraint: near }])]);
    const { quote: _, ...plain } = hint as Extract<EditOp, { op: 'constrain' }>;
    expect(rev(k)[0]!.fixHints).toEqual([plain]);
  });

  it('the hint applied pends a changeset; accepted, the finding goes and DRC.NEAR checks the entry', () => {
    const k = ok(buck(), [{ op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'propose_placement' }]);
    const u = k.board().parts.find((p) => p.refdes === 'U1')!;
    ok(k, [{ op: 'place', ref: 'C1', x_mm: u.x < 20 ? 36 : 4, y_mm: u.y < 15 ? 26 : 4 }, record(k)]);
    const [d] = rev(k);
    const r = k.transact({ summary: 'Add constraint', ops: d!.fixHints! });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(Object.values(k.committedDesign().ledger).filter((c) => c.kind === 'near')).toEqual([]); // pending, not committed
    k.accept();
    expect(rev(k)).toEqual([]);
    const drc = (k.board() as BoardView).diagnostics.filter((x) => x.code === 'DRC.NEAR');
    expect(drc).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringContaining('p. 31') })]);
  });

  it('keeps the finding while the ledger’s near is looser than proposed', () => {
    const k = buck();
    ok(k, [record(k), { op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 5, strength: 'soft' }]);
    expect(rev(k)).toHaveLength(1);
    ok(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: '2', max_mm: 2, strength: 'soft' }]);
    expect(rev(k)).toEqual([]);
  });

  it('a stale record’s findings and hints are not listed', () => {
    const k = buck();
    ok(k, [record(k)]);
    expect(rev(k)).toHaveLength(1);
    ok(k, [{ op: 'set_param', ref: 'C1', params: { capacitance: '22u' } }]);
    expect(rev(k)).toEqual([]);
  });
});
