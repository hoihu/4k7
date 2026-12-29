import { describe, expect, it } from 'vitest';
import type { OverlayItem } from '@4k7/kernel';
import { arrowHead, diffLayer } from '../src/lib/diffLayer.ts';

/** The board's Changes layer: overlay items to the shapes the canvas draws. See docs/design/diff-overlay.md §3. */

const rect = (x: number) => ({ x, y: 0, w: 2, h: 1 });
const brd = (row: string, mark: OverlayItem['mark'], board: string, shape: Extract<OverlayItem, { view: 'board' }>['shape'], label?: string): OverlayItem => ({ row, mark, view: 'board', board, shape, ...(label ? { label } : {}) });

/** A two-board overlay as Kernel.compare gives it: parts added, removed, moved (also to the other board), a net, copper, and a schematic item. */
const items: OverlayItem[] = [
  brd('parts:R9', 'added', 'main', { t: 'frame', rect: rect(1) }),
  brd('parts:D1', 'removed', 'main', { t: 'ghost', rect: rect(5) }),
  brd('parts:R1', 'changed', 'main', { t: 'frame', rect: rect(9) }, '10k → 33k'),
  brd('parts:C2', 'moved', 'main', { t: 'frame', rect: rect(20) }, 'moved 3 mm'),
  brd('parts:C2', 'moved', 'main', { t: 'ghost', rect: rect(17) }),
  brd('parts:C2', 'moved', 'main', { t: 'arrow', from: { x: 18, y: 0.5 }, to: { x: 21, y: 0.5 } }),
  brd('parts:R4', 'moved', 'led', { t: 'ghost', rect: rect(3) }, 'moved to Main'),
  brd('parts:R4', 'moved', 'main', { t: 'frame', rect: rect(30) }, 'moved from LED board'),
  brd('nets:LED_A', 'changed', 'main', { t: 'net', netId: 'n7' }),
  brd('nets:LED_A', 'added', 'main', { t: 'pin', at: { x: 31, y: 0 }, joined: true }),
  brd('copper:main', 'added', 'main', { t: 'track', pts: [0, 0, 5, 0], width: 0.25, layer: 'F.Cu' }),
  brd('copper:main', 'removed', 'main', { t: 'via', x: 4, y: 4, d: 0.6 }),
  { row: 'parts:R9', mark: 'added', view: 'schematic', sheet: 's1', shape: { t: 'frame', rect: rect(0) } },
];
/** The pending changeset's rows → hunks (Comparison.hunks, rowHunks in the kernel): parts by component id, the net by id, copper with the board's settings. */
const hunks = { 'parts:R9': 'component:c9', 'parts:D1': 'component:c4', 'parts:R1': 'component:c1', 'parts:R4': 'component:c5', 'nets:LED_A': 'net:n7', 'copper:main': 'board:board' };

describe('diffLayer', () => {
  it('turns the shown board\'s items into shapes, in the mark\'s colour class, ghosts and removed copper dashed', () => {
    const l = diffLayer(items, { board: 'main', hunks });
    expect(l.shapes.map((s) => [s.row, s.t, s.cls])).toEqual([
      ['parts:R9', 'frame', 'add'],
      ['parts:D1', 'ghost', 'remove'],
      ['parts:R1', 'frame', 'change'],
      ['parts:C2', 'frame', 'change'],
      ['parts:C2', 'ghost', 'change'],
      ['parts:C2', 'arrow', 'change'],
      ['parts:R4', 'frame', 'change'],
      ['nets:LED_A', 'pin', 'add'],
      ['copper:main', 'track', 'add'],
      ['copper:main', 'via', 'remove'],
    ]);
    expect(l.shapes.find((s) => s.row === 'parts:R1')?.label).toBe('10k → 33k');
    expect(l.shapes.find((s) => s.t === 'track')).toMatchObject({ ghost: false, pts: [0, 0, 5, 0], width: 0.25, layer: 'F.Cu' });
    expect(l.shapes.find((s) => s.t === 'via')).toMatchObject({ ghost: true });
    // a net is lit in the canvas's own copper, not drawn as a shape
    expect([...l.nets]).toEqual([['n7', { cls: 'change', hot: false }]]);
    expect(l.shapes.some((s) => s.hot)).toBe(false);
  });

  it('several boards: only the shown board\'s items, a part moved between them a ghost on one and a frame on the other', () => {
    const led = diffLayer(items, { board: 'led', hunks });
    expect(led.shapes).toEqual([{ row: 'parts:R4', cls: 'change', hot: false, label: 'moved to Main', t: 'ghost', rect: rect(3) }]);
    expect(led.nets.size).toBe(0);
    expect(diffLayer(items, { board: 'main', hunks }).shapes.filter((s) => s.row === 'parts:R4').map((s) => s.t)).toEqual(['frame']);
    expect(diffLayer(items, { board: 'other', hunks }).shapes).toEqual([]);
  });

  it('a hunk switched off on the changeset card hides its rows\' items; a row with no hunk stays', () => {
    const l = diffLayer(items, { board: 'main', hunks, off: { 'component:c4': true, 'net:n7': true, 'board:board': true } });
    const rows = new Set(l.shapes.map((s) => s.row));
    expect(rows.has('parts:D1')).toBe(false);
    expect(rows.has('nets:LED_A')).toBe(false);
    expect(rows.has('copper:main')).toBe(false);
    expect(l.nets.size).toBe(0);
    // C2 has no hunk (the placer moved it): no switch hides it
    expect(rows.has('parts:C2')).toBe(true);
    expect(rows.has('parts:R9')).toBe(true);
    // switched back on (false), shown again
    expect(diffLayer(items, { board: 'main', hunks, off: { 'component:c4': false } }).shapes.some((s) => s.row === 'parts:D1')).toBe(true);
  });

  it('the hovered row thickens: by its hunk (the changeset card) or by its row, drawn last', () => {
    const byHunk = diffLayer(items, { board: 'main', hunks, hot: 'component:c1' });
    expect(byHunk.shapes.filter((s) => s.hot).map((s) => s.row)).toEqual(['parts:R1']);
    expect(byHunk.shapes.at(-1)?.row).toBe('parts:R1');
    const byRow = diffLayer(items, { board: 'main', hunks, hot: 'parts:C2' });
    expect(byRow.shapes.filter((s) => s.hot).map((s) => s.t)).toEqual(['frame', 'ghost', 'arrow']);
    expect(byRow.shapes.slice(-3).every((s) => s.hot)).toBe(true);
    expect(diffLayer(items, { board: 'main', hunks, hot: 'net:n7' }).nets.get('n7')).toEqual({ cls: 'change', hot: true });
  });

  it('an arrowhead points along the move, and a move of nothing has none', () => {
    expect(arrowHead({ x: 0, y: 0 }, { x: 10, y: 0 }, 2)).toBe('M8 1L10 0L8 -1');
    expect(arrowHead({ x: 1, y: 1 }, { x: 1, y: 1 }, 2)).toBe('');
  });
});
