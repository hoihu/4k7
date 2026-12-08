import { describe, expect, it } from 'vitest';
import type { EditOp } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { checkFinding, reviewScopes } from '../src/review.ts';
import { buck, twoBoards } from './fixtures.ts';

// Review scopes and their fingerprints (docs/design/reviewers.md §3 "The fingerprint", §4).

function ok(k: Kernel, ops: EditOp[]) {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}
const blocks: EditOp = {
  op: 'describe',
  blocks: [
    { title: 'Regulator', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1'] },
    { title: 'Feedback', refs: ['R1', 'R2'] },
  ],
};
/** The buck in two blocks; C3, R3 and C5 are in none (the layout may guess them into one). */
const described = () => ok(buck(), [blocks]);
/** The schematic scopes; the datasheet scopes (U1's) have tests of their own (review-datasheet-scopes.test.ts). */
const schematic = (k: Kernel) => reviewScopes(k.draftDesign()).filter((s) => s.key.startsWith('schematic:'));
const prints = (k: Kernel) => Object.fromEntries(reviewScopes(k.draftDesign()).map((s) => [s.key, s.fingerprint]));
const refs = (k: Kernel, key: string) => {
  const d = k.draftDesign();
  return reviewScopes(d).find((s) => s.key === key)!.parts.map((id) => d.components[id]!.refdes).sort();
};

describe('reviewScopes', () => {
  it('lists a scope per block, with its parts, the guessed ones included, and 8 hex digits', () => {
    const k = described();
    const scopes = schematic(k);
    expect(scopes.map((s) => s.key)).toEqual(expect.arrayContaining(['schematic:block:Regulator', 'schematic:block:Feedback']));
    expect(scopes.find((s) => s.key === 'schematic:block:Regulator')).toMatchObject({ scope: { block: 'Regulator' }, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(refs(k, 'schematic:block:Feedback')).toEqual(expect.arrayContaining(['R1', 'R2']));
    // every part is in exactly one scope
    const all = scopes.flatMap((s) => s.parts);
    expect(all.length).toBe(new Set(all).size);
    expect(all.length).toBe(Object.keys(k.draftDesign().components).length);
  });

  it('puts parts in no block and not guessed into one into a loose-parts scope', () => {
    const k = ok(described(), [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } }]);
    expect(refs(k, 'schematic:loose')).toContain('R9');
    expect(reviewScopes(k.draftDesign()).find((s) => s.key === 'schematic:loose')!.scope).toEqual({ loose: true });
  });

  it('reviews a design without blocks as one design scope', () => {
    const k = buck();
    const scopes = schematic(k);
    expect(scopes.map((s) => s.key)).toEqual(['schematic:design']);
    expect(scopes[0]!.parts.length).toBe(Object.keys(k.draftDesign().components).length);
  });

  it('keeps the fingerprint when a symbol or a part moves or a sheet is redrawn', () => {
    const k = described();
    const before = prints(k);
    ok(k, [{ op: 'place_symbol', ref: 'U1', page: 1, x: 3000, y: 3000 }]);
    expect(prints(k)).toEqual(before);
    ok(k, [{ op: 'auto_draw' }]);
    expect(prints(k)).toEqual(before);
    ok(k, [{ op: 'place', ref: 'C1', x_mm: 5, y_mm: 5 }]);
    expect(prints(k)).toEqual(before);
  });

  it('changes it with a value, a net, a part card; another block keeps its own', () => {
    const changed = (ops: EditOp[]) => {
      const k = described();
      const before = prints(k);
      ok(k, ops);
      const after = prints(k);
      return Object.keys(before).filter((key) => key.startsWith('schematic:') && after[key] !== before[key]);
    };
    expect(changed([{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }])).toContain('schematic:block:Feedback');
    expect(changed([{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }])).not.toContain('schematic:block:Regulator');
    expect(changed([{ op: 'set_net', net: '+3V3', voltage: 3.4 }])).toContain('schematic:block:Regulator');
    expect(changed([{ op: 'disconnect', pins: ['R2.1'] }])).toContain('schematic:block:Feedback');
    expect(changed([{ op: 'rename_part', part: 'U1', mpn: 'TPS54331DDA' }])).toEqual(['schematic:block:Regulator']);
  });

  it('gives the same fingerprints after save and load', () => {
    const k = described();
    expect(prints(new Kernel(JSON.parse(k.exportDesign())))).toEqual(prints(k));
  });
});

describe('reviewScopes on several boards', () => {
  const mated = () => ok(twoBoards(), [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }, { op: 'describe', blocks: [{ title: 'Buck', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['R4', 'D2'] }, { title: 'Link', refs: ['J2', 'J3'] }] }]);

  it('lists each board’s blocks with their boards, and each mate as a scope', () => {
    const k = mated();
    const d = k.draftDesign();
    const scopes = reviewScopes(d);
    const mate = Object.keys(d.mates!)[0]!;
    expect(scopes.find((s) => s.key === `schematic:mate:${mate}`)).toMatchObject({ scope: { mate } });
    expect(refs(k, `schematic:mate:${mate}`)).toEqual(['J2', 'J3']);
    const board = (key: string) => scopes.find((s) => s.key === key)!.boards;
    expect(board('schematic:block:Buck')).toEqual(['b_1']);
    expect(board('schematic:block:LED')).toEqual([Object.values(d.boards!).find((b) => b.name === 'LED board')!.id]);
    expect(board('schematic:block:Link')).toHaveLength(2);
  });

  it('a change on the second board leaves the first board’s fingerprints alone; a board change counts', () => {
    const k = mated();
    const before = prints(k);
    ok(k, [{ op: 'set_param', ref: 'R4', params: { resistance: '2.2k' } }]);
    expect(prints(k)['schematic:block:Buck']).toBe(before['schematic:block:Buck']);
    expect(prints(k)['schematic:block:LED']).not.toBe(before['schematic:block:LED']);
    const again = prints(k);
    ok(k, [{ op: 'assign_board', board: 'LED board', refs: ['C1'] }]);
    expect(prints(k)['schematic:block:Buck']).not.toBe(again['schematic:block:Buck']);
    expect(prints(k)['schematic:block:LED']).toBe(again['schematic:block:LED']);
  });

  it('checkFinding takes a scope as reviewScopes lists it', () => {
    const k = mated();
    const d = k.draftDesign();
    const led = reviewScopes(d).find((s) => s.key === 'schematic:block:LED')!;
    const seen = { pages: [], queries: [{ op: 'get_net', net: 'LED_A' }], calcs: [], pictures: [] };
    const finding = { severity: 'info', message: 'R4 sets the LED current.', entities: ['R4'], evidence: [{ kind: 'query', query: { op: 'get_net', net: 'LED_A' } }] };
    expect(checkFinding(d, finding, { code: 'REV.SCHEMATIC', scope: led, seen, reported: [] }).ok).toBe(true);
    expect(checkFinding(d, { ...finding, entities: ['U1'] }, { code: 'REV.SCHEMATIC', scope: led, seen, reported: [] }).ok).toBe(false);
  });

  it('answers get_review_scopes with refdes and board names', () => {
    const k = mated();
    const a = k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; parts: string[]; boards?: string[]; fingerprint: string }[] };
    const link = a.scopes.find((s) => s.key === 'schematic:block:Link')!;
    expect(link.parts).toEqual(['J2', 'J3']);
    expect(link.boards).toEqual(['Main', 'LED board']);
    expect(link.fingerprint).toBe(prints(k)['schematic:block:Link']);
  });
});
