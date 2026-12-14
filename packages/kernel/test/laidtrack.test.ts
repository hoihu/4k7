import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { boardSummary, type BoardView, type PartCard, type Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { segmentsOf } from '../src/geom.ts';
import { Kernel } from '../src/index.ts';
import { buck as buckFixture } from './fixtures.ts';

/**
 * draw_track while the router lays the copper: one connection laid as the agent asks, kept in the
 * design, laid first on every route (docs/design/layout.md §5.8).
 */
function buck() {
  const k = buckFixture();
  k.transact({ summary: 'route', ops: [{ op: 'route' }] });
  return k;
}

/** The track passes within 0.06 mm of (x, y). */
const passes = (pts: number[], x: number, y: number) => {
  for (let q = 0; q + 3 < pts.length; q += 2) {
    const [ax, ay, bx, by] = [pts[q]!, pts[q + 1]!, pts[q + 2]!, pts[q + 3]!];
    const l2 = (bx - ax) ** 2 + (by - ay) ** 2;
    const u = l2 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l2)) : 0;
    if (Math.hypot(ax + u * (bx - ax) - x, ay + u * (by - ay) - y) < 0.06) return true;
  }
  return false;
};

describe('draw_track with router copper', () => {
  it('lays the switch node as asked: through its point, at its width, and the route keeps it', () => {
    const k = buck();
    const r = k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', width_mm: 0.8, via: [[15.5, 7.5]] }] });
    expect(r.status).toBe('ok');
    // the board changed: routing is out of date until route runs
    expect(k.board().routing).toBe('stale');
    expect(k.board().laid).toEqual([{ id: 't1', netId: expect.any(String), from: 'U1.8', to: 'D1.1', layer: 'F.Cu', width: 0.8, through: [{ x: 15.5, y: 7.5 }] }]);
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid![0]!.laid).toBe(true);
    const mine = b.tracks.filter((t) => t.laid === 't1');
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((t) => t.layer === 'F.Cu')).toBe(true);
    expect(mine.some((t) => t.width === 0.8)).toBe(true);
    expect(mine.some((t) => passes(t.pts, 15.5, 7.5))).toBe(true);
    expect(b.unrouted).toEqual([]);
    expect(b.diagnostics.filter((x) => x.severity === 'error')).toEqual([]);
    const s = boardSummary(b) as { laid_tracks?: { id: string; state: string }[] };
    expect(s.laid_tracks).toEqual([expect.objectContaining({ id: 't1', from: 'U1.8', to: 'D1.1', state: 'laid as asked' })]);
  });

  it('moves with the parts: the point near a part follows it, and the track is laid again there', () => {
    const k = buck();
    k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', via: [[14, 8]] }] });
    const d1 = k.board().parts.find((p) => p.refdes === 'D1')!;
    const was = d1.pads.find((p) => p.number === '1')!;
    k.transact({ summary: 'move', ops: [{ op: 'place', ref: 'D1', x_mm: d1.x - 1, y_mm: d1.y }] });
    const b0 = k.board();
    const pad = b0.parts.find((p) => p.refdes === 'D1')!.pads.find((p) => p.number === '1')!;
    // (14, 8) was nearer D1.1 (14, 7) than U1.8: it keeps its place relative to that pad
    expect(Math.hypot(was.x - 14, was.y - 8)).toBeLessThan(1.5);
    expect(b0.laid![0]!.through).toEqual([{ x: Math.round((pad.x + 14 - was.x) * 1000) / 1000, y: Math.round((pad.y + 8 - was.y) * 1000) / 1000 }]);
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid![0]!.laid).toBe(true);
    expect(b.tracks.filter((t) => t.laid === 't1').some((t) => passes(t.pts, b.laid![0]!.through[0]!.x, b.laid![0]!.through[0]!.y))).toBe(true);
  });

  it('changes layer at a point given one, with a via there', () => {
    const k = buck();
    expect(k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', via: [[16.5, 8.2, 'B.Cu'], [14, 8.2, 'F.Cu']] }] }).status).toBe('ok');
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid![0]!.laid).toBe(true);
    expect(b.vias.filter((v) => v.laid === 't1').map((v) => [v.x, v.y])).toEqual([[16.5, 8.2], [14, 8.2]]);
    expect([...new Set(b.tracks.filter((t) => t.laid === 't1').map((t) => t.layer))].sort()).toEqual(['B.Cu', 'F.Cu']);
    expect(b.unrouted).toEqual([]);
  });

  it('one that finds no way is not laid: the DRC says why, and the router routes the connection', () => {
    const k = buck();
    // through the middle of U1's GND pin (16.5, 10.37), on its layer
    expect(k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', via: [[16.5, 10.37]] }] }).status).toBe('ok');
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid![0]!.laid).toBe(false);
    expect(b.laid![0]!.why).toBe('(16.5, 10.37) has no room for a 0.25 mm track on F.Cu: pad U1.7 (GND) overlaps it (0.2 mm needed)');
    const w = b.diagnostics.find((x) => x.code === 'DRC.TRACK_NOT_LAID')!;
    expect(w.severity).toBe('warning');
    expect(w.message).toMatch(/^t1 \(U1\.8 → D1\.1, SW\) is not laid as asked: /);
    expect(w.entities.sort()).toEqual(['D1', 'U1']);
    expect(b.tracks.some((t) => t.laid)).toBe(false);
    expect(b.unrouted).toEqual([]);
  });

  it('is replaced by a track between the same pads, and taken away by erase_copper', () => {
    const k = buck();
    k.transact({ summary: 'a', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1' }] });
    const r = k.transact({ summary: 'b', ops: [{ op: 'draw_track', from: 'D1.1', to: 'U1.8', layer: 'F.Cu' }] });
    expect(r.status).toBe('ok');
    expect(k.board().laid!.map((t) => [t.id, t.layer])).toEqual([['t1', 'F.Cu']]);
    k.transact({ summary: 'c', ops: [{ op: 'draw_track', from: 'L1.1', to: 'D1.1' }] });
    expect(k.board().laid!.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(k.transact({ summary: 'd', ops: [{ op: 'erase_copper', ids: ['t1'] }] }).status).toBe('ok');
    expect(k.board().laid!.map((t) => t.id)).toEqual(['t2']);
    expect(k.transact({ summary: 'e', ops: [{ op: 'erase_copper', ids: ['t1'] }] }).status).toBe('rejected');
    expect(k.transact({ summary: 'f', ops: [{ op: 'erase_copper', parts: ['L1'] }] }).status).toBe('ok');
    expect(k.board().laid).toBeUndefined();
  });

  it('switching to drawn copper takes the laid copper over and drops the request', () => {
    const k = buck();
    k.transact({ summary: 'a', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', via: [[15.5, 7.5]] }] });
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    // (the app keeps the routed copper with the design)
    k.keepCopper(k.board().newCopper!);
    const r = k.transact({ summary: 'mode', ops: [{ op: 'set_copper_mode', mode: 'drawn' }] });
    expect(r.status).toBe('ok');
    expect(r.results![0]!.effect).toMatch(/the 1 connection\(s\) you laid for the router with them/);
    expect(k.draftDesign().board?.laid).toBeUndefined();
    const b = k.board();
    expect(b.laid).toBeUndefined();
    // the laid copper is the agent's own now (the rest the helper's), without the router's tag
    const own = b.drawn!.tracks.filter((t) => !t.by);
    expect(own.length).toBeGreaterThan(0);
    expect(own.some((t) => passes(t.pts, 15.5, 7.5))).toBe(true);
    expect(b.drawn!.tracks.some((t) => t.laid)).toBe(false);
  });

  it('refuses pads of two nets, a layer the board has not, a point off the board, ends that are not pads', () => {
    const k = buck();
    const bad = (op: Record<string, unknown>) => k.transact({ summary: 'bad', ops: [{ op: 'draw_track', ...op } as never] });
    expect(bad({ from: 'U1.8', to: 'C1.1' }).status).toBe('rejected');
    expect(bad({ from: 'U1.8', to: 'D1.1', layer: 'In1.Cu' }).status).toBe('rejected');
    expect(bad({ from: 'U1.8', to: 'D1.1', layer: 'B.Cu' }).status).toBe('rejected'); // U1.8 is an SMD pad on F.Cu
    expect(bad({ from: 'U1.8', to: 'D1.1', via: [[99, 5]] }).status).toBe('rejected');
    expect(bad({ from: 'U1.8', to: [14, 8] }).status).toBe('rejected');
    expect(bad({ from: 'U1.8', to: 'D1.1', bend: 'diagonal_first' }).status).toBe('rejected');
    expect(k.board().laid).toBeUndefined();
  });

  it('names what blocks a stretch that finds no way: a track laid before it', () => {
    const k = buck();
    // t1 is GND from the top edge to the bottom one on F.Cu: SW on F.Cu cannot cross it
    k.transact({ summary: 'wall', ops: [{ op: 'draw_track', from: 'D1.2', to: 'C5.2', layer: 'F.Cu', via: [[14, 0.9], [12.07, 21.1]] }] });
    k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'C4.2', to: 'L1.1', layer: 'F.Cu' }] });
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid!.map((t) => t.laid)).toEqual([true, false]);
    const why = /^no way for a 0\.25 mm track from C4\.2 to L1\.1 on F\.Cu: at \([\d.]+, [\d.]+\) on F\.Cu, a GND track \(t1, laid before this one\) (overlaps it|is [\d.]+ mm from it) \(0\.2 mm needed\)$/;
    expect(b.laid![1]!.why).toMatch(why);
    expect(notLaid(b, 't2')).toContain(b.laid![1]!.why);
    expect(state(b, 't2')).toContain(b.laid![1]!.why);
    // the place it names is on the way, not at the far end
    expect(b.laid![1]!.at!.x).toBeLessThan(15);
  });

  it('names a keep-out that closes the way', () => {
    const k = buck();
    k.transact({ summary: 'ko', ops: [{ op: 'add_keepout', name: 'gap', rect: { x_mm: 12, y_mm: 0, width_mm: 0.8, height_mm: 22 }, layers: ['F.Cu'], forbid: ['tracks'] }] });
    k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'C4.2', to: 'L1.1', layer: 'F.Cu' }] });
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    expect(k.board().laid![0]!.why).toMatch(/^no way for a 0\.25 mm track from C4\.2 to L1\.1 on F\.Cu: at \([\d.]+, [\d.]+\) on F\.Cu, keep-out gap overlaps it$/);
  });

  it('names the pads too close to a via it asks for', () => {
    const k = buck();
    // (16.5, 11) between U1.7 and U1.6: a 0.25 mm track fits there, a 0.6 mm via does not
    k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', via: [[16.5, 11, 'B.Cu'], [14, 8.2, 'F.Cu']] }] });
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid![0]!.why).toBe('no room for a via at (16.5, 11): pad U1.7 (GND) is 0.07 mm from it (0.2 mm needed); pad U1.6 (COMP) is 0.08 mm from it (0.2 mm needed)');
    expect(notLaid(b, 't1')).toContain('pad U1.7 (GND)');
    expect(b.unrouted).toEqual([]);
  });

  it('never narrows away from its pads: where the width asked does not fit, it is not laid and says what is in the way', () => {
    const k = buck();
    // 1.2 mm does not fit past U1.1's way out at (9.6, 8.4) (0.5 mm would: it is not laid at that)
    k.transact({ summary: 'sw', ops: [{ op: 'draw_track', from: 'U1.8', to: 'D1.1', layer: 'F.Cu', width_mm: 1.2, via: [[9.6, 8.4]] }] });
    k.transact({ summary: 'route', ops: [{ op: 'route' }] });
    const b = k.board();
    expect(b.laid![0]!.laid).toBe(false);
    expect(b.laid![0]!.why).toMatch(/^\(9\.6, 8\.4\) has no room for a 1\.2 mm track on F\.Cu: the way out of pad U1\.1 \(BOOT\) is [\d.]+ mm from it \(0\.2 mm needed\)$/);
    expect(notLaid(b, 't1')).toContain('the way out of pad U1.1 (BOOT)');
    // (the router routes the connection its own way)
    expect(b.tracks.some((t) => t.laid)).toBe(false);
    expect(b.unrouted).toEqual([]);
  });

  it('says why on the second board of a design too', () => {
    const k = buck();
    const ops: Transaction['ops'] = [
      { op: 'add_sheet', name: 'LED' },
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J3', sheet: 'LED' },
      { op: 'add_part', part: 'generic:R', refdes: 'R4', params: { resistance: '1k' }, sheet: 'LED' },
      { op: 'add_part', part: 'generic:LED', refdes: 'D2', sheet: 'LED' },
      { op: 'connect', pins: ['J3.1', 'R4.1'], net: 'LED_V' },
      { op: 'connect', pins: ['R4.2', 'D2.A'], net: 'LED_A' },
      { op: 'connect', pins: ['J3.2', 'D2.K'], net: 'LED_K' },
      { op: 'add_board', name: 'LED board', sheets: ['LED'] },
    ];
    expect(k.transact({ summary: 'LED board', ops }).status).toBe('ok');
    k.transact({ summary: 'route', ops: [{ op: 'route', board: 'LED board' }] });
    const at = (ref: string, n: string) => k.board({}, resolveBoard(k.draftDesign(), 'LED board').id).parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
    const [k1, a2] = [at('D2', '1'), at('D2', '2')];
    // a via between D2's two pads, and the main board's laid tracks untouched
    const mid = [(k1.x + a2.x) / 2, (k1.y + a2.y) / 2] as const;
    const r = k.transact({ summary: 'led', ops: [{ op: 'draw_track', board: 'LED board', from: 'R4.2', to: `D2.${a2.number}`, layer: 'F.Cu', via: [[mid[0], mid[1], 'B.Cu'], [mid[0] + 1.2, mid[1] + 2.3, 'F.Cu']] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.transact({ summary: 'route', ops: [{ op: 'route', board: 'LED board' }] });
    const b = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    expect(b.laid![0]!.laid).toBe(false);
    expect(b.laid![0]!.why).toMatch(/^no room for a via at \([\d.]+, [\d.]+\): .*D2's land pattern .*pad D2\.1 \(LED_K\) is [\d.]+ mm from it \(0\.2 mm needed\)/);
    expect(notLaid(b, 't1')).toContain("D2's land pattern");
    expect(k.board({}, resolveBoard(k.draftDesign(), 'Main').id).laid).toBeUndefined();
  });
});

/** The DRC.TRACK_NOT_LAID message of laid track `id`. */
const notLaid = (b: BoardView, id: string) => b.diagnostics.find((x) => x.code === 'DRC.TRACK_NOT_LAID' && x.message.startsWith(`${id} `))?.message ?? '';
/** get_board's laid_tracks state of `id`. */
const state = (b: BoardView, id: string) => (boardSummary(b) as { laid_tracks?: { id: string; state: string }[] }).laid_tracks?.find((t) => t.id === id)?.state ?? '';

/*
 * spiral2's VBUS (December 2026): a USB-C receptacle (HRO TYPE-C-31-M-12, VBUS on two 0.6 mm pads
 * among 0.3 mm signal pads at 0.5 mm pitch, its locating pegs' NPTH holes MH7/MH8 beside them) to a
 * P-MOSFET's source pins (SOIC-8), laid at 1.2 mm in two connections that share a point, and a thin
 * branch to a capacitor. The corner of that board, moved 30 mm left and 130 mm up.
 */
describe('a power track laid from a USB-C receptacle (spiral2)', () => {
  const cards = JSON.parse(readFileSync(new URL('./usbc-vbus.json', import.meta.url), 'utf8')) as Record<string, PartCard>;
  function board(lay: Transaction['ops']) {
    const k = new Kernel();
    const d = k.committedDesign();
    Object.assign(d.parts, cards);
    k.load(d);
    const r = k.transact({
      summary: 'usb-c',
      ops: [
        // spiral2's rules (JLCPCB's limits)
        { op: 'set_board', width_mm: 40, height_mm: 20, layers: 4, clearance_mm: 0.127, track_mm: 0.127, via_drill_mm: 0.3, via_pad_mm: 0.5 },
        { op: 'add_part', part: 'korean:TYPE-C-31-M-12', refdes: 'J2' },
        { op: 'add_part', part: 'alpha:AO4407A', refdes: 'Q1' },
        { op: 'add_part', part: 'generic:C', refdes: 'C78', params: { capacitance: '10uF', voltage: '25V', package: '0805' } },
        { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '5.1k' } },
        { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '5.1k' } },
        { op: 'add_part', part: 'generic:CONN_1x4', refdes: 'J3' },
        { op: 'connect', pins: ['J2.3', 'J2.4', 'J2.13', 'J2.14', 'Q1.1', 'Q1.2', 'Q1.3', 'C78.1'], net: 'VBUS' },
        { op: 'connect', pins: ['J2.1', 'J2.2', 'J2.15', 'J2.16', 'J2.17', 'C78.2', 'R1.2', 'R2.2', 'J3.4'], net: 'GND' },
        { op: 'connect', pins: ['J2.5', 'R1.1'], net: 'CC1' },
        { op: 'connect', pins: ['J2.12', 'R2.1'], net: 'CC2' },
        { op: 'connect', pins: ['J2.7', 'J2.9', 'J3.1'], net: 'DM' },
        { op: 'connect', pins: ['J2.8', 'J2.10', 'J3.2'], net: 'DP' },
        { op: 'connect', pins: ['Q1.5', 'Q1.6', 'Q1.7', 'Q1.8', 'J3.3'], net: '+5V' },
        { op: 'set_net', net: 'VBUS', external: true, voltage: 5, max_current: 3, loads: [{ pin: 'Q1.1', amps: 1 }, { pin: 'Q1.2', amps: 1 }, { pin: 'Q1.3', amps: 1 }] },
        { op: 'set_plane', layer: 'In1.Cu', net: 'GND' },
        { op: 'set_plane', layer: 'In2.Cu', net: '+5V' },
        { op: 'place', ref: 'J2', x_mm: 30, y_mm: 16.3, rot: 0, lock: true },
        { op: 'place', ref: 'Q1', x_mm: 6.995, y_mm: 13.8, rot: 90 },
        { op: 'place', ref: 'C78', x_mm: 27.614, y_mm: 7.4, rot: 0 },
        { op: 'place', ref: 'R1', x_mm: 24, y_mm: 4, rot: 90 },
        { op: 'place', ref: 'R2', x_mm: 36, y_mm: 4, rot: 90 },
        { op: 'place', ref: 'J3', x_mm: 16, y_mm: 3, rot: 90 },
        { op: 'add_hole', diameter_mm: 0.6, x_mm: 27.11, y_mm: 13.7 },
        { op: 'add_hole', diameter_mm: 0.6, x_mm: 32.89, y_mm: 13.7 },
        ...lay,
        { op: 'route' },
      ],
    });
    if (r.status !== 'ok') throw new Error(JSON.stringify(r));
    return k.board();
  }
  const trunk: Transaction['ops'] = [
    { op: 'draw_track', from: 'J2.3', to: 'Q1.1', layer: 'F.Cu', width_mm: 1.2, via: [[27.6, 9.6], [10.4, 9.6]] },
    { op: 'draw_track', from: 'J2.13', to: 'J2.3', layer: 'F.Cu', width_mm: 1.2, via: [[32.4, 9.6], [27.6, 9.6]] },
    { op: 'draw_track', from: 'C78.1', to: 'J2.3', layer: 'F.Cu', width_mm: 0.4 },
  ];
  const padOf = (b: BoardView, ref: string, n: string) => b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
  const fromEdge = (p: { x: number; y: number; w: number; h: number }, x: number, y: number) => Math.hypot(Math.max(Math.abs(x - p.x) - p.w / 2, 0), Math.max(Math.abs(y - p.y) - p.h / 2, 0));

  it('one straight 1.2 mm trunk with a single T at J2; narrow only within about a millimetre of the pads; nothing laid twice', () => {
    const b = board(trunk);
    expect(b.laid!.map((t) => [t.id, t.laid])).toEqual([['t1', true], ['t2', true], ['t3', true]]);
    const vbus = b.tracks.filter((t) => b.netNames[t.netId] === 'VBUS' && t.laid);
    // the trunk: 1.2 mm, every piece straight up from a VBUS pad, along y = 9.6, or the 45° into Q1.1
    const wide = vbus.filter((t) => t.width === 1.2).flatMap((t) => segmentsOf(t.pts));
    for (const [ax, ay, bx, by] of wide) {
      const along = ay === 9.6 && by === 9.6;
      const up = ax === bx && (ax === 27.6 || ax === 32.4);
      const diagonal = Math.abs(Math.abs(bx - ax) - Math.abs(by - ay)) < 1e-6 && Math.min(ax, bx) >= 8.9 && Math.max(ax, bx) <= 10.4;
      expect(along || up || diagonal).toBe(true);
    }
    // from x = 10.4 to x = 32.4 along y = 9.6, no gap
    const xs = wide.filter(([, ay, , by]) => ay === 9.6 && by === 9.6).map(([ax, , bx]) => [Math.min(ax, bx), Math.max(ax, bx)] as const).sort((p, q) => p[0] - q[0]);
    expect(xs[0]![0]).toBe(10.4);
    let reach = xs[0]![1];
    for (const [lo, hi] of xs.slice(1)) (expect(lo).toBeLessThanOrEqual(reach + 1e-6), (reach = Math.max(reach, hi)));
    expect(reach).toBe(32.4);
    // the T: J2.13's connection ends on the trunk where J2.3's stub meets it; J2.3 gets one stub
    expect(b.tracks.filter((t) => t.laid === 't2').some((t) => t.pts.at(-2) === 27.6 && t.pts.at(-1) === 9.6)).toBe(true);
    expect(vbus.filter((t) => t.pts.includes(27.6) && segmentsOf(t.pts).some(([ax, ay, bx]) => ax === 27.6 && bx === 27.6 && ay > 10))).toHaveLength(2);
    // the necks: into J2.3, J2.13 and Q1.1, each within 1.5 mm of its pad's edge
    const ends = [padOf(b, 'J2', '3'), padOf(b, 'J2', '13'), padOf(b, 'Q1', '1')];
    for (const t of vbus.filter((t) => t.width < 1.2 && t.laid !== 't3')) {
      const near = Math.min(...ends.map((p) => Math.max(...segmentsOf(t.pts).flatMap(([ax, ay, bx, by]) => [fromEdge(p, ax, ay), fromEdge(p, bx, by)]))));
      expect(near).toBeLessThanOrEqual(1.5);
    }
    // the C78 branch: straight down onto the trunk, a T, not on to J2.3
    const c78 = padOf(b, 'C78', '1');
    expect(b.tracks.filter((t) => t.laid === 't3').map((t) => t.pts)).toEqual([[c78.x, c78.y, c78.x, 9.6]]);
    // nothing laid twice, no neck on the trunk, no clearance error (the NPTH holes kept to)
    const segs = b.tracks.filter((t) => b.netNames[t.netId] === 'VBUS').flatMap((t) => segmentsOf(t.pts).map((sg) => ({ sg, w: t.width })));
    for (const [i, a] of segs.entries()) {
      for (const c of segs.slice(i + 1)) {
        const [ax, ay, bx, by] = a.sg;
        const [cx, cy, dx, dy] = c.sg;
        if (ay === by && cy === dy && ay === cy) expect(Math.min(Math.max(ax, bx), Math.max(cx, dx)) - Math.max(Math.min(ax, bx), Math.min(cx, dx))).toBeLessThanOrEqual(1e-6);
        if (ax === bx && cx === dx && ax === cx) expect(Math.min(Math.max(ay, by), Math.max(cy, dy)) - Math.max(Math.min(ay, by), Math.min(cy, dy))).toBeLessThanOrEqual(1e-6);
      }
    }
    expect(b.diagnostics.filter((x) => x.code === 'DRC.NECK' && x.message.includes('VBUS') && !x.message.includes('0.4 mm'))).toEqual([]);
    expect(b.diagnostics.filter((x) => x.severity === 'error' && x.code.startsWith('DRC.') && x.code !== 'DRC.COURTYARD_OVERLAP')).toEqual([]);
    expect(b.unrouted).toEqual([]);
  });

  it("exact: the agent's polyline as it is, the rest routed round it", () => {
    const b = board([
      { op: 'draw_track', from: 'J2.3', to: 'Q1.1', layer: 'F.Cu', width_mm: 1.2, via: [[27.6, 9.6], [10.4, 9.6]], exact: true },
      { op: 'draw_track', from: 'J2.13', to: 'J2.3', layer: 'F.Cu', width_mm: 1.2, via: [[32.4, 9.6], [27.6, 9.6]], exact: true },
      { op: 'draw_track', from: 'C78.1', to: 'J2.3', layer: 'F.Cu', width_mm: 0.4 },
    ]);
    expect(b.laid!.map((t) => [t.id, t.laid, t.exact])).toEqual([['t1', true, true], ['t2', true, true], ['t3', true, undefined]]);
    const t1 = b.tracks.filter((t) => t.laid === 't1');
    expect(t1.find((t) => t.width === 1.2)!.pts.slice(-4, -2)).toEqual([10.4, 9.6]);
    expect(b.diagnostics.filter((x) => x.severity === 'error' && x.code.startsWith('DRC.') && x.code !== 'DRC.COURTYARD_OVERLAP')).toEqual([]);
    expect(b.unrouted).toEqual([]);
  });
});
