import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { branchPads } from '../src/current.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A 3 A supply (VBUS) from a connector to an LDO passes the VBUS end of an ADC divider (R25, an
 * 0603) lying between them. The trunk runs J2 → U5 and R25 taps it with a stub; it does not run
 * into R25.1 and on from it (hoihu/4k7#458). See docs/design/layout.md §14.
 */
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};

function board(k: Kernel, opts: { board?: string; drawn: boolean; amps?: number }) {
  const on = opts.board ? { board: opts.board } : {};
  const sheet = opts.board ? { sheet: 'LED' } : {};
  ok(k, [
    { op: 'set_board', ...on, width_mm: 44, height_mm: 30 },
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J5', ...sheet },
    { op: 'add_part', part: 'microchip:MCP1700T-3302E/TT', refdes: 'U5', ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R25', params: { resistance: '100k', package: '0603' }, ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R26', params: { resistance: '47k', package: '0603' }, ...sheet },
    { op: 'connect', pins: ['J5.1', 'U5.3', 'R25.1'], net: 'VBUS' },
    { op: 'connect', pins: ['R25.2', 'R26.1'], net: 'VSENSE' },
    { op: 'connect', pins: ['J5.2', 'U5.1', 'R26.2'], net: 'GND' },
    { op: 'set_net', net: 'VBUS', voltage: 5, ...(opts.amps ? { max_current: opts.amps } : {}) },
    { op: 'place', ...on, ref: 'J5', x_mm: 6, y_mm: 15.1, rot: 0 },
    { op: 'place', ...on, ref: 'R25', x_mm: 20, y_mm: 13.8, rot: 0 },
    { op: 'place', ...on, ref: 'R26', x_mm: 24, y_mm: 24, rot: 0 },
    { op: 'place', ...on, ref: 'U5', x_mm: 36, y_mm: 14.85, rot: 0 },
    ...(opts.drawn ? [{ op: 'set_copper_mode', ...on, mode: 'drawn', keep: false } as const] : []),
    { op: 'route', ...on },
  ] as Transaction['ops']);
}

const vbus = (b: BoardView) => Object.entries(b.netNames).find(([, n]) => n === 'VBUS')![0];
/** The VBUS tracks on R25.1: one ending on it counts 1, one running through it (neither end on it) 2. */
function onR25(b: BoardView): number {
  const pad = b.parts.find((p) => p.refdes === 'R25')!.pads.find((p) => p.number === '1')!;
  const inPad = (x: number, y: number) => Math.abs(x - pad.x) <= pad.w / 2 + 1e-3 && Math.abs(y - pad.y) <= pad.h / 2 + 1e-3;
  let n = 0;
  for (const t of b.tracks.filter((x) => x.netId === vbus(b))) {
    const pts = t.pts;
    const at = (i: number) => inPad(pts[i]!, pts[i + 1]!);
    if (at(0) || at(pts.length - 2)) n++;
    else if (pts.some((_, i) => i % 2 === 0 && at(i))) n += 2;
  }
  return n;
}

function cases(make: (drawn: boolean, amps?: number) => BoardView) {
  for (const drawn of [false, true]) {
    describe(drawn ? 'drawn copper (the route helper)' : 'router copper', () => {
      it('max_current 3 A: R25.1 is a branch off the trunk, one track end on it, VBUS fully connected', () => {
        const b = make(drawn, 3);
        expect(b.unrouted.filter((u) => u.netId === vbus(b))).toEqual([]);
        expect(onR25(b)).toBe(1);
      });
    });
  }
}

describe('a small part on a high-current net is a branch off the trunk, not a stop on it', () => {
  cases((drawn, amps) => {
    const k = new Kernel();
    board(k, { drawn, amps });
    return k.board({}, resolveBoard(k.draftDesign(), 'Main').id);
  });

  it('only the small pads of a net of 1 A or more are branches; without max_current none (routed as before)', () => {
    for (const amps of [3, undefined]) {
      const k = new Kernel();
      board(k, { drawn: true, amps });
      const d = k.draftDesign();
      const b = k.board({}, resolveBoard(d, 'Main').id);
      const r25 = Object.values(d.components).find((c) => c.refdes === 'R25')!.id;
      expect(branchPads(d, b)).toEqual(amps ? { [vbus(b)]: [`${r25}:1`] } : {});
    }
  });

  describe('on the second board of twoBoards()', () => {
    cases((drawn, amps) => {
      const k = twoBoards();
      board(k, { board: 'LED board', drawn, amps });
      return k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    });
  });
});
