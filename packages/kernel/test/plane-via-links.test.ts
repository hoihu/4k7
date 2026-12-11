import { describe, expect, it } from 'vitest';
import type { BoardPad, BoardPart, BoardRules, CopperLayer, Track, Via } from '@4k7/schema';
import { route, type RouteInput } from '../src/router.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// A pad's drop via lands on the net's inner plane, and the B.Cu pour of the net round it is cut off
// from the pour's main area (here by a ring of bottom-side pads). The router used to lay a track
// from that group to another via of the net in the pour's main area: both ends on the plane,
// carrying nothing, cutting the pour (issue #385). See docs/design/layout.md.

const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const LAYERS: CopperLayer[] = ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'];

/** 1 mm square pads of one side, with no net where netId is empty. */
function part(refdes: string, pads: [number, number, string][], layer: CopperLayer = 'F.Cu'): BoardPart {
  const ps: BoardPad[] = pads.map(([x, y, netId], i) => ({ number: String(i + 1), x, y, w: 1, h: 1, shape: 'rect', netId, layers: [layer] }));
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  return { componentId: refdes, refdes, x: 0, y: 0, rot: 0, side: layer === 'B.Cu' ? 'bottom' : 'top', pads: ps, courtyard: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, w: Math.max(...xs) - Math.min(...xs) + 2, h: Math.max(...ys) - Math.min(...ys) + 2 } } as unknown as BoardPart;
}

/** Pad offsets ringing a 8.8 × 8.8 mm square, 1.1 mm apart (1 mm pads: no pour gets between them). */
function ring(): [number, number][] {
  const at: [number, number][] = [];
  for (let i = 0; i <= 8; i++) at.push([-4.4 + i * 1.1, -4.4], [-4.4 + i * 1.1, 4.4]);
  for (let i = 1; i < 8; i++) at.push([-4.4, -4.4 + i * 1.1], [4.4, -4.4 + i * 1.1]);
  return at;
}

/** GND on In1.Cu and B.Cu, VO on In2.Cu; C1 inside a ring of bottom-side pads round (12, 12.5), C2 outside. */
function board(): RouteInput {
  const parts = [
    part('C1', [[12, 11, 'VO'], [12, 13.5, 'GND']]),
    part('C2', [[22, 11, 'VO'], [22, 13.5, 'GND']]),
    part('J1', ring().map(([x, y], i) => [12 + x, 12.5 + y, `N${i}`]), 'B.Cu'),
  ];
  return {
    outline: { w: 30, h: 24 },
    layers: LAYERS,
    rules: RULES,
    parts,
    powerNets: new Set(['VO', 'GND']),
    planes: [
      { netId: 'GND', layer: 'In1.Cu' },
      { netId: 'VO', layer: 'In2.Cu' },
      { netId: 'GND', layer: 'B.Cu' },
    ],
    budgetMs: 20_000,
  };
}

const segDist = (x: number, y: number, pts: number[]) => {
  let best = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const [ax, ay, bx, by] = [pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!];
    const l2 = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)));
  }
  return best;
};

/**
 * The net's tracks whose two ends each reach one of its vias (on its plane) without that track:
 * copper that joins nothing the plane does not join already.
 */
function planeLinks(netId: string, tracks: Track[], vias: Via[], pads: BoardPad[]): Track[] {
  const ts = tracks.filter((t) => t.netId === netId);
  const vs = vias.filter((v) => v.netId === netId);
  const ps = pads.filter((p) => p.netId === netId);
  // copper pieces: tracks, then vias, then pads; two touch where a point of one lies on the other
  const pts = (i: number): [number, number][] => (i < ts.length ? [[ts[i]!.pts[0]!, ts[i]!.pts[1]!], [ts[i]!.pts.at(-2)!, ts[i]!.pts.at(-1)!]] : i < ts.length + vs.length ? [[vs[i - ts.length]!.x, vs[i - ts.length]!.y]] : []);
  const covers = (i: number, x: number, y: number) => {
    if (i < ts.length) return segDist(x, y, ts[i]!.pts) < 0.05;
    if (i < ts.length + vs.length) return Math.hypot(x - vs[i - ts.length]!.x, y - vs[i - ts.length]!.y) < 0.05;
    const p = ps[i - ts.length - vs.length]!;
    return Math.abs(x - p.x) <= Math.max(p.w, p.h) / 2 && Math.abs(y - p.y) <= Math.max(p.w, p.h) / 2;
  };
  const n = ts.length + vs.length + ps.length;
  const touch = (a: number, b: number) => pts(a).some(([x, y]) => covers(b, x, y)) || pts(b).some(([x, y]) => covers(a, x, y));
  /** Whether piece `from` reaches a via, not through `without`. */
  const toVia = (from: number, without: number) => {
    const seen = new Set([from, without]);
    const todo = [from];
    while (todo.length) {
      const a = todo.pop()!;
      if (a >= ts.length && a < ts.length + vs.length) return true;
      for (let b = 0; b < n; b++) if (!seen.has(b) && touch(a, b)) seen.add(b), todo.push(b);
    }
    return false;
  };
  return ts.filter((t, i) => {
    const ends = [[t.pts[0]!, t.pts[1]!], [t.pts.at(-2)!, t.pts.at(-1)!]] as const;
    const at = ends.map(([x, y]) => [...Array(n).keys()].filter((b) => b !== i && covers(b, x, y)));
    return at.every((bs) => bs.some((b) => toVia(b, i)));
  });
}

describe('route: no tracks between vias that land on their net\'s plane (#385)', () => {
  it('a pad dropped onto the In1.Cu plane inside a cut-off part of the B.Cu pour gets no track out to another via', () => {
    const input = board();
    const r = route(input, 2);
    const pads = input.parts.flatMap((p) => p.pads);
    expect(planeLinks('GND', r.tracks, r.vias, pads)).toEqual([]);
    // one drop via per GND pad, nothing more
    expect(r.vias.filter((v) => v.netId === 'GND')).toHaveLength(2);
    expect(r.failed).toEqual([]);
    // the B.Cu pour still fills, inside the ring too (round C1's drop via)
    const pour = r.zones.find((z) => z.netId === 'GND' && z.layer === 'B.Cu')!;
    const inPour = (x: number, y: number) => [...Array(pour.rects.length / 4).keys()].some((q) => {
      const [rx, ry, rw, rh] = pour.rects.slice(q * 4, q * 4 + 4) as [number, number, number, number];
      return x >= rx && y >= ry && x <= rx + rw && y <= ry + rh;
    });
    expect(inPour(12, 9)).toBe(true);
    expect(inPour(22, 18)).toBe(true);
  });
});

describe('route: the same on a second board of the design (#385)', () => {
  it('drops D2.K of the LED board onto its In1.Cu plane once, inside a ring of bottom-side pads', () => {
    const k = twoBoards();
    const at = ring();
    const pads = at.map(([x, y], i) => ({ number: String(i + 1), x, y, w: 1, h: 1 }));
    const d = k.committedDesign();
    d.parts['acme:RING'] = { id: 'acme:RING', description: 'pads in a ring', category: 'connector', refPrefix: 'J', pins: pads.map((p) => ({ number: p.number, name: `P${p.number}`, type: 'passive' })), params: {}, provenance: { source: 'datasheet' } } as never;
    k.load(d);
    const board = 'LED board';
    const r = k.transact({
      summary: 'route',
      ops: [
        { op: 'set_board', board, layers: 4, width_mm: 34, height_mm: 26 },
        { op: 'set_plane', board, layer: 'B.Cu', net: 'GND' },
        { op: 'add_part', part: 'acme:RING', refdes: 'J9', sheet: 'LED' },
        { op: 'set_footprint', ref: 'J9', name: 'RING', pads },
        { op: 'place', board, ref: 'J3', x_mm: 28, y_mm: 13 },
        { op: 'place', board, ref: 'R4', x_mm: 22, y_mm: 13 },
        { op: 'place', board, ref: 'D2', x_mm: 12, y_mm: 13 },
        { op: 'place', board, ref: 'J9', x_mm: 12, y_mm: 13, side: 'bottom' },
        { op: 'route', board },
      ] as never,
    });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const b = k.board({}, resolveBoard(k.draftDesign(), board).id);
    const gnd = b.zones.find((z) => z.layer === 'In1.Cu')!.netId;
    expect(b.zones.some((z) => z.netId === gnd && z.layer === 'B.Cu')).toBe(true);
    const all = b.parts.flatMap((p) => p.pads);
    // GND pads: J3.2 and D2.K, one drop via each at most
    expect(planeLinks(gnd, b.tracks, b.vias, all)).toEqual([]);
    expect(b.vias.filter((v) => v.netId === gnd).length).toBeLessThanOrEqual(all.filter((p) => p.netId === gnd).length);
    expect(b.unrouted).toEqual([]);
  });
});
