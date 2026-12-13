/**
 * The layout_blocks guide starts a new layout with set_copper_mode drawn (keep: false) and then park,
 * and takes one block off again with park and refs (hoihu/4k7#401). This sends those edits as the
 * agent's design_edit does, as plain JSON through Kernel.transact (the schema parse included), on one
 * board and on each board of a design of two. See docs/design/layout-blocks.md.
 */
import { describe, expect, it } from 'vitest';
import { buck, twoBoards } from './fixtures.ts';
import type { Kernel } from '../src/index.ts';

const edit = (k: Kernel, ops: unknown[]) => {
  const r = k.transact(JSON.parse(JSON.stringify({ summary: 'Start the layout afresh', ops })), 'agent');
  expect(r.rejection, JSON.stringify(r.rejection)).toBeUndefined();
  expect(r.status).toBe('ok');
  return r;
};
const parked = (k: Kernel, id?: string) => k.board({}, id).parts.filter((p) => p.parked).map((p) => p.refdes).sort();

describe('design_edit accepts park (the layout_blocks guide §1 and §5)', () => {
  it('without refs, in the guide\'s first transaction, then with refs', () => {
    const k = buck();
    edit(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'park' }]);
    const all = k.board().parts.map((p) => p.refdes).sort();
    expect(parked(k)).toEqual(all);
    edit(k, [{ op: 'place', ref: 'U1', x_mm: 12, y_mm: 10 }, { op: 'place_at', ref: 'C3', at: 'U1.SS' }]);
    expect(parked(k)).not.toContain('C3');
    edit(k, [{ op: 'park', refs: ['C3'] }]);
    expect(parked(k)).toContain('C3');
  });

  it('on each board of a design of two', () => {
    const k = twoBoards();
    const [main, led] = k.boardList();
    expect([main!.name, led!.name]).toEqual(['Main', 'LED board']);
    edit(k, [{ op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }, { op: 'park', board: 'LED board' }]);
    expect(parked(k, led!.id)).toEqual(['D2', 'J3', 'R4']);
    expect(parked(k, main!.id)).toEqual([]);
    edit(k, [{ op: 'set_copper_mode', board: 'Main', mode: 'drawn', keep: false }, { op: 'park', board: 'Main', refs: ['C3'] }]);
    expect(parked(k, main!.id)).toEqual(['C3']);
    expect(parked(k, led!.id)).toEqual(['D2', 'J3', 'R4']);
  });
});
