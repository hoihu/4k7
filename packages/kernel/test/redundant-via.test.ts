import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// DRAW.REDUNDANT_VIA: a drawn via whose joins a plated hole of its net nearby already makes (a drop
// via next to a through-hole pad it is tied to on F.Cu, both in the In1 GND plane) is named; a via
// that is a pad's only way to the plane, or one with no hole of its net near, is not. Issue #411.
// (buck on 4 layers: J1 is a through-hole header, J1.2 GND at 3.5, 9.34; C1.2 an SMD GND pad at 5.9, 9.8.)

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const redundant = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRAW.REDUNDANT_VIA');
const drawn = () => {
  const k = buck();
  ok(k, [{ op: 'set_board', layers: 4 }, { op: 'set_copper_mode', mode: 'drawn', keep: false }]);
  return k;
};
const viaId = (b: BoardView, x: number, y: number) => b.drawn!.vias.find((v) => Math.abs(v.x - x) < 0.01 && Math.abs(v.y - y) < 0.01)!.id;

describe('DRAW.REDUNDANT_VIA', () => {
  it('names a via tied by a short track to a through-hole pad of its net, with the pad; waivable', () => {
    const k = drawn();
    ok(k, [{ op: 'draw_via', net: 'GND', at: [3.5, 11.4] }, { op: 'draw_track', net: 'GND', from: 'J1.2', to: [3.5, 11.4] }]);
    const b = k.board();
    const id = viaId(b, 3.5, 11.4);
    const found = redundant(b);
    expect(found.map((x) => x.entities)).toEqual([[id]]);
    expect(found[0]!.severity).toBe('warning');
    expect(found[0]!.message).toMatch(new RegExp(`^Via ${id} \\(GND\\) joins nothing that the plated hole of J1\\.2, 2\\.06 mm away, does not already join`));
    ok(k, [{ op: 'add_waiver', code: 'DRAW.REDUNDANT_VIA', entities: [id], reason: 'a test of waiving a soft rule' }]);
    expect(redundant(k.board())[0]!.waivedBy).toBeDefined();
  });

  it('of two drop vias of one pad, names only the one drawn later', () => {
    const k = drawn();
    ok(k, [
      { op: 'draw_via', net: 'GND', at: [5.9, 11.6] },
      { op: 'draw_via', net: 'GND', at: [6.9, 11.6] },
      { op: 'draw_track', net: 'GND', from: 'C1.2', to: [5.9, 11.6] },
      { op: 'draw_track', net: 'GND', from: [5.9, 11.6], to: [6.9, 11.6] },
    ]);
    const b = k.board();
    expect(redundant(b).map((x) => x.entities)).toEqual([[viaId(b, 6.9, 11.6)]]);
    expect(redundant(b)[0]!.message).toMatch(new RegExp(`via ${viaId(b, 5.9, 11.6)}, 1\\.00 mm away`));
  });

  it('is silent for a via that is an SMD pad\'s only way to the inner plane, with a plated hole of its net near', () => {
    const k = drawn();
    // (J1.2 is 2.7 mm away and in the In1 plane too, but no copper on F.Cu ties it to C1.2)
    ok(k, [{ op: 'draw_via', net: 'GND', at: [5.9, 8.2] }, { op: 'draw_track', net: 'GND', from: 'C1.2', to: [5.9, 8.2] }]);
    expect(redundant(k.board())).toEqual([]);
  });

  it('is silent for a via of another net beside the hole', () => {
    const k = drawn();
    // (+12V from C1.1 to a via 2.06 mm below J1.2, GND, where a GND via is named above; J1.1, +12V, is 4.6 mm off)
    ok(k, [{ op: 'draw_via', net: '+12V', at: [3.5, 11.4] }, { op: 'draw_track', net: '+12V', from: 'C1.1', to: [3.5, 11.4], via: [[8.9, 11.4]] }]);
    const b = k.board();
    expect(b.diagnostics.filter((x) => x.severity === 'error' && /\+12V\)/.test(x.message)).map((x) => x.message)).toEqual([]);
    expect(redundant(b)).toEqual([]);
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    const id = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, [{ op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }]);
    const j3 = k.board({}, id).parts.find((p) => p.refdes === 'J3')!.pads.find((p) => p.number === '2')!;
    const at = [j3.x, j3.y + 2] as [number, number];
    ok(k, [{ op: 'draw_via', board: 'LED board', net: 'GND', at }, { op: 'draw_track', board: 'LED board', net: 'GND', from: 'J3.2', to: at }]);
    const b = k.board({}, id);
    expect(redundant(b).map((x) => x.entities)).toEqual([[viaId(b, ...at)]]);
    expect(redundant(k.board()).length).toBe(0);
  });
  // Issue #463: a hop F.Cu → via → B.Cu → via → F.Cu whose two F.Cu pieces run off beyond the
  // 3 mm the check looks round a via: the F.Cu side was then not seen at all and the later via named.
  const hop = () => [
    // +3V3 on the buck: C2.1 (20.1, 12.9) down to via a, B.Cu to via b, F.Cu on to L1.2 (17.8, 3.6)
    { op: 'draw_via', net: '+3V3', at: [20, 9] },
    { op: 'draw_via', net: '+3V3', at: [20, 6.7] },
    { op: 'draw_track', net: '+3V3', from: 'C2.1', to: [20, 9] },
    { op: 'draw_track', net: '+3V3', layer: 'B.Cu', from: [20, 9], to: [20, 6.7] },
    { op: 'draw_track', net: '+3V3', from: [20, 6.7], to: 'L1.2', via: [[20, 3.6]] },
  ];

  it('is silent for both vias of a layer hop between two F.Cu pieces joined only through it', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, hop());
    const b = k.board();
    expect(b.tracks.filter((t) => b.netNames[t.netId] === '+3V3').length).toBeGreaterThanOrEqual(3);
    expect(redundant(b)).toEqual([]);
  });

  it('still names a second via right beside one of a hop, joining the same F.Cu and B.Cu copper', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, hop());
    // (via at 20, 8.2 on the B.Cu piece of the hop, tied on F.Cu to via a)
    ok(k, [{ op: 'draw_via', net: '+3V3', at: [20, 8.2] }, { op: 'draw_track', net: '+3V3', from: [20, 9], to: [20, 8.2] }]);
    const b = k.board();
    expect(redundant(b).map((x) => x.entities)).toEqual([[viaId(b, 20, 8.2)]]);
  });

  it('is silent for a layer hop on the second board of a design of two', () => {
    const k = twoBoards();
    const id = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, [{ op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }]);
    // LED_A: D2.2 (4.2, 11.23) on F.Cu to via b, B.Cu to via a, F.Cu round by x 9 on to R4.2 (6.5, 11.23)
    ok(k, [
      { op: 'draw_via', board: 'LED board', net: 'LED_A', at: [5.3, 13] },
      { op: 'draw_via', board: 'LED board', net: 'LED_A', at: [7.6, 13] },
      { op: 'draw_track', board: 'LED board', net: 'LED_A', from: 'D2.2', to: [5.3, 13] },
      { op: 'draw_track', board: 'LED board', net: 'LED_A', layer: 'B.Cu', from: [5.3, 13], to: [7.6, 13] },
      { op: 'draw_track', board: 'LED board', net: 'LED_A', from: [7.6, 13], to: 'R4.2', via: [[9, 13], [9, 9.6]] },
    ]);
    const b = k.board({}, id);
    expect(b.tracks.filter((t) => b.netNames[t.netId] === 'LED_A').length).toBe(3);
    expect(redundant(b)).toEqual([]);
  });
});
