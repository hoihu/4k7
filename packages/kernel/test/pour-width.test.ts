import { describe, expect, it } from 'vitest';
import { insidePolygon, type BoardView, type Zone, type ZoneCut } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { POUR_MIN_WIDTH, trimPours } from '../src/pourwidth.ts';

// A pour's copper narrower than its minimum width (0.25 mm) is taken out of its exact shape where
// the fill on the router's grid does not join anything through it: a finger between the clearances
// of two pads, a strip between two tracks, a speck. A neck the fill runs through stays.
// See docs/design/layout.md §5.1.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'pour width', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
/** Whether a pour's exact shape has copper at a point (its spokes aside). */
const copperAt = (z: Zone, x: number, y: number) => {
  const sh = z.shape!;
  const [x0, y0, x1, y1] = sh.outline;
  if (x < x0 || y < y0 || x > x1 || y > y1) return false;
  const cut = (c: ZoneCut) => {
    if (c.k === 'rect') return x > c.x && x < c.x + c.w && y > c.y && y < c.y + c.h;
    if (c.k === 'circle') return Math.hypot(x - c.x, y - c.y) < c.d / 2;
    if (c.k === 'poly') return insidePolygon(c.pts, x, y) > 0;
    for (let i = 0; i + 3 < c.pts.length; i += 2) {
      const [ax, ay, bx, by] = [c.pts[i]!, c.pts[i + 1]!, c.pts[i + 2]!, c.pts[i + 3]!];
      const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2 || 1)));
      if (Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)) < c.w / 2) return true;
    }
    return false;
  };
  return !sh.cuts.some(cut);
};
/** The cells of the grid from x0, y0 to x1, y1 (cell centres, mm) as one rectangle of Zone.rects. */
const cellsOf = (x0: number, y0: number, x1: number, y1: number) => [x0 - 0.05, y0 - 0.05, x1 - x0 + 0.1, y1 - y0 + 0.1];
const trim = (z: Zone, extra: Partial<BoardView> = {}) => {
  const b = { zones: [z], parts: [], vias: [], tracks: [], ...extra } as unknown as BoardView;
  trimPours(b);
  return b.zones[0]!;
};
/** A 10 mm square pour cut from x 4 on (to x 6, or to the edge) but for a slot `w` wide along y = 5. */
const slotted = (w: number, through: boolean, rects: number[]): Zone => {
  const to = through ? 2 : 6;
  const cuts: ZoneCut[] = [
    { k: 'rect', x: 4, y: 0, w: to, h: 5 - w / 2 },
    { k: 'rect', x: 4, y: 5 + w / 2, w: to, h: 5 - w / 2 },
  ];
  return { netId: 'gnd', layer: 'F.Cu', rects, shape: { outline: [0, 0, 10, 10], cuts, adds: [] } };
};
const left = cellsOf(0.1, 0.1, 3.9, 9.9);
const right = cellsOf(6.1, 0.1, 9.9, 9.9);

describe('a pour is left no narrower than its minimum width', () => {
  it('takes out a 0.2 mm dead-end finger, whether the grid filled it or not, and leaves the pour beside it', () => {
    for (const rects of [left, [...left, ...cellsOf(4, 5, 9.9, 5)]]) {
      const z = trim(slotted(0.2, false, rects));
      for (const x of [4.2, 5, 7, 9.5]) expect(copperAt(z, x, 5), `x ${x}`).toBe(false);
      // the edge runs straight across the finger's mouth: copper up to x 4 above, below and at the mouth
      for (const y of [1, 4.7, 5, 5.3, 9]) expect(copperAt(z, 3.98, y), `y ${y}`).toBe(true);
      expect(z.shape!.cuts.slice(2).every((c) => c.k === 'poly')).toBe(true);
    }
  });

  it('keeps a 0.2 mm neck the fill runs through from one part of the pour to the other', () => {
    const neck = slotted(0.2, true, [...left, ...right, ...cellsOf(4, 5, 6, 5)]);
    const z = trim(neck);
    for (const x of [3, 4.2, 5, 5.8, 7]) expect(copperAt(z, x, 5), `x ${x}`).toBe(true);
    expect(z).toBe(neck);
  });

  it('takes out a 0.2 mm strip between two parts the fill does not run through, and a strip under 0.1 mm even where it would', () => {
    const z = trim(slotted(0.2, true, [...left, ...right]));
    for (const x of [4.2, 5, 5.8]) expect(copperAt(z, x, 5), `x ${x}`).toBe(false);
    // nothing but the strip joined the right part, yet its cells are the fill's: it stays
    expect(copperAt(z, 7, 5)).toBe(true);
    // (a cell keeps 0.075 mm to every cut: no fill runs through 0.06 mm; cells claimed there change nothing wider)
    const fine = trim(slotted(0.06, true, [...left, ...right]));
    expect(copperAt(fine, 5, 5)).toBe(false);
  });

  it('keeps a finger that a via of the pour\'s net stands in, and a strip as wide as the minimum', () => {
    const z = slotted(0.2, false, [...left, ...cellsOf(4, 5, 9.9, 5)]);
    const via = { netId: 'gnd', x: 9, y: 5, drill: 0.3, pad: 0.6 };
    const kept = trim(z, { vias: [via] } as never);
    for (const x of [4.2, 7, 8.9]) expect(copperAt(kept, x, 5), `x ${x}`).toBe(true);
    const wide = slotted(POUR_MIN_WIDTH + 0.02, false, left);
    expect(trim(wide)).toBe(wide);
  });

  it('takes out a speck no cell of the fill lies in, and leaves a pour without a grid fill alone', () => {
    // a 0.3 mm square of copper left inside a 2 mm cut-out
    const ring: ZoneCut[] = [
      { k: 'rect', x: 4, y: 4, w: 2, h: 0.85 },
      { k: 'rect', x: 4, y: 5.15, w: 2, h: 0.85 },
      { k: 'rect', x: 4, y: 4.8, w: 0.85, h: 0.4 },
      { k: 'rect', x: 5.15, y: 4.8, w: 0.85, h: 0.4 },
    ];
    const speck: Zone = { netId: 'gnd', layer: 'F.Cu', rects: [...cellsOf(0.1, 0.1, 9.9, 3.8), ...cellsOf(0.1, 6.2, 9.9, 9.9), ...cellsOf(0.1, 3.9, 3.8, 6.1), ...cellsOf(6.2, 3.9, 9.9, 6.1)], shape: { outline: [0, 0, 10, 10], cuts: ring, adds: [] } };
    expect(copperAt(speck, 5, 5)).toBe(true);
    const z = trim(speck);
    expect(copperAt(z, 5, 5)).toBe(false);
    expect(copperAt(z, 3, 5)).toBe(true);
    const bare = { ...speck, rects: [] };
    expect(trim(bare)).toBe(bare);
  });
});

describe('on a board', () => {
  /** Four 0603 resistors side by side, their pads' clearances 0.18 mm apart, in a GND pour on F.Cu at 0.2 mm. */
  const row = () => {
    const k = new Kernel();
    const ops: unknown[] = [];
    for (let i = 1; i <= 4; i++) ops.push({ op: 'add_part', part: 'generic:R', refdes: `R${i}`, params: { resistance: '1k', package: '0603' } }, { op: 'connect', pins: [`R${i}.1`], net: `A${i}` }, { op: 'connect', pins: [`R${i}.2`], net: `B${i}` });
    ops.push({ op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '100nF', voltage: '16V', package: '0603' } }, { op: 'connect', pins: ['C1.1', 'C1.2'], net: 'GND' });
    ops.push({ op: 'set_board', width_mm: 20, height_mm: 14, clearance_mm: 0.2, track_mm: 0.15 });
    ok(k, ...ops);
    const pad = k.board().parts.find((p) => p.refdes === 'R1')!.pads[0]!;
    const pitch = Math.max(pad.w, pad.h) + 0.4 + 0.18;
    ok(k, ...[1, 2, 3, 4].map((i) => ({ op: 'place', ref: `R${i}`, x_mm: 6 + i * pitch, y_mm: 8, rot: 90, lock: true })), { op: 'place', ref: 'C1', x_mm: 15, y_mm: 11, rot: 0, lock: true }, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'set_plane', layer: 'F.Cu', net: 'GND' });
    return k;
  };

  it('the 0.18 mm fingers of pour between the pads of a row are gone, the pour round the row and its relief spokes are not', () => {
    const b = row().board();
    const z = b.zones.find((q) => q.layer === 'F.Cu')!;
    const pads = [1, 2, 3, 4].map((i) => b.parts.find((p) => p.refdes === `R${i}`)!.pads);
    for (let i = 0; i + 1 < 4; i++) {
      for (const n of [0, 1]) {
        const [p, q] = [pads[i]![n]!, pads[i + 1]![n]!];
        expect(Math.abs(q.x - p.x - p.w - 0.58)).toBeLessThan(0.002);
        expect(copperAt(z, (p.x + q.x) / 2, p.y), `between R${i + 1} and R${i + 2}`).toBe(false);
      }
    }
    const [first, last] = [pads[0]![0]!, pads[3]![0]!];
    expect(copperAt(z, first.x - first.w / 2 - 0.5, first.y)).toBe(true);
    expect(copperAt(z, last.x + last.w / 2 + 0.5, last.y)).toBe(true);
    expect(copperAt(z, first.x, 8)).toBe(true); // between the two rows of pads
    expect(z.shape!.adds.length).toBe(8);
    expect(b.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    // the board built again gives the same pour (the stored shape is not cut twice)
    const again = row().board().zones.find((q) => q.layer === 'F.Cu')!;
    expect(again.shape).toEqual(z.shape);
  });
});
