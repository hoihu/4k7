import { describe, expect, it } from 'vitest';
import { trackPieces, type BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { idOf } from '../src/geom.ts';
import { buck, twoBoards } from './fixtures.ts';

// A track's square end (Track.caps): where a wide track meets a thinner one it is cut off square at the
// joint, not a round bubble round the thinner one; the view, the Gerbers, KiCad and the DRC draw the
// same copper (trackPieces). See docs/design/layout.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'square caps', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const drawn = (board?: string) => [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...(board ? { board } : {}) }, { op: 'erase_copper', all: true, ...(board ? { board } : {}) }];
const copper = async (b: BoardView) => {
  const { gerbers } = await import('@4k7/fab');
  return gerbers(b, 'caps').find((f) => f.name.endsWith('F_Cu.gbr'))!.content;
};
const clearance = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.CLEARANCE' || x.code === 'DRC.SHORT');

describe('trackPieces: a square end as a piece of its own', () => {
  it('leaves a round track whole', () => {
    const t = { pts: [0, 0, 4, 0, 4, 4], width: 1 };
    expect(trackPieces(t)).toEqual({ round: t.pts, butt: [], poly: [] });
    expect(trackPieces({ ...t, caps: ['round', 'round'] })).toEqual({ round: t.pts, butt: [], poly: [] });
  });

  it('cuts the last half width off square at a square end, the rest round', () => {
    expect(trackPieces({ pts: [0, 0, 4, 0, 4, 4], width: 1, caps: ['square', 'round'] })).toEqual({ round: [0.5, 0, 4, 0, 4, 4], butt: [[0, 0, 0.5, 0]], poly: [] });
    expect(trackPieces({ pts: [0, 0, 4, 0], width: 1, caps: ['square', 'square'] })).toEqual({ round: [0.5, 0, 3.5, 0], butt: [[0, 0, 0.5, 0], [4, 0, 3.5, 0]], poly: [] });
    // one piece no longer than the width: one square piece; two short ones: a dot at the corner
    expect(trackPieces({ pts: [0, 0, 0.8, 0], width: 1, caps: ['square', 'square'] })).toEqual({ round: [], butt: [[0, 0, 0.8, 0]], poly: [] });
    expect(trackPieces({ pts: [0, 0, 0.3, 0, 0.3, 0.3], width: 1, caps: ['square', 'square'] })).toEqual({ round: [0.3, 0, 0.3, 0], butt: [[0, 0, 0.3, 0], [0.3, 0.3, 0.3, 0]], poly: [] });
  });
});

describe('draw_track: a width change is a square step', () => {
  it('cuts the wide track square where it meets the thinner one (either drawn first); the Gerber draws that end as a region', async () => {
    const k = buck();
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 0.3 });
    const r = ok(k, { op: 'draw_track', net: 'SS', from: [6, 2], to: [10, 2], width_mm: 1 });
    expect(r.results[0]!.effect).toMatch(/^track t2: SS on F\.Cu, 1 mm \(square start, round end\)/);
    let b = k.board();
    expect(b.tracks.map((t) => [t.width, t.caps])).toEqual([[0.3, undefined], [1, ['square', 'round']]]);
    let g = await copper(b);
    // the 1 mm track: round from 6.5 on, its first half width a region from x = 6 to 6.5, y 1.5 to 2.5
    expect(g).toContain('X6500000Y');
    expect(g).toMatch(/G36\*\nX6000000Y\d+D02\*\nX6500000Y\d+D01\*\nX6500000Y\d+D01\*\nX6000000Y\d+D01\*\nX6000000Y\d+D01\*\nG37\*/);
    expect(clearance(b)).toEqual([]);

    // the other order: the thinner one drawn to the wide one's end squares that end
    ok(k, { op: 'erase_copper', all: true }, { op: 'draw_track', net: 'SS', from: [6, 2], to: [10, 2], width_mm: 1 });
    const r2 = ok(k, { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 0.3 });
    expect(r2.results[0]!.effect).toMatch(/the end of t\d+ at it cut square/);
    b = k.board();
    expect(b.tracks.map((t) => [t.width, t.caps])).toEqual([[1, ['square', 'round']], [0.3, undefined]]);

    // cap round keeps both ends round; a round track's Gerber is the polyline alone, as before
    ok(k, { op: 'erase_copper', all: true }, { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 0.3 }, { op: 'draw_track', net: 'SS', from: [6, 2], to: [10, 2], width_mm: 1, cap: 'round' });
    b = k.board();
    expect(b.tracks.every((t) => !t.caps)).toBe(true);
    g = await copper(b);
    expect(g).not.toContain('G36');
  });

  it('measures the clearance to a square end as the square it is, its corners too', () => {
    const k = buck();
    // a 1 mm SS track square at both ends, from (2, 2) to (6, 2); an FB via (0.6 mm) on its axis 0.25 mm past the end:
    // 0.25 mm from the square end, -0.25 from the round end there would be
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1, cap: 'square' }, { op: 'draw_via', net: 'FB', at: [6.55, 2] });
    expect(clearance(k.board())).toEqual([]);
    ok(k, { op: 'erase_copper', ids: ['t1'] }, { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1 });
    expect(clearance(k.board()).map((d) => d.code)).toEqual(['DRC.SHORT']);
    // a via 0.1 mm off the square end's corner (6, 2.5), at 45°: too close (0.2 mm clearance)
    ok(k, { op: 'erase_copper', all: true }, { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1, cap: 'square' }, { op: 'draw_via', net: 'FB', at: [6 + 0.4 / Math.SQRT2, 2.5 + 0.4 / Math.SQRT2] });
    const [d, ...rest] = clearance(k.board());
    expect(rest).toEqual([]);
    expect(d!.code).toBe('DRC.CLEARANCE');
    expect(d!.message).toMatch(/is 0\.10 mm from via/);
  });

  it('holds per board on twoBoards: the LED board\'s width change squared, its Gerber and KiCad files with it, the main board untouched', async () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, ...drawn('LED board'), { op: 'draw_track', net: 'LED_A', from: [6, 2], to: [7.5, 2], width_mm: 0.3, board: 'LED board' }, { op: 'draw_track', net: 'LED_A', from: [7.5, 2], to: [9.5, 2], width_mm: 0.8, board: 'LED board' });
    const b = k.board({}, led);
    expect(b.tracks.map((t) => t.caps)).toEqual([undefined, ['square', 'round']]);
    expect(clearance(b)).toEqual([]);
    expect(await copper(b)).toMatch(/G36\*\nX7500000Y/);
    expect(k.board().tracks.some((t) => t.caps)).toBe(false);
    const { kicadBoard, checkBoardFiles } = await import('@4k7/fab');
    const pcb = kicadBoard(b, 'caps').pcb;
    // KiCad's tracks end round: the square end is a filled polygon on the net, the rest a segment from its end
    expect(pcb).toMatch(/\(gr_poly\s+\(pts\s+\(xy 107\.5 1\d+\.4\)[\s\S]*?\(fill yes\)\s+\(layer "F\.Cu"\)\s+\(net "LED_A"\)/);
    expect(pcb).toMatch(/\(segment\s+\(start 107\.9 102\)\s+\(end 109\.5 102\)\s+\(width 0\.8\)/);
    // the files read back are the same board: nothing new found in them
    const files = checkBoardFiles(b);
    expect(files?.holeCopper ?? []).toEqual([]);
  });
});

describe('edit_copper cap: a drawn track\'s ends square or round in place', () => {
  const edge = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.EDGE_CLEARANCE');

  it('squares both ends of the tracks named, round takes them back; the copper, the Gerber and the edge check follow', async () => {
    const k = buck();
    // a 1 mm SS track ending 0.8 mm from the board's left edge (min 0.5): its round end would reach 0.3 mm from it
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [0.8, 2], to: [4, 2], width_mm: 1, cap: 'round' });
    expect(edge(k.board()).map((d) => d.entities)).toEqual([['t1']]);
    const r = ok(k, { op: 'edit_copper', ids: ['t1'], cap: 'square' });
    expect(r.results[0]!.effect).toMatch(/^edited t1: square ends/);
    let b = k.board();
    expect(b.tracks.map((t) => t.caps)).toEqual([['square', 'square']]);
    expect(trackPieces(b.tracks[0]!).butt).toEqual([[0.8, 2, 1.3, 2], [4, 2, 3.5, 2]]);
    expect(await copper(b)).toMatch(/G36\*\nX800000Y/);
    // square, the copper stops at x = 0.8: clear of the edge
    expect(edge(b)).toEqual([]);
    // the same again changes nothing
    ok(k, { op: 'edit_copper', ids: ['t1'], cap: 'square' });
    expect(k.board().tracks.map((t) => t.caps)).toEqual([['square', 'square']]);
    // round: both ends round again, as drawn
    ok(k, { op: 'edit_copper', ids: ['t1'], cap: 'round' });
    b = k.board();
    expect(b.tracks.map((t) => t.caps)).toEqual([undefined]);
    expect(await copper(b)).not.toContain('G36');
    expect(edge(b).map((d) => d.entities)).toEqual([['t1']]);
  });

  it('undoes, keeps the clearance to a square end, and refuses what it cannot be', () => {
    const k = buck();
    ok(k, ...drawn(), { op: 'draw_track', net: 'SS', from: [2, 2], to: [6, 2], width_mm: 1 }, { op: 'draw_via', net: 'FB', at: [6.55, 2] });
    const hole = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.HOLE_COPPER');
    expect(clearance(k.board()).map((d) => d.code)).toEqual(['DRC.SHORT']);
    // the via's hole (0.3 mm) 0.4 mm past the square end, inside the round one
    expect(hole(k.board())).toHaveLength(1);
    k.accept();
    ok(k, { op: 'edit_copper', ids: ['t1'], cap: 'square' });
    k.accept();
    expect(clearance(k.board())).toEqual([]);
    expect(hole(k.board())).toEqual([]);
    k.undo();
    expect(clearance(k.board()).map((d) => d.code)).toEqual(['DRC.SHORT']);
    expect(k.board().tracks[0]!.caps).toBeUndefined();
    const bad = k.transact({ summary: 'x', ops: [{ op: 'edit_copper', ids: ['t1'], cap: 'flat' }] as never });
    expect(bad.rejection?.code).toBe('INVALID_OP');
    expect(k.transact({ summary: 'x', ops: [{ op: 'edit_copper', ids: [idOf(k.board().vias[0]!)!], cap: 'square' }] }).rejection?.code).toBe('INVALID_OP');
  });

  it('holds per board on twoBoards: the LED board\'s track squared, the main board untouched', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, ...drawn('LED board'), { op: 'draw_track', net: 'LED_A', from: [6, 2], to: [9, 2], width_mm: 0.8, board: 'LED board' });
    const id = idOf(k.board({}, led).tracks[0]!)!;
    ok(k, { op: 'edit_copper', ids: [id], cap: 'square', board: 'LED board' });
    const b = k.board({}, led);
    expect(b.tracks.map((t) => t.caps)).toEqual([['square', 'square']]);
    expect(clearance(b)).toEqual([]);
    expect(k.board().tracks.some((t) => t.caps)).toBe(false);
  });
});

describe('the router: a laid track that necks into a small pad', () => {
  it('cuts the wide piece square where the neck begins', () => {
    const k = buck();
    // 1 mm from U1.BOOT to C4.1 (both pads too small for it), laid exactly: necked into each pad
    ok(k, { op: 'draw_track', from: 'U1.BOOT', to: 'C4.1', width_mm: 1, exact: true }, { op: 'route' });
    const b = k.board();
    const boot = Object.keys(b.netNames).find((id) => b.netNames[id] === 'BOOT');
    expect(b.tracks.filter((t) => t.netId === boot).map((t) => [t.width, t.caps])).toEqual([
      [0.5, undefined],
      [1, ['square', 'square']],
      [0.45, undefined],
    ]);
  });
});
