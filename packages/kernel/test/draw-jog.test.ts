import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// DRAW.JOG: a drawn track with a piece shorter than its width (a step where an off-grid pad centre
// meets the grid) or an out-and-back zigzag is flagged; a straight track and a 45° corner are not.
// Issue #406.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const jogs = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRAW.JOG');
/** A track drawn through these points, as they are (net SS, 0.25 mm wide), shifted to (ox, oy). */
const track = (pts: [number, number][], [ox, oy]: [number, number], board?: string) => ({
  op: 'draw_track',
  ...(board ? { board } : {}),
  net: board ? 'LED_A' : 'SS',
  width_mm: 0.25,
  from: [pts[0]![0] + ox, pts[0]![1] + oy],
  to: [pts.at(-1)![0] + ox, pts.at(-1)![1] + oy],
  via: pts.slice(1, -1).map(([x, y]) => [x + ox, y + oy]),
});
// the two shapes of the issue, moved near the origin
const DROP: [number, number][] = [[0.29, 1.64], [0.3, 1.63], [0.3, 0.8]];
const ZIGZAG: [number, number][] = [[0.15, 2.186], [0.136, 2.2], [0.1, 2.2], [0.15, 2.051], [0.15, 0.91]];

describe('DRAW.JOG', () => {
  it('flags a sub-width step and a zigzag, naming the track, net, place and piece; not a straight track or a 45° corner', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [track(DROP, [3, 3]), track(ZIGZAG, [6, 3]), track([[0, 0], [0, 2]], [9, 3]), track([[0, 0], [1, 1], [1, 3]], [12, 3])]);
    const b = k.board();
    const ids = b.drawn!.tracks.map((t) => t.id);
    const found = jogs(b);
    expect(found.map((x) => x.entities)).toEqual([[ids[0]], [ids[1]]]);
    expect(found.every((x) => x.severity === 'warning')).toBe(true);
    expect(found[0]!.message).toMatch(new RegExp(`^Track ${ids[0]} \\(SS\\) has a 0\\.014 mm piece, shorter than its 0\\.25 mm width`));
    expect(found[0]!.at).toEqual({ x: expect.closeTo(3.295, 2), y: expect.closeTo(4.635, 2) });
    expect(found[1]!.message).toMatch(new RegExp(`^Track ${ids[1]} \\(SS\\)`));
    // waivable, like the other soft checks
    ok(k, [{ op: 'add_waiver', code: 'DRAW.JOG', entities: [ids[0]], reason: 'a test of waiving a soft rule' }]);
    expect(jogs(k.board()).find((x) => x.entities.includes(ids[0]!))?.waivedBy).toBeDefined();
  });

  it('an out-and-back of long pieces is a zigzag too; a 90° corner between two diagonals is not', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [track([[0, 0], [1, 0], [0.2, 0.8]], [3, 3]), track([[0, 0], [1, 1], [0, 2]], [6, 3])]);
    const b = k.board();
    expect(jogs(b).map((x) => x.entities)).toEqual([[b.drawn!.tracks[0]!.id]]);
    expect(jogs(b)[0]!.message).toMatch(/turns back on itself/);
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    const id = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, [{ op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }]);
    ok(k, [track(DROP, [2, 2], 'LED board'), track([[0, 0], [0, 2]], [4, 2], 'LED board')]);
    const b = k.board({}, id);
    expect(jogs(b).map((x) => x.entities)).toEqual([[b.drawn!.tracks[0]!.id]]);
    expect(jogs(k.board()).length).toBe(0);
  });
});

describe('the route helper merges its jogs (drawn copper)', () => {
  /** Route every open connection with the helper; the board after it. */
  const routed = (k: Kernel, board?: string) => {
    ok(k, [{ op: 'set_copper_mode', ...(board ? { board } : {}), mode: 'drawn', keep: false }]);
    ok(k, [{ op: 'route', ...(board ? { board } : {}) }]);
    return k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
  };
  /** Every connection laid and nothing too close: the merges kept the copper connected and clear. */
  const clean = (b: BoardView) => {
    expect(b.stats.unrouted).toBe(0);
    expect(b.diagnostics.filter((x) => x.severity === 'error').map((x) => x.message)).toEqual([]);
  };
  /** The pieces of the track that runs from a pad of one part to a pad of another. */
  const between = (b: BoardView, a: string, c: string) => {
    const on = (ref: string, x: number, y: number) => b.parts.find((p) => p.refdes === ref)!.pads.some((q) => q.x === x && q.y === y);
    const t = b.drawn!.tracks.find((t) => [[a, c], [c, a]].some(([u, v]) => on(u!, t.pts[0]!, t.pts[1]!) && on(v!, t.pts.at(-2)!, t.pts.at(-1)!)))!;
    return t.pts.length / 2 - 1;
  };

  it('between two pads on one line it lays one straight piece, and a track ends on its pad without a step; all connected and clear', () => {
    const k = buck();
    ok(k, [{ op: 'set_board', layers: 4, via_drill_mm: 0.3, via_pad_mm: 0.5 }]);
    const b = routed(k);
    clean(b);
    // (FB was laid as 15.9,14.272 → 15.9,14.3 → 14,14.3 → 14,14.272: out 0.028 mm onto the grid and back)
    expect(between(b, 'R2', 'R1')).toBe(1);
    // (SW ended 9.7,5.8 → 9.7,5.82 on L1)
    expect(jogs(b).filter((x) => /\((FB|SW)\)/.test(x.message))).toEqual([]);
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    const b = routed(k, 'LED board');
    clean(b);
    expect(between(b, 'R4', 'D2')).toBe(1);
    clean(routed(k, 'Main'));
  });
});
