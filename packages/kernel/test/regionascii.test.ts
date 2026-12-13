import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_region_ascii: an occupancy raster of a small board region (docs/design/ops-api.md). */
type Answer = {
  error?: string;
  code?: string;
  board?: string;
  rect_mm: number[];
  layer: string;
  cell_mm: number;
  cols: number;
  rows: number;
  note?: string;
  raster: string[];
  legend: Record<string, string>;
  vias?: { id?: string; net: string; at: number[] }[];
};

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const ra = (k: Kernel, q: object) => k.query({ op: 'get_region_ascii', ...q } as never) as Answer;

/** The character of the cell holding (x, y): rows after the two axis lines, cells after the row label. */
const at = (a: Answer, x: number, y: number) => {
  const [x0, y0] = a.rect_mm;
  const line = a.raster[2 + Math.floor((y - y0!) / a.cell_mm + 1e-9)]!;
  const label = line.length - a.cols;
  return line[label + Math.floor((x - x0!) / a.cell_mm + 1e-9)];
};
const netOf = (a: Answer, ch: string | undefined) => (ch ? a.legend[ch] : undefined);

// buck: C3's pad 1 (SS) at (10.6, 14.8), pad 2 (GND) 1.6 mm below; a 0.25 mm SS track from U1.SS at (11.2, 12.91) to it
const drawn = () => {
  const k = buck();
  ok(k, [
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
    { op: 'draw_track', from: 'U1.SS', to: 'C3.1' },
    { op: 'draw_via', net: 'GND', at: [12.6, 14.8] },
  ]);
  return k;
};

describe('get_region_ascii', () => {
  it('shows a track as its net\'s letter, a via as o, the free cells as ., with legend and axes', () => {
    const k = drawn();
    const a = ra(k, { rect: { x_mm: 10, y_mm: 13.5, width_mm: 3.5, height_mm: 2 } });
    expect(a.error).toBeUndefined();
    expect(a).toMatchObject({ layer: 'F.Cu', cell_mm: 0.1, cols: 35, rows: 20 });
    expect(a.raster).toHaveLength(22);
    expect(a.raster[0]).toMatch(/^\s*x\s+10\.0\s+11\.0\s+12\.0\s+13\.0$/);
    expect(a.raster[2]).toMatch(/^13\.5  /);
    // the track halfway down from U1 to C3 (x 10.9 at y 13.855), C3.1 under it: SS; the cell 0.2 mm beside the track: free
    expect(netOf(a, at(a, 10.9, 13.86))).toBe('SS');
    expect(netOf(a, at(a, 10.6, 14.8))).toBe('SS');
    expect(at(a, 11.3, 13.86)).not.toBe(at(a, 10.9, 13.86));
    // the via 2 mm east of the pad, 0.6 mm across: o at its centre and 0.2 mm off it, free 0.5 mm off it
    expect(at(a, 12.6, 14.8)).toBe('o');
    expect(at(a, 12.75, 14.8)).toBe('o');
    expect(at(a, 13.15, 14.8)).toBe('.');
    expect(a.vias).toEqual([expect.objectContaining({ id: 'v2', net: 'GND', at: [12.6, 14.8] })]);
    expect(a.legend).toMatchObject({ o: expect.stringMatching(/via/), '.': 'free' });
    // the legend names only what the raster shows
    for (const ch of Object.keys(a.legend)) expect(a.raster.slice(2).some((l) => l.slice(l.length - a.cols).includes(ch)), ch).toBe(true);
  });

  it('marks two nets overlapping with X, and keeps to the layer asked for', () => {
    const k = drawn();
    // a GND track across the SS track
    ok(k, [{ op: 'draw_track', net: 'GND', from: [10.0, 14.2], to: [12.0, 14.2] }]);
    const a = ra(k, { rect: { x_mm: 10, y_mm: 13.5, width_mm: 3.5, height_mm: 2 } });
    const cross = 10.6 + (11.2 - 10.6) * ((14.8 - 14.2) / (14.8 - 12.91));
    expect(at(a, cross, 14.2)).toBe('X');
    expect(netOf(a, at(a, 11.8, 14.2))).toBe('GND');
    expect(a.legend.X).toMatch(/two nets/);
    // on the bottom: no SMD pads or top tracks (the GND plane there, in lower case), the via still there
    const bot = ra(k, { rect: { x_mm: 10, y_mm: 13.5, width_mm: 3.5, height_mm: 2 }, layer: 'B.Cu' });
    expect(bot.layer).toBe('B.Cu');
    expect(netOf(bot, at(bot, 10.6, 14.8))).toBe('GND pour');
    expect(at(bot, 10.6, 14.8)).toMatch(/[a-z]/);
    expect(at(bot, 12.6, 14.8)).toBe('o');
    expect(ra(k, { rect: { x_mm: 10, y_mm: 13.5, width_mm: 1, height_mm: 1 }, layer: 'In1.Cu' }).error).toMatch(/no layer In1\.Cu/);
  });

  it('takes the region round a part or pad, with r_mm each way', () => {
    const k = drawn();
    const a = ra(k, { ref: 'C3.1', r_mm: 1 });
    expect(a.rect_mm).toEqual([9.6, 13.8, 11.6, 15.8]);
    expect(a).toMatchObject({ cols: 20, rows: 20 });
    expect(netOf(a, at(a, 10.6, 14.8))).toBe('SS');
    expect(ra(k, { ref: 'C3' }).rect_mm).toHaveLength(4);
    expect(ra(k, { ref: 'C33' })).toMatchObject({ code: 'REF_UNKNOWN' });
    expect(ra(k, { ref: 'C3.9' })).toMatchObject({ code: 'PIN_UNKNOWN' });
    expect(ra(k, {})).toHaveProperty('error');
  });

  it('keeps to 10 × 10 mm and about 120 × 60 cells, coarsening the cells rather than refusing', () => {
    const k = drawn();
    const big = ra(k, { rect: { x_mm: 5, y_mm: 8, width_mm: 10, height_mm: 10 } });
    expect(big.error).toBeUndefined();
    expect(big.rows).toBeLessThanOrEqual(60);
    expect(big.cols).toBeLessThanOrEqual(120);
    expect(big.cell_mm).toBeGreaterThan(0.1);
    expect(big.note).toMatch(/would need more than 120 × 60 cells/);
    const most = ra(k, { rect: { x_mm: 5, y_mm: 8, width_mm: 6, height_mm: 6 }, cell_mm: 0.1 });
    expect(most).toMatchObject({ cell_mm: 0.1, cols: 60, rows: 60 });
    expect(most.note).toBeUndefined();
    expect(ra(k, { rect: { x_mm: 5, y_mm: 8, width_mm: 10.5, height_mm: 2 } }).error).toMatch(/at most 10 × 10 mm/);
    expect(ra(k, { rect: { x_mm: 5, y_mm: 8, width_mm: 2, height_mm: 2 }, cell_mm: 0.04 })).toHaveProperty('error');
    const fine = ra(k, { rect: { x_mm: 10, y_mm: 14, width_mm: 1, height_mm: 1 }, cell_mm: 0.05 });
    expect(fine).toMatchObject({ cell_mm: 0.05, cols: 20, rows: 20 });
    expect(fine.note).toBeUndefined();
  });

  it('works on the router\'s copper', () => {
    const k = buck();
    ok(k, [{ op: 'route' }]);
    const copper = k.query({ op: 'get_copper' }) as { tracks: { net: string; layer: string; pts: number[][] }[] };
    const t = copper.tracks.find((x) => x.layer === 'F.Cu')!;
    const [p, q] = [t.pts[0]!, t.pts[1]!];
    const mid = [(p[0]! + q[0]!) / 2, (p[1]! + q[1]!) / 2];
    const a = ra(k, { rect: { x_mm: mid[0]! - 1, y_mm: mid[1]! - 1, width_mm: 2, height_mm: 2 } });
    expect(a.error).toBeUndefined();
    expect(netOf(a, at(a, mid[0]!, mid[1]!))).toBe(t.net);
  });

  it('on a design of two boards: reads the board of the part it is round, or the one named', () => {
    const k = twoBoards();
    const led = ra(k, { ref: 'R4.1', r_mm: 1 });
    expect(led.board).toBe('LED board');
    expect(at(led, led.rect_mm[0]! + 1, led.rect_mm[1]! + 1)).not.toBe('.');
    const rect = { x_mm: led.rect_mm[0]!, y_mm: led.rect_mm[1]!, width_mm: 2, height_mm: 2 };
    expect(ra(k, { rect, board: 'LED board' }).raster).toEqual(led.raster);
    const main = ra(k, { rect, board: 'Main' });
    expect(main.board).toBe('Main');
    expect(main.raster).not.toEqual(led.raster);
    expect(Object.values(main.legend)).not.toContain(led.legend[at(led, led.rect_mm[0]! + 1, led.rect_mm[1]! + 1)!]);
    // a rect names no part: which board must be said
    expect(ra(k, { rect })).toMatchObject({ code: 'BOARD_AMBIGUOUS' });
  });
});
