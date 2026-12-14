import { describe, expect, it } from 'vitest';
import { FillRule, unionD } from 'clipper2-ts';
import { buttCorners, zoneContains, type BoardView, type Zone } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { copperDrc } from '../src/drc.ts';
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
const spokesAt = (z: Zone, x: number, y: number) => z.spokes.filter((a) => Math.abs(a.pts[0]! - x) < 0.002 && Math.abs(a.pts[1]! - y) < 0.002);
const clearance = (b: BoardView) => copperDrc(b).filter((d) => d.code === 'DRC.CLEARANCE' || d.code === 'DRC.SHORT');
/** A spoke `by` mm longer at its outer end. */
const longer = (a: Zone['spokes'][number], by: number) => {
  const [x0, y0, x1, y1] = a.pts as [number, number, number, number];
  const l = Math.hypot(x1 - x0, y1 - y0);
  return { ...a, pts: [x0, y0, x1 + ((x1 - x0) / l) * by, y1 + ((y1 - y0) / l) * by] };
};
/** The board with every spoke's copper reaching `by` mm further than the filler lets it. */
const reaching = (b: BoardView, by: number): BoardView => {
  const paths = (polys: number[][]) => polys.map((p) => Array.from({ length: p.length / 2 }, (_, i) => ({ x: p[2 * i]!, y: p[2 * i + 1]! })));
  const grown = (z: Zone) => unionD(paths(z.polys), paths(z.spokes.map((a) => buttCorners(longer(a, by).pts, a.w))), FillRule.EvenOdd, 4);
  return { ...b, zones: b.zones.map((z) => ({ ...z, spokes: z.spokes.map((a) => longer(a, by)), polys: grown(z).map((p) => p.flatMap((q) => [q.x, q.y])) })) };
};
/** Whether a spoke's copper lies in the pour: along its middle from the pad's centre, and across its whole width at its square end. */
const inPour = (z: Zone, a: Zone['spokes'][number]) => {
  const [x0, y0, x1, y1] = a.pts as [number, number, number, number];
  const l = Math.hypot(x1 - x0, y1 - y0);
  const [ux, uy] = [(x1 - x0) / l, (y1 - y0) / l];
  for (let s = 0.01; s < l; s += 0.02) if (!zoneContains(z, x0 + ux * s, y0 + uy * s)) return false;
  return [-0.49, 0, 0.49].every((o) => zoneContains(z, x1 - ux * 0.005 - uy * o * a.w, y1 - uy * 0.005 + ux * o * a.w));
};

describe('thermal-relief spokes end square inside the pour', () => {
  it("C15.2's spokes are inside the pour, and its DRC is clear; reaching 0.25 mm further, into the tracks' clearance, they are DRC.CLEARANCE", () => {
    // tracks 1.2 mm from the pad's centre: a 0.28 mm strip of pour between the ring and the tracks' clearance
    const b = issueBoard(1.2).board();
    const pad = padOf(b, 'C15.2');
    const z = gndPour(b);
    const spokes = spokesAt(z, pad.x, pad.y);
    // up and down (into the strip), and both sides
    expect(spokes).toHaveLength(4);
    expect(spokes.every((a) => inPour(z, a))).toBe(true);
    // the spoke's copper ends 0.1 mm into the pour past its 0.25 mm ring: 0.31 mm from the tracks
    const up = spokes.find((a) => a.pts[3]! < pad.y)!;
    expect(pad.y - up.pts[3]!).toBeCloseTo(0.475 + 0.25 + 0.1, 3);
    // beside it the ring is open
    for (const s of [-1, 1]) expect(zoneContains(z, up.pts[2]! + s * (up.w / 2 + 0.02), up.pts[3]! + 0.12)).toBe(false);
    expect(clearance(b)).toEqual([]);
    // the same spokes 0.25 mm longer: 0.06 mm from each track
    const old = clearance(reaching(b, 0.25));
    expect(old).toHaveLength(2);
    for (const net of ['LED_RED', 'LED_GRN']) expect(old.some((d) => d.message.includes('thermal spoke at C15.2') && d.message.includes('0.06 mm') && d.message.includes(net))).toBe(true);
  });

  it('a spoke into a strip of pour too narrow to stay is left out with the strip', () => {
    // tracks 1.1 mm from the pad's centre (issue #495): the pour between the ring and their clearance is 0.18 mm, under the 0.25 mm a pour keeps
    const b = issueBoard().board();
    const pad = padOf(b, 'C15.2');
    const z = gndPour(b);
    expect(spokesAt(z, pad.x, pad.y).map((a) => Math.sign(Math.round((a.pts[2]! - a.pts[0]!) * 1000)))).toEqual([1, -1]);
    // no copper of the pour from the pad to the track, above and below
    for (const s of [-1, 1]) for (let d = pad.h / 2 + 0.02; d < 1.1; d += 0.02) expect(zoneContains(z, pad.x, pad.y + s * d), `${s * d}`).toBe(false);
    expect(clearance(b)).toEqual([]);
  });

  it('a spoke with no room for its copper past the ring is left out, not drawn into the clearance', () => {
    // tracks 0.95 mm from the pad's centre: the pour beyond the ring is 0.03 mm, narrower than a spoke reaches
    const b = issueBoard(0.95).board();
    const pad = padOf(b, 'C15.2');
    const z = gndPour(b);
    const spokes = spokesAt(z, pad.x, pad.y);
    expect(spokes.map((a) => [Math.sign(Math.round((a.pts[2]! - a.pts[0]!) * 1000)), Math.sign(Math.round((a.pts[3]! - a.pts[1]!) * 1000))])).toEqual([
      [1, 0],
      [-1, 0],
    ]);
    // and no copper of the pour where they would have been: the ring is open above and below the pad
    for (const s of [-1, 1]) expect(zoneContains(z, pad.x, pad.y + s * (pad.h / 2 + 0.12))).toBe(false);
    expect(clearance(b)).toEqual([]);
  });

  it('on the LED board of a design with two boards: every spoke inside the pour, and the DRC clear', () => {
    const k = twoBoards();
    const on = { board: 'LED board' };
    ok(k, { op: 'set_board', clearance_mm: 0.127, ...on }, { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }, { op: 'route', ...on }, { op: 'set_plane', layer: 'F.Cu', net: 'GND', ...on });
    const b = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    const z = gndPour(b);
    expect(z.spokes.length).toBeGreaterThan(0);
    expect(z.spokes.every((a) => inPour(z, a))).toBe(true);
    expect(clearance(b)).toEqual([]);
  });
});
