import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// edit_copper on many tracks at once: via [] (straight, end to end) and bend; align_to_pad lines
// drop vias up with their pad's axis where clear (issue #413).

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection ?? r));
  return r;
};
const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());
const trackOf = (b: BoardView, id: string) => b.drawn!.tracks.find((t) => t.id === id)!;
const viaOf = (b: BoardView, id: string) => b.drawn!.vias.find((v) => v.id === id)!;
const open = (b: BoardView) => b.unrouted.map((u) => u.netId).sort();
const hard = (b: BoardView) => b.diagnostics.filter((x) => ['DRC.SHORT', 'DRC.CLEARANCE', 'DRC.EDGE_CLEARANCE'].includes(x.code)).map((x) => x.message);

describe('edit_copper via [] on many tracks', () => {
  it('straightens every track named in one op, the ends (and so the connections) staying', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [
      { op: 'draw_via', net: 'GND', at: [12.072, 20.6] },
      { op: 'draw_track', from: 'C5.2', to: 'v1', via: [[12.5, 19.8]] },
      { op: 'draw_track', net: 'SS', from: [1.5, 18], to: [4.5, 18], via: [[2.5, 18.4]] },
      { op: 'draw_track', net: 'SS', from: [1.5, 19], to: [4.5, 19], via: [[2.5, 19.4], [3.5, 19.4]] },
    ]);
    const before = k.board();
    const r = ok(k, [{ op: 'edit_copper', ids: ['t2', 't3', 't4'], via: [] }]);
    expect(r.results[0]!.effect).toMatch(/t2, t3, t4 straight from end to end/);
    const b = k.board();
    expect(trackOf(b, 't2').pts).toEqual([12.072, 18.9, 12.072, 20.6]);
    expect(trackOf(b, 't3').pts).toEqual([1.5, 18, 4.5, 18]);
    expect(trackOf(b, 't4').pts).toEqual([1.5, 19, 4.5, 19]);
    expect(open(b)).toEqual(open(before));
  });

  it('bend (with via []) takes many tracks too; new corners stay one track at a time', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [
      { op: 'draw_track', net: 'SS', from: [1.5, 17.5], to: [5.5, 19] },
      { op: 'draw_track', net: 'SS', from: [1.5, 20], to: [5.5, 21] },
    ]);
    const r = ok(k, [{ op: 'edit_copper', ids: ['t1', 't2'], via: [], bend: 'straight_first' }]);
    expect(r.results[0]!.effect).toMatch(/2 piece/);
    const refused = k.transact({ summary: 'x', ops: [{ op: 'edit_copper', ids: ['t1', 't2'], via: [[3, 19]] }] });
    expect(refused.rejection?.code).toBe('INVALID_OP');
    expect(refused.rejection?.message).toMatch(/one track at a time/);
  });
});

describe('edit_copper align_to_pad', () => {
  it('moves a drop via 0.03 mm off its pad\'s axis onto it, the drop going straight; a blocked one stays and is named', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [
      { op: 'draw_via', net: 'GND', at: [12.102, 20.4] },
      { op: 'draw_track', from: 'C5.2', to: 'v1' },
      // a GND drop off C2.2's axis, with an SS track just clear of where it stands now on its left
      { op: 'draw_via', net: 'GND', at: [20.13, 17.4] },
      { op: 'draw_track', from: 'C2.2', to: 'v3' },
      { op: 'draw_track', net: 'SS', from: [19.495, 17], to: [19.495, 18.5] },
    ]);
    const before = k.board();
    const r = ok(k, [{ op: 'edit_copper', ids: ['v1', 'v3'], align_to_pad: true }]);
    expect(r.results[0]!.effect).toMatch(/v1 onto C5\.2's axis/);
    expect(r.results[0]!.effect).toMatch(/v3 stays.*C2\.2.*SS/);
    const b = k.board();
    expect([viaOf(b, 'v1').x, viaOf(b, 'v1').y]).toEqual([12.072, 20.4]);
    expect(trackOf(b, 't2').pts).toEqual([12.072, 18.9, 12.072, 20.4]);
    expect([viaOf(b, 'v3').x, viaOf(b, 'v3').y]).toEqual([20.13, 17.4]);
    expect(open(b)).toEqual(open(before));
    expect(hard(b)).toEqual(hard(before));
  });

  it('holds per board on twoBoards: a drop on the LED board, the main board untouched', () => {
    const k = twoBoards();
    const on = { board: 'LED board' };
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'Main' }, { op: 'draw_via', net: 'GND', at: [12.102, 20.4], board: 'Main' }]);
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }]);
    ok(k, [{ op: 'draw_via', net: 'GND', at: [2.6, 9.83], ...on }, { op: 'draw_track', from: 'D2.1', to: 'v1', ...on }]);
    const main = view(k, 'Main').drawn!.vias.map((v) => [v.x, v.y]);
    ok(k, [{ op: 'edit_copper', ids: ['v1'], align_to_pad: true, ...on }]);
    const b = view(k, 'LED board');
    expect([viaOf(b, 'v1').x, viaOf(b, 'v1').y]).toEqual([2.6, 9.8]);
    expect(trackOf(b, 't2').pts).toEqual([4.2, 9.8, 2.6, 9.8]);
    expect(view(k, 'Main').drawn!.vias.map((v) => [v.x, v.y])).toEqual(main);
  });
});
