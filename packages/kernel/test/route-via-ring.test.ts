import { afterAll, describe, expect, it } from 'vitest';
import type { BoardPad, BoardPart, BoardRules, CopperLayer, Via } from '@4k7/schema';
import { draftToCard, registerUserParts, unregisterUserPart } from '@4k7/parts';
import { resolveBoard } from '../src/boards.ts';
import { route } from '../src/router.ts';
import { ringParts } from '../src/routesearch.ts';
import { twoBoards } from './fixtures.ts';

// No signal vias inside a QFN's pad ring or under its body when a way round it exists (issue
// #405, point 2). See docs/design/layout.md §5.

const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const LAYERS: CopperLayer[] = ['F.Cu', 'B.Cu'];
const pad = (number: string, x: number, y: number, w: number, h: number, netId: string): BoardPad => ({ number, x, y, w, h, shape: 'rect', netId, layers: ['F.Cu'] });
const chip = (refdes: string, pads: BoardPad[]): BoardPart => {
  const x0 = Math.min(...pads.map((p) => p.x - p.w / 2));
  const y0 = Math.min(...pads.map((p) => p.y - p.h / 2));
  const x1 = Math.max(...pads.map((p) => p.x + p.w / 2));
  const y1 = Math.max(...pads.map((p) => p.y + p.h / 2));
  return { componentId: refdes, refdes, x: (x0 + x1) / 2, y: (y0 + y1) / 2, rot: 0, pads, courtyard: { x: x0 - 0.25, y: y0 - 0.25, w: x1 - x0 + 0.5, h: y1 - y0 + 0.5 } } as unknown as BoardPart;
};
/**
 * A 7 × 7 mm QFN-44 at (cx, cy): 11 pads a side at 0.5 mm pitch (0.25 × 0.8 mm; no track passes
 * between two), a 3.2 mm exposed pad. net(side, i) names each pin's net (side 0 top, 1 right,
 * 2 bottom, 3 left); the exposed pad is on `ep`.
 */
const qfn = (refdes: string, cx: number, cy: number, net: (side: number, i: number) => string, ep = 'EP'): BoardPart => {
  const pads: BoardPad[] = [];
  for (let s = 0; s < 4; s++) {
    for (let i = 0; i < 11; i++) {
      const t = (i - 5) * 0.5;
      const n = String(pads.length + 1);
      if (s === 0) pads.push(pad(n, cx + t, cy - 3.4, 0.25, 0.8, net(s, i)));
      if (s === 1) pads.push(pad(n, cx + 3.4, cy + t, 0.8, 0.25, net(s, i)));
      if (s === 2) pads.push(pad(n, cx - t, cy + 3.4, 0.25, 0.8, net(s, i)));
      if (s === 3) pads.push(pad(n, cx - 3.4, cy - t, 0.8, 0.25, net(s, i)));
    }
  }
  pads.push(pad('45', cx, cy, 3.2, 3.2, ep));
  return chip(refdes, pads);
};
/** The vias whose centre lies within the part's pads' outline (its pad ring and body). */
const inRing = (vias: Via[], part: BoardPart) => {
  const ps = part.pads;
  const x0 = Math.min(...ps.map((p) => p.x - p.w / 2));
  const y0 = Math.min(...ps.map((p) => p.y - p.h / 2));
  const x1 = Math.max(...ps.map((p) => p.x + p.w / 2));
  const y1 = Math.max(...ps.map((p) => p.y + p.h / 2));
  return vias.filter((v) => v.x > x0 && v.x < x1 && v.y > y0 && v.y < y1);
};
const own = (side: number, i: number) => `U${side}_${i}`;

describe('router: no signal vias inside a QFN pad ring when a way round exists', () => {
  it('a net from a top pin to a pad below the chip leaves outward and goes round, not through a via in the ring', () => {
    const u1 = qfn('U1', 15, 10, (s, i) => (s === 0 && i === 5 ? 'X' : own(s, i)));
    const p2 = chip('P2', [pad('1', 15, 20, 1, 1, 'X')]);
    const r = route({ outline: { w: 30, h: 24 }, layers: LAYERS, rules: RULES, parts: [u1, p2], powerNets: new Set() });
    expect(r.failed).toEqual([]);
    expect(r.connected('X', u1.pads[5]!, p2.pads[0]!)).toBe(true);
    expect(inRing(r.vias, u1)).toEqual([]);
  });

  it('a net that can only leave the ring through a via still routes (the via is dear, not banned)', () => {
    // the exposed pad's net: closed in by the pad ring on the top layer
    const u1 = qfn('U1', 15, 10, own, 'Y');
    const p2 = chip('P2', [pad('1', 15, 20, 1, 1, 'Y')]);
    const r = route({ outline: { w: 30, h: 24 }, layers: LAYERS, rules: RULES, parts: [u1, p2], powerNets: new Set() });
    expect(r.failed).toEqual([]);
    expect(r.connected('Y', u1.pads[44]!, p2.pads[0]!)).toBe(true);
    expect(inRing(r.vias, u1).length).toBeGreaterThan(0);
  });

  it('a signal pin closed in on the top layer still gets its via in the ring', () => {
    // Z on a top pin whose neighbours close it off outward (a pad wall round the ring's outside)
    const u1 = qfn('U1', 15, 10, (s, i) => (s === 0 && i === 5 ? 'Z' : own(s, i)));
    const wall = chip('W1', Array.from({ length: 14 }, (_, i) => pad(String(i + 1), 15 + (i - 6.5) * 0.6, 5.6, 0.45, 0.8, `W${i}`)));
    const p2 = chip('P2', [pad('1', 15, 20, 1, 1, 'Z')]);
    const r = route({ outline: { w: 30, h: 24 }, layers: LAYERS, rules: RULES, parts: [u1, wall, p2], powerNets: new Set() });
    expect(r.failed).toEqual([]);
    expect(r.connected('Z', u1.pads[5]!, p2.pads[0]!)).toBe(true);
    expect(inRing(r.vias, u1).length).toBeGreaterThan(0);
  });

  it('a part with pads on two sides (an SO-16) keeps vias between its rows as before', () => {
    // pads on the left and right only: the way between the rows is open to vias as it was
    const so: BoardPad[] = [];
    for (let i = 0; i < 8; i++) so.push(pad(String(i + 1), 12.3, 6 + i * 1.27, 1.5, 0.6, i === 3 ? 'X' : `L${i}`));
    for (let i = 0; i < 8; i++) so.push(pad(String(i + 9), 17.7, 6 + (7 - i) * 1.27, 1.5, 0.6, `R${i}`));
    const u1 = chip('U1', so);
    // X leaves its pin inward, under the body, and drops there to reach the pad beyond the other row
    const p2 = chip('P2', [pad('1', 26, 6 + 3 * 1.27, 1, 1, 'X')]);
    const r = route({ outline: { w: 30, h: 20 }, layers: LAYERS, rules: RULES, parts: [u1, p2], powerNets: new Set() });
    expect(r.failed).toEqual([]);
    expect(r.connected('X', u1.pads[3]!, p2.pads[0]!)).toBe(true);
    expect(inRing(r.vias, u1).length).toBeGreaterThan(0);
  });
});

describe('ringParts: which parts have a pad ring', () => {
  it('pads on four sides (a QFN) or a grid (a BGA): yes; two rows (an SO-16) or a two-pin part: no', () => {
    const u1 = qfn('U1', 15, 10, own);
    expect(ringParts([u1]).map((r) => [r.box.map((v) => +v.toFixed(2)), r.inner.map((p) => p.number)])).toEqual([[[11.2, 6.2, 18.8, 13.8], ['45']]]);
    const so = chip('U2', Array.from({ length: 16 }, (_, i) => pad(String(i + 1), i < 8 ? 0 : 5.4, (i % 8) * 1.27, 1.5, 0.6, `N${i}`)));
    expect(ringParts([so])).toEqual([]);
    const bga = chip('U3', Array.from({ length: 36 }, (_, i) => ({ ...pad(String(i + 1), (i % 6) * 0.8, Math.floor(i / 6) * 0.8, 0.4, 0.4, `B${i}`), shape: 'round' as const })));
    expect(ringParts([bga])[0]!.inner.length).toBe(16);
    expect(ringParts([chip('R1', [pad('1', 0, 0, 1, 1, 'A'), pad('2', 2, 0, 1, 1, 'B')])])).toEqual([]);
  });
});

describe('on each board of a design of two', () => {
  const { card } = draftToCard({
    mpn: 'RINGQFN32',
    manufacturer: 'Test',
    description: 'test chip in a QFN-32',
    package: { name: 'QFN-32', family: 'QFN', pins: 32, pitch_mm: 0.5, body_mm: [5, 5], exposed_pad_mm: [1.6, 1.6] },
    pins: Array.from({ length: 33 }, (_, i) => ({ number: String(i + 1), name: i === 32 ? 'EP' : `P${i + 1}`, type: 'passive' as const })),
  });
  registerUserParts([card!]);
  afterAll(() => unregisterUserPart(card!.id));

  it("the LED board's QFN: a real footprint counts as a ring part, and a net round it gets no via inside", () => {
    const k = twoBoards();
    const ok = (ops: unknown[]) => {
      const r = k.transact({ summary: 'test', ops: ops as never });
      if (r.status !== 'ok') throw new Error(JSON.stringify(r));
      k.accept();
    };
    // U5 with a top pin on R4's net right above D2: the way down runs round it or through its ring
    ok([
      { op: 'add_part', part: card!.id, refdes: 'U5', sheet: 'LED' },
      { op: 'connect', pins: ['U5.P29', 'R4.2'], net: 'LED_A' },
      { op: 'set_board', board: 'LED board', layers: 2, width_mm: 30, height_mm: 30 },
      { op: 'place', ref: 'U5', x_mm: 15, y_mm: 10, lock: true },
      { op: 'place', ref: 'D2', x_mm: 15, y_mm: 20, lock: true },
      { op: 'place', ref: 'R4', x_mm: 24, y_mm: 25, lock: true },
      { op: 'place', ref: 'J3', x_mm: 5, y_mm: 25, lock: true },
      { op: 'route', board: 'LED board' },
    ]);
    const id = resolveBoard(k.draftDesign(), 'LED board').id;
    const b = k.board({}, id);
    const u5 = b.parts.find((p) => p.refdes === 'U5')!;
    expect(ringParts([u5])).toHaveLength(1);
    expect(b.stats.unrouted).toBe(0);
    expect(inRing(b.vias, u5)).toEqual([]);
  });
});
