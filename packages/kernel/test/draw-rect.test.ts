import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// draw_rect: a filled rectangle of copper on a net, laid as a track as wide as its short side,
// square at both ends (issue #381). See docs/design/layout.md (drawn copper, the ops).
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'rect', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const refused = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'rect', ops: o as never });
  expect(r.status).toBe('rejected');
  return r.rejection!;
};
const netId = (b: BoardView, name: string) => Object.keys(b.netNames).find((id) => b.netNames[id] === name)!;
const codes = (b: BoardView, ...c: string[]) => b.diagnostics.filter((x) => c.includes(x.code));
type Copper = { tracks: { id: string; net: string; width: number; pts: number[][]; caps?: string[]; rect?: number[] }[] };

// J1.1 (THT, 1.7 mm square at 5, 8.73) and C1.1 (1206 turned, 1.8 × 0.9 at 20, 8.5) on VBUS; GND below
function vbus(): Kernel {
  const k = new Kernel();
  ok(
    k,
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '22uF', voltage: '16V', package: '1206' } },
    { op: 'connect', pins: ['J1.1', 'C1.1'], net: 'VBUS' },
    { op: 'connect', pins: ['J1.2', 'C1.2'], net: 'GND' },
    { op: 'set_board', width_mm: 30, height_mm: 20 },
    { op: 'place', ref: 'J1', x_mm: 5, y_mm: 10, rot: 0, lock: true },
    { op: 'place', ref: 'C1', x_mm: 20, y_mm: 10, rot: 90, lock: true },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
  );
  return k;
}

describe('draw_rect', () => {
  it('from pad to pad: the box of both pads, one square-ended track, the connection closed', () => {
    const k = vbus();
    const vb = netId(k.board(), 'VBUS');
    expect(k.board().unrouted.filter((u) => u.netId === vb)).toHaveLength(1);
    const r = ok(k, { op: 'draw_rect', from: 'J1.1', to: 'C1.1' });
    expect(r.results[0]!.effect).toBe('rect t1: VBUS on F.Cu, (4.15, 7.88) – (20.9, 9.58), 16.75 × 1.7 mm (a track 1.7 mm wide, square ends); check: clear');
    const b = k.board();
    const t = b.drawn!.tracks[0]!;
    expect([t.width, t.pts, t.caps]).toEqual([1.7, [4.15, 8.73, 20.9, 8.73], ['square', 'square']]);
    expect((k.query({ op: 'get_copper' }) as Copper).tracks).toEqual([{ id: 't1', net: 'VBUS', layer: 'F.Cu', width: 1.7, pts: [[4.15, 8.73], [20.9, 8.73]], caps: ['square', 'square'], rect: [4.15, 7.88, 20.9, 9.58] }]);
    expect(b.unrouted.filter((u) => u.netId === vb)).toEqual([]);
    expect(b.ratsnest.filter((l) => l.netId === vb)).toEqual([]);
    expect(codes(b, 'DRAW.DANGLING', 'DRC.SHORT', 'DRC.CLEARANCE')).toEqual([]);
    // taken away like any track
    ok(k, { op: 'erase_copper', ids: ['t1'] });
    expect(k.board().unrouted.filter((u) => u.netId === vb)).toHaveLength(1);
  });

  it('by corners: joins the pads it overlaps (no loose end), along its long side; tall ones too', () => {
    const k = vbus();
    const vb = netId(k.board(), 'VBUS');
    // ends at x 3 and 22, beyond both pads: the body overlaps them
    ok(k, { op: 'draw_rect', from: [22, 9.1], to: [3, 8.3], net: 'VBUS' });
    let b = k.board();
    expect(b.drawn!.tracks[0]).toMatchObject({ width: 0.8, pts: [3, 8.7, 22, 8.7], caps: ['square', 'square'] });
    expect(b.unrouted.filter((u) => u.netId === vb)).toEqual([]);
    expect(codes(b, 'DRAW.DANGLING', 'DRC.SHORT', 'DRC.CLEARANCE')).toEqual([]);
    // taller than wide: the track runs along y
    ok(k, { op: 'draw_rect', from: [11, 2], to: [12.5, 8.7], net: 'VBUS' });
    b = k.board();
    expect(b.drawn!.tracks[1]).toMatchObject({ width: 1.5, pts: [11.75, 2, 11.75, 8.7], caps: ['square', 'square'] });
    expect(codes(b, 'DRAW.DANGLING')).toEqual([]);
  });

  it('is a short against copper of another net crossing it, and refuses what cannot be meant', () => {
    const k = vbus();
    ok(k, { op: 'draw_rect', from: 'J1.1', to: 'C1.1' }, { op: 'draw_track', net: 'GND', from: [12, 5], to: [12, 14], width_mm: 0.3 });
    const shorts = codes(k.board(), 'DRC.SHORT');
    expect(shorts.length).toBeGreaterThan(0);
    expect(shorts[0]!.entities).toEqual(expect.arrayContaining(['t1', 't2']));
    // a pad of another net, a rectangle with no area, no net, router copper
    expect(refused(k, { op: 'draw_rect', from: 'J1.1', to: 'C1.2' }).code).toBe('NET_MISMATCH');
    expect(refused(k, { op: 'draw_rect', from: [3, 3], to: [8, 3], net: 'VBUS' }).code).toBe('INVALID_OP');
    expect(refused(k, { op: 'draw_rect', from: [3, 3], to: [8, 4] }).code).toBe('INVALID_OP');
    ok(k, { op: 'set_copper_mode', mode: 'router' });
    expect(refused(k, { op: 'draw_rect', from: 'J1.1', to: 'C1.1' }).code).toBe('BOARD_INVALID');
  });

  it('goes into the Gerbers and KiCad as the rectangle', async () => {
    const k = vbus();
    ok(k, { op: 'draw_rect', from: 'J1.1', to: 'C1.1' });
    const b = k.board();
    const { gerbers, kicadBoard } = await import('@4k7/fab');
    const g = gerbers(b, 'rect').find((f) => f.name.endsWith('F_Cu.gbr'))!.content;
    // the square ends as regions: x 4.15 to 5 and 20.05 to 20.9, y 7.88 to 9.58
    expect(g).toMatch(/G36\*\nX4150000Y\d+D02\*\nX5000000Y\d+D01\*/);
    expect(g).toMatch(/G36\*\nX20900000Y\d+D02\*\nX20050000Y\d+D01\*/);
    const pcb = kicadBoard(b, 'rect').pcb;
    expect(pcb.match(/\(gr_poly[\s\S]*?\(net "VBUS"\)/g)).toHaveLength(2);
    expect(pcb).toMatch(/\(segment\s+\(start 105 [\d.]+\)\s+\(end 120\.05 [\d.]+\)\s+\(width 1\.7\)/);
  });

  it('holds per board on twoBoards: on the LED board, the main board untouched', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' }, { op: 'draw_rect', from: [6, 1.5], to: [9.5, 2.5], net: 'LED_A', board: 'LED board' });
    const b = k.board({}, led);
    expect(b.drawn!.tracks.map((t) => [t.width, t.pts, t.caps])).toEqual([[1, [6, 2, 9.5, 2], ['square', 'square']]]);
    expect(codes(b, 'DRC.SHORT', 'DRC.CLEARANCE')).toEqual([]);
    expect(k.board().drawn).toBeUndefined();
    expect((k.query({ op: 'get_copper', board: 'LED board' }) as Copper).tracks[0]!.rect).toEqual([6, 1.5, 9.5, 2.5]);
  });
});
