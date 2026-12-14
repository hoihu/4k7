import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A net with stated loads gets its own width only on the way from its source to the loads; a branch
 * to a pin that draws little runs at the class width (hoihu/4k7#380). See docs/design/layout.md §14.
 */
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};

/** PWR (track_mm 1.2, 2 A) enters at J9.1, R9.1 draws the 2 A; R8.1 (an 0603, no load stated) hangs off J9 on its own branch. */
function board(k: Kernel, opts: { board?: string; loads: boolean; drawn?: boolean; dnp?: boolean }) {
  const on = opts.board ? { board: opts.board } : {};
  const sheet = opts.board ? { sheet: 'LED' } : {};
  ok(k, [
    { op: 'set_board', ...on, width_mm: 44, height_mm: 30 },
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J9', ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1', package: '2512' }, ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R8', params: { resistance: '10k', package: '0603' }, ...sheet },
    { op: 'connect', pins: ['J9.1', 'R9.1', 'R8.1'], net: 'PWR' },
    { op: 'connect', pins: ['J9.2', 'R9.2', 'R8.2'], net: 'PGND' },
    { op: 'set_net', net: 'PWR', external: true, voltage: 12, max_current: 2, track_mm: 1.2, ...(opts.loads ? { loads: [{ pin: 'R9.1', amps: 2 }] } : {}) },
    { op: 'place', ...on, ref: 'J9', x_mm: 8, y_mm: 15, rot: 0 },
    { op: 'place', ...on, ref: 'R9', x_mm: 36, y_mm: 15, rot: 0 },
    { op: 'place', ...on, ref: 'R8', x_mm: 8, y_mm: 3, rot: 0 },
    ...(opts.drawn ? [{ op: 'set_copper_mode', ...on, mode: 'drawn', keep: false } as const] : []),
    { op: 'route', ...on },
  ] as Transaction['ops']);
  // (after routing: drawn copper stays as it was laid with J9 fitted)
  if (opts.dnp) ok(k, [{ op: 'set_dnp', refs: ['J9'], dnp: true }]);
}

const pwr = (b: BoardView) => Object.entries(b.netNames).find(([, n]) => n === 'PWR')![0];
const length = (pts: number[]) => {
  let len = 0;
  for (let i = 2; i < pts.length; i += 2) len += Math.hypot(pts[i]! - pts[i - 2]!, pts[i + 1]! - pts[i - 1]!);
  return len;
};
/** The length of PWR's tracks, by width: wide (1.2 mm) and narrower. */
function lengths(b: BoardView) {
  let wide = 0;
  let narrow = 0;
  for (const t of b.tracks.filter((x) => x.netId === pwr(b))) {
    const len = length(t.pts);
    if (t.width >= 1.2 - 1e-6) wide += len;
    else narrow += len;
  }
  return { wide, narrow };
}

function cases(make: (loads: boolean, drawn?: boolean, dnp?: boolean) => BoardView) {
  for (const drawn of [false, true]) {
    describe(drawn ? 'drawn copper (the route helper)' : 'router copper', () => {
      it('loads stated: the branch to R8 at the class width, the way to the load at 1.2 mm; the current check stays clean', () => {
        const b = make(true, drawn);
        const { wide, narrow } = lengths(b);
        // J9 → R9 is ~28 mm, J9 → R8 ~12 mm
        expect(wide).toBeGreaterThan(20);
        expect(narrow).toBeGreaterThan(8);
        // (a narrower piece longer than a neck into a pad is the branch, at the power width)
        const branch = b.tracks.filter((t) => t.netId === pwr(b) && t.width < 1.2 && length(t.pts) > 3);
        expect(branch.length).toBeGreaterThan(0);
        expect(branch.every((t) => t.width === b.rules.powerTrack)).toBe(true);
        expect(b.diagnostics.filter((x) => x.code === 'DRC.TRACK_CURRENT' || x.code === 'DRC.NECK')).toEqual([]);
        expect(b.current!.nets.find((n) => n.netId === pwr(b))).toMatchObject({ basis: 'split' });
      });

      it('the source connector marked DNP afterwards (hand-soldered): still its source, no DRC.NECK on the branch (hoihu/4k7#494)', () => {
        const b = make(true, drawn, true);
        expect(b.parts.find((p) => p.refdes === 'J9')?.dnp).toBe(true);
        const branch = b.tracks.filter((t) => t.netId === pwr(b) && t.width < 1.2 && length(t.pts) > 3);
        expect(branch.length).toBeGreaterThan(0);
        expect(b.diagnostics.filter((x) => /^DRC\.(TRACK_CURRENT|NECK|CURRENT_UNVERIFIED|VIA_CURRENT)$/.test(x.code) && /\bPWR\b/.test(x.message))).toEqual([]);
        expect(b.current!.nets.find((n) => n.netId === pwr(b))).toMatchObject({ basis: 'split' });
      });

      it('no loads stated: the net runs at 1.2 mm all along, as before (necked only at the pads)', () => {
        const { wide, narrow } = lengths(make(false, drawn));
        expect(wide).toBeGreaterThan(32);
        expect(narrow).toBeLessThan(4);
      });
    });
  }
}

describe('a net with stated loads is wide only on the way to them', () => {
  cases((loads, drawn, dnp) => {
    const k = new Kernel();
    board(k, { loads, drawn, dnp });
    return k.board({}, resolveBoard(k.draftDesign(), 'Main').id);
  });

  describe('on the second board of twoBoards()', () => {
    cases((loads, drawn, dnp) => {
      const k = twoBoards();
      board(k, { board: 'LED board', loads, drawn, dnp });
      return k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    });
  });
});
