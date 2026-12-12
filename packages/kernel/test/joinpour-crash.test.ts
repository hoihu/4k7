import { describe, expect, it } from 'vitest';
import type { BoardPad, BoardPart, BoardRules, CopperLayer, Transaction } from '@4k7/schema';
import { route, type RouteInput } from '../src/router.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// Issue #402: drawn copper, `route block` of a block whose nets all lie on planes (an LDO: +5V,
// +3V3, GND) asks the router only for its pads' drops. The router then built the clearance maps of
// the signal width alone (no search, it thought), and joining a pad to the local pour of its
// power net, a search at the power width, threw "maps[k][l][i]" undefined.

const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const LAYERS: CopperLayer[] = ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'];

/** A part with 1.5 × 1.5 mm pads on F.Cu. */
function part(refdes: string, pads: [number, number, string][]): BoardPart {
  const ps: BoardPad[] = pads.map(([x, y, netId], i) => ({ number: String(i + 1), x, y, w: 1.5, h: 1.5, shape: 'rect', netId, layers: ['F.Cu'] }));
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  return { componentId: refdes, refdes, x: 0, y: 0, rot: 0, pads: ps, courtyard: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, w: Math.max(...xs) - Math.min(...xs) + 2, h: Math.max(...ys) - Math.min(...ys) + 2 } } as unknown as BoardPart;
}

/**
 * A regulator U2 (VIN +5V, GND, VOUT +3V3 at (ux, 14)) beside a local F.Cu +3V3 pour over
 * [pourX0, 10, pourX0 + 8, 18] holding two caps; GND on In1.Cu; In2.Cu +3V3 as a plane, or (split)
 * as an area from x = 18 inside a full +5V plane. Drawn copper asking only for U2's drops.
 */
function board(ux: number, pourX0: number, split = false): RouteInput {
  const caps = [part('C12', [[pourX0 + 3, 12, '+3V3'], [pourX0 + 3, 9, 'GND']]), part('C13', [[pourX0 + 3, 16, '+3V3'], [pourX0 + 3, 19, 'GND']])];
  const u2 = part('U2', [[ux - 6, 14, '+5V'], [ux - 3, 14, 'GND'], [ux, 14, '+3V3']]);
  const parts = [u2, ...caps];
  return {
    outline: { w: 40, h: 30 },
    layers: LAYERS,
    rules: RULES,
    parts,
    powerNets: new Set(['+5V', '+3V3', 'GND']),
    planes: [
      { netId: 'GND', layer: 'In1.Cu' },
      ...(split ? [{ netId: '+5V', layer: 'In2.Cu' as const }, { netId: '+3V3', layer: 'In2.Cu' as const, area: [18, 2, 38, 28] as [number, number, number, number] }] : [{ netId: '+3V3', layer: 'In2.Cu' as const }]),
      { netId: '+3V3', layer: 'F.Cu', area: [pourX0, 10, pourX0 + 8, 18] },
    ],
    drawn: { tracks: [], vias: [], only: { drops: u2.pads } },
    budgetMs: 20_000,
  };
}

const pad = (input: RouteInput, ref: string, n: string) => input.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
const pointsOf = (pts: number[]) => pts.flatMap((v, i) => (i % 2 ? [] : [[v, pts[i + 1]!] as const]));
/** The open connections between pads asked to drop (as the route op reports them; the caps were not asked). */
const openInScope = (input: RouteInput, r: ReturnType<typeof route>) => r.failed.filter((f) => input.drawn!.only!.drops!.includes(f.a) && input.drawn!.only!.drops!.includes(f.b));
const near = (p: { x: number; y: number }, x: number, y: number, r: number) => Math.hypot(x - p.x, y - p.y) <= r;

describe('route, drawn copper asking only for drops: no exception (#402)', () => {
  it('joins VOUT to the F.Cu pour beside it by a track at the power width, as with the whole board routed', () => {
    // VOUT at x = 18.5 (pad edge 19.25), the pour from x = 20.75
    const input = board(18.5, 20.75);
    const r = route(input, 2);
    const p = pad(input, 'U2', '3');
    expect(r.vias.filter((v) => v.netId === '+3V3' && near(p, v.x, v.y, 5))).toEqual([]);
    const t = r.tracks.find((t) => t.netId === '+3V3' && t.layer === 'F.Cu' && pointsOf(t.pts).some(([x, y]) => near(p, x, y, 0.8)));
    expect(t?.width).toBe(RULES.powerTrack);
    expect(pointsOf(t!.pts).some(([x]) => x >= 20.75)).toBe(true);
    // GND drops onto In1.Cu
    expect(r.vias.some((v) => v.netId === 'GND' && near(pad(input, 'U2', '2'), v.x, v.y, 4))).toBe(true);
    expect(openInScope(input, r)).toEqual([]);
  });

  it('drops VOUT onto the plane when the pour is out of reach', () => {
    const input = board(8, 20.75);
    const r = route(input, 2);
    expect(r.vias.some((v) => v.netId === '+3V3' && near(pad(input, 'U2', '3'), v.x, v.y, 4))).toBe(true);
    expect(openInScope(input, r)).toEqual([]);
  });

  it('with In2.Cu split (a +3V3 area inside the +5V plane, VIN just left of its edge), VIN drops onto +5V', () => {
    const input = board(18.5, 20.75, true);
    const r = route(input, 2);
    const vin = pad(input, 'U2', '1');
    expect(r.vias.some((v) => v.netId === '+5V' && near(vin, v.x, v.y, 4) && v.x < 18)).toBe(true);
    expect(r.tracks.some((t) => t.netId === '+3V3' && t.layer === 'F.Cu' && pointsOf(t.pts).some(([x, y]) => near(pad(input, 'U2', '3'), x, y, 0.8)))).toBe(true);
    expect(openInScope(input, r)).toEqual([]);
  });
});

describe('route block of a block all on planes, on a second board of the design (#402)', () => {
  it('lays R4.1’s way into the LED board’s F.Cu +3V3 pour instead of throwing', () => {
    const k = twoBoards();
    const board = 'LED board';
    const ops: Transaction['ops'] = [
      { op: 'set_board', board, width_mm: 30, height_mm: 20, layers: 4 },
      { op: 'place', board, ref: 'J3', x_mm: 22, y_mm: 10, lock: true },
      { op: 'place', board, ref: 'R4', x_mm: 14, y_mm: 10, rot: 180, lock: true },
      { op: 'place', board, ref: 'D2', x_mm: 7, y_mm: 10, lock: true },
      { op: 'set_plane', board, layer: 'In2.Cu', net: '+3V3' },
      { op: 'set_plane', board, layer: 'F.Cu', net: '+3V3', rect: { x_mm: 17, y_mm: 5, width_mm: 10, height_mm: 10 } },
      { op: 'describe', blocks: [{ title: 'Series resistor', refs: ['R4'] }] },
      { op: 'set_copper_mode', board, mode: 'drawn', keep: false },
    ] as Transaction['ops'];
    const setup = k.transact({ summary: 'setup', ops });
    expect(setup.status, JSON.stringify(setup.rejection)).toBe('ok');
    const r = k.transact({ summary: 'route', ops: [{ op: 'route', board, block: 'Series resistor' }] as Transaction['ops'] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const b = k.board({}, resolveBoard(k.draftDesign(), board).id);
    const r4 = b.parts.find((p) => p.refdes === 'R4')!;
    const p = r4.pads.find((q) => b.netNames[q.netId!] === '+3V3')!;
    expect(b.drawn!.tracks.some((t) => t.netId === p.netId && t.layer === 'F.Cu' && pointsOf(t.pts).some(([x, y]) => near(p, x, y, 0.8)))).toBe(true);
    expect(b.drawn!.vias.filter((v) => v.netId === p.netId && near(p, v.x, v.y, 4))).toEqual([]);
  });
});
