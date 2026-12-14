/**
 * Wire corners land on the 100-mil grid (issue #461, point 2; docs/design/schematic-drawing.md §2a):
 * a via given off the grid is put on the nearest grid point and the result says where, while a corner
 * in line with a pin off the grid keeps to that pin, so the wire still meets it without a step.
 */
import { describe, expect, it } from 'vitest';
import type { PartCard, SheetView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

const ic: PartCard = {
  id: 'acme:IC',
  mpn: 'acme:IC',
  description: 'ic',
  category: 'ic',
  refPrefix: 'U',
  pins: [
    { number: '1', name: 'IN', type: 'in' },
    { number: '2', name: 'OUT', type: 'out' },
  ],
  params: {},
  provenance: { source: 'datasheet' },
};

function kernel() {
  const k = new Kernel();
  const d = k.committedDesign();
  d.parts[ic.id] = ic;
  k.load(d);
  const r = k.transact({
    summary: 'circuit',
    ops: [
      { op: 'add_part', part: 'acme:IC', refdes: 'U1' },
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J2' },
      { op: 'connect', pins: ['U1.OUT', 'J2.1'], net: 'OUT' },
      { op: 'connect', pins: ['U1.IN', 'J2.2'], net: 'IN' },
      { op: 'place_symbol', ref: 'J2', page: 1, x: 9000, y: 2500, mirror: true },
    ],
  });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return k;
}

const sheetOf = (k: Kernel, i = 0): SheetView => k.state().view.sheets[i]!;
const pinOf = (s: SheetView, ref: string, pin: string) => s.symbols.find((x) => x.refdes === ref)!.pins.find((p) => p.name === pin || p.number === pin)!;
const corners = (pts: number[]) => Array.from({ length: pts.length / 2 }, (_, i) => [pts[2 * i]!, pts[2 * i + 1]!] as const);

describe('wire corners on the grid', () => {
  it('puts a corner given off the grid on the nearest grid point and says where', () => {
    const k = kernel();
    const page = sheetOf(k).pages[0]!.rect;
    const out = pinOf(sheetOf(k), 'U1', 'OUT');
    const vx = 8000;
    const r = k.transact({ summary: 'wire', ops: [{ op: 'wire', from: 'U1.OUT', to: 'J2.1', via: [{ x: vx + 37, y: 1530 }] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(r.results[0]!.effect).toContain(`(${vx + 37}, 1530) put on the grid at (${vx}, 1500)`);
    const w = sheetOf(k).wires.find((x) => x.pts[0] === out.x && x.pts[1] === out.y)!;
    expect(corners(w.pts).some(([x, y]) => x - page.x === vx && y - page.y === 1500)).toBe(true);
    for (const [x, y] of corners(w.pts).slice(1, -1)) expect([x % 100, y % 100]).toEqual([0, 0]);
  });

  it('says nothing of the grid for corners on it already', () => {
    const k = kernel();
    const r = k.transact({ summary: 'wire', ops: [{ op: 'wire', from: 'U1.OUT', to: 'J2.1', via: [{ x: 8000, y: 1500 }] }] });
    expect(r.results[0]!.effect).not.toMatch(/grid/);
  });

  it('keeps a corner in line with a pin off the grid, so the wire meets the pin without a step', () => {
    const k = kernel();
    // J2 left 40 mils off the grid (as an older drawing may have it)
    const d = k.draftDesign();
    const sd = Object.values(d.drawing!)[0]!;
    const j2 = sd.symbols.find((s) => d.components[s.comp]!.refdes === 'J2')!;
    j2.y += 40;
    j2.bbox = { ...j2.bbox, y: j2.bbox.y + 40 };
    k.load(d);
    const s = sheetOf(k);
    const page = s.pages[0]!.rect;
    const [out, j] = [pinOf(s, 'U1', 'OUT'), pinOf(s, 'J2', '1')];
    expect(j.y % 100).not.toBe(0);
    const vx = 8000;
    const r = k.transact({ summary: 'wire', ops: [{ op: 'wire', from: 'U1.OUT', to: 'J2.1', via: [{ x: vx + 20, y: j.y - page.y }] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const w = sheetOf(k).wires.find((x) => x.pts[0] === out.x && x.pts[1] === out.y)!;
    const pts = corners(w.pts);
    expect(pts.at(-1)).toEqual([j.x, j.y]); // still on the pin
    expect(pts.at(-2)).toEqual([page.x + vx, j.y]); // straight into it: the corner kept the pin's y
    expect(r.results[0]!.effect).toContain(`put on the grid at (${vx}, ${j.y - page.y})`);
  });

  it('does the same on the second board\'s sheet', () => {
    const k = twoBoards();
    const ok = k.transact({ summary: 'move', ops: [{ op: 'place_symbol', ref: 'J3', page: 2, x: 2000, y: 2000 }, { op: 'place_symbol', ref: 'R4', page: 2, x: 4000, y: 3000, orient: 'lying' }] });
    expect(ok.status, JSON.stringify(ok.rejection)).toBe('ok');
    const i = k.state().view.sheets.findIndex((s) => s.symbols.some((x) => x.refdes === 'R4'));
    const s = sheetOf(k, i);
    const page = s.pages.find((p) => p.number === 2)!.rect;
    const [a, b] = [pinOf(s, 'J3', '1'), pinOf(s, 'R4', '1')];
    const vx = Math.round((a.x + b.x) / 200) * 100 - page.x;
    const r = k.transact({ summary: 'wire', ops: [{ op: 'wire', from: 'J3.1', to: 'R4.1', via: [{ x: vx + 33, y: a.y - page.y - 260 }] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(r.results[0]!.effect).toMatch(/put on the grid at/);
    const w = sheetOf(k, i).wires.find((x) => x.pts.slice(0, 2).join() === `${a.x},${a.y}` || x.pts.slice(-2).join() === `${a.x},${a.y}`)!;
    for (const [x, y] of corners(w.pts)) expect([x % 100, y % 100]).toEqual([0, 0]);
  });
});
