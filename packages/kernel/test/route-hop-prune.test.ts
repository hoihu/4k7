/**
 * The route helper drops a layer hop of its own that it did not need (issue #456, docs/design/layout.md
 * §9): F.Cu → via → a short piece on B.Cu → via → F.Cu, where that piece crosses nothing on F.Cu,
 * is laid on F.Cu with no vias. A hop that is needed, and the user's own vias, stay.
 */
import { describe, expect, it } from 'vitest';
import type { RouteHelperResult, Transaction } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

const BOARD = 'LED board';
const ok = (k: Kernel, ops: Transaction['ops'], results?: Record<number, RouteHelperResult>) => {
  const r = k.transact({ summary: 'test', ops }, 'agent', results ? { results } : undefined);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return r;
};
const view = (k: Kernel) => k.board({}, resolveBoard(k.draftDesign(), BOARD).id);
const netId = (k: Kernel, name: string) => Object.entries(view(k).netNames).find(([, n]) => n === name)![0];
/** Errors on the LED board other than the open connections of the nets not routed here. */
const errors = (k: Kernel) => view(k).diagnostics.filter((x) => x.severity === 'error' && x.code !== 'DRC.UNROUTED').map((x) => `${x.code}: ${x.message}`);

/** The LED board on drawn copper: LED_A runs D2.2 (4.2, 11.228) → R4.2 (6.5, 11.228). */
function board(): Kernel {
  const k = twoBoards();
  ok(k, [{ op: 'set_copper_mode', board: BOARD, mode: 'drawn', keep: false }]);
  return k;
}

/** The helper's result for LED_A: down from D2.2, across on B.Cu at y 12.6 (2.3 mm), up to R4.2. */
function hop(k: Kernel): RouteHelperResult {
  const n = netId(k, 'LED_A');
  const w = view(k).rules.track;
  return {
    tracks: [
      { netId: n, layer: 'F.Cu', width: w, pts: [4.2, 11.228, 4.2, 12.6] },
      { netId: n, layer: 'B.Cu', width: w, pts: [4.2, 12.6, 6.5, 12.6] },
      { netId: n, layer: 'F.Cu', width: w, pts: [6.5, 12.6, 6.5, 11.228] },
    ],
    vias: [{ netId: n, x: 4.2, y: 12.6, drill: 0.3, pad: 0.6 }, { netId: n, x: 6.5, y: 12.6, drill: 0.3, pad: 0.6 }],
    open: [],
    passes: 1,
  };
}

describe('route helper: a needless layer hop', () => {
  it('lays the piece between two of its vias on F.Cu where it crosses nothing there, and drops both vias (second board)', () => {
    const k = board();
    const r = ok(k, [{ op: 'route', board: BOARD, nets: ['LED_A'] }], { 0: hop(k) });
    const b = view(k);
    expect(b.vias.filter((v) => v.netId === netId(k, 'LED_A'))).toEqual([]);
    expect(b.tracks.filter((t) => t.netId === netId(k, 'LED_A')).map((t) => t.layer)).toEqual(['F.Cu', 'F.Cu', 'F.Cu']);
    expect(r.results[0]!.effect).toMatch(/3 track\(s\) and 0 via\(s\) laid/);
    expect(r.results[0]!.effect).toMatch(/1 layer hop laid on F\.Cu instead \(2 vias fewer\)/);
    expect(b.unrouted.filter((u) => u.netId === netId(k, 'LED_A'))).toEqual([]);
    expect(errors(k)).toEqual([]);
    // the main board is not touched
    expect(k.board().vias).toEqual([]);
  });

  it('keeps a hop that is needed: the piece would cross another net\'s copper on F.Cu', () => {
    const k = board();
    ok(k, [{ op: 'draw_track', board: BOARD, net: 'GND', from: [5.35, 12], to: [5.35, 13.3], layer: 'F.Cu' }]);
    ok(k, [{ op: 'route', board: BOARD, nets: ['LED_A'] }], { 0: hop(k) });
    const b = view(k);
    expect(b.vias.filter((v) => v.netId === netId(k, 'LED_A'))).toHaveLength(2);
    expect(b.tracks.find((t) => t.netId === netId(k, 'LED_A') && t.pts[1] === 12.6 && t.pts[3] === 12.6)?.layer).toBe('B.Cu');
    expect(b.unrouted.filter((u) => u.netId === netId(k, 'LED_A'))).toEqual([]);
  });

  it('leaves the user\'s own hop as it was drawn', () => {
    const k = board();
    const h = hop(k);
    ok(k, [
      ...h.vias.map((v) => ({ op: 'draw_via' as const, board: BOARD, net: 'LED_A', at: [v.x, v.y] as [number, number] })),
      ...h.tracks.map((t) => ({ op: 'draw_track' as const, board: BOARD, net: 'LED_A', layer: t.layer, from: [t.pts[0]!, t.pts[1]!] as [number, number], to: [t.pts[2]!, t.pts[3]!] as [number, number] })),
    ]);
    const gnd = netId(k, 'GND');
    ok(k, [{ op: 'route', board: BOARD, nets: ['GND'] }], { 0: { tracks: [{ netId: gnd, layer: 'F.Cu', width: 0.25, pts: [4.2, 9.8, 3.5, 9.1, 3.5, 6.04] }], vias: [], open: [], passes: 1 } });
    const b = view(k);
    expect(b.vias.filter((v) => v.netId === netId(k, 'LED_A'))).toHaveLength(2);
    expect(b.tracks.filter((t) => t.netId === netId(k, 'LED_A')).map((t) => t.layer)).toEqual(['F.Cu', 'B.Cu', 'F.Cu']);
  });
});
