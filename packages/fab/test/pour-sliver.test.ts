import { describe, expect, it } from 'vitest';
import type { Kernel } from '@4k7/kernel';
import type { BoardView } from '@4k7/schema';
import { draw, gerbers, readGerber } from '../src/index.ts';
import { resolveBoard } from '../../kernel/src/boards.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// A strip of a pour narrower than the pour's minimum width (0.25 mm, with or without a fab profile)
// is left out of the F.Cu Gerber; the rest of the pour is as it was. Issue #465. See
// docs/design/layout.md §5.1 (a pour's minimum width) and docs/design/fab-rules.md (pour slivers).
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'sliver', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
/** A track of `net` along y with a GND pour on F.Cu (3 mm deep, its bottom edge clear of the buck's pads) whose top edge leaves a `strip` wide strip above its clearance (as in the kernel's pour-sliver test; 3 mm deep, clear of the buck's pads). */
const trackUnderPourEdge = (net: string, x0: number, x1: number, y: number, strip: number, on: { board?: string } = {}) => [
  { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
  { op: 'erase_copper', all: true, ...on },
  { op: 'draw_track', net, from: [x0, y], to: [x1, y], ...on },
  { op: 'set_plane', layer: 'F.Cu', net: 'GND', rect: { x_mm: x0 - 1, y_mm: y - 0.325 - strip, width_mm: x1 - x0 + 2, height_mm: 3 }, ...on },
];
/** The F.Cu Gerber read back and drawn on a 0.01 mm grid: the copper area (mm²) inside board box [x0, y0, x1, y1], and outside it within `all`. */
function copper(b: BoardView, box: number[], all: number[]): { inside: number; outside: number } {
  const file = gerbers(b, 'x').find((f) => f.name === 'x-F_Cu.gbr')!.content;
  const res = 0.01;
  const [ax0, ay0, ax1, ay1] = all as [number, number, number, number];
  // files' y runs up from the bottom edge
  const g = { x0: ax0, y0: b.outline.h - ay1, W: Math.round((ax1 - ax0) / res), H: Math.round((ay1 - ay0) / res), res };
  const px = draw(g, readGerber(file).objects);
  let [inside, outside] = [0, 0];
  for (let j = 0; j < g.H; j++)
    for (let i = 0; i < g.W; i++) {
      if (!px[j * g.W + i]) continue;
      const [x, y] = [g.x0 + (i + 0.5) * res, b.outline.h - (g.y0 + (j + 0.5) * res)];
      if (x >= box[0]! && x <= box[2]! && y >= box[1]! && y <= box[3]!) inside += res * res;
      else outside += res * res;
    }
  return { inside, outside };
}

/** The board as it was before pours had a minimum width: the polygon cuts that take the narrow copper out are left off. */
const untrimmed = (b: BoardView): BoardView => ({ ...b, zones: b.zones.map((z) => (z.shape ? { ...z, shape: { ...z.shape, cuts: z.shape.cuts.filter((c) => c.k !== 'poly') } } : z)) });

describe('pour slivers are left out of the Gerber', () => {
  it('a 0.1 mm strip is gone, with a fab profile (Eurocircuits 4C) and without one; the rest of the pour is unchanged', () => {
    const [k, bare] = [buck(), buck()];
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    // the strip: y 4.575 to 4.675 over the track; the cuts may reach 0.005 mm past it
    const [strip, near, all] = [[2.5, 4.58, 9.5, 4.67], [1.5, 4.5, 10.5, 4.75], [0, 4, 12, 9]];
    const was = copper(untrimmed(bare.board()), strip, all);
    expect(was.inside).toBeGreaterThan(0.5);
    for (const b of [k.board(), bare.board()]) {
      expect(copper(b, strip, all).inside).toBe(0);
      const [w, n] = [copper(untrimmed(b), near, all), copper(b, near, all)];
      expect(n.outside).toBeCloseTo(w.outside, 1);
    }

    // a 0.4 mm strip stays
    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    expect(gerbers(k.board(), 'x').find((f) => f.name === 'x-F_Cu.gbr')!.content).toBe(gerbers(bare.board(), 'x').find((f) => f.name === 'x-F_Cu.gbr')!.content);
    expect(copper(k.board(), [2.5, 4.3, 9.5, 4.65], all).inside).toBeGreaterThan(2);
  });

  it('on the LED board of a design with two boards', () => {
    const k = twoBoards();
    const on = { board: 'LED board' };
    ok(k, ...trackUnderPourEdge('LED_A', 3, 8, 4, 0.1, on));
    const led = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    const strip = [4.6, 3.58, 7.5, 3.67]; // (J3.1's pad reaches to x 4.35)
    expect(copper(untrimmed(led), strip, [0, 3, 11, 8]).inside).toBeGreaterThan(0.2);
    expect(copper(led, strip, [0, 3, 11, 8]).inside).toBe(0);
  });
});
