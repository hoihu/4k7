import { describe, expect, it } from 'vitest';
import type { Transaction } from '@4k7/schema';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';
import { cellPitch, cellsLookExact } from '../src/lib/pourCells.ts';

describe('pour cells while the Layout view moves', () => {
  it('takes the router grid from the smallest side of any cell', () => {
    expect(cellPitch([{ rects: [0, 0, 1.2, 0.1, 5, 5, 0.3, 0.4] }, { rects: [0, 0, 0.2, 0.2] }])).toBe(0.1);
    expect(cellPitch([])).toBe(Infinity);
  });

  it('draws cells only while one is no wider than a screen pixel', () => {
    // 0.1 mm cells: 10 px/mm (0.1 mm per pixel) still exact, 14.7 px/mm (a 38 mm board fitted) shows steps
    expect(cellsLookExact(0.1, 0.1)).toBe(true);
    expect(cellsLookExact(0.1, 1 / 14.7)).toBe(false);
    expect(cellsLookExact(Infinity, 1)).toBe(false);
  });

  it('works on each board of a design of several', () => {
    const k = twoBoards();
    const r = k.transact({
      summary: 'ground pours',
      ops: [
        { op: 'set_plane', layer: 'B.Cu', net: 'GND', board: 'Main' },
        { op: 'set_plane', layer: 'B.Cu', net: 'GND', board: 'LED board' },
        { op: 'route', board: 'Main' },
        { op: 'route', board: 'LED board' },
      ] as Transaction['ops'],
    });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    for (const { id } of k.boardList()) {
      const b = k.board({}, id);
      expect(b.zones.length, id).toBeGreaterThan(0);
      const pitch = cellPitch(b.zones);
      expect(pitch, id).toBeGreaterThan(0);
      expect(pitch, id).toBeLessThan(1);
      // fitted on a laptop screen the steps show; zoomed far out they do not
      expect(cellsLookExact(pitch, 1 / 15), id).toBe(false);
      expect(cellsLookExact(pitch, 1), id).toBe(true);
    }
  });
});
