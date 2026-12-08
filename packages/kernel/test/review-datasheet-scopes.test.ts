import { describe, expect, it } from 'vitest';
import type { Design, EditOp, PartCard } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { cardOf } from '../src/doc.ts';
import { reviewScopes } from '../src/review.ts';
import { buck, twoBoards } from './fixtures.ts';

// The datasheet reviewer's scopes: one per IC with a datasheet (docs/design/datasheet-reviewer.md §2, A4b).

function ok(k: Kernel, ops: EditOp[]) {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}
/** The design again, with these cards changed (copied into the design from the library first). */
function withCards(k: Kernel, change: Record<string, Partial<PartCard>>): Kernel {
  const d = JSON.parse(k.exportDesign()) as Design;
  for (const [id, c] of Object.entries(change)) d.parts[id] = { ...cardOf(d, id)!, ...c };
  return new Kernel(d);
}
const datasheet = (k: Kernel) => reviewScopes(k.draftDesign()).filter((s) => s.key.startsWith('datasheet:'));
const idOf = (k: Kernel, refdes: string) => Object.values(k.draftDesign().components).find((c) => c.refdes === refdes)!.id;
const refs = (k: Kernel, parts: string[]) => parts.map((id) => k.draftDesign().components[id]!.refdes);
const print = (k: Kernel, key: string) => reviewScopes(k.draftDesign()).find((s) => s.key === key)!.fingerprint;
const DOC = { provenance: { source: 'datasheet' as const, document: 'sha256:aaaa' } };

describe('datasheet scopes', () => {
  it('lists one per IC with a datasheet, by component id, after the schematic scopes; its parts share a non-ground net with it', () => {
    const k = buck();
    const u1 = idOf(k, 'U1');
    const scopes = reviewScopes(k.draftDesign());
    expect(scopes.map((s) => s.key)).toEqual(['schematic:design', `datasheet:part:${u1}`]);
    const s = scopes[1]!;
    expect(s.scope).toEqual({ part: u1 });
    expect(s.fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(refs(k, s.parts)[0]).toBe('U1');
    expect(refs(k, s.parts)).toEqual(expect.arrayContaining(['C1', 'L1', 'R1', 'R2'])); // VIN, PH, the FB divider
    expect(refs(k, s.parts)).not.toContain('C2'); // only on +3V3 and GND: no pin of U1 on its nets but ground
  });

  it('none for an IC whose card has no datasheet, none for a part that is not an IC', () => {
    const k = withCards(buck(), { 'ti:TPS54331DR': { datasheet: undefined }, 'generic:L': { datasheet: 'https://example.com/l.pdf' } });
    expect(datasheet(k)).toEqual([]);
  });

  it('keeps its key when the IC gets another refdes', () => {
    const k = buck();
    const key = datasheet(k)[0]!.key;
    ok(k, [{ op: 'rename', ref: 'U1', refdes: 'U7' }]);
    expect(datasheet(k).map((s) => s.key)).toEqual([key]);
  });

  it('within the IC’s block when the design has blocks', () => {
    const k = ok(buck(), [{ op: 'describe', blocks: [{ title: 'Regulator', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1'] }, { title: 'Feedback', refs: ['R1', 'R2'] }] }]);
    const parts = refs(k, datasheet(k)[0]!.parts);
    expect(parts).toEqual(expect.arrayContaining(['U1', 'C1', 'L1']));
    expect(parts).not.toContain('R1');
  });

  it('stays fresh when a part moves; a value on the IC’s net and a new datasheet document make it stale', () => {
    const k = withCards(buck(), { 'ti:TPS54331DR': DOC });
    const key = datasheet(k)[0]!.key;
    const before = print(k, key);
    ok(k, [{ op: 'place_symbol', ref: 'U1', page: 1, x: 3000, y: 3000 }, { op: 'place', ref: 'C1', x_mm: 5, y_mm: 5 }]);
    expect(print(k, key)).toBe(before);
    expect(print(ok(withCards(k, {}), [{ op: 'set_param', ref: 'C1', params: { capacitance: '22u' } }]), key)).not.toBe(before);
    expect(print(withCards(k, { 'ti:TPS54331DR': { provenance: { source: 'datasheet', document: 'sha256:bbbb' } } }), key)).not.toBe(before);
  });

  it('assign_board makes it stale and lists the boards of its parts', () => {
    const k = twoBoards();
    const key = datasheet(k)[0]!.key;
    const before = datasheet(k)[0]!;
    expect(before.boards).toEqual(['b_1']);
    ok(k, [{ op: 'assign_board', board: 'LED board', refs: ['C1'] }]);
    const after = datasheet(k)[0]!;
    expect(after.key).toBe(key);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.boards).toHaveLength(2);
  });

  it('get_review_scopes lists it as a datasheet scope with its record state; record_review records it (A4c)', () => {
    const k = buck();
    const s = datasheet(k)[0]!;
    const listed = (k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; kind: string; part?: string; review: string }[] }).scopes;
    expect(listed.find((x) => x.key === s.key)).toMatchObject({ kind: 'datasheet', part: 'U1', review: 'missing' });
    expect(listed.find((x) => x.key === 'schematic:design')).toMatchObject({ kind: 'schematic' });
    const r = k.transact({ summary: 'review', ops: [{ op: 'record_review', scope: s.key, fingerprint: s.fingerprint, findings: [] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.accept();
    expect(k.committedDesign().reviews![s.key]).toMatchObject({ kind: 'datasheet', scope: s.scope, findings: [] });
  });
});
