import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// A pad's drop to its plane that ends on a via of its net lying a few hundredths off the routing
// grid (a placed or thermal via, a drop via moved onto a pad's centre line) joins that via: no
// second via beside it, a hole on top of a hole (DRC.FAB_HOLE_SPACING). Issue #379.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};
/** Vias of one net whose centres are closer than a via pad (a doubled via). */
const crowded = (b: BoardView) => {
  const out: string[] = [];
  b.vias.forEach((a, i) => {
    for (const c of b.vias.slice(i + 1)) if (a.netId === c.netId && Math.hypot(a.x - c.x, a.y - c.y) < Math.min(a.pad, c.pad)) out.push(`(${a.x}, ${a.y}) / (${c.x}, ${c.y})`);
  });
  return out;
};
/** Route a board as the app does (its copper kept with the design), plain or fresh. */
const route = (k: Kernel, board: string | undefined, fresh = false) => {
  ok(k, [{ op: 'route', ...(board ? { board } : {}), ...(fresh ? { fresh } : {}) }]);
  const id = board ? resolveBoard(k.draftDesign(), board).id : undefined;
  const c = k.board({}, id).newCopper;
  if (c) k.keepCopper(c);
  return k.board({}, id);
};
const check = (b: BoardView) => {
  expect(crowded(b)).toEqual([]);
  expect(b.diagnostics.filter((x) => x.code === 'DRC.FAB_HOLE_SPACING').map((x) => x.message)).toEqual([]);
  expect(b.stats.unrouted).toBe(0);
};

describe('router: a drop onto an off-grid via of its net', () => {
  // One case per offset (each routes the board three times), so each stays well inside the default
  // test timeout on a loaded CI runner instead of four sharing it.
  it.each([[-1.03, -0.03], [-0.97, -0.03], [0.97, -0.03], [1.03, -0.03]] as const)('C3.2 drops onto a GND via placed at (%s, %s) mm from it, 0.03 mm off the grid: one via there, routed again too', (dx, dy) => {
    const k = buck();
    ok(k, [{ op: 'set_board', layers: 4, via_drill_mm: 0.3, via_pad_mm: 0.5 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }]);
    const c3 = k.board().parts.find((p) => p.refdes === 'C3')!.pads.find((q) => q.number === '2')!;
    ok(k, [{ op: 'add_vias', kind: 'points', net: 'GND', at: [{ x_mm: +(c3.x + dx).toFixed(3), y_mm: +(c3.y + dy).toFixed(3) }] }]);
    check(route(k, undefined));
    check(route(k, undefined, true));
    // a small move of another part: the kept copper and the new drops together
    const r3 = k.board().parts.find((p) => p.refdes === 'R3')!;
    ok(k, [{ op: 'place', ref: 'R3', x_mm: r3.x + 0.5, y_mm: r3.y }]);
    check(route(k, undefined));
  });

  it('holds on each board of a design of two (the LED board\'s GND drop)', () => {
    const k = twoBoards();
    ok(k, [{ op: 'set_board', board: 'LED board', layers: 4, via_drill_mm: 0.3, via_pad_mm: 0.5 }, { op: 'set_fab_profile', board: 'LED board', preset: 'jlcpcb/4l-1oz' }]);
    const id = resolveBoard(k.draftDesign(), 'LED board').id;
    const d2 = k.board({}, id).parts.find((p) => p.refdes === 'D2')!.pads.find((q) => q.number === '1')!;
    ok(k, [{ op: 'add_vias', board: 'LED board', kind: 'points', net: 'GND', at: [{ x_mm: +(d2.x - 0.03).toFixed(3), y_mm: +(d2.y - 1.03).toFixed(3) }] }]);
    const b = route(k, 'LED board');
    check(b);
    check(route(k, 'LED board', true));
    // the main board untouched by it
    expect(crowded(route(k, 'Main'))).toEqual([]);
  });
});
