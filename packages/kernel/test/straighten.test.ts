import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// edit_copper straighten (issue #406): sub-width jogs taken out, diagonal/straight/diagonal
// staircases drawn as one straight and one diagonal piece, where clear; ends on vias stay.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection ?? r));
  return r;
};
const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());
const ptsOf = (b: BoardView, id: string) => b.drawn!.tracks.find((t) => t.id === id)!.pts;
const jogs = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRAW.JOG' || x.code === 'DRAW.ANGLE').map((x) => x.message);
const open = (b: BoardView) => b.unrouted.map((u) => `${u.netId}:${u.from}-${u.to}`).sort();
const hard = (b: BoardView) => b.diagnostics.filter((x) => ['DRC.SHORT', 'DRC.CLEARANCE', 'DRC.EDGE_CLEARANCE'].includes(x.code)).map((x) => x.message);
const track = (net: string, pts: [number, number][], board?: string) => ({ op: 'draw_track', ...(board ? { board } : {}), net, width_mm: 0.25, from: pts[0], to: pts.at(-1), via: pts.slice(1, -1) });
/** A pad of a part (C5.2). */
const padAt = (b: BoardView, ref: string, n: string) => b.parts.find((p) => p.refdes === ref)!.pads.find((q) => q.number === n)!;

describe('edit_copper straighten', () => {
  it('takes the issue\'s jogs out and draws a staircase as one straight and one diagonal piece, in one op; ends and connections stay', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    const c5 = padAt(k.board(), 'C5', '2');
    const [px, py] = [c5.x, c5.y];
    const r3 = (v: number) => Math.round(v * 1000) / 1000;
    ok(k, [
      { op: 'draw_via', net: 'GND', at: [px + 0.01, py + 0.85] },
      track('GND', [[px, py], [px + 0.01, py + 0.01], [px + 0.01, py + 0.85]]),
      // (the OVD_REF zigzag of the issue, between two ends on one vertical line)
      track('SS', [[1.15, 16.186], [1.136, 16.2], [1.1, 16.2], [1.15, 16.051], [1.15, 14.91]]),
      track('SS', [[1, 18], [1.5, 18.5], [2.5, 18.5], [3, 19]]),
    ]);
    const before = k.board();
    expect(jogs(before).length).toBe(2);
    const r = ok(k, [{ op: 'edit_copper', ids: ['t2', 't3', 't4'], straighten: true }]);
    expect(r.results[0]!.effect).toMatch(/straightened 3 of 3 track\(s\) \(t2, t3, t4\), 5 piece\(s\) fewer/);
    const b = k.board();
    // the drop: its pad end slid 0.01 mm within the pad onto the via's axis; the via stays
    expect(ptsOf(b, 't2')).toEqual([r3(px + 0.01), py, r3(px + 0.01), r3(py + 0.85)]);
    expect(ptsOf(b, 't3')).toEqual([1.15, 16.186, 1.15, 14.91]);
    expect(ptsOf(b, 't4').length).toBe(6);
    expect(ptsOf(b, 't4').slice(0, 2)).toEqual([1, 18]);
    expect(ptsOf(b, 't4').slice(-2)).toEqual([3, 19]);
    expect(jogs(b)).toEqual([]);
    expect(open(b)).toEqual(open(before));
    expect(hard(b)).toEqual(hard(before));
  });

  it('leaves a staircase whose straighter forms are not clear, naming it and what is in the way', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [
      track('SS', [[1, 18], [1.5, 18.5], [2.5, 18.5], [3, 19]]),
      // (other nets' copper just where the straight-first and the diagonal-first forms would run)
      track('GND', [[1.9, 17.7], [2.1, 17.7]]),
      track('GND', [[2, 19.3], [2.4, 19.3]]),
    ]);
    const before = k.board();
    expect(hard(before)).toEqual([]);
    const r = ok(k, [{ op: 'edit_copper', ids: ['t1'], straighten: true }]);
    expect(r.results[0]!.effect).toMatch(/straightened 0 of 1 track\(s\); t1 stays: too near track t\d/);
    expect(ptsOf(k.board(), 't1')).toEqual(ptsOf(before, 't1'));
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    ok(k, [{ op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }]);
    ok(k, [track('LED_A', [[6, 3], [6.5, 3.5], [7.5, 3.5], [8, 4]], 'LED board')]);
    const id = view(k, 'LED board').drawn!.tracks[0]!.id;
    const r = ok(k, [{ op: 'edit_copper', board: 'LED board', ids: [id], straighten: true }]);
    expect(r.results[0]!.effect).toMatch(/straightened 1 of 1/);
    expect(ptsOf(view(k, 'LED board'), id).length).toBe(6);
    expect(view(k).drawn?.tracks ?? []).toEqual([]);
  });
});
