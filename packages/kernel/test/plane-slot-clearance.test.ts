import { describe, expect, it } from 'vitest';
import { roundPadDist, type BoardPad, type BoardView, type Diagnostic, type Zone, type ZoneCut } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// An inner plane keeps the clearance round another net's slotted (oval) pad after set_footprint widens
// it on a board whose copper is kept, and get_board reports the copper propose checks (issue #384).
// See docs/design/layout.md.

const SHELL = {
  id: 'acme:SHELL',
  description: 'connector with a plated shell slot',
  category: 'connector',
  refPrefix: 'J',
  pins: [{ number: '1', name: 'V', type: 'passive' }, { number: '2', name: 'S', type: 'passive' }],
  params: {},
  provenance: { source: 'datasheet' },
};
/** The shell's footprint: a round pin and an oval pad `w` wide round a 0.6 × 1.7 mm slot. */
const footprint = (w: number) => ({ op: 'set_footprint', ref: 'J5', name: 'SHELL', pads: [{ number: '1', x: 0, y: 0, w: 1.2, drill: 0.7 }, { number: '2', x: 3, y: 0, w, h: 2.2, slot: [0.6, 1.7] }] });

const ok = (k: Kernel, ...ops: unknown[]) => {
  const r = k.transact({ summary: 'edit', ops: ops as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};

/**
 * 4 layers, J5's shell pad on a signal net (not a plane's), routed and the copper kept with the design
 * as the app keeps it. `board`: the LED board of twoBoards (J5 on its sheet, its pad on LED_A).
 */
function setup(board?: 'LED board') {
  const k = board ? twoBoards() : buck();
  const d = k.committedDesign();
  d.parts['acme:SHELL'] = SHELL as never;
  k.load(d);
  const on = board ? { board } : {};
  ok(
    k,
    { op: 'set_board', layers: 4, ...on },
    { op: 'add_part', part: 'acme:SHELL', refdes: 'J5', ...(board ? { sheet: 'LED' } : {}) },
    { op: 'connect', pins: board ? ['J5.1', 'J3.2'] : ['J5.1', 'J1.2'] },
    { op: 'connect', pins: board ? ['J5.2', 'D2.A'] : ['J5.2', 'R3.2'] },
    footprint(1.0),
    { op: 'propose_placement', ...on },
    // (the LED board is small: room for J5, placed where it stays when its pad grows)
    ...(board ? [{ op: 'set_board', width_mm: 30, height_mm: 25, ...on }, { op: 'place', ref: 'J5', x_mm: 22, y_mm: 18 }] : []),
    { op: 'route', ...on },
  );
  const id = board ? resolveBoard(k.draftDesign(), board).id : undefined;
  const view = () => k.board({}, id);
  const first = view();
  k.keepCopper(first.newCopper!);
  k.accept();
  return { k, id, view, on };
}

const shellPad = (b: BoardView): BoardPad => b.parts.find((p) => p.refdes === 'J5')!.pads.find((p) => p.number === '2')!;

/** Whether the point lies in the cut (a stroke: its segment grown by half its width). */
function inCut(c: ZoneCut, x: number, y: number): boolean {
  if (c.k === 'circle') return Math.hypot(x - c.x, y - c.y) <= c.d / 2 + 1e-6;
  if (c.k === 'rect') return x >= c.x - 1e-6 && y >= c.y - 1e-6 && x <= c.x + c.w + 1e-6 && y <= c.y + c.h + 1e-6;
  if (c.k === 'stroke') {
    for (let i = 0; i + 3 < c.pts.length; i += 2) {
      const [ax, ay, bx, by] = [c.pts[i]!, c.pts[i + 1]!, c.pts[i + 2]!, c.pts[i + 3]!];
      const l2 = (bx - ax) ** 2 + (by - ay) ** 2;
      const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l2)) : 0;
      if (Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)) <= c.w / 2 + 1e-6) return true;
    }
  }
  return false;
}

/**
 * The plane's copper nearest the pad, measured from its exact shape: points round the pad's capsule
 * at growing distances, the first one no cut takes out (within `upTo`, else upTo).
 */
function shapeGap(z: Zone, p: BoardPad, upTo = 0.5): number {
  for (let d = 0.005; d <= upTo; d += 0.005) {
    const r = Math.min(p.w, p.h) / 2 + d;
    const [hx, hy] = [p.w / 2 - Math.min(p.w, p.h) / 2, p.h / 2 - Math.min(p.w, p.h) / 2];
    for (let a = 0; a < 360; a += 3) {
      const [ux, uy] = [Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
      // a point on the capsule grown by d: the end circle's centre on the side of the direction
      const [x, y] = [p.x + Math.sign(ux) * hx + r * ux, p.y + Math.sign(uy) * hy + r * uy];
      if (!z.shape!.cuts.some((c) => inCut(c, x, y))) return d;
    }
  }
  return upTo;
}

/** The fill's rectangles nearest the pad (what the board's DRC measures). */
function rectGap(z: Zone, p: BoardPad): number {
  let best = Infinity;
  for (let i = 0; i + 3 < z.rects.length; i += 4) {
    const [x, y, w, h] = [z.rects[i]!, z.rects[i + 1]!, z.rects[i + 2]!, z.rects[i + 3]!];
    const cx = Math.max(x, Math.min(p.x, x + w));
    const cy = Math.max(y, Math.min(p.y, y + h));
    // (the nearest point of the rectangle to the pad's centre line, then to its capsule)
    for (const [px, py] of [[cx, cy], [Math.max(x, Math.min(p.x, x + w)), Math.max(y, Math.min(p.y - p.h / 2 + p.w / 2, y + h))], [Math.max(x, Math.min(p.x, x + w)), Math.max(y, Math.min(p.y + p.h / 2 - p.w / 2, y + h))]] as const) best = Math.min(best, roundPadDist(p, px, py));
  }
  return best;
}

const clearances = (ds: Diagnostic[]) => ds.filter((x) => x.code === 'DRC.CLEARANCE' || x.code === 'DRC.SHORT');
const boardDrc = (k: Kernel, on: object) => (k.query({ op: 'get_board', brief: true, ...on } as never) as { drc: string[]; routing: unknown });

describe('an inner plane round a slotted pad that set_footprint widens (#384)', () => {
  for (const board of [undefined, 'LED board'] as const) {
    describe(board ?? 'one board', () => {
      it('keeps the clearance round the wider pad on every plane, and nothing is reported', () => {
        const { k, view, on } = setup(board);
        const before = view();
        const inner = before.zones.filter((z) => z.layer.startsWith('In') && z.netId !== shellPad(before).netId);
        expect(inner.length).toBeGreaterThan(0);
        const c = before.rules.clearance;
        for (const z of inner) expect(shapeGap(z, shellPad(before))).toBeGreaterThanOrEqual(c - 0.005);

        ok(k, { ...footprint(1.3) });
        const b = view();
        const pad = shellPad(b);
        expect(pad).toMatchObject({ w: 1.3, h: 2.2, slot: { w: 0.6, h: 1.7 } });
        // the copper kept, not routed again
        expect(b.routing).toBe('done');
        expect(b.newCopper).toBeUndefined();
        for (const z of b.zones.filter((z) => z.layer.startsWith('In') && z.netId !== pad.netId)) {
          expect(shapeGap(z, pad), `${z.layer} shape`).toBeGreaterThanOrEqual(c - 0.005);
          expect(rectGap(z, pad), `${z.layer} fill`).toBeGreaterThanOrEqual(c - 1e-6);
        }
        expect(clearances(b.diagnostics)).toEqual([]);
        expect(clearances(k.diagnostics())).toEqual([]);
        const g = boardDrc(k, on);
        expect(g.routing).not.toBe('not computed here (see the Layout view)');
        expect(g.drc.filter((x) => x.includes('DRC.CLEARANCE') || / mm from /.test(x))).toEqual([]);
      });

      it('the set_footprint result names copper kept beside the pad that the wider pad comes too close to', () => {
        const { k, id } = setup(board);
        const d = k.draftDesign();
        const s = (id && board ? d.boards![id]!.settings : d.board)!;
        const b0 = k.board({}, id);
        const pad = shellPad(b0);
        // a GND track stub on B.Cu 0.25 mm right of the 1.0 mm pad: 0.1 mm once it is 1.3 mm wide
        const gnd = b0.zones.find((z) => z.layer === 'In1.Cu')!.netId;
        const x0 = pad.x + 0.5 + 0.25 + 0.125;
        k.keepCopper({ ...s.copper!, tracks: [...s.copper!.tracks, { netId: gnd, layer: 'B.Cu', width: 0.25, pts: [x0, pad.y, x0 + 0.3, pad.y] }] });
        expect(clearances(k.diagnostics())).toEqual([]);
        const r = ok(k, footprint(1.3));
        const found = clearances(r.introduced).filter((x) => x.entities.includes('J5'));
        expect(found.map((x) => x.message)).toEqual([expect.stringMatching(/0\.10 mm from J5\.2|J5\.2 .* is 0\.10 mm from/)]);
      });

      it('get_board reports the plane too close to the pad as propose does', () => {
        const { k, id, on } = setup(board);
        // the kept plane's fill made to reach 0.08 mm from the shell pad (the clearance cut left as it was)
        const d = k.draftDesign();
        const s = (id && board ? d.boards![id]!.settings : d.board)!;
        const b0 = k.board({}, id);
        const pad = shellPad(b0);
        const z = s.copper!.zones.find((z) => z.layer === 'In1.Cu' && z.netId !== pad.netId)!;
        const copper = { ...s.copper!, zones: s.copper!.zones.map((q) => (q !== z ? q : { ...q, rects: [...q.rects, pad.x + pad.w / 2 + 0.08, pad.y - 0.2, 0.2, 0.4] })) };
        k.keepCopper(copper);
        // (get_board asked first, as the agent does before propose: no view of the board computed yet)
        const g = boardDrc(k, on);
        const propose = clearances(k.diagnostics());
        expect(propose.length).toBeGreaterThan(0);
        expect(propose[0]!.message).toMatch(/J5\.2 \(.*\) is 0\.08 mm from GND pour on In1\.Cu/);
        expect(g.drc.filter((x) => /J5\.2 \(.*\) is 0\.08 mm from GND pour on In1\.Cu/.test(x))).toHaveLength(propose.length);
      });
    });
  }
});
