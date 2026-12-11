import { describe, expect, it } from 'vitest';
import type { BoardView, Diagnostic } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// DRAW.ANGLE's hint (edit_copper with bend) snaps only the pieces off 45° to a 45°/90° dogleg,
// keeping the track's other corners, and only where the dogleg is clear (issue #388).

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection ?? r));
  return r;
};
const trackOf = (b: BoardView, id: string) => b.drawn!.tracks.find((t) => t.id === id)!;
const offAngle = (pts: number[]) => {
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const [dx, dy] = [Math.abs(pts[i + 2]! - pts[i]!), Math.abs(pts[i + 3]! - pts[i + 1]!)];
    if (dx > 0.002 && dy > 0.002 && Math.abs(dx - dy) > 0.002) return true;
  }
  return false;
};
const hard = (b: BoardView) => b.diagnostics.filter((x: Diagnostic) => ['DRC.SHORT', 'DRC.CLEARANCE', 'DRC.EDGE_CLEARANCE'].includes(x.code)).map((x) => x.message);
const has = (pts: number[], [x, y]: number[]) => pts.some((_, i) => i % 2 === 0 && Math.abs(pts[i]! - x!) < 1e-3 && Math.abs(pts[i + 1]! - y!) < 1e-3);

/**
 * A track A → B → C → D whose middle piece B → C (4 × 2 mm) is off 45°; A → B and C → D run straight.
 * `at` puts the local points on the board (shifted, and on the narrow LED board turned on its side).
 */
function setup(k: Kernel, net: string, at: (x: number, y: number) => [number, number], board?: string) {
  const on = board ? { board } : {};
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }]);
  const [A, B, C, D] = [at(0, 0), at(1.5, 0), at(5.5, 2), at(5.5, 3.5)];
  ok(k, [{ op: 'draw_track', net, from: A, to: D, via: [B, C], ...on }]);
  return { A, B, C, D, on };
}

const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());

function snapsOnlyTheOddPiece(k: Kernel, net: string, at: (x: number, y: number) => [number, number], board?: string) {
  const { A, B, C, D, on } = setup(k, net, at, board);
  const before = view(k, board);
  expect(before.diagnostics.some((x) => x.code === 'DRAW.ANGLE' && x.entities?.includes('t1'))).toBe(true);
  // the call the hint led the agent to (issue #388): via [] with bend
  const r = ok(k, [{ op: 'edit_copper', ids: ['t1'], via: [], bend: 'diagonal_first', ...on }]);
  expect(r.results[0]!.effect).toMatch(/1 piece/);
  const b = view(k, board);
  const pts = trackOf(b, 't1').pts;
  expect(offAngle(pts)).toBe(false);
  for (const p of [A, B, C, D]) expect(has(pts, p), `corner ${p} kept`).toBe(true);
  expect(pts.length / 2).toBe(5); // one corner added, none lost
  // diagonal first: the corner B + (2, 2) in local coordinates
  expect(has(pts, at(3.5, 2))).toBe(true);
  expect(b.diagnostics.some((x) => x.code === 'DRAW.ANGLE' && x.entities?.includes('t1'))).toBe(false);
  expect(hard(b)).toEqual(hard(before));
}

describe('edit_copper bend snaps the pieces off 45° (DRAW.ANGLE)', () => {
  const main = (x: number, y: number): [number, number] => [1.5 + x, 18 + y];

  it('replaces only the off-angle piece by a 45° dogleg, keeping the other corners (via [] as the agent called it)', () => {
    snapsOnlyTheOddPiece(buck(), 'SS', main);
  });

  it('bend without via does the same, and a track already at 45° stays as it is', () => {
    const k = buck();
    const { A, C, D } = setup(k, 'SS', main);
    ok(k, [{ op: 'edit_copper', ids: ['t1'], bend: 'straight_first' }]);
    const pts = trackOf(k.board(), 't1').pts;
    // straight first: the corner C − (2, 2), on from A → B (B is no corner any more)
    expect(pts).toEqual([A, main(3.5, 0), C, D].flat());
    ok(k, [{ op: 'edit_copper', ids: ['t1'], bend: 'diagonal_first' }]);
    expect(trackOf(k.board(), 't1').pts).toEqual(pts);
  });

  it('takes the other dogleg where the one asked for hits copper of another net', () => {
    const k = buck();
    setup(k, 'SS', main);
    ok(k, [{ op: 'draw_via', net: 'GND', at: main(3.5, 2.15) }]);
    const before = hard(k.board());
    const r = ok(k, [{ op: 'edit_copper', ids: ['t1'], bend: 'diagonal_first' }]);
    expect(r.results[0]!.effect).toMatch(/straight_first/);
    const b = k.board();
    expect(has(trackOf(b, 't1').pts, main(3.5, 0))).toBe(true);
    expect(offAngle(trackOf(b, 't1').pts)).toBe(false);
    expect(hard(b)).toEqual(before);
  });

  it('refuses, naming the copper in the way, where both doglegs would hit other copper; the track stays', () => {
    const k = buck();
    setup(k, 'SS', main);
    ok(k, [{ op: 'draw_via', net: 'GND', at: main(3.5, 2.15) }, { op: 'draw_via', net: 'GND', at: main(3.5, -0.15) }]);
    const pts = trackOf(k.board(), 't1').pts.slice();
    const r = k.transact({ summary: 'x', ops: [{ op: 'edit_copper', ids: ['t1'], via: [], bend: 'diagonal_first' }] });
    expect(r.status).toBe('rejected');
    expect(r.rejection!.message).toMatch(/t1/);
    expect(r.rejection!.message).toMatch(/v2|v3/);
    expect(r.rejection!.message).toMatch(/GND/);
    expect(trackOf(k.board(), 't1').pts).toEqual(pts);
  });

  it('holds per board on twoBoards: on the LED board, the main board untouched', () => {
    const k = twoBoards();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'Main' }, { op: 'draw_track', net: 'SS', from: main(0, 0), to: main(1.5, 0), board: 'Main' }]);
    const mainBefore = k.board().drawn!.tracks.map((t) => t.pts);
    // (the LED board is narrow: the shape turned on its side, right of J3)
    snapsOnlyTheOddPiece(k, 'LED_A', (x, y) => [5.6 + y, 1 + x], 'LED board');
    expect(k.board().drawn!.tracks.map((t) => t.pts)).toEqual(mainBefore);
  });
});
