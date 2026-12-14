import { describe, expect, it } from 'vitest';
import type { Kernel } from '@4k7/kernel';
import type { BoardView } from '@4k7/schema';
import { checkBoardFiles, draw, fabDiagnostics, gerbers, readGerber } from '../src/index.ts';
import { resolveBoard } from '../../kernel/src/boards.ts';
import { reliefBoard, twoBoards } from '../../kernel/test/fixtures.ts';

// A pad's thermal-relief spokes stay inside the pour in the Gerber: square-ended and part of the
// pour's polygons, one is left out where its end would not stand in the pour, so none reaches into
// the clearance round another net's copper; the read-back of the files finds copper of two nets
// closer than the clearance (FAB.CLEARANCE). Issues #495, #496. See docs/design/layout.md §5.1, §20
// and docs/design/fab-check.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'spokes', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const padOf = (b: BoardView, pin: string) => {
  const [ref, n] = pin.split('.');
  return b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
};
/** The spokes of the F.Cu pour at a pad, and those of them that run along y (towards the tracks above and below C15.2). */
const spokesAt = (b: BoardView, pin: string) => {
  const pad = padOf(b, pin);
  return b.zones.find((z) => z.layer === 'F.Cu')!.spokes.filter(({ pts }) => Math.abs(pts[0]! - pad.x) < 1e-6 && Math.abs(pts[1]! - pad.y) < 1e-6);
};
const upDown = (b: BoardView, pin: string) => spokesAt(b, pin).filter(({ pts }) => Math.abs(pts[2]! - pts[0]!) < 1e-6);
/**
 * The board with spokes up and down from C15.2 as 0.7.0 and earlier drew them, whatever lies at
 * their ends: 0.3 mm wide, from the pad to 0.1 mm past its 0.25 mm relief ring, round-ended. Each is
 * a polygon of its own in the F.Cu pour, from the pad's edge on (the pour has no copper there).
 */
function roundSpokes(b: BoardView): BoardView {
  const pad = padOf(b, 'C15.2');
  const [w, from, to] = [0.3, pad.h / 2, pad.h / 2 + 0.25 + 0.1];
  const spoke = (dir: 1 | -1) => [
    pad.x - w / 2, pad.y + dir * from,
    pad.x - w / 2, pad.y + dir * to,
    ...Array.from({ length: 15 }, (_, i) => [pad.x - (w / 2) * Math.cos(((i + 1) * Math.PI) / 16), pad.y + dir * (to + (w / 2) * Math.sin(((i + 1) * Math.PI) / 16))]).flat(),
    pad.x + w / 2, pad.y + dir * to,
    pad.x + w / 2, pad.y + dir * from,
  ];
  return { ...b, zones: b.zones.map((z) => (z.layer === 'F.Cu' ? { ...z, polys: [...z.polys, spoke(-1), spoke(1)] } : z)) };
}

/** The F.Cu Gerber read back and drawn on a `res` grid over board box [x0, y0, x1, y1]: whether there is copper at a board point. */
function raster(b: BoardView, box: number[], res: number) {
  const file = gerbers(b, 'x').find((f) => f.name === 'x-F_Cu.gbr')!.content;
  const [x0, , x1, y1] = box as [number, number, number, number];
  // files' y runs up from the bottom edge
  const g = { x0, y0: b.outline.h - y1, W: Math.round((x1 - x0) / res), H: Math.round((y1 - box[1]!) / res), res };
  const px = draw(g, readGerber(file).objects);
  return (x: number, y: number) => {
    const [i, j] = [Math.floor((x - x0) / res), Math.floor((b.outline.h - y - g.y0) / res)];
    return i >= 0 && j >= 0 && i < g.W && j < g.H && !!px[j * g.W + i];
  };
}

/** The F.Cu copper nearest the tracks 1.1 mm above and below C15.2, measured from their edges towards the pad within 1 mm either side of it. */
function gaps(b: BoardView): [number, number] {
  const pad = padOf(b, 'C15.2');
  const [yr, yg, half] = [pad.y - 1.1, pad.y + 1.1, 0.127 / 2];
  const res = 0.005;
  const cu = raster(b, [pad.x - 2, pad.y - 2, pad.x + 2, pad.y + 2], res);
  let [up, down] = [Infinity, Infinity];
  for (let x = pad.x - 1; x <= pad.x + 1; x += res) {
    for (let y = yr + half + res / 2; y < pad.y; y += res) if (cu(x, y)) up = Math.min(up, y - (yr + half));
    for (let y = yg - half - res / 2; y > pad.y; y -= res) if (cu(x, y)) down = Math.min(down, yg - half - y);
  }
  return [up, down];
}

const fabClearance = (b: BoardView) => fabDiagnostics(checkBoardFiles(b), b).filter((d) => d.code === 'FAB.CLEARANCE');

describe('thermal-relief spokes stay inside the pour in the Gerber', () => {
  it("keep the 0.127 mm clearance to the tracks above and below C15's GND pad, where round ends left 0.06 mm", () => {
    const b = reliefBoard().board();
    const res = 0.005;
    for (const g of gaps(b)) expect(g).toBeGreaterThanOrEqual(0.127 - res);
    // no spoke towards the tracks (the pour between the relief and their clearance is narrower than a pour is left); the pad joins through the two along x
    expect(upDown(b, 'C15.2')).toEqual([]);
    expect(spokesAt(b, 'C15.2')).toHaveLength(2);
    // with the tracks 0.2 mm further away both stand in the pour, and still keep the clearance
    const wide = reliefBoard(1.3).board();
    expect(spokesAt(wide, 'C15.2')).toHaveLength(4);
    expect(fabClearance(wide)).toEqual([]);
    // as the spokes were drawn up to 0.7.0
    for (const g of gaps(roundSpokes(b))) expect(g).toBeCloseTo(0.0615, 1);
  });

  it('the read-back of the files finds the round-ended spokes 0.06 mm from the tracks (FAB.CLEARANCE), and nothing on the square ones', () => {
    const b = reliefBoard().board();
    expect(fabClearance(b)).toEqual([]);
    const old = roundSpokes(b);
    const found = fabClearance(old);
    expect(found.map((d) => [...d.entities].sort().join(' ')).sort()).toEqual(['net:GND net:LED_GRN', 'net:GND net:LED_RED']);
    const pad = padOf(b, 'C15.2');
    for (const d of found) {
      expect(d.severity).toBe('warning');
      expect(d.message).toMatch(/^Production files: copper of GND and of LED_(RED|GRN) is 0\.0\d+ mm apart or less on F\.Cu, under the 0\.127 mm clearance$/);
      // at the spoke's tip, between the pad and the track
      expect(Math.abs(d.at!.x - pad.x)).toBeLessThan(0.2);
      expect(Math.abs(Math.abs(d.at!.y - pad.y) - 1)).toBeLessThan(0.05);
    }
  });

  it('on the LED board of a design with two boards: no copper of two nets closer than the clearance in its files', () => {
    const k = twoBoards();
    const on = { board: 'LED board' };
    ok(k, { op: 'set_board', clearance_mm: 0.127, ...on }, { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }, { op: 'route', ...on }, { op: 'set_plane', layer: 'F.Cu', net: 'GND', ...on });
    const b = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    expect(b.zones.find((z) => z.layer === 'F.Cu')!.spokes.length).toBeGreaterThan(0);
    expect(fabClearance(b)).toEqual([]);
  });
});

describe('strips of pour beside a relief (issue #496)', () => {
  // the tracks 1.03 mm from C15.2's centre: the pour between its 0.25 mm relief ring (to 0.725 mm) and
  // the tracks' 0.127 mm clearance (from 0.8395 mm) is a strip 0.11 mm wide
  // (no spoke crosses it: a spoke's end has to stand in the pour)
  const strip = (b: BoardView) => {
    const pad = padOf(b, 'C15.2');
    const cu = raster(b, [pad.x - 2, pad.y - 2, pad.x + 2, pad.y + 2], 0.005);
    let n = 0;
    for (let x = pad.x - 0.5; x <= pad.x + 0.5; x += 0.01) if (cu(x, pad.y - 0.78)) n++;
    return n * 0.01; // mm of copper along the strip over the pad (1 mm)
  };

  it('a 0.11 mm strip round the relief is left out, with JLCPCB (0.1 mm track) as with a 0.15 mm fab: narrower than a pour is left, and nothing joins through it', () => {
    const jlc = reliefBoard(1.03);
    ok(jlc, { op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz' }, { op: 'set_board', clearance_mm: 0.127, track_mm: 0.127 });
    const b = jlc.board();
    expect(strip(b)).toBe(0);
    expect(upDown(b, 'C15.2')).toEqual([]);
    expect(fabClearance(b)).toEqual([]);
    // (a strip as wide as a pour is left stays: the tracks 0.27 mm further away, 0.38 mm of pour between)
    const wide = reliefBoard(1.3);
    ok(wide, { op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz' }, { op: 'set_board', clearance_mm: 0.127, track_mm: 0.127 });
    expect(strip(wide.board())).toBeGreaterThan(0.99);
    const ec = reliefBoard(1.03);
    ok(ec, { op: 'set_fab_profile', preset: 'eurocircuits/6C' }, { op: 'set_board', clearance_mm: 0.15, track_mm: 0.15 });
    const e = ec.board();
    expect(strip(e)).toBe(0);
    // the pad still joins the pour through its spokes
    expect(e.diagnostics.filter((d) => d.code.startsWith('FAB.') && d.severity === 'error')).toEqual([]);
  });
});
