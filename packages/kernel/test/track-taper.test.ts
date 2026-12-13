import { describe, expect, it } from 'vitest';
import { trackPieces, type BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { idOf } from '../src/geom.ts';
import { buck, twoBoards } from './fixtures.ts';

// A tapered width change (Track.taper, draw_track / edit_copper taper_mm): where a wide track meets a
// thinner one end to end, the wide one narrows over its last taper_mm to the thinner width, a
// trapezoid the view, the Gerbers, KiCad and the DRC all draw (trackPieces poly). Issue #381.
// See docs/design/layout.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'taper', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const drawn = (board?: string) => [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...(board ? { board } : {}) }, { op: 'erase_copper', all: true, ...(board ? { board } : {}) }];
const copper = async (b: BoardView) => {
  const { gerbers } = await import('@4k7/fab');
  return gerbers(b, 'taper').find((f) => f.name.endsWith('F_Cu.gbr'))!.content;
};
const clearance = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.CLEARANCE' || x.code === 'DRC.SHORT');
const area = (c: number[]) => {
  let s = 0;
  for (let i = 0; i < c.length; i += 2) s += c[i]! * c[(i + 3) % c.length]! - c[(i + 2) % c.length]! * c[i + 1]!;
  return Math.abs(s) / 2;
};
// the region in a Gerber that runs through these x coordinates (mm), in order
const region = (g: string, xs: number[]) => new RegExp(`G36\\*\\n${xs.map((x) => `X${Math.round(x * 1e6)}Y\\d+D0[12]\\*\\n`).join('')}X${Math.round(xs[0]! * 1e6)}Y\\d+D01\\*\\nG37\\*`);

describe('draw_track taper_mm: a width change as a trapezoid', () => {
  it('narrows the 1.5 mm track over its last 2 mm to 0.5 mm: the copper is the trapezoid, in the Gerber too', async () => {
    const k = buck();
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1.5 });
    const r = ok(k, { op: 'draw_track', net: 'SS', from: [6, 2], to: [10, 2], width_mm: 0.5, taper_mm: 2 });
    expect(r.results[0]!.effect).toMatch(/t1 tapers from 1\.5 to 0\.5 mm over 2 mm/);
    const b = k.board();
    expect(b.tracks.map((t) => t.taper)).toEqual([[{ end: 1, mm: 2, to: 0.5 }], undefined]);
    const { round, butt, poly } = trackPieces(b.tracks[0]!);
    // the 1.5 mm track runs (round start) to x = 4, ends square there; the trapezoid from 4 to 6
    expect(round).toEqual([2, 2, 3.25, 2]);
    expect(butt).toEqual([[4, 2, 3.25, 2]]);
    expect(poly).toHaveLength(1);
    expect(area(poly[0]!)).toBeCloseTo(((1.5 + 0.5) / 2) * 2, 9);
    const xs = poly[0]!.filter((_, i) => i % 2 === 0);
    const ys = poly[0]!.filter((_, i) => i % 2 === 1);
    expect(xs).toEqual([6, 4, 4, 6]);
    expect(ys.map((y) => Math.abs(y - 2))).toEqual([0.25, 0.75, 0.75, 0.25]);
    expect(clearance(b)).toEqual([]);
    expect(await copper(b)).toMatch(region(await copper(b), [6, 4, 4, 6]));
  });

  it('measures the clearance to the trapezoid, not to a 1.5 mm square step', () => {
    const k = buck();
    // an FB via (0.6 mm) above x = 5.5: the trapezoid is 0.375 mm a side there, a plain step 0.75
    const via = { op: 'draw_via', net: 'FB', at: [5.5, 2.925] };
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1.5 }, { op: 'draw_track', net: 'SS', from: [6, 2], to: [10, 2], width_mm: 0.5, taper_mm: 2 }, via);
    expect(clearance(k.board())).toEqual([]);
    // taper_mm 0 takes it away: the square step under the via is a short
    ok(k, { op: 'edit_copper', ids: ['t1'], taper_mm: 0 });
    expect(k.board().tracks[0]!.taper).toBeUndefined();
    expect(new Set(clearance(k.board()).map((d) => d.code))).toEqual(new Set(['DRC.SHORT']));
    // taper_mm 2 again: clear again
    ok(k, { op: 'edit_copper', ids: ['t1'], taper_mm: 2 });
    expect(clearance(k.board())).toEqual([]);
    // a via 0.1 mm off the slanted side: too close, measured to it
    ok(k, { op: 'erase_copper', ids: [idOf(k.board().vias[0]!)!] });
    const [ux, uy] = [0.25 / Math.hypot(2, 0.25), 2 / Math.hypot(2, 0.25)]; // the side's outward normal
    const [ex, ey] = [5, 2 + 0.5]; // a point on the side, 1 mm from the narrow end
    ok(k, { op: 'draw_via', net: 'FB', at: [ex + ux * 0.4, ey + uy * 0.4] });
    const [d, ...rest] = clearance(k.board());
    expect(rest).toEqual([]);
    expect(d!.code).toBe('DRC.CLEARANCE');
    expect(d!.message).toMatch(/is 0\.10 mm from via/);
  });

  it('edit_copper taper_mm tapers drawn tracks in place, at most their end piece, and refuses vias', () => {
    const k = buck();
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [6, 2], to: [10, 2], width_mm: 0.5 }, { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1.5 }, { op: 'draw_via', net: 'SS', at: [10, 2] });
    // either track named: the wide one tapers (its piece is 4 mm, so 5 mm is 4)
    const r = ok(k, { op: 'edit_copper', ids: ['t1'], taper_mm: 5 });
    expect(r.results[0]!.effect).toMatch(/t2 tapers from 1\.5 to 0\.5 mm over 4 mm/);
    const t2 = k.board().tracks.find((t) => idOf(t) === 't2')!;
    expect(t2.taper).toEqual([{ end: 1, mm: 4, to: 0.5 }]);
    // the whole track the trapezoid
    expect(trackPieces(t2)).toMatchObject({ round: [], butt: [] });
    expect(area(trackPieces(t2).poly[0]!)).toBeCloseTo(4, 9);
    expect(k.transact({ summary: 'x', ops: [{ op: 'edit_copper', ids: [idOf(k.board().vias[0]!)!], taper_mm: 1 }] }).rejection?.code).toBe('INVALID_OP');
  });

  it('holds per board on twoBoards: the LED board\'s taper in its Gerber and KiCad files, the main board untouched', async () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, ...drawn('LED board'), { op: 'draw_track', net: 'LED_A', from: [6, 2], to: [7.5, 2], width_mm: 0.3, board: 'LED board' }, { op: 'draw_track', net: 'LED_A', from: [7.5, 2], to: [9.5, 2], width_mm: 0.8, taper_mm: 1, board: 'LED board' });
    const b = k.board({}, led);
    expect(b.tracks.map((t) => t.taper)).toEqual([undefined, [{ end: 0, mm: 1, to: 0.3 }]]);
    expect(area(trackPieces(b.tracks[1]!).poly[0]!)).toBeCloseTo(0.55, 9);
    expect(clearance(b)).toEqual([]);
    const g = await copper(b);
    expect(g).toMatch(region(g, [7.5, 8.5, 8.5, 7.5]));
    expect(k.board().tracks.some((t) => t.taper)).toBe(false);
    const { kicadBoard } = await import('@4k7/fab');
    const pcb = kicadBoard(b, 'taper').pcb;
    // KiCad's tracks have one width: the taper is a filled polygon on the net
    expect(pcb).toMatch(/\(gr_poly\s+\(pts\s+\(xy 107\.5 102\.15\)\s+\(xy 108\.5 102\.4\)[\s\S]*?\(fill yes\)\s+\(layer "F\.Cu"\)\s+\(net "LED_A"\)/);
  });
});
