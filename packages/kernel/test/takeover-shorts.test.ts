/**
 * Taking the router's copper over as drawn copper (set_copper_mode drawn keep: true) keeps the
 * parts exactly as the router saw them, so it adds no shorts (issue #370, docs/design/layout.md).
 * A two-pin part placed with a turn the placer then turned round by 180° (it faces its connections
 * that way) came back at the choice's turn under the router's tracks.
 */
import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return r;
};
const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());
const part = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!;
const shorts = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.SHORT').map((x) => x.message);

/** Each end of each drawn track on a pad or via of its own net, or on another track of it (and on no pad of another net). */
function loose(b: BoardView): string[] {
  const near = (x: number, y: number, a: number, c: number) => Math.hypot(x - a, y - c) < 0.01;
  /** Distance of (x, y) to the piece a–c. */
  const toPiece = (x: number, y: number, [ax, ay, cx, cy]: number[]) => {
    const [dx, dy] = [cx! - ax!, cy! - ay!];
    const u = Math.max(0, Math.min(1, ((x - ax!) * dx + (y - ay!) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(x - ax! - u * dx, y - ay! - u * dy);
  };
  const out: string[] = [];
  for (const t of b.drawn!.tracks) {
    for (const [x, y] of [[t.pts[0]!, t.pts[1]!], [t.pts.at(-2)!, t.pts.at(-1)!]] as const) {
      const pad = b.parts.some((p) => p.pads.some((q) => near(q.x, q.y, x, y) && q.netId === t.netId));
      const via = b.drawn!.vias.some((v) => v.netId === t.netId && near(v.x, v.y, x, y));
      const track = b.drawn!.tracks.some((o) => o !== t && o.netId === t.netId && o.layer === t.layer && o.pts.some((_, i) => i % 2 === 0 && i + 3 < o.pts.length && toPiece(x, y, o.pts.slice(i, i + 4)) < 0.01));
      const otherPad = b.parts.some((p) => p.pads.some((q) => near(q.x, q.y, x, y) && q.netId !== t.netId));
      if (otherPad || !(pad || via || track)) out.push(`${t.id} (${b.netNames[t.netId]}) at ${x}, ${y}`);
    }
  }
  return out;
}

/** Place `ref` where it stands with turn `rot` (and `away` somewhere), route, take the copper over. */
function takeover(k: Kernel, ref: string, rot: 90 | 180 | 270, away: { ref: string; dx: number; dy: number }, board?: string) {
  const on = board ? { board } : {};
  const at = part(view(k, board), ref);
  ok(k, [{ op: 'place', ref, x_mm: at.x, y_mm: at.y, rot, ...on }, { op: 'place', ref: away.ref, x_mm: at.x + away.dx, y_mm: at.y + away.dy, ...on }]);
  ok(k, [{ op: 'route', ...on }]);
  const c = view(k, board).newCopper;
  if (c) k.keepCopper(c);
  const router = view(k, board);
  expect(router.routing).toBe('done');
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: true, ...on }]);
  const drawn = view(k, board);
  return { router, drawn };
}

describe('taking the router\'s copper over (issue #370)', () => {
  it('a diode the placer turned round stays as the router saw it: no new shorts (second board)', () => {
    // D2 placed at 270°, the placer turns it round to 90° (it faces R4 and J3 that way)
    for (const [dx, dy] of [[8, 0], [-8, 0], [0, 8]] as const) {
      const k = twoBoards();
      const { router, drawn } = takeover(k, 'D2', 270, { ref: 'R4', dx, dy }, 'LED board');
      expect(part(router, 'D2').rot).toBe(90);
      expect(part(drawn, 'D2').rot).toBe(part(router, 'D2').rot);
      expect(part(drawn, 'D2').pads.map((p) => [p.number, p.x, p.y])).toEqual(part(router, 'D2').pads.map((p) => [p.number, p.x, p.y]));
      expect(shorts(drawn)).toEqual(shorts(router));
      expect(loose(drawn)).toEqual([]);
      // the main board is not touched
      expect(view(k).drawn).toBeUndefined();
    }
  });

  it('holds for the buck\'s diode at each turn (main board)', () => {
    for (const rot of [90, 180, 270] as const) {
      const k = buck();
      const { router, drawn } = takeover(k, 'D1', rot, { ref: 'L1', dx: 0, dy: -8 });
      expect(part(drawn, 'D1').rot).toBe(part(router, 'D1').rot);
      expect(shorts(drawn)).toEqual(shorts(router));
      expect(loose(drawn)).toEqual([]);
    }
  });

  it('a part placed with a turn in drawn mode still takes that turn', () => {
    const k = twoBoards();
    const { drawn } = takeover(k, 'D2', 270, { ref: 'R4', dx: 8, dy: 0 }, 'LED board');
    const d2 = part(drawn, 'D2');
    ok(k, [{ op: 'place', ref: 'D2', x_mm: d2.x, y_mm: d2.y, rot: 270, board: 'LED board' }]);
    expect(part(view(k, 'LED board'), 'D2').rot).toBe(270);
  });
});
