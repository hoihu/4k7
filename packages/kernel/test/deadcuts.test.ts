import { describe, expect, it } from 'vitest';
import type { BoardPad, BoardPart, BoardRules, Track, Zone, ZoneCut } from '@4k7/schema';
import { route } from '../src/router.ts';
import { regrowDeadCuts } from '../src/routepours.ts';

// GND poured on F.Cu, its pad at the left; a wall of other nets' copper at x 12–16 leaves the right
// of the board an island of the pour that touches nothing of GND (dead copper, cut out)
const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const pad = (number: string, x: number, y: number, w: number, h: number, netId: string): BoardPad => ({ number, x, y, w, h, shape: 'rect', layers: ['F.Cu'], netId });
const part = (refdes: string, pads: BoardPad[]): BoardPart => ({ componentId: refdes, refdes, x: 0, y: 0, rot: 0, pads, courtyard: { x: 0, y: 0, w: 1, h: 1 } }) as unknown as BoardPart;
const track = (netId: string, pts: number[], width = 0.25): Track => ({ netId, layer: 'F.Cu', width, pts });
const gnd = part('G', [pad('1', 4, 5, 1, 1, 'GND')]);
const board = (parts: BoardPart[], tracks: Track[], rules = RULES) => route({ outline: { w: 20, h: 10 }, layers: ['F.Cu'], rules, parts: [...parts, gnd], powerNets: new Set(), planes: [{ netId: 'GND', layer: 'F.Cu' }], keep: { tracks, vias: [] } } as never);
const pour = (r: ReturnType<typeof route>) => r.zones.find((z) => z.netId === 'GND')!;
// a row of 13 pads 0.45 mm wide (a TSSOP's side), each on its own net
const row = Array.from({ length: 13 }, (_, k) => pad(String(k + 1), 14.03, 0.47 + k * 0.7333, 1.6, 0.45, `N${k}`));
// a track from the top edge to the bottom, with a 45° run
const diagonal = (width: number, clearance: number) =>
  board([part('P', [pad('1', 12, 0.5, 2 * width, 2 * width, 'A'), pad('2', 16, 9.5, 2 * width, 2 * width, 'A')])], [track('A', [12, 0.5, 12, 2.5, 16, 6.5, 16, 9.5], width)], { ...RULES, clearance, track: width });

// the exact shape, as the canvas and the Gerbers draw it
const segD = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
  const [dx, dy] = [bx - ax, by - ay];
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};
const lineD = (x: number, y: number, p: number[]) => {
  let d = Infinity;
  for (let i = 0; i + 3 < p.length; i += 2) d = Math.min(d, segD(x, y, p[i]!, p[i + 1]!, p[i + 2]!, p[i + 3]!));
  return d;
};
const inCut = (c: ZoneCut, x: number, y: number) =>
  c.k === 'circle' ? Math.hypot(x - c.x, y - c.y) < c.d / 2 : c.k === 'rect' ? x > c.x && x < c.x + c.w && y > c.y && y < c.y + c.h : c.k === 'stroke' ? lineD(x, y, c.pts) < c.w / 2 : false;
const copper = (z: Zone, x: number, y: number) => {
  const s = z.shape!;
  const [x0, y0, x1, y1] = s.outline;
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  return s.adds.some((a) => lineD(x, y, a.pts) < a.w / 2) || !s.cuts.some((c) => inCut(c, x, y));
};
/** The pieces of copper right of x 10, sampled every 0.01 mm: their sizes in samples, biggest first. */
function pieces(z: Zone) {
  const [X0, step, nx, ny] = [10, 0.01, 1000, 1000];
  const on = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) on[j * nx + i] = copper(z, X0 + (i + 0.5) * step, (j + 0.5) * step) ? 1 : 0;
  const sizes: number[] = [];
  for (let s = 0; s < on.length; s++) {
    if (on[s] !== 1) continue;
    let n = 0;
    const stack = [s];
    on[s] = 2;
    while (stack.length) {
      const c = stack.pop()!;
      n++;
      const i = c % nx;
      for (const q of [i > 0 ? c - 1 : -1, i < nx - 1 ? c + 1 : -1, c - nx, c + nx]) {
        if (q >= 0 && q < on.length && on[q] === 1) {
          on[q] = 2;
          stack.push(q);
        }
      }
    }
    sizes.push(n);
  }
  return sizes.sort((a, b) => b - a);
}

describe('dead pour islands', () => {
  it('are cut out whole: no slivers left beside a row of pads or along a diagonal track', () => {
    // (before: 0.07 mm strips beside each pad, a row of 0.04 mm specks along the track, a 0.15 mm strip at 0.1 mm rules)
    for (const r of [board([part('U', row)], []), diagonal(0.25, 0.2), diagonal(0.1, 0.1)]) {
      const z = pour(r);
      expect(z.removed).toMatchObject({ islands: 1 });
      expect(pieces(z)).toHaveLength(1); // the kept fill, left of the wall
    }
  }, 60_000);

  it('are cut again on planes kept from 0.7.0, without taking any of the kept fill', () => {
    const z = pour(board([part('U', row)], []));
    // the same plane as 0.7.0 cut it: the island's cells (those right of the pads by the clearance
    // and the grid's margin, 0.275 mm) in rows, each grown by a cell
    const G = 0.1;
    const rowCuts: ZoneCut[] = [];
    for (let j = 6; j <= 94; j++) {
      const free = (i: number) => row.every((p) => Math.hypot(Math.max(0, Math.abs(i * G - p.x) - p.w / 2), Math.max(0, Math.abs(j * G - p.y) - p.h / 2)) >= 0.275);
      let start = 149;
      while (!free(start)) start++;
      rowCuts.push({ k: 'rect', x: +(start * G - G).toFixed(3), y: +(j * G - G).toFixed(3), w: +((195 - start + 1) * G).toFixed(3), h: 0.2 });
    }
    // (the cuts made now: cells from their edges, half a cell off the grid, overlapping by 0.005 mm)
    const onGrid = (v: number) => Math.abs(v / G - Math.round(v / G)) < 1e-6;
    const newCut = (c: ZoneCut) => c.k === 'rect' && onGrid(c.x + G / 2 + 0.005) && onGrid(c.y + G / 2 + 0.005);
    const old: Zone = { ...z, shape: { ...z.shape!, cuts: [...z.shape!.cuts.filter((c) => !newCut(c)), ...rowCuts] } };
    const before = pieces(old);
    expect(before.length).toBeGreaterThan(1); // the slivers
    const [now] = regrowDeadCuts([old], { w: 20, h: 10 });
    expect(now!.shape!.cuts.filter((c) => c.k === 'rect' && onGrid(c.x) && onGrid(c.y))).toEqual([]);
    expect(pieces(now!)).toEqual([before[0]]);
    // (a plane cut as now is left as it is)
    const zones = [now!];
    expect(regrowDeadCuts(zones, { w: 20, h: 10 })).toBe(zones);
  }, 60_000);
});
