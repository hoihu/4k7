import { describe, expect, it } from 'vitest';
import type { BoardPad, BoardPart, BoardRules, CopperLayer, Transaction } from '@4k7/schema';
import { route, type RouteInput } from '../src/router.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// Issue #360: a buck's inductor pad beside a local F.Cu pour of its rail (holding the output caps)
// was dropped through one via onto the inner plane of that rail, so the whole current ran through
// the via and the thin plane. It should join the pour on its own layer instead.

const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const LAYERS: CopperLayer[] = ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'];

/** A part with 1.5 × 1.5 mm pads on F.Cu. */
function part(refdes: string, pads: [number, number, string][]): BoardPart {
  const ps: BoardPad[] = pads.map(([x, y, netId], i) => ({ number: String(i + 1), x, y, w: 1.5, h: 1.5, shape: 'rect', netId, layers: ['F.Cu'] }));
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  return { componentId: refdes, refdes, x: 0, y: 0, rot: 0, pads: ps, courtyard: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, w: Math.max(...xs) - Math.min(...xs) + 2, h: Math.max(...ys) - Math.min(...ys) + 2 } } as unknown as BoardPart;
}

/** The +5V rail: In2.Cu plane, a local F.Cu pour over [x0, 10, x0 + 8, 18] holding two output caps, and L1.2 at (l1x, 14). */
function board(l1x: number, pourX0: number): RouteInput {
  const caps = [part('C30', [[pourX0 + 3, 12, '+5V'], [pourX0 + 3, 9, 'GND']]), part('C31', [[pourX0 + 3, 16, '+5V'], [pourX0 + 3, 19, 'GND']])];
  const l1 = part('L1', [[l1x - 5, 14, 'SW'], [l1x, 14, '+5V']]);
  const sw = part('U1', [[l1x - 8, 14, 'SW']]);
  return {
    outline: { w: 40, h: 30 },
    layers: LAYERS,
    rules: RULES,
    parts: [sw, l1, ...caps],
    powerNets: new Set(['+5V', 'GND']),
    netWidths: { '+5V': 1.5 },
    planes: [
      { netId: 'GND', layer: 'In1.Cu' },
      { netId: '+5V', layer: 'In2.Cu' },
      { netId: '+5V', layer: 'F.Cu', area: [pourX0, 10, pourX0 + 8, 18] },
    ],
    budgetMs: 20_000,
  };
}

const l1Pad = (input: RouteInput) => input.parts.find((p) => p.refdes === 'L1')!.pads[1]!;
const pointsOf = (pts: number[]) => pts.flatMap((v, i) => (i % 2 ? [] : [[v, pts[i + 1]!] as const]));
const near = (p: BoardPad, x: number, y: number, r: number) => Math.hypot(x - p.x, y - p.y) <= r;

describe('route: a pad joins its same-layer pour before it drops to the plane (#360)', () => {
  it('joins the inductor pad to the F.Cu pour 1.5 mm away by a track, no via of its own', () => {
    // L1.2 at x = 18.5 (pad edge 19.25), the pour from x = 20.75: 1.5 mm apart
    const input = board(18.5, 20.75);
    const r = route(input, 2);
    const p = l1Pad(input);
    // no via near the pad (a drop would be one within a few mm)
    expect(r.vias.filter((v) => v.netId === '+5V' && near(p, v.x, v.y, 5))).toEqual([]);
    // a +5V track on F.Cu from the pad into the pour area
    const t = r.tracks.find((t) => t.netId === '+5V' && t.layer === 'F.Cu' && pointsOf(t.pts).some(([x, y]) => near(p, x, y, 0.8)));
    expect(t).toBeDefined();
    expect(pointsOf(t!.pts).some(([x]) => x >= 20.75)).toBe(true);
    expect(r.failed).toEqual([]);
  });

  it('still drops a pad with no pour of its net within reach onto the plane', () => {
    // the pour 10 mm away: too far for a short track
    const input = board(8, 20.75);
    const r = route(input, 2);
    const p = l1Pad(input);
    expect(r.vias.some((v) => v.netId === '+5V' && near(p, v.x, v.y, 4))).toBe(true);
    expect(r.failed).toEqual([]);
  });
});

describe('route: the same on a second board of the design (#360)', () => {
  it('joins R4.1 to the local F.Cu +3V3 pour of the LED board rather than dropping it to In2.Cu', () => {
    const k = twoBoards();
    const board = 'LED board';
    const ops: Transaction['ops'] = [
      { op: 'set_board', board, width_mm: 30, height_mm: 20, layers: 4 },
      { op: 'place', board, ref: 'J3', x_mm: 22, y_mm: 10, lock: true },
      { op: 'place', board, ref: 'R4', x_mm: 14, y_mm: 10, rot: 180, lock: true },
      { op: 'place', board, ref: 'D2', x_mm: 7, y_mm: 10, lock: true },
      { op: 'set_plane', board, layer: 'In2.Cu', net: '+3V3' },
      { op: 'set_plane', board, layer: 'F.Cu', net: '+3V3', rect: { x_mm: 17, y_mm: 5, width_mm: 10, height_mm: 10 } },
      { op: 'route', board },
    ];
    const r = k.transact({ summary: 'pour', ops });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const b = k.board({}, resolveBoard(k.draftDesign(), board).id);
    const pad = b.parts.find((p) => p.refdes === 'R4')!.pads.find((p) => p.netId === b.parts.find((q) => q.refdes === 'J3')!.pads[0]!.netId)!;
    expect(b.vias.filter((v) => v.netId === pad.netId && near(pad, v.x, v.y, 4))).toEqual([]);
    expect(b.tracks.some((t) => t.netId === pad.netId && t.layer === 'F.Cu' && pointsOf(t.pts).some(([x, y]) => near(pad, x, y, 0.8)))).toBe(true);
  });
});
