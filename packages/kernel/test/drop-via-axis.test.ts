/**
 * The route helper's drops onto a plane from off-grid pads (issue #462): the via of a drop stands
 * on its pad's axis (or a 45° line from it), not at the grid point beside it, so the stub has no
 * piece shorter than its width (DRAW.JOG) and none just off 45° (DRAW.ANGLE). See
 * docs/design/layout.md (drawn copper).
 */
import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return r;
};
const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());
const at = (a: { x: number; y: number }, x: number, y: number) => Math.hypot(a.x - x, a.y - y) < 1e-3;

/** The drop from a pad: its track (pad centre to a via) and the via. */
function dropOf(b: BoardView, ref: string, pad: string) {
  const q = b.parts.find((p) => p.refdes === ref)!.pads.find((x) => x.number === pad)!;
  for (const t of b.drawn!.tracks) {
    const [s, e] = [{ x: t.pts[0]!, y: t.pts[1]! }, { x: t.pts.at(-2)!, y: t.pts.at(-1)! }];
    for (const [p, o] of [[s, e], [e, s]] as const) {
      if (!at(p, q.x, q.y)) continue;
      const via = b.drawn!.vias.find((v) => v.netId === t.netId && at(v, o.x, o.y));
      if (via) return { pad: q, track: t, via };
    }
  }
  throw new Error(`no drop from ${ref}.${pad}`);
}
/** Whether the via lies on the pad's axis or on a 45° line from its centre. */
const lined = (pad: { x: number; y: number }, v: { x: number; y: number }) => {
  const [dx, dy] = [Math.abs(v.x - pad.x), Math.abs(v.y - pad.y)];
  return dx < 1e-3 || dy < 1e-3 || Math.abs(dx - dy) < 1e-3;
};
const shapeOf = (b: BoardView, ids: string[]) => b.diagnostics.filter((x) => (x.code === 'DRAW.JOG' || x.code === 'DRAW.ANGLE') && x.entities.some((e) => ids.includes(e))).map((x) => x.message);
/** Every drop the helper laid onto the GND plane from an SMD pad. */
const gndDrops = (b: BoardView) => {
  const gnd = Object.entries(b.netNames).find(([, n]) => n === 'GND')![0];
  return b.parts.flatMap((p) => p.pads.filter((q) => q.netId === gnd && !q.drill).flatMap((q) => {
    try {
      return [{ ref: `${p.refdes}.${q.number}`, ...dropOf(b, p.refdes, q.number) }];
    } catch {
      return [];
    }
  }));
};
const cap = (board?: string, pkg = '0402'): Transaction['ops'] => [
  { op: 'add_part', part: 'generic:C', refdes: 'C9', params: { capacitance: '100nF', voltage: '16V', package: pkg }, ...(board ? { sheet: 'LED' } : {}) },
  { op: 'connect', pins: board ? ['C9.1', 'R4.1'] : ['C9.1', 'U1.VIN'] },
  { op: 'connect', pins: board ? ['C9.2', 'D2.K'] : ['C9.2', 'U1.GND'] },
];

describe('the route helper\'s drop vias from off-grid pads', () => {
  it('stand on the pad\'s axis: an 0402\'s and an IC pin\'s drop runs straight, no jog or off-45° piece', () => {
    const k = buck();
    ok(k, cap());
    // (0.88 mm between the pads: C9.2 lands at y 20.08, off the 0.1 mm grid)
    ok(k, [{ op: 'place', ref: 'C9', x_mm: 20.84, y_mm: 19.65, rot: 90 }]);
    ok(k, [{ op: 'set_plane', layer: 'B.Cu', net: 'GND' }, { op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [{ op: 'route' }]);
    const b = k.board();
    const c9 = dropOf(b, 'C9', '2');
    expect(c9.pad.y).toBeCloseTo(20.08, 3);
    expect(c9.via.y).toBe(c9.pad.y);
    expect(c9.track.pts.length).toBe(4);
    // U1's GND pin at y 10.27 drops the same way
    const u1 = dropOf(b, 'U1', '7');
    expect(lined(u1.pad, u1.via), `${u1.via.x}, ${u1.via.y}`).toBe(true);
    const drops = gndDrops(b);
    expect(drops.length).toBeGreaterThan(2);
    for (const x of drops) expect(lined(x.pad, x.via), `${x.ref} → ${x.via.x}, ${x.via.y}`).toBe(true);
    expect(shapeOf(b, drops.map((x) => x.track.id))).toEqual([]);
    // (the vias stay clear: no hard finding)
    expect(b.diagnostics.filter((x) => ['DRC.SHORT', 'DRC.CLEARANCE'].includes(x.code))).toEqual([]);
    expect(b.unrouted).toEqual([]);
  });

  it('on the second board too (a drop that ended 0.1 mm off its pad\'s axis with a 0.14 mm jog), the main board untouched', () => {
    const k = twoBoards();
    const on = { board: 'LED board' };
    ok(k, cap('LED board', '1206'));
    ok(k, [{ op: 'place', ref: 'C9', x_mm: 8.2, y_mm: 7.3, rot: 0, ...on }]);
    ok(k, [{ op: 'set_plane', layer: 'B.Cu', net: 'GND', ...on }, { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }]);
    ok(k, [{ op: 'route', ...on }]);
    const b = view(k, 'LED board');
    const c9 = dropOf(b, 'C9', '2');
    expect(lined(c9.pad, c9.via), `${c9.via.x}, ${c9.via.y}`).toBe(true);
    expect(c9.track.pts.length).toBe(4);
    expect(shapeOf(b, [c9.track.id])).toEqual([]);
    expect(b.unrouted).toEqual([]);
    expect(view(k, 'Main').drawn).toBeUndefined();
  });
});
