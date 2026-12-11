import { describe, expect, it } from 'vitest';
import { boardSummary, type Track } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/**
 * route fresh: true with router copper: the router's copper kept from the routing before is
 * dropped and the board routed again from scratch; laid connections and locked copper stay
 * (docs/design/layout.md §5.8, §5.9; issue #366).
 */
/** Route as the app does: the route step, then the copper kept with the design. */
function route(k: Kernel, op: Record<string, unknown> = {}, id?: string) {
  const r = k.transact({ summary: 'route', ops: [{ op: 'route', ...op }] });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  const b = k.board({}, id);
  if (b.newCopper) k.keepCopper(b.newCopper);
  return { r, b };
}

const geometry = (ts: Track[]) => ts.map(({ netId, layer, width, pts }) => ({ netId, layer, width, pts }));

/** The buck routed, then routed again incrementally after a small move: its copper says "kept". */
function incremental() {
  const k = buck();
  route(k);
  const r3 = k.board().parts.find((p) => p.refdes === 'R3')!;
  k.transact({ summary: 'move', ops: [{ op: 'place', ref: 'R3', x_mm: r3.x + 1, y_mm: r3.y }] });
  const { b } = route(k);
  expect(b.newCopper!.reused!.tracks).toBeGreaterThan(0);
  return k;
}

describe('route fresh with router copper', () => {
  it('drops the router\'s copper and routes the whole board again', () => {
    const k = incremental();
    // baseline: route again uses the copper kept, and says so
    const again = route(k);
    expect(again.b.newCopper).toBeUndefined();
    expect(JSON.stringify(boardSummary(again.b))).toMatch(/kept from the routing before/);
    const fresh = route(k, { fresh: true });
    expect(fresh.r.results![0]!.effect).toMatch(/routed again from scratch/);
    // the router ran (new copper), keeping nothing of the routing before
    expect(fresh.b.newCopper).toBeDefined();
    expect(fresh.b.newCopper!.reused).toBeUndefined();
    expect(JSON.stringify(boardSummary(fresh.b))).not.toMatch(/kept from the routing before/);
    expect(fresh.b.routing).toBe('done');
    expect(fresh.b.unrouted).toEqual([]);
  });

  it('works on a board with no copper kept yet', () => {
    const k = buck();
    const { r, b } = route(k, { fresh: true });
    expect(r.results![0]!.effect).toMatch(/routed again from scratch/);
    expect(b.newCopper).toBeDefined();
    expect(b.unrouted).toEqual([]);
  });

  it('keeps locked copper exactly as it lies', () => {
    const k = incremental();
    expect(k.transact({ summary: 'lock', ops: [{ op: 'lock_copper', nets: ['SW'] }] }).status).toBe('ok');
    route(k);
    const sw = () => k.board().tracks.filter((t) => k.board().netNames[t.netId] === 'SW');
    const before = geometry(sw());
    expect(before.length).toBeGreaterThan(0);
    const { b } = route(k, { fresh: true });
    expect(b.newCopper).toBeDefined();
    expect(b.newCopper!.reused).toBeUndefined();
    expect(geometry(sw())).toEqual(before);
    expect(sw().every((t) => t.locked)).toBe(true);
    expect(b.unrouted).toEqual([]);
  });

  it('keeps a connection laid with draw_track', () => {
    const k = incremental();
    expect(k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', width_mm: 0.8, via: [[15.5, 7.5]] }] }).status).toBe('ok');
    route(k);
    const { b } = route(k, { fresh: true });
    expect(b.newCopper).toBeDefined();
    expect(b.laid).toEqual([expect.objectContaining({ id: 't1', laid: true })]);
    expect(b.tracks.some((t) => t.laid === 't1' && t.width === 0.8)).toBe(true);
    expect(b.unrouted).toEqual([]);
  });

  it('with nets: lays only those nets again, the rest kept', () => {
    const k = incremental();
    route(k);
    const net = 'SW';
    const { r, b } = route(k, { fresh: true, nets: [net] });
    expect(r.results![0]!.effect).toMatch(/SW/);
    expect(b.newCopper).toBeDefined();
    expect(b.newCopper!.reused!.tracks).toBeGreaterThan(0);
    expect(b.unrouted).toEqual([]);
  });

  it('refuses rect and parts with router copper, naming the forms it takes', () => {
    const k = incremental();
    const r = k.transact({ summary: 'route', ops: [{ op: 'route', fresh: true, parts: ['R3'] }] });
    expect(r.status).toBe('rejected');
    expect(JSON.stringify(r.rejection)).toMatch(/fresh: true.*nets/);
  });

  it('on one board of several: that board is routed again, the other keeps its copper', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    const main = resolveBoard(k.draftDesign(), 'Main').id;
    route(k, { board: 'LED board' }, led);
    route(k, { board: 'Main' }, main);
    expect(route(k, { board: 'LED board' }, led).b.newCopper).toBeUndefined();
    const mainTracks = geometry(k.board({}, main).tracks);
    const { r, b } = route(k, { board: 'LED board', fresh: true }, led);
    expect(r.results![0]!.effect).toMatch(/routed again from scratch/);
    expect(b.newCopper).toBeDefined();
    expect(b.unrouted).toEqual([]);
    // the main board's copper is still the one kept
    const m = k.board({}, main);
    expect(m.newCopper).toBeUndefined();
    expect(geometry(m.tracks)).toEqual(mainTracks);
  });
});
