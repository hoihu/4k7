import { describe, expect, it } from 'vitest';
import { buttCorners, insidePolygon, trackPieces, zoneBox, zoneContains, type BoardPad, type BoardPart, type BoardRules, type BoardView, type Track, type Via, type Zone } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { segDist } from '../src/geom.ts';
import { padPointDist } from '../src/keep.ts';
import { fillPours, type PourInput } from '../src/pours.ts';
import { buck } from './fixtures.ts';

// The pours as the filler makes them (pours.ts): polygons that keep the clearance from other nets'
// copper as it lies, relief rings and spokes at their own pads, their vias joined solid, and what
// they join read off the polygons. Each rule on a board small enough to say where the copper is,
// then the clearance on a routed board. See docs/design/layout.md §20.

const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const pad = (x: number, y: number, netId: string, more: Partial<BoardPad> = {}): BoardPad => ({ number: '1', x, y, w: 1, h: 1, shape: 'rect', layers: ['F.Cu'], netId, ...more });
const part = (p: BoardPad, i: number): BoardPart => ({ componentId: `P${i}`, refdes: `P${i}`, x: 0, y: 0, rot: 0, pads: [p], courtyard: { x: 0, y: 0, w: 1, h: 1 } }) as unknown as BoardPart;
const track = (netId: string, pts: number[]): Track => ({ netId, layer: 'F.Cu', width: 0.25, pts });
const via = (x: number, y: number, netId: string, more: Partial<Via> = {}): Via => ({ netId, x, y, drill: 0.3, pad: 0.6, ...more });
/** GND poured on F.Cu of a 10 mm square board with these pads (a part each), tracks and vias. */
const fill = (pads: BoardPad[], tracks: Track[] = [], vias: Via[] = [], more: Partial<PourInput> = {}) =>
  fillPours({ outline: { w: 10, h: 10 }, layers: ['F.Cu'], rules: RULES, parts: pads.map(part), planes: [{ netId: 'GND', layer: 'F.Cu' }], ...more }, tracks, vias);
/** Whether the pour has copper `d` mm off the corner of a pad's box (off a round pad: on its diagonal), and off the middle of its right side. */
const off = (z: Zone, p: BoardPad, d: number) => {
  const k = p.shape === 'round' ? Math.SQRT1_2 : 1;
  return [zoneContains(z, p.x + k * (p.w / 2 + d), p.y + k * (p.h / 2 + d)), zoneContains(z, p.x + p.w / 2 + d, p.y)];
};

describe('a pour as the filler makes it', () => {
  it('keeps the edge clearance, its corners rounded to half the minimum width', () => {
    const z = fill([pad(5, 5, 'GND')]).zones[0]!;
    expect(zoneBox(z)).toEqual([0.5, 0.5, 9.5, 9.5]);
    // (a 0.125 mm radius: 0.05 mm in from the corner both ways there is copper, 0.02 mm in there is none)
    expect(zoneContains(z, 0.55, 0.55)).toBe(true);
    expect(zoneContains(z, 0.52, 0.52)).toBe(false);
    expect(z.floating).toBeUndefined();
    expect(z.removed).toBeUndefined();
  });

  it('goes round another net\'s copper at the clearance: a rectangular pad with square corners, a round pad, a track and a via round', () => {
    const [sq, rd] = [pad(3, 3, 'A'), pad(7, 3, 'A', { shape: 'round' })];
    const z = fill([pad(1.5, 8.5, 'GND'), sq, rd], [track('B', [3, 7, 6, 7])], [via(8, 7, 'B')]).zones[0]!;
    // 0.19 mm off there is none, 0.21 mm off there is (the filler adds 4 µm); off the square pad's corner that is 0.27 and 0.3 mm from the pad
    expect(off(z, sq, 0.19)).toEqual([false, false]);
    expect(off(z, sq, 0.21)).toEqual([true, true]);
    expect(off(z, rd, 0.19)).toEqual([false, false]);
    expect(off(z, rd, 0.21)).toEqual([true, true]);
    // the track: beside it, and past its round end
    for (const [x, y] of [[4.5, 7 + 0.125], [6 + 0.125, 7], [6 + 0.125 * Math.SQRT1_2, 7 + 0.125 * Math.SQRT1_2]] as const) {
      const [ux, uy] = [(x - (x > 6 ? 6 : x)) / 0.125, (y - 7) / 0.125];
      expect(zoneContains(z, x + ux * 0.19, y + uy * 0.19), `${x}, ${y}`).toBe(false);
      expect(zoneContains(z, x + ux * 0.21, y + uy * 0.21), `${x}, ${y}`).toBe(true);
    }
    for (let a = 0; a < 360; a += 30) {
      const [ux, uy] = [Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
      expect(zoneContains(z, 8 + ux * (0.3 + 0.19), 7 + uy * (0.3 + 0.19)), `via, ${a}°`).toBe(false);
      expect(zoneContains(z, 8 + ux * (0.3 + 0.21), 7 + uy * (0.3 + 0.21)), `via, ${a}°`).toBe(true);
    }
  });

  it('relieves its own pads with a ring and spokes, and joins its vias, a pad with a via in it and a plane without reliefs solid', () => {
    const [plain, holds] = [pad(3, 5, 'GND'), pad(7, 2, 'GND')];
    const vias = [via(7, 7, 'GND'), via(7, 2, 'GND', { inPad: true })];
    const z = fill([plain, holds], [], vias).zones[0]!;
    // the 0.25 mm ring: open off the pad's corner, crossed by a spoke off the middle of each side, the pour beyond it
    expect(off(z, plain, 0.12)).toEqual([false, true]);
    expect(off(z, plain, 0.3)).toEqual([true, true]);
    expect(z.spokes.map((s) => s.pts.map((v, i) => Math.round((v - (i % 2 ? 5 : 3)) * 1000) / 1000))).toEqual([[0, 0, 0.85, 0], [0, 0, -0.85, 0], [0, 0, 0, 0.85], [0, 0, 0, -0.85]]);
    expect(z.spokes.every((s) => s.w === 0.3)).toBe(true);
    // (a spoke is 0.3 mm wide: 0.2 mm off its middle the ring is open)
    expect(zoneContains(z, 3.62, 5.1)).toBe(true);
    expect(zoneContains(z, 3.62, 5.2)).toBe(false);
    // solid: copper all round the via and the pad that holds one, and on them
    expect(off(z, holds, 0.12)).toEqual([true, true]);
    for (let a = 0; a < 360; a += 30) expect(zoneContains(z, 7 + 0.35 * Math.cos((a * Math.PI) / 180), 7 + 0.35 * Math.sin((a * Math.PI) / 180)), `${a}°`).toBe(true);
    expect(zoneContains(z, 7, 7)).toBe(true);
    const solid = fill([plain, holds], [], vias, { planes: [{ netId: 'GND', layer: 'F.Cu', style: { thermal: false } }] }).zones[0]!;
    expect(off(solid, plain, 0.12)).toEqual([true, true]);
    expect(solid.spokes).toEqual([]);
  });

  it('says what it joins by its polygons: pads in one piece of it are one group, a pad behind a wall is its own, its piece kept', () => {
    // a track of another net from edge to edge at x 6
    const wall = [track('A', [6, 0, 6, 10])];
    const { zones, groups } = fill([pad(2, 5, 'GND'), pad(4, 5, 'GND'), pad(8, 5, 'GND'), pad(8, 2, 'B')], wall);
    expect(groups).toEqual([{ netId: 'GND', pads: [0, 1] }, { netId: 'GND', pads: [2] }]);
    expect(zoneContains(zones[0]!, 3, 2)).toBe(true);
    expect(zoneContains(zones[0]!, 9, 8)).toBe(true);
    expect(zones[0]!.removed).toBeUndefined();
    // a gap in the wall the pour gets through joins them
    const gap = [track('A', [6, 0, 6, 4]), track('A', [6, 6, 6, 10])];
    expect(fill([pad(2, 5, 'GND'), pad(4, 5, 'GND'), pad(8, 5, 'GND')], gap).groups).toEqual([{ netId: 'GND', pads: [0, 1, 2] }]);
    // and so does the net's pour on the other side, through a via each side of the wall (a via is on every layer)
    const both: Partial<PourInput> = { layers: ['F.Cu', 'B.Cu'], planes: [{ netId: 'GND', layer: 'F.Cu' }, { netId: 'GND', layer: 'B.Cu' }] };
    const apart = fill([pad(2, 5, 'GND'), pad(4, 5, 'GND'), pad(8, 5, 'GND')], wall, [], both);
    expect(apart.groups).toEqual([{ netId: 'GND', pads: [0, 1] }, { netId: 'GND', pads: [2] }]);
    expect(apart.zones.map((z) => !!z.floating)).toEqual([false, true]);
    const through = fill([pad(2, 5, 'GND'), pad(4, 5, 'GND'), pad(8, 5, 'GND')], wall, [via(3, 8, 'GND'), via(8, 8, 'GND')], both);
    expect(through.groups).toEqual([{ netId: 'GND', pads: [0, 1, 2] }]);
    expect(through.zones.map((z) => !!z.floating)).toEqual([false, false]);
  });

  it('leaves out a piece that touches no copper of its net and counts it; touching none at all it keeps its largest piece and says it floats', () => {
    const wall = [track('A', [6, 0, 6, 10])];
    const z = fill([pad(2, 5, 'GND')], wall).zones[0]!;
    expect(zoneContains(z, 3, 2)).toBe(true);
    expect(zoneContains(z, 9, 8)).toBe(false);
    // right of the wall: 9.5 - 6.329 by 9 mm
    expect(z.removed).toMatchObject({ islands: 1, area: 28.5 });
    expect(z.removed!.at.x).toBeGreaterThan(6.4);
    expect(z.floating).toBeUndefined();
    // a via of the net in it keeps a piece as a pad does
    expect(fill([pad(2, 5, 'GND')], wall, [via(8, 5, 'GND')]).zones[0]!.removed).toBeUndefined();
    const lone = fill([pad(2, 5, 'B')], wall).zones[0]!;
    // (the larger piece, left of the wall, less the pad's cut)
    expect(lone.floating!.area).toBeGreaterThan(40);
    expect(zoneContains(lone, lone.floating!.at.x, lone.floating!.at.y)).toBe(true);
    expect(zoneContains(lone, 3, 2)).toBe(true);
    expect(zoneContains(lone, 9, 8)).toBe(false);
    expect(lone.removed).toMatchObject({ islands: 1 });
  });
});

describe('the pours of a routed board', () => {
  /** How far a point is from a track's copper as it is (0 inside). */
  function fromTrack(t: Track, x: number, y: number): number {
    if (t.fill) return Math.max(0, -insidePolygon(t.pts, x, y));
    const { round, butt, poly } = trackPieces(t);
    let d = Infinity;
    for (let i = 0; i + 3 < round.length; i += 2) d = Math.min(d, segDist(round[i]!, round[i + 1]!, round[i + 2]!, round[i + 3]!)(x, y) - t.width / 2);
    for (const c of [...butt.map((s) => buttCorners(s, t.width)), ...poly]) d = Math.min(d, -insidePolygon(c, x, y));
    return Math.max(0, d);
  }
  /** The pour's nearest copper to any other net's pad, track or via on its layer: from a point every 0.02 mm along its edges. */
  function nearest(b: BoardView, z: Zone): number {
    const pads = b.parts.flatMap((p) => p.pads).filter((p) => p.netId !== z.netId && (p.drill || p.layers.includes(z.layer)));
    const tracks = b.tracks.filter((t) => t.netId !== z.netId && t.layer === z.layer);
    const vias = b.vias.filter((v) => v.netId !== z.netId);
    // (what lies within a millimetre of the point only: by 2 mm squares)
    const near = new Map<string, ((x: number, y: number) => number)[]>();
    const put = (x0: number, y0: number, x1: number, y1: number, f: (x: number, y: number) => number) => {
      for (let i = Math.floor((x0 - 1) / 2); i <= Math.floor((x1 + 1) / 2); i++) for (let j = Math.floor((y0 - 1) / 2); j <= Math.floor((y1 + 1) / 2); j++) (near.get(`${i},${j}`) ?? near.set(`${i},${j}`, []).get(`${i},${j}`)!).push(f);
    };
    for (const p of pads) put(p.x - p.w / 2, p.y - p.h / 2, p.x + p.w / 2, p.y + p.h / 2, (x, y) => padPointDist(p, x, y));
    for (const v of vias) put(v.x - v.pad / 2, v.y - v.pad / 2, v.x + v.pad / 2, v.y + v.pad / 2, (x, y) => Math.max(0, Math.hypot(x - v.x, y - v.y) - v.pad / 2));
    for (const t of tracks) {
      const [xs, ys] = [t.pts.filter((_, i) => i % 2 === 0), t.pts.filter((_, i) => i % 2 === 1)];
      put(Math.min(...xs) - t.width, Math.min(...ys) - t.width, Math.max(...xs) + t.width, Math.max(...ys) + t.width, (x, y) => fromTrack(t, x, y));
    }
    let d = Infinity;
    for (const p of z.polys) {
      for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
        const [ax, ay, bx, by] = [p[j]!, p[j + 1]!, p[i]!, p[i + 1]!];
        const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.02));
        for (let q = 0; q <= n; q++) {
          const [x, y] = [ax + ((bx - ax) * q) / n, ay + ((by - ay) * q) / n];
          for (const f of near.get(`${Math.floor(x / 2)},${Math.floor(y / 2)}`) ?? []) d = Math.min(d, f(x, y));
        }
      }
    }
    // (and no copper of it on any of them)
    if ([...pads, ...vias].some((q) => zoneContains(z, q.x, q.y)) || tracks.some((t) => !t.fill && zoneContains(z, t.pts[0]!, t.pts[1]!))) return 0;
    return d;
  }

  it('keep the clearance from every other net\'s pad, track and via, on 2 layers and on 4 at 0.127 mm', () => {
    for (const rules of [{ layers: 2 }, { layers: 4, clearance_mm: 0.127 }]) {
      const k = buck();
      expect(k.transact({ summary: 'route', ops: [{ op: 'set_board', ...rules }, { op: 'route' }] as never }).status).toBe('ok');
      const b = k.board();
      expect(b.zones.length).toBeGreaterThanOrEqual(rules.layers === 4 ? 2 : 1);
      for (const z of b.zones) {
        const d = nearest(b, z);
        expect(d, `${JSON.stringify(rules)}: ${b.netNames[z.netId]} on ${z.layer}`).toBeGreaterThanOrEqual(b.rules.clearance);
        // (and it comes that near somewhere: the clearance and the filler's 4 µm, no wider a berth)
        expect(d, `${JSON.stringify(rules)}: ${b.netNames[z.netId]} on ${z.layer}`).toBeLessThan(b.rules.clearance + 0.006);
      }
      expect(b.diagnostics.filter((x) => x.code === 'DRC.CLEARANCE' || x.code === 'DRC.SHORT')).toEqual([]);
    }
  }, 30_000);
});
