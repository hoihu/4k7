import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A connector's pads on one net are fed in parallel by the mating plug (hoihu/4k7#382): the current
 * enters split over them, so a crossbar between them carries what the copper beyond makes it carry,
 * not all of one pad's share. See docs/design/layout.md §14.
 */
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};

/** PWR enters at J1.1 and J1.4 (a 1x4 header, GND between them), R1.1 draws 3 A. */
function connectorBoard(k: Kernel, board?: string) {
  const on = board ? { board } : {};
  ok(k, [
    ...(board ? [] : [{ op: 'set_board', width_mm: 40, height_mm: 30 } as const]),
    { op: 'add_part', part: 'generic:CONN_1x4', refdes: 'J9', ...(board ? { sheet: 'LED' } : {}) },
    { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1', package: '2512' }, ...(board ? { sheet: 'LED' } : {}) },
    { op: 'connect', pins: ['J9.1', 'J9.4', 'R9.1'], net: 'PWR' },
    { op: 'connect', pins: ['J9.2', 'J9.3', 'R9.2'], net: 'PGND' },
    { op: 'set_net', net: 'PWR', external: true, voltage: 12, max_current: 3, loads: [{ pin: 'R9.1', amps: 3 }] },
    { op: 'place', ...on, ref: 'J9', x_mm: 8, y_mm: 15, rot: 0 },
    { op: 'place', ...on, ref: 'R9', x_mm: 28, y_mm: 15, rot: 0 },
    { op: 'set_copper_mode', ...on, mode: 'drawn', keep: false },
  ] as Transaction['ops']);
}

/** The crossbar J9.1 → J9.4 round the far side, the feeds to a junction and on to R9.1 (`both`: from either pad, else from J9.1 only). */
function draw(k: Kernel, boardId: string, both: boolean, board?: string) {
  const b = k.board({}, boardId);
  const pad = (ref: string, n: string) => b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
  const [p1, p4, r1] = [pad('J9', '1'), pad('J9', '4'), pad('R9', '1')];
  const mid = (p1.y + p4.y) / 2;
  const jx = p1.x + 6;
  const on = board ? { board } : {};
  ok(k, [
    { op: 'draw_track', ...on, from: 'J9.1', to: 'J9.4', width_mm: 1, via: [[p1.x - 3, p1.y], [p4.x - 3, p4.y]] },
    { op: 'draw_track', ...on, from: 'J9.1', to: [jx, mid], width_mm: 1.5, via: [[jx, p1.y]] },
    ...(both ? [{ op: 'draw_track', ...on, from: 'J9.4', to: [jx, mid], width_mm: 1.5, via: [[jx, p4.y]] } as const] : []),
    { op: 'draw_track', ...on, from: [jx, mid], to: 'R9.1', width_mm: 1.5, via: [[r1.x, mid]] },
  ] as Transaction['ops']);
  return k.board({}, boardId);
}

const pwr = (b: BoardView) => Object.entries(b.netNames).find(([, n]) => n === 'PWR')![0];
/** The split current of the drawn track that runs from `from` to `to` (pad refs). */
const amps = (b: BoardView, from: string, to?: string) => {
  const t = b.current!.tracks.find((x) => x.netId === pwr(b) && x.from === from && (to === undefined ? x.to === undefined : x.to === to));
  expect(t?.basis).toBe('split');
  return t!.amps;
};

function cases(make: () => { k: Kernel; boardId: string; board?: string }) {
  it('symmetric feeds: each pad gives half, the crossbar carries about nothing', () => {
    const { k, boardId, board } = make();
    const b = draw(k, boardId, true, board);
    expect(b.current!.nets.find((n) => n.netId === pwr(b))).toMatchObject({ basis: 'split', loads: 3 });
    expect(amps(b, 'J9.1', 'J9.4')).toBeLessThan(0.05);
    expect(amps(b, 'J9.1')).toBeCloseTo(1.5, 1);
    expect(amps(b, 'J9.4')).toBeCloseTo(1.5, 1);
    // the drop is the board's copper's (1.5 A over ~10 mm, 3 A over ~11 mm of 1.5 mm track: ~15.6 mV), not the plug's contacts' too (another 60 mV)
    expect(b.current!.nets.find((n) => n.netId === pwr(b))!.dropMv!).toBeCloseTo(15.6, 0);
  });

  it('one pad with the onward track: the other pad\'s share comes over the crossbar', () => {
    const { k, boardId, board } = make();
    const b = draw(k, boardId, false, board);
    // the crossbar's ~7 mΩ against two 40 mΩ contacts: a little under half, not none (the pads as one point gave 0 A)
    const bar = amps(b, 'J9.1', 'J9.4');
    expect(bar).toBeGreaterThan(1.2);
    expect(bar).toBeLessThan(1.5);
    expect(amps(b, 'J9.1')).toBeCloseTo(3, 6);
  });
}

describe('a connector\'s same-net pads are parallel sources', () => {
  cases(() => {
    const k = new Kernel();
    connectorBoard(k);
    return { k, boardId: resolveBoard(k.draftDesign(), 'Main').id };
  });

  describe('on the second board of twoBoards()', () => {
    cases(() => {
      const k = twoBoards();
      ok(k, [{ op: 'set_board', board: 'LED board', width_mm: 40, height_mm: 30 }]);
      connectorBoard(k, 'LED board');
      return { k, boardId: resolveBoard(k.draftDesign(), 'LED board').id, board: 'LED board' };
    });
  });
});
