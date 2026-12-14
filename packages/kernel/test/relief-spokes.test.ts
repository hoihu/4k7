import { describe, expect, it } from 'vitest';
import { buttCorners, insidePolygon, type BoardView, type Zone } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { copperDrc } from '../src/drc.ts';
import { squareSpokes } from '../src/routepours.ts';
import { reliefBoard as issueBoard, twoBoards } from './fixtures.ts';

// A pad's thermal-relief spokes end square inside the pour, never in another net's clearance, and
// DRC.CLEARANCE measures them. Issues #495, #496. See docs/design/layout.md §5.1.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'spokes', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const netId = (b: BoardView, name: string) => Object.keys(b.netNames).find((id) => b.netNames[id] === name)!;
const gndPour = (b: BoardView) => b.zones.find((z) => z.layer === 'F.Cu' && z.netId === netId(b, 'GND'))!;
const padOf = (b: BoardView, pin: string) => {
  const [ref, n] = pin.split('.');
  return b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
};
const spokesAt = (z: Zone, x: number, y: number) => z.shape!.adds.filter((a) => Math.abs(a.pts[0]! - x) < 0.002 && Math.abs(a.pts[1]! - y) < 0.002);
const clearance = (b: BoardView) => copperDrc(b).filter((d) => d.code === 'DRC.CLEARANCE' || d.code === 'DRC.SHORT');
/** The board as planes routed with 0.7.0 or earlier kept it: every spoke round-ended. */
const roundSpokes = (b: BoardView): BoardView => ({ ...b, zones: b.zones.map((z) => (z.shape ? { ...z, shape: { ...z.shape, adds: z.shape.adds.map(({ pts, w }) => ({ pts, w })) } } : z)) });

describe('thermal-relief spokes end square inside the pour', () => {
  it("C15.2's spokes are square, inside the pour, and its DRC is clear; round ones as 0.7.0 drew them are DRC.CLEARANCE", () => {
    const b = issueBoard().board();
    const pad = padOf(b, 'C15.2');
    const spokes = spokesAt(gndPour(b), pad.x, pad.y);
    // up and down (into the 0.18 mm strip of pour between the ring and the tracks' clearance), and both sides
    expect(spokes).toHaveLength(4);
    expect(spokes.every((a) => a.square)).toBe(true);
    // the spoke's copper ends 0.1 mm into the pour past its 0.25 mm ring: 0.21 mm from the tracks
    const up = spokes.find((a) => a.pts[3]! < pad.y)!;
    expect(pad.y - up.pts[3]!).toBeCloseTo(0.475 + 0.25 + 0.1, 3);
    expect(clearance(b)).toEqual([]);
    // the same spokes round-ended reach 0.15 mm further: 0.06 mm from each track
    const old = clearance(roundSpokes(b));
    expect(old).toHaveLength(2);
    for (const net of ['LED_RED', 'LED_GRN']) expect(old.some((d) => d.message.includes('thermal spoke at C15.2') && d.message.includes('0.06 mm') && d.message.includes(net))).toBe(true);
  });

  it('a spoke with no room for its copper past the ring is left out, not drawn into the clearance', () => {
    // tracks 0.95 mm from the pad's centre: the pour beyond the ring is 0.03 mm, narrower than a spoke reaches
    const b = issueBoard(0.95).board();
    const pad = padOf(b, 'C15.2');
    const spokes = spokesAt(gndPour(b), pad.x, pad.y);
    expect(spokes.map((a) => [Math.sign(Math.round((a.pts[2]! - a.pts[0]!) * 1000)), Math.sign(Math.round((a.pts[3]! - a.pts[1]!) * 1000))])).toEqual([
      [1, 0],
      [-1, 0],
    ]);
    expect(clearance(b)).toEqual([]);
  });

  it('planes kept from 0.7.0 or earlier get square spokes when the board is built, those still leaving the pour dropped', () => {
    const b = issueBoard().board();
    const old = roundSpokes(b);
    const pads = b.parts.flatMap((p) => p.pads);
    const z = squareSpokes(old.zones, pads);
    expect(z.map((x) => x.shape?.adds)).toEqual(b.zones.map((x) => x.shape?.adds));
    expect(clearance({ ...b, zones: z })).toEqual([]);
    // once squared, nothing to do (the same zones back)
    expect(squareSpokes(z, pads)).toBe(z);
    // a spoke whose square copper still crosses another net's cut goes
    const g = gndPour(old);
    const pad = padOf(b, 'C15.2');
    const cut = { k: 'stroke' as const, pts: [pad.x - 2, pad.y - 0.8, pad.x + 2, pad.y - 0.8], w: 0.1 };
    const crossed = squareSpokes([{ ...g, shape: { ...g.shape!, cuts: [...g.shape!.cuts, cut] } }], pads)[0]!;
    expect(spokesAt(crossed, pad.x, pad.y)).toHaveLength(3);
  });

  it('on the LED board of a design with two boards: every spoke square, inside the pour, and the DRC clear', () => {
    const k = twoBoards();
    const on = { board: 'LED board' };
    ok(k, { op: 'set_board', clearance_mm: 0.127, ...on }, { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }, { op: 'route', ...on }, { op: 'set_plane', layer: 'F.Cu', net: 'GND', ...on });
    const b = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    const z = gndPour(b);
    const spokes = z.shape!.adds;
    expect(spokes.length).toBeGreaterThan(0);
    expect(spokes.every((a) => a.square)).toBe(true);
    // every corner of every spoke lies in the pour's outline, and the DRC finds nothing too close
    const [x0, y0, x1, y1] = z.shape!.outline;
    for (const a of spokes) {
      const c = buttCorners(a.pts, a.w);
      for (let i = 0; i < 8; i += 2) expect(c[i]! >= x0 - 1e-6 && c[i]! <= x1 + 1e-6 && c[i + 1]! >= y0 - 1e-6 && c[i + 1]! <= y1 + 1e-6 && (!z.shape!.clip || insidePolygon(z.shape!.clip, c[i]!, c[i + 1]!) >= -1e-6)).toBe(true);
    }
    expect(clearance(b)).toEqual([]);
  });
});
