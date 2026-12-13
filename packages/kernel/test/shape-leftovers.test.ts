import { describe, expect, it } from 'vitest';
import { insidePolygon, type BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { segmentsOf } from '../src/geom.ts';
import { twoBoards } from './fixtures.ts';

// The last pieces of issue #381: a draw_rect's square ends where it joins pads, a filled polygon's
// current capacity, and the route helper keeping out of a polygon's inside. See docs/design/layout.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'x', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const netId = (b: BoardView, name: string) => Object.keys(b.netNames).find((id) => b.netNames[id] === name)!;
const open = (b: BoardView, net: string) => b.unrouted.filter((u) => u.netId === netId(b, net));

// J1.1 (THT, 1.7 mm square at 5, 8.73, so x 4.15 to 5.85) and C1.1 (0.9 × 1.8 at 18.5, 14) on VBUS; GND below
function vbus(extra: unknown[] = []): Kernel {
  const k = new Kernel();
  ok(
    k,
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '22uF', voltage: '16V', package: '1206' } },
    { op: 'connect', pins: ['J1.1', 'C1.1'], net: 'VBUS' },
    { op: 'connect', pins: ['J1.2', 'C1.2'], net: 'GND' },
    ...extra,
    { op: 'set_board', width_mm: 30, height_mm: 20 },
    { op: 'place', ref: 'J1', x_mm: 5, y_mm: 10, rot: 0, lock: true },
    { op: 'place', ref: 'C1', x_mm: 20, y_mm: 14, rot: 0, lock: true },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
  );
  return k;
}

describe('draw_rect: its ends are square where it joins pads', () => {
  it('a rectangle ending 0.45 mm short of a pad (less than half its 1.5 mm side) does not join it; one reaching it does', () => {
    const k = vbus();
    ok(k, { op: 'draw_rect', from: [6.3, 8], to: [19, 9.5], net: 'VBUS' }, { op: 'draw_rect', from: [18, 9.5], to: [19, 14.5], net: 'VBUS' });
    expect(open(k.board(), 'VBUS')).toHaveLength(1);
    ok(k, { op: 'draw_rect', from: [5.5, 8], to: [6.5, 9.5], net: 'VBUS' });
    expect(open(k.board(), 'VBUS')).toEqual([]);
  });

  it('the edge check measures its end square: 0.6 mm off the edge (0.5 asked) is clear, a round end would not be', () => {
    const k = vbus();
    ok(k, { op: 'draw_rect', from: [22, 2], to: [29.4, 4], net: 'VBUS' });
    expect(k.board().diagnostics.filter((x) => x.code.startsWith('DRC.EDGE'))).toEqual([]);
  });

  it('holds per board on twoBoards: a rectangle short of a pad on the LED board leaves it open', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' });
    const b = k.board({}, led);
    // R4.2 (0.95 × 0.63 at 6.5, 11.23) and D2.2 (at 4.2) on LED_A: a 0.5 mm rectangle over D2.2, ending 0.2 mm short of R4.2
    const r4 = b.parts.find((p) => p.refdes === 'R4')!.pads.find((q) => q.netId === netId(b, 'LED_A'))!;
    ok(k, { op: 'draw_rect', from: [3.8, r4.y - 0.25], to: [r4.x - r4.w / 2 - 0.2, r4.y + 0.25], net: 'LED_A', board: 'LED board' });
    expect(open(k.board({}, led), 'LED_A')).toHaveLength(1);
    ok(k, { op: 'draw_rect', from: [r4.x - r4.w / 2 - 0.3, r4.y - 0.25], to: [r4.x, r4.y + 0.25], net: 'LED_A', board: 'LED board' });
    expect(open(k.board({}, led), 'LED_A')).toEqual([]);
    expect(k.board().drawn).toBeUndefined();
  });
});

describe('a filled polygon in the current check: judged at its narrowest between the copper it joins', () => {
  // J1.1 to C1.1 through a band along y: 0.4 mm high (thin) or 4 mm (fat, its leg down over C1.1 3 mm)
  const thin = [[3.5, 7.5], [6.5, 7.5], [6.5, 8.2], [19, 8.2], [19, 14.5], [18, 14.5], [18, 8.6], [6.5, 8.6], [6.5, 9.9], [3.5, 9.9]];
  const fat = [[3.5, 6], [19.5, 6], [19.5, 15], [16.5, 15], [16.5, 10], [3.5, 10]];
  const polygon = (b: BoardView) => b.current!.tracks.find((t) => t.id === 't1');

  it('a 0.4 mm neck on a 2 A net is flagged with its width; a 3 mm one is fine', () => {
    for (const [pts, narrow, flagged] of [[thin, 0.4, true], [fat, 3, false]] as const) {
      const k = vbus([{ op: 'set_net', net: 'VBUS', max_current: 2 }]);
      ok(k, { op: 'draw_polygon', points: pts, net: 'VBUS' });
      const b = k.board();
      expect(open(b, 'VBUS')).toEqual([]);
      const t = polygon(b)!;
      expect(t, 'the polygon is judged').toBeDefined();
      expect(t.polygon).toBe(true);
      expect(Math.abs(t.width - narrow)).toBeLessThan(0.12);
      expect(t.status !== 'ok').toBe(flagged);
      expect(b.diagnostics.some((x) => x.code.startsWith('DRC.CURRENT') && x.entities?.includes('t1'))).toBe(flagged);
    }
  });

  it('holds per board on twoBoards: a thin polygon on the LED board is judged there, not on the main board', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, { op: 'set_net', net: 'LED_A', max_current: 1 }, { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' });
    // D2.2 (at 4.2, 11.23) to R4.2 (at 6.5): a 0.15 mm band between two pad-sized ends
    const y = 11.228;
    const pts = [[3.8, y - 0.3], [4.6, y - 0.3], [4.6, y - 0.075], [6.1, y - 0.075], [6.1, y - 0.3], [6.9, y - 0.3], [6.9, y + 0.3], [6.1, y + 0.3], [6.1, y + 0.075], [4.6, y + 0.075], [4.6, y + 0.3], [3.8, y + 0.3]];
    ok(k, { op: 'draw_polygon', points: pts, net: 'LED_A', board: 'LED board' });
    const b = k.board({}, led);
    expect(open(b, 'LED_A')).toEqual([]);
    expect(polygon(b)?.status).not.toBe('ok');
    expect(Math.abs(polygon(b)!.width - 0.15)).toBeLessThan(0.08);
    expect(k.board().current?.tracks.some((t) => t.id === 't1') ?? false).toBe(false);
  });
});

// Guards (these held before): a track of another net cannot get inside a polygon without crossing
// its outline, which the helper keeps clear of, and it changes layer outside it.
describe('the route helper keeps out of a filled polygon, not only off its outline', () => {
  // VBUS polygon x 3.5 to 16, y 4 to 9.6 round J1.1; SIG from R1 (above it) to R2 (below it)
  const box = [[3.5, 4], [16, 4], [16, 9.6], [3.5, 9.6]];
  const crossing = (b: BoardView, net: string, poly: number[][]) =>
    b.tracks.filter((t) => t.netId === netId(b, net) && t.layer === 'F.Cu').some((t) => segmentsOf(t.pts).some(([ax, ay, bx, by]) => [0, 0.25, 0.5, 0.75, 1].some((u) => insidePolygon(poly.flat(), ax + (bx - ax) * u, ay + (by - ay) * u) > -0.1)));
  const viaInside = (b: BoardView, net: string, poly: number[][]) => b.vias.some((v) => v.netId === netId(b, net) && insidePolygon(poly.flat(), v.x, v.y) > -v.pad / 2);

  it('routes SIG round the polygon or under it, never through it, its vias outside it', () => {
    const k = vbus([
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '1k' } },
      { op: 'connect', pins: ['R1.1', 'R2.1'], net: 'SIG' },
      { op: 'connect', pins: ['R1.2', 'R2.2'], net: 'GND' },
    ]);
    ok(k, { op: 'place', ref: 'R1', x_mm: 10, y_mm: 2, rot: 0, lock: true }, { op: 'place', ref: 'R2', x_mm: 10, y_mm: 12, rot: 0, lock: true });
    ok(k, { op: 'draw_polygon', points: box, net: 'VBUS' }, { op: 'route', nets: ['SIG'] });
    const b = k.board();
    expect(open(b, 'SIG')).toEqual([]);
    expect(crossing(b, 'SIG', box)).toBe(false);
    expect(viaInside(b, 'SIG', box)).toBe(false);
    expect(b.diagnostics.filter((x) => x.code === 'DRC.SHORT' || x.code === 'DRC.CLEARANCE')).toEqual([]);
  });

  it('holds per board on twoBoards: the LED board routed round a +3V3 polygon over J3.1', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    // +3V3 polygon round J3.1 (3.5, 3.5) reaching to x 9.5; GND joins J3.2 (3.5, 6.04) and D2.K (4.2, 9.8)
    const poly = [[1, 1], [9.5, 1], [9.5, 4.9], [1, 4.9]];
    ok(k, { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' }, { op: 'draw_polygon', points: poly, net: '+3V3', board: 'LED board' }, { op: 'route', board: 'LED board' });
    const b = k.board({}, led);
    expect(crossing(b, 'GND', poly) || crossing(b, 'LED_A', poly)).toBe(false);
    expect(viaInside(b, 'GND', poly) || viaInside(b, 'LED_A', poly)).toBe(false);
    expect(b.diagnostics.filter((x) => x.code === 'DRC.SHORT')).toEqual([]);
  });
});
