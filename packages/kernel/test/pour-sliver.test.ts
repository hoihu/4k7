import { describe, expect, it } from 'vitest';
import type { BoardView, Zone } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { dropSlivers, pourSlivers } from '../src/fabdrc.ts';
import { trimPours } from '../src/pourwidth.ts';
import { buck, twoBoards } from './fixtures.ts';

// A pour's copper narrower than the fab etches (a strip between its edge and another net's
// clearance) is dropped from the exact shape the Gerber writes, and DRC.POUR_SLIVER (info) says so.
// Issue #465. See docs/design/fab-rules.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'sliver', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const slivers = (b: BoardView) => b.diagnostics.filter((d) => d.code === 'DRC.POUR_SLIVER');
/** The GND pour on F.Cu, and the slivers still in its shape against a 0.2 mm minimum. */
const gndPour = (b: BoardView) => b.zones.find((z) => b.netNames[z.netId] === 'GND' && z.layer === 'F.Cu')!;
const left = (b: BoardView) => [...pourSlivers([gndPour(b)], 0.2).values()].flatMap((f) => f.slivers);
/**
 * A track of `net` (0.25 wide, 0.2 clearance: cut from y − 0.325 to y + 0.325) along y, and a GND pour
 * on F.Cu whose top edge is `strip` above that cut: a strip that wide is left above the track. The
 * pour is 3 mm deep, so its bottom edge stays clear of the buck's pads.
 */
const trackUnderPourEdge = (net: string, x0: number, x1: number, y: number, strip: number, board?: string) => {
  const on = board ? { board } : {};
  return [
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
    { op: 'erase_copper', all: true, ...on },
    { op: 'draw_track', net, from: [x0, y], to: [x1, y], ...on },
    { op: 'set_plane', layer: 'F.Cu', net: 'GND', rect: { x_mm: x0 - 1, y_mm: y - 0.325 - strip, width_mm: x1 - x0 + 2, height_mm: 3 }, ...on },
  ];
};

describe('DRC.POUR_SLIVER: pour copper narrower than the fab makes is dropped', () => {
  it('a 0.1 mm strip of the GND pour above another net\'s track is gone with or without a fab profile (the pour\'s minimum width), a 0.4 mm one stays', () => {
    const [k, bare] = [buck(), buck()];
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    for (const b of [k.board(), bare.board()]) {
      // a dead-end strip carries nothing: it goes with the pour's other narrow copper, without a finding
      expect(slivers(b)).toEqual([]);
      expect(left(b)).toEqual([]);
      // the shape gains only polygon cuts over the strip (y 4.575 to 4.675, along the track and its round ends)
      const added = gndPour(b).shape!.cuts.filter((c) => c.k === 'poly');
      expect(added.length).toBeGreaterThan(0);
      for (const c of added) {
        if (c.k !== 'poly') throw new Error(c.k);
        for (let i = 0; i < c.pts.length; i += 2) {
          expect(c.pts[i]!).toBeGreaterThan(0.9);
          expect(c.pts[i]!).toBeLessThan(11.1);
          expect(c.pts[i + 1]!).toBeGreaterThan(4.575 - 0.06);
          expect(c.pts[i + 1]!).toBeLessThan(4.675 + 0.3);
        }
      }
    }
    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    const wide = k.board();
    expect(slivers(wide)).toEqual([]);
    expect(gndPour(wide).shape!.cuts.filter((c) => c.k === 'poly')).toEqual([]);
    expect(gndPour(wide).shape).toEqual(gndPour(bare.board()).shape);
  });

  it('a neck the fill runs through stays in the pour, and is dropped and named where the fab makes nothing that narrow', () => {
    // a 10 mm square pour in two halves joined by a neck 0.16 mm wide along y = 5, the grid's cells through it
    const cellsOf = (x0: number, y0: number, x1: number, y1: number) => [x0 - 0.05, y0 - 0.05, x1 - x0 + 0.1, y1 - y0 + 0.1];
    const zone: Zone = {
      netId: 'gnd',
      layer: 'F.Cu',
      rects: [...cellsOf(0.1, 0.1, 3.9, 9.9), ...cellsOf(6.1, 0.1, 9.9, 9.9), ...cellsOf(4, 5, 6, 5)],
      shape: { outline: [0, 0, 10, 10], cuts: [{ k: 'rect', x: 4, y: 0, w: 2, h: 4.92 }, { k: 'rect', x: 4, y: 5.08, w: 2, h: 4.92 }], adds: [] },
    };
    const board = (track?: number) => ({ zones: [zone], parts: [], vias: [], tracks: [], planes: [], netNames: { gnd: 'GND' }, ...(track ? { fab: { house: 'Eurocircuits', limits: { track } } } : {}) }) as unknown as BoardView;
    const bare = board();
    trimPours(bare);
    expect(bare.zones[0]).toBe(zone);
    expect(dropSlivers(bare)).toEqual([]);
    const made = board(0.2);
    trimPours(made);
    expect(made.zones[0]).toBe(zone);
    const [x, ...rest] = dropSlivers(made);
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ code: 'DRC.POUR_SLIVER', severity: 'info', entities: ['net:GND'] });
    expect(x!.at!.y).toBeCloseTo(5, 1);
    expect(x!.message).toMatch(/^The GND pour on F\.Cu had a sliver of copper narrower than Eurocircuits makes \(0\.2 mm\); it is left out of the pour and its Gerber \(the biggest about 0\.1\d* mm wide near /);
    expect(left(made)).toEqual([]);
  });

  it('the routed boards with a fab profile have no slivers', () => {
    for (const preset of ['jlcpcb/2l-1oz', 'eurocircuits/4C']) {
      const k = buck();
      ok(k, { op: 'set_fab_profile', preset }, { op: 'route' });
      expect(k.board().zones.length).toBeGreaterThan(0);
      expect(slivers(k.board())).toEqual([]);
    }
  });

  it('holds on the second board of a design: the LED board\'s pour', () => {
    const k = twoBoards();
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('LED_A', 3, 8, 4, 0.1, 'LED board'));
    expect(slivers(k.board())).toEqual([]);
    const led = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    expect(slivers(led)).toEqual([]);
    expect(gndPour(led).shape!.cuts.some((c) => c.k === 'poly')).toBe(true);
    expect(left(led)).toEqual([]);
  });

  it('measures the gap between two cuts at any angle: 0.06 mm is a sliver, 0.2 mm (the minimum) is not', () => {
    // two 0.65 mm wide cuts 6 mm long through the middle of a 10 mm square pour, `gap` apart
    const pour = (deg: number, gap: number): Zone => {
      const [ux, uy] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
      const line = (o: number) => ({ k: 'stroke' as const, pts: [5 - 3 * ux - o * uy, 5 - 3 * uy + o * ux, 5 + 3 * ux - o * uy, 5 + 3 * uy + o * ux], w: 0.65 });
      return { netId: 'gnd', layer: 'F.Cu', rects: [], shape: { outline: [0, 0, 10, 10], cuts: [line(-(0.65 + gap) / 2), line((0.65 + gap) / 2)], adds: [] } };
    };
    const found = (z: Zone) => pourSlivers([z], 0.2).get(z)?.slivers ?? [];
    for (let deg = 0; deg < 180; deg += 7.5) {
      const [x, ...rest] = found(pour(deg, 0.06));
      expect(rest, `${deg}°`).toEqual([]);
      expect(x!.wide, `${deg}°`).toBeGreaterThan(0.04);
      expect(x!.wide, `${deg}°`).toBeLessThan(0.09);
      expect([Math.round(x!.x * 1000) / 1000, Math.round(x!.y * 1000) / 1000], `${deg}°`).toEqual([5, 5]);
      expect(found(pour(deg, 0.2)), `${deg}°`).toEqual([]);
    }
  });
});
