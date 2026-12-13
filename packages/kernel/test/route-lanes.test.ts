import { describe, expect, it } from 'vitest';
import type { BoardPad, BoardPart, BoardRules, BoardView, CopperLayer } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { route } from '../src/router.ts';
import { segmentsOf } from '../src/geom.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// route nets: [...], together: true lays a bus as parallel lanes (issue #405, point 1).
// See docs/design/layout.md §9.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const BUS = ['B0', 'B1', 'B2', 'B3'];

/**
 * Four nets from RN1's right row (pins 8..5) to RN2's left row (1..4, turned to a column), with
 * two connectors between them. `pins`: RN2's pin of each bus net (reversed: the orders disagree).
 */
const scene = (k = new Kernel(), board: Record<string, string> = {}, pins = ['1', '2', '3', '4'], sheet: Record<string, string> = {}) => {
  ok(k, [
    { op: 'set_board', ...board, width_mm: 30, height_mm: 24 },
    { op: 'add_part', part: 'generic:R_ARRAY_4', refdes: 'RN1', params: { resistance: '10k' }, ...sheet },
    { op: 'add_part', part: 'generic:R_ARRAY_4', refdes: 'RN2', params: { resistance: '10k' }, ...sheet },
    { op: 'add_part', part: 'generic:CONN_1x4', refdes: 'J8', ...sheet },
    { op: 'add_part', part: 'generic:CONN_1x6', refdes: 'J9', ...sheet },
    ...BUS.map((n, i) => ({ op: 'connect', pins: [`RN1.${8 - i}`, `RN2.${pins[i]}`], net: n })),
    { op: 'connect', pins: ['J8.1', 'J8.2'], net: 'X8' },
    { op: 'connect', pins: ['J9.1', 'J9.2'], net: 'X9' },
    { op: 'place', ...board, ref: 'RN1', x_mm: 5, y_mm: 6, rot: 0 },
    { op: 'place', ...board, ref: 'RN2', x_mm: 19, y_mm: 8, rot: 90 },
    { op: 'place', ...board, ref: 'J8', x_mm: 16, y_mm: 9, rot: 0 },
    { op: 'place', ...board, ref: 'J9', x_mm: 13, y_mm: 6, rot: 90 },
    { op: 'set_copper_mode', ...board, mode: 'drawn', keep: false },
  ]);
  return k;
};
const busIds = (k: Kernel) => new Set(Object.values(k.draftDesign().nets).filter((n) => BUS.includes(n.name)).map((n) => n.id));
const copper = (b: BoardView, ids: Set<string>) => ({ tracks: b.drawn!.tracks.filter((t) => ids.has(t.netId)), vias: b.drawn!.vias.filter((v) => ids.has(v.netId)) });

describe('route together: a bus as parallel lanes', () => {
  it('lays the four nets on one layer in pin order, with no more vias than one by one, and says so per group', () => {
    const apart = scene();
    const r0 = ok(apart, [{ op: 'route', nets: BUS }]).results[0]!.effect;
    const before = copper(apart.board(), busIds(apart));
    // (one by one, a net hops to the bottom layer and back)
    expect(before.vias.length).toBe(2);
    expect(r0).not.toMatch(/lanes/);

    const k = scene();
    const effect = ok(k, [{ op: 'route', nets: BUS, together: true }]).results[0]!.effect;
    const b = k.board();
    const lanes = copper(b, busIds(k));
    expect(effect).toContain('4 nets as lanes on F.Cu from RN1 to RN2 (B0, B1, B2, B3), 0 crossings, vias 0/0/0/0');
    expect(new Set(lanes.tracks.map((t) => t.layer))).toEqual(new Set(['F.Cu']));
    expect(lanes.vias.length).toBeLessThanOrEqual(before.vias.length);
    expect(b.unrouted.filter((u) => busIds(k).has(u.netId))).toEqual([]);
    // the copper is clean: no short or clearance error between the lanes
    expect(b.diagnostics.filter((x) => x.severity === 'error' && /^DRC\.(SHORT|CLEARANCE)/.test(x.code))).toEqual([]);
  });

  it('pin orders that disagree at the two ends are named, and the nets are laid in the start\'s order', () => {
    const k = scene(new Kernel(), {}, ['4', '3', '2', '1']);
    const effect = ok(k, [{ op: 'route', nets: BUS, together: true }]).results[0]!.effect;
    expect(effect).toMatch(/6 crossings/);
    expect(effect).toContain('the pin orders disagree: RN1 B0, B1, B2, B3, RN2 B3, B2, B1, B0; laid in RN1\'s order');
  });

  it('a net not between the two parts is routed on its own and named; nets that share no two parts are refused', () => {
    const k = scene();
    const effect = ok(k, [{ op: 'route', nets: [...BUS, 'X9'], together: true }]).results[0]!.effect;
    expect(effect).toContain('4 nets as lanes on F.Cu');
    expect(effect).toContain('X9 not between RN1 and RN2: routed on its own');
    const r = scene().transact({ summary: 'x', ops: [{ op: 'route', nets: ['X8', 'X9'], together: true }] });
    expect(r.rejection?.code).toBe('INVALID_OP');
    expect(scene().transact({ summary: 'x', ops: [{ op: 'route', together: true }] }).rejection?.code).toBe('INVALID_OP');
  });

  it('on the second board of a design (twoBoards), only that board\'s copper', () => {
    const k = twoBoards();
    const main = JSON.stringify(k.board({}).drawn ?? null);
    scene(k, { board: 'LED board' }, ['1', '2', '3', '4'], { sheet: 'LED' });
    const effect = ok(k, [{ op: 'route', board: 'LED board', nets: BUS, together: true }]).results[0]!.effect;
    expect(effect).toContain('4 nets as lanes on F.Cu from RN1 to RN2');
    const id = resolveBoard(k.draftDesign(), 'LED board').id;
    const b = k.board({}, id);
    const lanes = copper(b, busIds(k));
    expect(new Set(lanes.tracks.map((t) => t.layer))).toEqual(new Set(['F.Cu']));
    expect(b.unrouted.filter((u) => busIds(k).has(u.netId))).toEqual([]);
    expect(JSON.stringify(k.board({}).drawn ?? null)).toBe(main);
  });
});

describe('router: a lane to follow', () => {
  const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
  const LAYERS: CopperLayer[] = ['F.Cu'];
  const pad = (number: string, x: number, y: number, netId: string, w = 0.6, h = 0.6): BoardPad => ({ number, x, y, w, h, shape: 'rect', netId, layers: ['F.Cu'] });
  const part = (refdes: string, pads: BoardPad[]): BoardPart => ({ componentId: refdes, refdes, x: pads[0]!.x, y: pads[0]!.y, rot: 0, pads, courtyard: { x: pads[0]!.x - pads[0]!.w / 2, y: pads[0]!.y - pads[0]!.h / 2, w: pads[0]!.w, h: pads[0]!.h } }) as unknown as BoardPart;
  // A lies already, over the top of a pad X in the way; B, just below A, goes round X below (shorter) on its own
  const parts = [part('P1', [pad('1', 5, 8, 'A'), pad('2', 5, 9, 'B')]), part('P2', [pad('1', 25, 8, 'A'), pad('2', 25, 9, 'B')]), part('X1', [pad('1', 15, 8.6, 'X', 4, 2)])];
  const a = { netId: 'A', layer: 'F.Cu' as CopperLayer, width: 0.25, pts: [5, 8, 6.5, 6.5, 23.5, 6.5, 25, 8] };
  const run = (lane: boolean) => route({ outline: { w: 30, h: 14 }, layers: LAYERS, rules: RULES, parts, powerNets: new Set(), drawn: { tracks: [{ ...a, id: 't1' } as typeof a], vias: [], only: { nets: ['B'] } }, ...(lane ? { lane: { netId: 'B', width: 0.25, tracks: [a] } } : {}) });
  /** Where B passes X: the y of its track at x = 15. */
  const passes = (r: ReturnType<typeof route>) => {
    for (const t of r.tracks.filter((x) => x.netId === 'B')) for (const [ax, ay, bx, by] of segmentsOf(t.pts)) if (Math.min(ax, bx) <= 15 && Math.max(ax, bx) >= 15 && ax !== bx) return ay + ((by - ay) * (15 - ax)) / (bx - ax);
    return NaN;
  };

  it('a net with a lane keeps to the lane\'s side of a part in the way; without, it takes the shorter side', () => {
    const alone = run(false);
    const follows = run(true);
    expect(alone.failed).toEqual([]);
    expect(follows.failed).toEqual([]);
    expect(passes(alone)).toBeGreaterThan(9.6);
    expect(passes(follows)).toBeLessThan(7.6);
  });
});
