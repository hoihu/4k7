import { describe, expect, it } from 'vitest';
import { buttCorners, insidePolygon, trackPieces, zoneContains, type BoardView, type Track, type Zone } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { segDist } from '../src/geom.ts';
import { twoBoards } from './fixtures.ts';

// A pour cut round another net's track takes the track's copper as it is (trackPieces): a square end
// (Track.caps), a taper's trapezoid (Track.taper), a filled polygon (Track.fill), grown by the
// clearance, not the round-ended stroke of its full width. Issue #381. See docs/design/layout.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'pour', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const netId = (b: BoardView, name: string) => Object.keys(b.netNames).find((id) => b.netNames[id] === name)!;
const pourOf = (b: BoardView, net: string) => b.zones.find((z) => z.layer === 'F.Cu' && z.netId === netId(b, net))!;

/** Whether the pour has copper at a point. */
const copper = (z: Zone, x: number, y: number) => zoneContains(z, x, y);

/** How far a point is from a track's copper as it is (0 inside). */
function fromTrack(t: Track, x: number, y: number): number {
  if (t.fill) return Math.max(0, -insidePolygon(t.pts, x, y));
  const { round, butt, poly } = trackPieces(t);
  let d = Infinity;
  for (let i = 0; i + 3 < round.length; i += 2) d = Math.min(d, segDist(round[i]!, round[i + 1]!, round[i + 2]!, round[i + 3]!)(x, y) - t.width / 2);
  for (const c of [...butt.map((s) => buttCorners(s, t.width)), ...poly]) d = Math.min(d, -insidePolygon(c, x, y));
  return Math.max(0, d);
}

/** The pour's nearest copper to the tracks of other nets: from its edges, a point every 0.01 mm along them (0 with copper on a track). */
function nearest(b: BoardView, z: Zone): number {
  const tracks = b.tracks.filter((t) => t.netId !== z.netId && t.layer === z.layer);
  if (tracks.some((t) => !t.fill && copper(z, t.pts[0]!, t.pts[1]!))) return 0;
  let d = Infinity;
  for (const p of z.polys) {
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const [ax, ay, bx, by] = [p[j]!, p[j + 1]!, p[i]!, p[i + 1]!];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.01));
      for (let q = 0; q <= n; q++) for (const t of tracks) d = Math.min(d, fromTrack(t, ax + ((bx - ax) * q) / n, ay + ((by - ay) * q) / n));
    }
  }
  return d;
}

const clean = (b: BoardView) => b.diagnostics.filter((x) => ['DRC.SHORT', 'DRC.CLEARANCE'].includes(x.code));

function board(): Kernel {
  const k = new Kernel();
  ok(
    k,
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '22uF', voltage: '16V', package: '1206' } },
    { op: 'connect', pins: ['J1.1', 'C1.1'], net: 'VBUS' },
    { op: 'connect', pins: ['J1.2', 'C1.2'], net: 'GND' },
    { op: 'set_board', width_mm: 40, height_mm: 30 },
    { op: 'place', ref: 'J1', x_mm: 5, y_mm: 25, rot: 0, lock: true },
    { op: 'place', ref: 'C1', x_mm: 35, y_mm: 25, rot: 0, lock: true },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
    { op: 'set_plane', layer: 'F.Cu', net: 'GND' },
  );
  return k;
}

describe('the pour cut round a track: its true shape', () => {
  it('cuts a square end, a taper and a polygon as they are: copper where the round cut took it, the clearance kept', () => {
    const k = board();
    ok(
      k,
      // a 1.5 mm VBUS track square at both ends, 10 to 16 on y 6
      { op: 'draw_track', net: 'VBUS', from: [10, 6], to: [16, 6], width_mm: 1.5, cap: 'square' },
      // 1.5 mm tapering over its last 2 mm into a 0.5 mm one at x 26, on y 14
      { op: 'draw_track', net: 'VBUS', from: [20, 14], to: [26, 14], width_mm: 1.5 },
      { op: 'draw_track', net: 'VBUS', from: [26, 14], to: [32, 14], width_mm: 0.5, taper_mm: 2 },
      // a VBUS polygon 4 × 4 mm
      { op: 'draw_polygon', points: [[8, 12], [12, 12], [12, 16], [8, 16]], net: 'VBUS' },
    );
    const b = k.board();
    expect(b.tracks.find((t) => t.width === 1.5 && t.pts[1] === 6)!.caps).toEqual(['square', 'square']);
    expect(b.tracks.find((t) => t.pts[0] === 20)!.taper).toEqual([{ end: 1, mm: 2, to: 0.5 }]);
    const z = pourOf(b, 'GND');
    const c = Math.max(b.rules.clearance, 0);
    // beyond the square end, c + 0.1 out along the track: copper (the round cut reached 0.75 + c)
    expect(copper(z, 16 + c + 0.1, 6)).toBe(true);
    expect(copper(z, 10 - c - 0.1, 6)).toBe(true);
    // and past the corner of the square end, as near as the clearance allows
    expect(copper(z, 16 + c * 0.7 + 0.05, 6.75 + c * 0.7 + 0.05)).toBe(true);
    expect(copper(z, 16 + c - 0.05, 6)).toBe(false);
    // beside the taper's narrow end, c + 0.1 off its side: copper (the full-width cut reached 0.75 + c)
    expect(copper(z, 25.9, 14.27 + c + 0.1)).toBe(true);
    expect(copper(z, 25.9, 14.27 + c - 0.05)).toBe(false);
    // inside the polygon of another net: no pour; beside it, c + 0.1 off its side: pour
    expect(copper(z, 10, 14)).toBe(false);
    expect(copper(z, 12 + c + 0.1, 14)).toBe(true);
    // nowhere nearer the tracks than the clearance
    expect(nearest(b, z)).toBeGreaterThanOrEqual(c);
    expect(clean(b)).toEqual([]);
  });

  it('holds per board on twoBoards: the LED board\'s pour round its square end, the main board untouched', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    const main = k.board().zones.map((z) => z.polys);
    ok(
      k,
      { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' },
      { op: 'set_plane', layer: 'F.Cu', net: 'GND', board: 'LED board' },
      { op: 'draw_track', net: 'LED_A', from: [5.5, 3], to: [7.5, 3], width_mm: 1, cap: 'square', board: 'LED board' },
    );
    const b = k.board({}, led);
    const z = pourOf(b, 'GND');
    const c = b.rules.clearance;
    expect(copper(z, 7.5 + c + 0.1, 3)).toBe(true);
    expect(copper(z, 7.5 + c - 0.05, 3)).toBe(false);
    expect(nearest(b, z)).toBeGreaterThanOrEqual(c);
    expect(clean(b)).toEqual([]);
    expect(k.board().zones.map((z) => z.polys)).toEqual(main);
  });
});
