import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BoardView, PartCard, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A track wider than the pad it ends on (a 1.2 mm gate track into an SOIC-8 pad 0.7 mm across) ends
 * square at the pad's end, coming in along the pad's long side, and necks into the pad at the pad's
 * width; DRC.PAD_OVERHANG names copper that sticks out over a pad's sides (issue #408,
 * docs/design/layout.md, drawn copper).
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
  return r;
};
/** Q1 (SOIC-8, pin 4 at 15.3, 11.91, pad 1.3 × 0.7) and R1 at (8, 16) turned so pin 1 faces Q1; then `draw`. */
function design(k: Kernel, draw: Record<string, unknown>, board?: string) {
  const on = board ? { board } : {};
  const sheet = board ? { sheet: 'LED' } : {};
  const ref = (ops: Transaction['ops']): Transaction['ops'] => (board ? JSON.parse(JSON.stringify(ops).replace(/\b([QR])1\b/g, (_, c: string) => `${c}9`)) : ops);
  const r = ok(k, ref([
    { op: 'set_board', ...on, width_mm: 30, height_mm: 20, layers: 2 },
    { op: 'add_part', part: 'alpha:AO4407A', refdes: 'Q1', ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' }, ...sheet },
    { op: 'connect', pins: ['Q1.4', 'R1.1'], net: 'GATE' },
    { op: 'place', ref: 'Q1', x_mm: 18, y_mm: 10, rot: 0, ...on },
    { op: 'place', ref: 'R1', x_mm: 8, y_mm: 16, rot: 180, ...on },
    // (the LED board's own parts out of the way)
    ...(board ? ([['J3', 4, 4], ['R4', 26, 4], ['D2', 26, 17]] as const).map(([r, x, y]) => ({ op: 'place', ref: r, x_mm: x, y_mm: y, rot: 0, board }) as Transaction['ops'][number]) : []),
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
    { op: 'draw_track', from: 'R1.1', to: 'Q1.4', bend: 'straight_first', ...draw, ...on } as Transaction['ops'][number],
  ]));
  const b = k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
  return { b, effect: r.results.at(-1)!.effect };
}
const overhang = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.PAD_OVERHANG');
const pad4 = (b: BoardView, n = '1') => b.parts.find((p) => p.refdes === `Q${n}`)!.pads.find((p) => p.number === '4')!;

function stopsSquare(b: BoardView, effect: string, n = '1') {
  const p = pad4(b, n);
  expect([p.w, p.h]).toEqual([1.3, 0.699]);
  // (R1's 0603 pad, 0.63 mm across, takes a neck too)
  const [wide, neck] = [b.drawn!.tracks.find((t) => t.width === 1.2)!, b.drawn!.tracks.find((t) => t.width < 1.2 && t.pts.at(-2) === p.x)!];
  expect(b.drawn!.tracks.map((t) => t.width).sort()).toEqual([0.628, 0.699, 1.2]);
  // the wide track comes in along the pad's long side (x) and ends square at its outer end
  expect(wide.pts.slice(-4)).toEqual([p.x - p.w / 2 - 0.6, p.y, p.x - p.w / 2, p.y]);
  expect(wide.caps?.[1]).toBe('square');
  // … and necks into the pad at the pad's width, to its centre
  expect(neck.width).toBe(0.699);
  expect(neck.pts).toEqual([p.x - p.w / 2, p.y, p.x, p.y]);
  expect(effect).toMatch(new RegExp(`Q${n}\\.4 \\(0\\.699 mm across.*square at its end and goes on as t3`));
  expect(overhang(b)).toEqual([]);
  // GATE counts as joined: the wide track meets the neck, the neck the pad
  expect(b.diagnostics.filter((x) => x.code === 'DRC.UNROUTED' && x.message.includes('GATE'))).toEqual([]);
  expect(b.diagnostics.filter((x) => (x.severity === 'error' && x.code !== 'DRC.UNROUTED') || x.code.startsWith('DRAW.') || x.code === 'DRC.ACID_TRAP' || x.code === 'DRC.NECK').map((x) => x.message)).toEqual([]);
}

describe('a wide track into a narrow pad (issue #408)', () => {
  it('draw_track ends square at the pad\'s end, comes in straight and necks in at the pad\'s width', () => {
    const { b, effect } = design(kernel(), { width_mm: 1.2 });
    stopsSquare(b, effect);
  });

  it('a pad as wide as the track across the way it comes in: in straight, square at the centre', () => {
    // 0.9 mm into R1.1 (0.63 × 0.95 mm, coming in along x: 0.95 across) and into Q1.4 (0.7 across: necked)
    const { b, effect } = design(kernel(), { width_mm: 0.9 });
    const r1 = b.parts.find((p) => p.refdes === 'R1')!.pads.find((p) => p.number === '1')!;
    const wide = b.drawn!.tracks.find((t) => t.width === 0.9)!;
    // (straight out along x, at least half the width beyond the pad before it turns)
    expect(wide.pts.slice(0, 2)).toEqual([r1.x, r1.y]);
    expect(wide.pts[3]).toBe(r1.y);
    expect(wide.pts[2]!).toBeGreaterThanOrEqual(r1.x + r1.w / 2 + 0.45 - 1e-9);
    expect(wide.caps).toEqual(['square', 'square']);
    expect(wide.from).toBeDefined();
    expect(effect).toMatch(/into R1\.1 it comes in straight and ends square at the centre/);
    expect(overhang(b)).toEqual([]);
  });

  it('the ends follow the part when it moves', () => {
    const k = kernel();
    design(k, { width_mm: 1.2 });
    ok(k, [{ op: 'place', ref: 'Q1', x_mm: 18, y_mm: 9, rot: 0 }]);
    const b = k.board();
    const p = pad4(b);
    expect(b.drawn!.tracks.find((t) => t.width === 1.2)!.pts.slice(-2)).toEqual([p.x - p.w / 2, p.y]);
    expect(overhang(b)).toEqual([]);
  });

  it('DRC.PAD_OVERHANG names a wide track drawn to the pad\'s centre (cap round), the pad and the overhang', () => {
    const k = kernel();
    const { b } = design(k, { width_mm: 1.2, cap: 'round' });
    expect(b.drawn!.tracks.map((t) => t.pts.slice(-2))).toEqual([[15.3, 11.91]]);
    // one finding per end: R1's 0603 pad is narrower than the track too
    expect(overhang(b).map((x) => [x.severity, x.entities])).toEqual([['warning', ['t1']], ['warning', ['t1']]]);
    expect(overhang(b).map((x) => x.message)).toEqual([expect.stringMatching(/^Track t1 .*ends on R1\.1 .*sticks out 0\.29 mm beyond/), expect.stringMatching(/^Track t1 .*ends on Q1\.4 \(0\.699 mm across\).*sticks out 0\.\d+ mm beyond/)]);
    // waivable like the other soft checks
    ok(k, [{ op: 'add_waiver', code: 'DRC.PAD_OVERHANG', entities: ['t1'], reason: 'the user wants this blob here' }]);
    expect(overhang(k.board()).map((x) => !!x.waivedBy)).toEqual([true, true]);
  });

  it('a normal track onto the pad is left as it was, and the check is silent', () => {
    const { b } = design(kernel(), { width_mm: 0.25 });
    expect(b.drawn!.tracks.map((t) => t.pts.slice(-2))).toEqual([[15.3, 11.91]]);
    expect(b.drawn!.tracks[0]!.to).toBeDefined();
    expect(overhang(b)).toEqual([]);
  });

  it('the same on the second board of a design', () => {
    const { b, effect } = design(kernel(twoBoards()), { width_mm: 1.2 }, 'LED board');
    stopsSquare(b, effect, '9');
    const r = design(kernel(twoBoards()), { width_mm: 1.2, cap: 'round' }, 'LED board');
    expect(overhang(r.b).map((x) => x.message)).toEqual([expect.stringMatching(/R9\.1/), expect.stringMatching(/Q9\.4/)]);
  });
});
