import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { routeTrunks } from '../src/current.ts';
import { Kernel } from '../src/index.ts';
import { powerSources } from '../src/power.ts';
import { twoBoards } from './fixtures.ts';

/**
 * Where a net's current comes in, for the current check: add_vias drop amps on the source's own
 * pad sizes that drop's vias, it is no load (hoihu/4k7#493); a connector marked DNP (hand-soldered,
 * left out of the BOM and CPL) is still the net's source (hoihu/4k7#494). See docs/design/layout.md §14.
 */
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};

/** PWR (3 A, external) enters at J9.1 and J9.4 of a 1x4 header, R9.1 draws the 3 A; the copper drawn from both pads to R9. */
function connectorBoard(k: Kernel, boardId: string, board?: string) {
  const on = board ? { board } : {};
  ok(k, [
    { op: 'set_board', ...on, width_mm: 40, height_mm: 30 },
    { op: 'add_part', part: 'generic:CONN_1x4', refdes: 'J9', ...(board ? { sheet: 'LED' } : {}) },
    { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1', package: '2512' }, ...(board ? { sheet: 'LED' } : {}) },
    { op: 'connect', pins: ['J9.1', 'J9.4', 'R9.1'], net: 'PWR' },
    { op: 'connect', pins: ['J9.2', 'J9.3', 'R9.2'], net: 'PGND' },
    { op: 'set_net', net: 'PWR', external: true, voltage: 12, max_current: 3, loads: [{ pin: 'R9.1', amps: 3 }] },
    { op: 'place', ...on, ref: 'J9', x_mm: 8, y_mm: 15, rot: 0 },
    { op: 'place', ...on, ref: 'R9', x_mm: 28, y_mm: 15, rot: 0 },
    { op: 'set_copper_mode', ...on, mode: 'drawn', keep: false },
  ] as Transaction['ops']);
  const b = k.board({}, boardId);
  const pad = (ref: string, n: string) => b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
  const [p1, p4, r1] = [pad('J9', '1'), pad('J9', '4'), pad('R9', '1')];
  const mid = (p1.y + p4.y) / 2;
  const jx = p1.x + 6;
  ok(k, [
    { op: 'draw_track', ...on, from: 'J9.1', to: [jx, mid], width_mm: 1.5, via: [[jx, p1.y]] },
    { op: 'draw_track', ...on, from: 'J9.4', to: [jx, mid], width_mm: 1.5, via: [[jx, p4.y]] },
    { op: 'draw_track', ...on, from: [jx, mid], to: 'R9.1', width_mm: 1.5, via: [[r1.x, mid]] },
  ] as Transaction['ops']);
  return { p1, p4 };
}

const pwr = (b: BoardView) => Object.entries(b.netNames).find(([, n]) => n === 'PWR')![0];
const row = (b: BoardView) => b.current!.nets.find((n) => n.netId === pwr(b))!;
/** PWR's drawn tracks (1.5 mm: not a drop's stub) and what they carry. */
const tracks = (b: BoardView) => b.current!.tracks.filter((t) => t.netId === pwr(b) && t.width === 1.5).map((t) => ({ from: t.from, to: t.to, amps: Math.round(t.amps * 1000) / 1000, status: t.status }));
const codes = (b: BoardView) => b.diagnostics.filter((x) => /^DRC\.(CURRENT_UNVERIFIED|VIA_CURRENT|TRACK_CURRENT|NECK)$/.test(x.code)).map((x) => x.code);

function cases(make: () => { k: Kernel; boardId: string; board?: string }) {
  it("add_vias drop amps on the source connector's pads is no load: the net still draws R9's 3 A", () => {
    const { k, boardId, board } = make();
    const on = board ? { board } : {};
    const { p1, p4 } = connectorBoard(k, boardId, board);
    const before = k.board({}, boardId);
    expect(row(before)).toMatchObject({ basis: 'split', loads: 3 });
    // (as the agent did on J2.13 of a USB-C input: a second VBUS pin dropped with amps 1)
    ok(k, [
      { op: 'add_vias', ...on, kind: 'drop', ref: 'J9', pad: '1', at: [{ x_mm: p1.x - 1.8, y_mm: p1.y }], amps: 3 },
      { op: 'add_vias', ...on, kind: 'drop', ref: 'J9', pad: '4', at: [{ x_mm: p4.x - 1.8, y_mm: p4.y }], amps: 1 },
    ] as Transaction['ops']);
    const b = k.board({}, boardId);
    expect(row(b)).toMatchObject({ basis: 'split', loads: 3 });
    expect(row(b).unplaced).toBeUndefined();
    expect(tracks(b)).toEqual(tracks(before));
    expect(codes(b)).toEqual([]);
  });

  it('a DNP source connector is still the source: the split, the trunk and the findings as when it is fitted', () => {
    const { k, boardId, board } = make();
    connectorBoard(k, boardId, board);
    const fitted = k.board({}, boardId);
    expect(routeTrunks(k.draftDesign(), fitted)[pwr(fitted)]).toBeDefined();
    ok(k, [{ op: 'set_dnp', refs: ['J9'], dnp: true }]);
    const b = k.board({}, boardId);
    expect(k.draftDesign().components[Object.values(k.draftDesign().components).find((c) => c.refdes === 'J9')!.id]!.dnp).toBe(true);
    expect(row(b)).toMatchObject({ basis: 'split', loads: 3 });
    expect(row(b).why).toBeUndefined();
    expect(tracks(b)).toEqual(tracks(fitted));
    expect(routeTrunks(k.draftDesign(), b)[pwr(b)]).toEqual(routeTrunks(k.draftDesign(), fitted)[pwr(fitted)]);
    expect(codes(b)).toEqual(codes(fitted));
  });
}

describe("a connector's pads as the net's source", () => {
  cases(() => {
    const k = new Kernel();
    return { k, boardId: resolveBoard(k.draftDesign(), 'Main').id };
  });

  describe('on the second board of twoBoards()', () => {
    cases(() => {
      const k = twoBoards();
      return { k, boardId: resolveBoard(k.draftDesign(), 'LED board').id, board: 'LED board' };
    });
  });
});

describe('DNP parts and the power walk (powerSources)', () => {
  const sources = (k: Kernel, net: string) => {
    const d = k.draftDesign();
    const id = Object.values(d.nets).find((n) => n.name === net)!.id;
    return (powerSources(d).get(id) ?? []).map((s) => d.components[s.componentId]!.refdes).sort();
  };
  /** VIN comes in at J9 (external), the diode D9 feeds VSYS from it, R9 draws from VSYS. */
  const make = (more: Transaction['ops'] = []) => {
    const k = new Kernel();
    ok(k, [
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J9' },
      { op: 'add_part', part: 'generic:D', refdes: 'D9', params: { mpn: 'B340A', vr: '40V', current: '3A', package: 'SOD-123' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '10', package: '2512' } },
      { op: 'connect', pins: ['J9.1', 'D9.A'], net: 'VIN' },
      { op: 'connect', pins: ['D9.K', 'R9.1'], net: 'VSYS' },
      { op: 'connect', pins: ['J9.2', 'R9.2'], net: 'GND' },
      { op: 'set_net', net: 'VIN', external: true, voltage: 5 },
      { op: 'set_net', net: 'VSYS', voltage: 4.7 },
      ...more,
    ] as Transaction['ops']);
    return k;
  };

  it('a DNP connector and a DNP series part still feed their rails', () => {
    const k = make([{ op: 'set_dnp', refs: ['J9', 'D9'], dnp: true }] as Transaction['ops']);
    expect(sources(k, 'VIN')).toEqual(['J9']);
    expect(sources(k, 'VSYS')).toEqual(['D9']);
  });

  it('a DNP part beside a fitted one (an assembly option) is not a second source', () => {
    const k = make([
      { op: 'add_part', part: 'generic:D', refdes: 'D8', params: { mpn: 'B340A', vr: '40V', current: '3A', package: 'SOD-123' } },
      { op: 'connect', pins: ['D8.A'], net: 'VIN' },
      { op: 'connect', pins: ['D8.K'], net: 'VSYS' },
      { op: 'set_dnp', refs: ['D9'], dnp: true },
    ] as Transaction['ops']);
    expect(sources(k, 'VSYS')).toEqual(['D8']);
  });
});
