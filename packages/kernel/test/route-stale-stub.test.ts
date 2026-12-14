/**
 * The route helper's leftovers in a pour (issue #361, docs/design/layout.md §9): a piece of its
 * copper that touches nothing of its net but the pour is loose. The helper takes it up when it
 * routes the net (also with fresh and parts), and DRAW.DANGLING names it; a track that ends in the
 * pour from a pad is fine.
 */
import { describe, expect, it } from 'vitest';
import { zoneRects, type BoardView, type Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return r;
};
const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());
const gndOf = (b: BoardView) => Object.entries(b.netNames).find(([, n]) => n === 'GND')![0];
const dangling = (b: BoardView, id: string) => b.diagnostics.filter((x) => x.code === 'DRAW.DANGLING' && x.entities.includes(id));
const has = (b: BoardView, id: string) => b.drawn!.tracks.some((t) => t.id === id);

/**
 * Drawn copper laid by the helper with a GND pour on F.Cu; then a ground drop's via erased and its
 * part removed: the drop's track is left under where the part was, touching only the pour.
 */
function leftover(k: Kernel, board?: string) {
  const on = board ? { board } : {};
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }, { op: 'route', ...on }, { op: 'set_plane', layer: 'F.Cu', net: 'GND', ...on }]);
  const b = view(k, board);
  const gnd = gndOf(b);
  const pads = b.parts.flatMap((p) => p.pads.filter((q) => q.netId === gnd && !q.drill).map((q) => ({ p, q })));
  for (const t of b.drawn!.tracks) {
    if (t.netId !== gnd || t.by !== 'helper' || t.layer !== 'F.Cu') continue;
    const via = b.drawn!.vias.find((v) => v.netId === gnd && Math.hypot(v.x - t.pts.at(-2)!, v.y - t.pts.at(-1)!) < 0.01);
    const at = pads.find(({ q }) => Math.hypot(q.x - t.pts[0]!, q.y - t.pts[1]!) < 0.01);
    if (!via || !at || b.drawn!.tracks.some((o) => o !== t && o.netId === gnd && [o.pts[0], o.pts.at(-2)].some((x, i) => Math.hypot(x! - via.x, (i ? o.pts.at(-1)! : o.pts[1]!) - via.y) < 0.01))) continue;
    ok(k, [{ op: 'erase_copper', ids: [via.id], ...on }, { op: 'remove', ref: at.p.refdes }]);
    return { stub: t, part: at.p.refdes };
  }
  throw new Error('no ground drop of the helper to strand');
}

describe('the route helper\'s leftover in a pour', () => {
  it('is named DRAW.DANGLING, and taken up when the helper routes its net again (fresh at other parts, then all)', () => {
    const k = buck();
    const { stub } = leftover(k);
    const b = view(k);
    expect(has(b, stub.id)).toBe(true);
    // (it lies in the pour, and only there)
    expect(dangling(b, stub.id).length).toBe(2);
    expect(dangling(b, stub.id)[0]!.message).toMatch(/meets no copper of its net, only its pour/);
    // the issue's sequence: fresh at the parts round it, then the rest
    ok(k, [{ op: 'route', fresh: true, parts: ['U1', 'C3'] }, { op: 'route' }]);
    const after = view(k);
    expect(has(after, stub.id)).toBe(false);
    expect(after.drawn!.tracks.some((t) => t.netId === stub.netId && JSON.stringify(t.pts) === JSON.stringify(stub.pts))).toBe(false);
    expect(after.diagnostics.filter((x) => x.code === 'DRAW.DANGLING')).toEqual([]);
    expect(after.unrouted).toEqual([]);
  });

  it('a plain route of the net takes it up as a loose piece of its own', () => {
    const k = buck();
    const { stub } = leftover(k);
    const r = ok(k, [{ op: 'route', nets: ['GND'] }]);
    expect(r.results[0]!.effect).toMatch(new RegExp(`1 loose piece\\(s\\) of its own taken up first \\(${stub.id}\\)`));
    expect(has(view(k), stub.id)).toBe(false);
  });

  it('on the second board too', () => {
    const k = twoBoards();
    const { stub } = leftover(k, 'LED board');
    expect(dangling(view(k, 'LED board'), stub.id).length).toBe(2);
    ok(k, [{ op: 'route', nets: ['GND'], board: 'LED board' }]);
    expect(has(view(k, 'LED board'), stub.id)).toBe(false);
    // the main board's copper is untouched
    expect(view(k, 'Main').drawn).toBeUndefined();
  });
});

describe('DRAW.DANGLING on a pour', () => {
  /** The buck in drawn copper with a GND pour on F.Cu, and a free spot of that pour (centre of its largest piece). */
  const poured = () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'set_plane', layer: 'F.Cu', net: 'GND' }]);
    return k;
  };
  it('a track you draw that touches only the pour dangles; one from a ground pad into the pour does not', () => {
    const k = poured();
    const b = view(k);
    const gnd = gndOf(b);
    const z = b.zones.find((x) => x.netId === gnd && x.layer === 'F.Cu')!;
    // (the biggest rectangle of the pour's copper on a 0.1 mm grid)
    const rects = zoneRects(z);
    let best = 0;
    for (let i = 4; i + 3 < rects.length; i += 4) if (rects[i + 2]! * rects[i + 3]! > rects[best + 2]! * rects[best + 3]!) best = i;
    const [x, y, w, h] = rects.slice(best, best + 4) as [number, number, number, number];
    expect(Math.min(w, h)).toBeGreaterThan(1);
    const [cx, cy] = [x + w / 2, y + h / 2];
    const lone = ok(k, [{ op: 'draw_track', net: 'GND', from: [cx - 0.4, cy], to: [cx + 0.4, cy] }]).results[0]!.ids!.find((s) => /^t\d+$/.test(s))!;
    expect(dangling(view(k), lone).length).toBe(2);
    // from a ground pad: its end in the pour is where it joins it
    const pad = view(k).parts.find((p) => p.refdes === 'C5')!.pads.find((q) => q.netId === gnd)!;
    const joined = ok(k, [{ op: 'draw_track', net: 'GND', from: [pad.x, pad.y], to: [pad.x - 1, pad.y] }]).results[0]!.ids!.find((s) => /^t\d+$/.test(s))!;
    expect(dangling(view(k), joined)).toEqual([]);
  });
});
