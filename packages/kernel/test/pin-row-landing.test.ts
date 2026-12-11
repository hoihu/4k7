import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BoardView, PartCard, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { segmentsOf } from '../src/geom.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A wide power track into a row of same-net pads of one part (a P-MOSFET's source pins 1-3, SOIC-8)
 * lands on the row at its width, no neck; a single small pad still necks (issue #377,
 * docs/design/layout.md §5.7).
 */
const cards = JSON.parse(readFileSync(new URL('./usbc-vbus.json', import.meta.url), 'utf8')) as Record<string, PartCard>;

function kernel(k = new Kernel()) {
  const d = k.committedDesign();
  d.parts['alpha:AO4407A'] = cards['alpha:AO4407A']!;
  k.load(d);
  return k;
}
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};
/** Q1 at (18, 10), its pins 1-3 on VBUS at x 15.3; C1 (0603) to its left; `lay`: then route. */
function design(k: Kernel, lay: Transaction['ops'], board?: string) {
  const on = board ? { board } : {};
  const sheet = board ? { sheet: 'LED' } : {};
  // (on the second board Q9, C9 and R9: the first has a C1 and an R1)
  const ref = (ops: Transaction['ops']): Transaction['ops'] => (board ? JSON.parse(JSON.stringify(ops).replace(/\b([QCR])1\b/g, (_, c: string) => `${c}9`)) : ops);
  ok(k, ref([
    { op: 'set_board', ...on, width_mm: 30, height_mm: 20, layers: 2 },
    { op: 'add_part', part: 'alpha:AO4407A', refdes: 'Q1', ...sheet },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V', package: '0603' }, ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' }, ...sheet },
    { op: 'connect', pins: ['Q1.1', 'Q1.2', 'Q1.3', 'C1.1'], net: 'VBUS' },
    { op: 'connect', pins: ['Q1.4', 'R1.1'], net: 'GATE' },
    { op: 'connect', pins: ['Q1.5', 'Q1.6', 'Q1.7', 'Q1.8', 'R1.2'], net: 'VOUT' },
    { op: 'set_net', net: 'VBUS', max_current: 3 },
    { op: 'place', ref: 'Q1', x_mm: 18, y_mm: 10, rot: 0 },
    { op: 'place', ref: 'C1', x_mm: 6, y_mm: 8.1, rot: 0 },
    { op: 'place', ref: 'R1', x_mm: 18, y_mm: 16, rot: 0 },
    ...lay,
    { op: 'route', ...on },
  ]));
  return k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
}
const fromEdge = (p: { x: number; y: number; w: number; h: number }, x: number, y: number) => Math.hypot(Math.max(Math.abs(x - p.x) - p.w / 2, 0), Math.max(Math.abs(y - p.y) - p.h / 2, 0));
const pads = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!.pads;
/** The VBUS tracks with a point on or within 1.5 mm of one of `of`'s pads. */
const near = (b: BoardView, tracks: BoardView['tracks'], of: BoardView['parts'][number]['pads']) =>
  tracks.filter((t) => b.netNames[t.netId] === 'VBUS' && segmentsOf(t.pts).some(([ax, ay, bx, by]) => of.some((p) => Math.min(fromEdge(p, ax, ay), fromEdge(p, bx, by)) <= 1.5)));

function check(b: BoardView, tracks: BoardView['tracks'], n = '1') {
  const row = pads(b, `Q${n}`).filter((p) => ['1', '2', '3'].includes(p.number));
  // onto the row: the full 2 mm, no neck (narrower only on a pad (within a grid step), e.g. into pin 3 beside the gate)
  const onRow = near(b, tracks, row);
  expect(onRow.some((t) => t.width === 2)).toBe(true);
  const offPads = (t: BoardView['tracks'][number]) => segmentsOf(t.pts).some(([ax, ay, bx, by]) => [[ax, ay], [bx, by]].some(([x, y]) => row.every((p) => fromEdge(p, x!, y!) > 0.15)));
  expect(onRow.filter((t) => t.width < 2 && offPads(t)).map((t) => [t.width, t.pts])).toEqual([]);
  // the single 0603 pad of C1 still necks, as wide as the pad takes
  const c1 = pads(b, `C${n}`).find((p) => p.number === '1')!;
  const intoC1 = near(b, tracks, [c1]);
  expect(Math.min(...intoC1.map((t) => t.width))).toBeLessThan(2);
  expect(Math.min(...intoC1.map((t) => t.width))).toBeLessThanOrEqual(Math.min(c1.w, c1.h) + 1e-6);
  // no neck or too-thin track at Q1, and nothing too near the gate pin 4 or the drain pins
  const bad = b.diagnostics.filter((x) => (['DRC.TRACK_CURRENT', 'DRC.NECK'].includes(x.code) && x.message.includes(`Q${n}`)) || ['DRC.CLEARANCE', 'DRC.SHORT'].includes(x.code));
  expect(bad.map((x) => x.message)).toEqual([]);
}

describe('a wide track into a row of same-net pads (issue #377)', () => {
  const laid: Transaction['ops'] = [{ op: 'draw_track', from: 'C1.1', to: 'Q1.1', layer: 'F.Cu', width_mm: 2 }];
  const drawn: Transaction['ops'] = [
    { op: 'set_net', net: 'VBUS', track_mm: 2 },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
  ];

  it('draw_track at 2 mm into Q1.1 (router copper) lands on pins 1-3 at 2 mm; C1 still necks', () => {
    const b = design(kernel(), laid);
    expect(b.laid![0]!.laid).toBe(true);
    check(b, b.tracks.filter((t) => t.laid === 't1'));
  });

  it('the route helper on drawn copper: no neck into the row', () => {
    const b = design(kernel(), drawn);
    check(b, b.drawn!.tracks);
  });

  it('the same on the second board of a design', () => {
    const k = kernel(twoBoards());
    const b = design(k, laid, 'LED board');
    expect(b.laid![0]!.laid).toBe(true);
    check(b, b.tracks.filter((t) => t.laid === 't1'), '9');
    const d = design(kernel(twoBoards()), drawn.map((o) => ({ ...o, board: 'LED board' }) as Transaction['ops'][number]), 'LED board');
    check(d, d.drawn!.tracks, '9');
  });
});
