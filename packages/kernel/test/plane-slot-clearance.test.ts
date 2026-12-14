import { describe, expect, it } from 'vitest';
import { padCapsule, zoneContains, type BoardPad, type BoardView, type Diagnostic, type Zone } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { segSegDist } from '../src/geom.ts';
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

/** The plane's copper nearest the pad: from its polygons' edges to the pad's capsule (0 with copper on the pad). */
function gap(z: Zone, p: BoardPad): number {
  if (zoneContains(z, p.x, p.y)) return 0;
  const c = padCapsule(p);
  let best = Infinity;
  for (const q of z.polys) for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) best = Math.min(best, segSegDist(q[j]!, q[j + 1]!, q[i]!, q[i + 1]!, c.ax, c.ay, c.bx, c.by) - c.r);
  return Math.max(0, best);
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
        for (const z of inner) expect(gap(z, shellPad(before))).toBeGreaterThanOrEqual(c);

        ok(k, { ...footprint(1.3) });
        const b = view();
        const pad = shellPad(b);
        expect(pad).toMatchObject({ w: 1.3, h: 2.2, slot: { w: 0.6, h: 1.7 } });
        // the copper kept, not routed again
        expect(b.routing).toBe('done');
        expect(b.newCopper).toBeUndefined();
        // (the plane filled again round the pad as it is now: the clearance, and no more than the 6 µm the filler's arcs take)
        const planes = b.zones.filter((z) => z.layer.startsWith('In') && z.netId !== pad.netId);
        expect(planes.length).toBe(inner.length);
        for (const z of planes) {
          expect(gap(z, pad), z.layer).toBeGreaterThanOrEqual(c);
          expect(gap(z, pad), z.layer).toBeLessThan(c + 0.006);
          // round the oval's ends, not its box: copper off a corner of the box
          expect([-1, 1].some((sx) => [-1, 1].some((sy) => zoneContains(z, pad.x + sx * (pad.w / 2 + c / 2), pad.y + sy * (pad.h / 2 + c / 2)))), z.layer).toBe(true);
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
    });
  }
});
