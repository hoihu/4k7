import { describe, expect, it } from 'vitest';
import { type BoardPart, type BoardView, type Design, FIRST_BOARD, type LandPad, type PartCard } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard, settingsOf } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

/*
 * A dense board laid out from its stored placement: adding or replacing a part moves only that
 * part (to a free spot, clear of the parts and the mounting holes); the parts already placed stay
 * exactly where they are, even packed tight (0.1 mm between courtyards) and near the edge or a
 * hole. See docs/design/layout.md (stored placement).
 */

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  k.accept();
};

const r0603 = (refdes: string, sheet?: string) => ({ op: 'add_part', part: 'generic:R', refdes, params: { resistance: '1k', package: '0603' }, ...(sheet ? { sheet } : {}) });
const c0603 = (refdes: string, sheet?: string) => ({ op: 'add_part', part: 'generic:C', refdes, params: { capacitance: '100nF', voltage: '16V', package: '0603' }, ...(sheet ? { sheet } : {}) });

/** `n` small parts in a chain (each one's pin 2 and the next one's pin 1 on a net). */
function chain(prefix: string, n: number, sheet?: string): unknown[] {
  const ref = (i: number) => `${i % 2 ? 'C' : 'R'}${prefix}${i}`;
  const ops: unknown[] = [];
  for (let i = 0; i < n; i++) ops.push(i % 2 ? c0603(ref(i), sheet) : r0603(ref(i), sheet));
  for (let i = 0; i + 1 < n; i++) ops.push({ op: 'connect', pins: [`${ref(i)}.2`, `${ref(i + 1)}.1`], net: `${prefix}N${i}` });
  return ops;
}

/**
 * The parts of a board packed in rows inside [x0, x1] from y0, 0.1 mm between courtyards, each
 * turned as it is; `at` puts some where the test wants them. Stored as the board's placement, and
 * (soft) as a placement choice per part.
 */
function pack(d: Design, id: string, view: BoardView, x0: number, x1: number, y0: number, soft: boolean, at: Record<string, [number, number]> = {}) {
  const gap = 0.1;
  const parts: Record<string, { x: number; y: number; rot: number }> = {};
  let [x, y, row] = [x0, y0, 0];
  for (const p of view.parts) {
    if (p.componentId.startsWith('hole:')) continue;
    const c = p.courtyard!;
    const [ox, oy] = [c.x + c.w / 2 - p.x, c.y + c.h / 2 - p.y];
    if (at[p.refdes]) {
      parts[p.componentId] = { x: at[p.refdes]![0] - ox, y: at[p.refdes]![1] - oy, rot: p.rot };
      continue;
    }
    if (x + c.w > x1) [x, y, row] = [x0, y + row + gap, 0];
    parts[p.componentId] = { x: Math.round((x + c.w / 2 - ox) * 1000) / 1000, y: Math.round((y + c.h / 2 - oy) * 1000) / 1000, rot: p.rot };
    x += c.w + gap;
    row = Math.max(row, c.h);
  }
  const s = settingsOf(d, id)!;
  s.placement = { outline: { ...view.outline }, parts };
  if (soft) for (const [a, q] of Object.entries(parts)) d.ledger[`k_${a}`] = { id: `k_${a}`, kind: 'position', a, xMm: q.x, yMm: q.y, rot: q.rot, domain: 'placement', strength: 'soft', source: { type: 'agent' } } as never;
}

const SIZE = { width_mm: 65, height_mm: 30 };

/** 103 small parts on a 65 × 30 mm board with four mounting holes: 101 in tight rows across the middle, two at the top edge beside the holes. */
function dense(soft: boolean): Kernel {
  const k = new Kernel();
  ok(k, [
    ...chain('', 101),
    r0603('RE1'),
    r0603('RE2'),
    { op: 'connect', pins: ['RE1.1', 'RE2.1'], net: 'EDGE' },
    { op: 'connect', pins: ['RE1.2', 'RE2.2'], net: 'GND' },
    { op: 'set_board', ...SIZE },
    { op: 'add_hole', diameter_mm: 3.2, corner: 'all' },
  ]);
  const d = k.committedDesign();
  // (the holes' keep-out squares end 6.9 mm in from the corners: RE1 and RE2, turned upright, 0.1 mm beside them, their courtyards 0.6 mm from the top edge)
  pack(d, FIRST_BOARD, k.board(), 7, 58, 8, soft, { RE1: [7.73, 1.88], RE2: [57.27, 1.88] });
  k.load(d);
  return k;
}

const box = (p: BoardPart) => p.courtyard!;
const gapOf = (a: BoardPart, b: BoardPart) => {
  const [p, q] = [box(a), box(b)];
  return Math.max(q.x - (p.x + p.w), p.x - (q.x + q.w), q.y - (p.y + p.h), p.y - (q.y + q.h));
};

/**
 * Runs the ops; expects every part in the stored placement to stay where it was (a part on a net of
 * a new part may turn round by 180°), and the parts not stored yet (new now, or new in an earlier
 * transaction: placed afresh each time until a placement is stored) clear of the others, the holes
 * and the edge.
 */
function stays(k: Kernel, ops: unknown[], id: string = FIRST_BOARD, also: { k: Kernel; id: string }[] = []) {
  const views = [{ k, id }, ...also];
  const before = views.map((v) => v.k.board({}, v.id));
  const stored = views.map((v) => new Set(Object.keys(settingsOf(v.k.committedDesign(), v.id)!.placement!.parts)));
  ok(k, ops);
  const after = views.map((v) => v.k.board({}, v.id));
  after.forEach((b, i) => {
    const was = new Map(before[i]!.parts.map((p) => [p.refdes, p]));
    const fresh = b.parts.filter((p) => !p.componentId.startsWith('hole:') && !stored[i]!.has(p.componentId));
    const nets = new Set(fresh.flatMap((p) => p.pads.map((q) => q.netId)).filter((n) => n && !/GND/.test(n)));
    const moved = b.parts.filter((p) => {
      const o = was.get(p.refdes);
      if (!o || !stored[i]!.has(p.componentId)) return false;
      const turned = p.pads.some((q) => nets.has(q.netId)) ? (p.rot - o.rot) % 180 !== 0 : p.rot !== o.rot;
      return p.x !== o.x || p.y !== o.y || turned;
    });
    expect(moved.map((p) => `${p.refdes} ${was.get(p.refdes)!.x},${was.get(p.refdes)!.y} → ${p.x},${p.y}`)).toEqual([]);
    for (const p of fresh) {
      const c = box(p);
      expect(c.x >= 0 && c.y >= 0 && c.x + c.w <= b.outline.w && c.y + c.h <= b.outline.h, `${p.refdes} on the board`).toBe(true);
      for (const o of b.parts) if (o !== p) expect(gapOf(p, o), `${p.refdes} clear of ${o.refdes}`).toBeGreaterThan(0.1);
    }
  });
  return after[0]!;
}

const addR = (refdes: string, nets: string[], sheet?: string) => [r0603(refdes, sheet), ...nets.map((n, i) => ({ op: 'connect', pins: [`${refdes}.${i + 1}`], net: n }))];

describe('adding parts to a dense board moves none of the parts already placed', () => {
  for (const soft of [true, false]) {
    describe(soft ? 'parts placed by choice (soft position)' : 'parts placed by the placer (stored placement)', () => {
      it('two new parts, one connected and one not, find free spots', () => {
        stays(dense(soft), [...addR('RX1', ['N10', 'N60']), ...addR('RX2', [])]);
      });

      it('a new part on the net of a part beside a mounting hole keeps clear of the hole', () => {
        const b = stays(dense(soft), addR('RX3', ['EDGE']));
        expect(b.parts.find((p) => p.refdes === 'RX3')).toBeDefined();
      });

      it('a part replaced (removed, and a new one on its nets) moves nothing else', () => {
        stays(dense(soft), [{ op: 'remove', ref: 'C55' }, ...addR('RX4', ['N54', 'N55'])]);
      });

      it('one transaction after another: nothing churns', () => {
        const k = dense(soft);
        stays(k, addR('RX5', ['N20']));
        stays(k, addR('RX6', ['N70', 'N71']));
        stays(k, [...addR('RX7', ['EDGE']), ...addR('RX8', [])]);
      });
    });
  }
});

/** A part of the test library with `n` pins; its land pattern is set by the test (set_footprint). */
const card = (id: string, n: number, prefix: string): PartCard => ({
  id,
  mpn: id,
  manufacturer: 'Acme',
  description: id,
  category: 'connector',
  refPrefix: prefix,
  package: id,
  pins: Array.from({ length: n }, (_, i) => ({ number: String(i + 1), name: String(i + 1), type: 'passive' as const })),
  params: {},
  provenance: { source: 'datasheet' },
});
/** A row of `n` pads `pitch` apart, `y` from the body's centre. */
const padRow = (n: number, pitch: number, y: number, w: number, h: number): LandPad[] => Array.from({ length: n }, (_, i) => ({ number: String(i + 1), x: (i - (n - 1) / 2) * pitch, y, w, h }));

/**
 * The dense board with three parts at its edge, their bodies flush with it and their pads more than
 * the edge clearance in, so their courtyards (0.5 mm round the body) reach 0.5 mm past the board: J1
 * (a receptacle, its pads towards the board) and SW1 (a slide switch) at the top edge, J4 turned at
 * the left edge, each on a net of the chain. The rows of small parts start 0.1 mm behind them.
 */
function edgy(soft: boolean): Kernel {
  const k = new Kernel();
  const d0 = k.committedDesign();
  d0.parts['acme:RECEPT'] = card('acme:RECEPT', 4, 'J');
  d0.parts['acme:SLIDE'] = card('acme:SLIDE', 3, 'SW');
  k.load(d0);
  ok(k, [
    ...chain('', 101),
    r0603('RE1'),
    r0603('RE2'),
    { op: 'connect', pins: ['RE1.1', 'RE2.1'], net: 'EDGE' },
    { op: 'connect', pins: ['RE1.2', 'RE2.2'], net: 'GND' },
    { op: 'add_part', part: 'acme:RECEPT', refdes: 'J1' },
    { op: 'add_part', part: 'acme:RECEPT', refdes: 'J4' },
    { op: 'add_part', part: 'acme:SLIDE', refdes: 'SW1' },
    { op: 'set_footprint', ref: 'J1', name: 'RECEPT-4', pads: padRow(4, 1, 2, 0.5, 1.2), body_mm: [9, 7], height_mm: 3.2 },
    { op: 'set_footprint', ref: 'SW1', name: 'SLIDE-3', pads: padRow(3, 2.5, 0.5, 1, 1.2), body_mm: [6.7, 2.6], height_mm: 1.5 },
    { op: 'connect', pins: ['J1.1'], net: 'N10' },
    { op: 'connect', pins: ['J4.2'], net: 'N40' },
    { op: 'connect', pins: ['SW1.2'], net: 'N80' },
    { op: 'set_board', ...SIZE },
    { op: 'add_hole', diameter_mm: 3.2, corner: 'all' },
  ]);
  const d = k.committedDesign();
  // (courtyard centres; J4 at the left edge between the holes' keep-outs, the rows from 0.1 mm right of it and below J1)
  const rot: Record<string, number> = { J1: 180, J4: 90, SW1: 0 };
  const shown = k.board();
  const view = { ...shown, parts: shown.parts.map((p) => (rot[p.refdes] === undefined ? p : { ...p, rot: rot[p.refdes]! })) };
  pack(d, FIRST_BOARD, view, 7.6, 58, 7.6, soft, { RE1: [7.73, 1.88], RE2: [57.27, 1.88], J1: [20, 3.5], SW1: [40, 1.3], J4: [3.5, 15] });
  k.load(d);
  const b = k.board();
  for (const r of ['J1', 'SW1', 'J4']) {
    const p = b.parts.find((q) => q.refdes === r)!;
    expect(Math.min(p.body.x, p.body.y), `${r} flush with the edge`).toBeCloseTo(0, 6);
    expect(Math.min(box(p).x, box(p).y), `${r}'s courtyard past the edge`).toBeCloseTo(-0.5, 6);
  }
  return k;
}

const shorts = (k: Kernel) => k.diagnostics().filter((x) => x.code === 'DRC.SHORT').length;

describe('adding parts to a dense board with connectors flush with its edge moves none of the parts already placed', () => {
  for (const soft of [true, false]) {
    describe(soft ? 'parts placed by choice (soft position)' : 'parts placed by the placer (stored placement)', () => {
      it('the board is laid out as stored', () => {
        const k = edgy(soft);
        const placed = settingsOf(k.committedDesign(), FIRST_BOARD)!.placement!.parts;
        const off = k.board().parts.filter((p) => {
          const q = placed[p.componentId];
          return q && (Math.abs(q.x - p.x) > 1e-3 || Math.abs(q.y - p.y) > 1e-3 || q.rot !== p.rot);
        });
        expect(off.map((p) => `${p.refdes} ${placed[p.componentId]!.x},${placed[p.componentId]!.y} → ${p.x},${p.y}`)).toEqual([]);
      });

      it('new parts, on the nets of the connectors and on none, find free spots off the holes', () => {
        const k = edgy(soft);
        const was = shorts(k);
        stays(k, [...addR('RX1', ['N10']), ...addR('RX2', [])]);
        stays(k, [...addR('RX3', ['N40', 'N80']), ...addR('RX4', ['EDGE'])]);
        expect(shorts(k)).toBeLessThanOrEqual(was);
      });

      it('a part behind a connector replaced moves nothing else', () => {
        const k = edgy(soft);
        const was = shorts(k);
        stays(k, [{ op: 'remove', ref: 'R10' }, ...addR('RX5', ['N9', 'N10'])]);
        expect(shorts(k)).toBeLessThanOrEqual(was);
      });
    });
  }
});

describe('a part added to a board with no free spot left', () => {
  /*
   * 20 × 12 mm, three holes along the top, the strip between them too narrow for a part, two rows
   * of 16 small parts below filling the rest: the new part finds no spot at the spacing. It stays
   * where it lands, next to what it connects to (its overlap shows as a check), off the holes; the
   * placed parts do not make room for it.
   */
  for (const soft of [true, false]) {
    it(soft ? 'parts placed by choice' : 'parts placed by the placer', () => {
      const k = new Kernel();
      ok(k, [...chain('', 16), { op: 'set_board', width_mm: 20, height_mm: 12 }, ...[4.4, 10, 15.6].map((x) => ({ op: 'add_hole', diameter_mm: 1.6, x_mm: x, y_mm: 2.8 }))]);
      const d = k.committedDesign();
      pack(d, FIRST_BOARD, k.board(), 2, 18, 4.5, soft);
      k.load(d);
      const before = k.board();
      const was = shorts(k);
      ok(k, addR('RX1', ['N10', 'N11']));
      const b = k.board();
      const moved = before.parts.filter((p) => {
        const q = b.parts.find((o) => o.refdes === p.refdes)!;
        return q.x !== p.x || q.y !== p.y;
      });
      expect(moved.map((p) => p.refdes)).toEqual([]);
      const rx = b.parts.find((p) => p.refdes === 'RX1')!;
      for (const hole of b.parts.filter((p) => p.componentId.startsWith('hole:'))) expect(gapOf(rx, hole), `RX1 clear of ${hole.refdes}`).toBeGreaterThanOrEqual(0);
      expect(shorts(k)).toBeLessThanOrEqual(was);
    });
  }
});

describe('a mounting hole added onto a dense board', () => {
  it('moves the parts under it clear of it, and nothing far from it', () => {
    const k = dense(false);
    const before = k.board();
    ok(k, [{ op: 'add_hole', diameter_mm: 3.2, x_mm: 20, y_mm: 10.5 }]);
    const b = k.board();
    const hole = b.parts.find((p) => p.refdes === 'MH5')!;
    for (const p of b.parts) if (p !== hole && !p.componentId.startsWith('hole:')) expect(gapOf(p, hole), `${p.refdes} clear of the hole`).toBeGreaterThanOrEqual(0);
    const far = before.parts.filter((p) => Math.hypot(p.x - 20, p.y - 10.5) > 15);
    expect(far.length).toBeGreaterThan(30);
    for (const p of far) expect([b.parts.find((q) => q.refdes === p.refdes)!.x, b.parts.find((q) => q.refdes === p.refdes)!.y], p.refdes).toEqual([p.x, p.y]);
  });
});

describe('adding parts on one board of two moves nothing already placed on either', () => {
  /** Two boards, each 30 × 20 mm with four holes, each packed tight with 40 small parts and its own. */
  function denseTwo(soft: boolean) {
    const k = twoBoards();
    ok(k, [...chain('A', 40), ...chain('B', 40, 'LED'), { op: 'set_board', board: 'Main', width_mm: 50, height_mm: 30 }, { op: 'add_hole', board: 'Main', diameter_mm: 3.2, corner: 'all' }, { op: 'set_board', board: 'LED board', width_mm: 40, height_mm: 25 }, { op: 'add_hole', board: 'LED board', diameter_mm: 3.2, corner: 'all' }]);
    const d = k.committedDesign();
    const led = resolveBoard(d, 'LED board').id;
    const main = FIRST_BOARD;
    pack(d, main, k.board(), 7, 43, 7.5, soft);
    pack(d, led, k.board({}, led), 7, 33, 7.5, soft);
    k.load(d);
    return { k, led, main };
  }

  for (const soft of [true, false]) {
    it(soft ? 'parts placed by choice' : 'parts placed by the placer', () => {
      const { k, led, main } = denseTwo(soft);
      const other = [{ k, id: main }];
      stays(k, addR('RX1', ['BN5', '+3V3'], 'LED'), led, other);
      stays(k, [{ op: 'remove', ref: 'CB11' }, ...addR('RX2', ['BN10', 'BN11'], 'LED')], led, other);
      stays(k, [...addR('RX3', ['AN5']), ...addR('RX4', [])], main, [{ k, id: led }]);
      stays(k, [{ op: 'remove', ref: 'CA21' }, ...addR('RX5', ['AN20', 'AN21'])], main, [{ k, id: led }]);
    });
  }
});
