import { describe, expect, it } from 'vitest';
import type { Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { arrangeSpots } from '../src/boardops.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// arrange: parts on a ring, grid or line in one op, each placed as place places it. See docs/design/layout.md.
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'x', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  k.accept();
  return r;
};
const refused = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'x', ops });
  expect(r.status).toBe('rejected');
  k.reject();
  return r.rejection!;
};
const leds = (n: number) => {
  const k = new Kernel();
  ok(k, [...Array.from({ length: n }, (_, i) => ({ op: 'add_part' as const, part: 'generic:LED', refdes: `D${i + 1}` })), { op: 'set_board', width_mm: 60, height_mm: 60 }]);
  return k;
};
const refs = (n: number) => Array.from({ length: n }, (_, i) => `D${i + 1}`);
const at = (k: Kernel, ref: string, board?: string) => {
  const p = k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined).parts.find((x) => x.refdes === ref)!;
  return { x: p.x, y: p.y, rot: p.rot };
};
// the placer puts a part's pads on its grid: a placed centre may stand a few hundredths of a mm off its spot
const near = (p: { x: number; y: number }, x: number, y: number) => {
  expect(p.x).toBeCloseTo(x, 1);
  expect(p.y).toBeCloseTo(y, 1);
};
const quarter = (deg: number) => ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
const RING = { kind: 'ring' as const, center: { x_mm: 30, y_mm: 30 }, radius_mm: 20 };

describe('arrange', () => {
  it('puts a ring of 24 LEDs evenly on the circle in one op, turned radially, and one undo takes it back', () => {
    const spots = arrangeSpots(RING, 24);
    spots.forEach((s, i) => {
      expect(Math.hypot(s.x - 30, s.y - 30)).toBeCloseTo(20, 6);
      expect(s.x).toBeCloseTo(30 + 20 * Math.cos((i * 15 * Math.PI) / 180), 6);
      expect(s.y).toBeCloseTo(30 + 20 * Math.sin((i * 15 * Math.PI) / 180), 6);
      expect(s.rot).toBeCloseTo(i * 15, 6);
    });
    const k = leds(24);
    const before = refs(24).map((r) => at(k, r));
    const r = ok(k, [{ op: 'arrange', parts: refs(24), pattern: RING }]);
    expect(r.results).toHaveLength(1);
    refs(24).forEach((ref, i) => {
      const p = at(k, ref);
      near(p, spots[i]!.x, spots[i]!.y);
      // the board turns parts by quarter turns: radial is the nearest one
      expect(p.rot).toBe(quarter(i * 15));
    });
    k.undo();
    expect(refs(24).map((ref) => at(k, ref))).toEqual(before);
  });

  it('fills a 3-column grid row by row at its pitches', () => {
    const k = leds(12);
    ok(k, [{ op: 'arrange', parts: refs(12), pattern: { kind: 'grid', origin: { x_mm: 10, y_mm: 5 }, columns: 3, pitch_x_mm: 4, pitch_y_mm: 6, rot: 90 } }]);
    refs(12).forEach((ref, i) => {
      near(at(k, ref), 10 + (i % 3) * 4, 5 + Math.floor(i / 3) * 6);
      expect(at(k, ref).rot).toBe(90);
    });
  });

  it('runs a line at an angle', () => {
    const spots = arrangeSpots({ kind: 'line', start: { x_mm: 5, y_mm: 5 }, pitch_mm: 5, angle_deg: 90 }, 4);
    spots.forEach((s, i) => {
      expect(s.x).toBeCloseTo(5, 9);
      expect(s.y).toBeCloseTo(5 + 5 * i, 9);
    });
    const k = leds(4);
    ok(k, [{ op: 'arrange', parts: refs(4), pattern: { kind: 'line', start: { x_mm: 5, y_mm: 5 }, pitch_mm: 5, angle_deg: 90 } }]);
    refs(4).forEach((ref, i) => near(at(k, ref), 5, 5 + 5 * i));
  });

  it('includes both ends of a ring that does not close', () => {
    const spots = arrangeSpots({ ...RING, start_deg: 0, sweep_deg: 180, rotate: 'tangent' }, 5);
    expect(spots.map((s) => Math.round(Math.atan2(s.y - 30, s.x - 30) * (180 / Math.PI)))).toEqual([0, 45, 90, 135, 180]);
    expect(spots.map((s) => s.rot)).toEqual([90, 135, 180, 225, 270]);
  });

  it('works on the second board and leaves the first alone; refuses parts on both', () => {
    const k = twoBoards();
    ok(k, [{ op: 'set_board', board: 'LED board', width_mm: 30, height_mm: 20 }]);
    const main = k.board({}).parts.map((p) => [p.refdes, p.x, p.y, p.rot]);
    ok(k, [{ op: 'arrange', parts: ['J3', 'R4', 'D2'], pattern: { kind: 'line', start: { x_mm: 4, y_mm: 4 }, pitch_mm: 6 } }]);
    ['J3', 'R4', 'D2'].forEach((r, i) => near(at(k, r, 'LED board'), 4 + 6 * i, 4));
    expect(k.board({}).parts.map((p) => [p.refdes, p.x, p.y, p.rot])).toEqual(main);
    const both = refused(k, [{ op: 'arrange', parts: ['R4', 'R1'], pattern: RING }]);
    expect(both.code).toBe('BOARD_AMBIGUOUS');
    expect(refused(k, [{ op: 'arrange', board: 'LED board', parts: ['R4', 'R1'], pattern: RING }]).code).toBe('BOARD_INVALID');
  });

  it('keeps the arrangement through save and load, and changes nothing in a dry run', () => {
    const k = leds(6);
    const before = refs(6).map((r) => at(k, r));
    const dry = k.transact({ summary: 'x', dry_run: true, ops: [{ op: 'arrange', parts: refs(6), pattern: RING }] });
    expect(dry.status).toBe('ok');
    expect(refs(6).map((r) => at(k, r))).toEqual(before);
    ok(k, [{ op: 'arrange', parts: refs(6), pattern: RING }]);
    const placed = refs(6).map((r) => at(k, r));
    const again = new Kernel(JSON.parse(k.exportDesign()));
    expect(refs(6).map((r) => at(again, r))).toEqual(placed);
  });

  it('refuses a bad pattern, a part twice and an unknown part', () => {
    const k = leds(3);
    for (const pattern of [
      { ...RING, radius_mm: 0 },
      { kind: 'grid', origin: { x_mm: 0, y_mm: 0 }, columns: 0, pitch_x_mm: 2, pitch_y_mm: 2 },
      { kind: 'line', start: { x_mm: 0, y_mm: 0 }, pitch_mm: -1 },
    ]) expect(refused(k, [{ op: 'arrange', parts: refs(3), pattern } as never]).code).toBe('INVALID_OP');
    expect(refused(k, [{ op: 'arrange', parts: [], pattern: RING }]).code).toBe('INVALID_OP');
    expect(refused(k, [{ op: 'arrange', parts: ['D1', 'D2', 'D1'], pattern: RING }]).message).toMatch(/D1.*twice/);
    const unknown = refused(k, [{ op: 'arrange', parts: ['D1', 'D9'], pattern: RING }]);
    expect(unknown.code).toBe('REF_UNKNOWN');
    expect(unknown.candidates?.length).toBeGreaterThan(0);
  });
});
