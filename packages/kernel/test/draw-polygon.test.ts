import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// draw_polygon: a filled copper polygon on a net, stored as a drawn track with fill (issue #381).
// See docs/design/layout.md (drawn copper, the ops).
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'poly', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const refused = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'poly', ops: o as never });
  expect(r.status).toBe('rejected');
  return r.rejection!;
};
const netId = (b: BoardView, name: string) => Object.keys(b.netNames).find((id) => b.netNames[id] === name)!;
const onIds = (b: BoardView, ...ids: string[]) => b.diagnostics.filter((x) => x.entities?.some((e) => ids.includes(e)));

// J1.1 (THT, 1.7 mm square at 5, 8.73) and C1.1 (0.9 × 1.8 at 18.5, 14) on VBUS; J1.2 and C1.2 on GND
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
    { op: 'place', ref: 'C1', x_mm: 20, y_mm: 14, rot: 0, lock: true },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
  );
  return k;
}
// an L: a box round all of J1.1, a leg along y 8.2 to 9.2 to x 19, down over C1.1 to y 14.5
const L = [[3.5, 7.5], [6.5, 7.5], [6.5, 8.2], [19, 8.2], [19, 14.5], [18, 14.5], [18, 9.2], [6.5, 9.2], [6.5, 9.9], [3.5, 9.9]];

describe('draw_polygon', () => {
  it('an L on VBUS joins the two pads it overlaps (one wholly inside it), checked clear', () => {
    const k = vbus();
    const vb = netId(k.board(), 'VBUS');
    expect(k.board().unrouted.filter((u) => u.netId === vb)).toHaveLength(1);
    const r = ok(k, { op: 'draw_polygon', points: L, net: 'VBUS' });
    expect(r.results[0]!.effect).toMatch(/^polygon t1: VBUS on F\.Cu, 10 corners, [\d.]+ mm²; check: clear$/);
    const b = k.board();
    expect(b.drawn!.tracks[0]).toMatchObject({ id: 't1', fill: true, width: 0, pts: [...L.flat(), 3.5, 7.5] });
    expect(b.unrouted.filter((u) => u.netId === vb)).toEqual([]);
    expect(b.ratsnest.filter((l) => l.netId === vb)).toEqual([]);
    expect(onIds(b, 't1')).toEqual([]);
    const copper = k.query({ op: 'get_copper' }) as { tracks: { id: string; polygon?: number[][] }[] };
    expect(copper.tracks[0]).toMatchObject({ id: 't1', polygon: L });
    // taken away by its id like a track
    ok(k, { op: 'erase_copper', ids: ['t1'] });
    expect(k.board().drawn!.tracks).toEqual([]);
    expect(k.board().unrouted.filter((u) => u.netId === vb)).toHaveLength(1);
  });

  it('a track of another net across it is a short, and so is a via inside it', () => {
    const k = vbus();
    ok(k, { op: 'draw_polygon', points: L, net: 'VBUS' }, { op: 'draw_track', net: 'GND', from: [12, 5], to: [12, 12], width_mm: 0.3 });
    const s = k.board().diagnostics.filter((x) => x.code === 'DRC.SHORT');
    expect(s.some((x) => x.entities?.includes('t1') && x.entities.includes('t2'))).toBe(true);
    ok(k, { op: 'erase_copper', ids: ['t2'] }, { op: 'draw_via', net: 'GND', at: [18.5, 11.5] });
    const v = k.board().diagnostics.filter((x) => x.code === 'DRC.SHORT' || x.code === 'DRC.CLEARANCE');
    expect(v.some((x) => x.entities?.includes('t1'))).toBe(true);
  });

  it('refuses a polygon that crosses itself, one with no area, an unknown net, router copper', () => {
    const k = vbus();
    expect(refused(k, { op: 'draw_polygon', points: [[10, 2], [14, 6], [14, 2], [10, 6]], net: 'VBUS' }).code).toBe('INVALID_OP');
    expect(refused(k, { op: 'draw_polygon', points: [[10, 2], [12, 2], [14, 2]], net: 'VBUS' }).code).toBe('INVALID_OP');
    expect(refused(k, { op: 'draw_polygon', points: [[10, 2], [12, 2], [14, 4]], net: 'NOPE' }).code).toBe('NET_UNKNOWN');
    ok(k, { op: 'set_copper_mode', mode: 'router' });
    expect(refused(k, { op: 'draw_polygon', points: L, net: 'VBUS' }).code).toBe('BOARD_INVALID');
  });

  it('moves whole with edit_copper, keeps its shape when a part on it moves, refuses a width', () => {
    const k = vbus();
    ok(k, { op: 'draw_polygon', points: L, net: 'VBUS' });
    ok(k, { op: 'edit_copper', ids: ['t1'], move: [0.5, 0] });
    expect(k.board().drawn!.tracks[0]!.pts).toEqual([...L.flat(), 3.5, 7.5].map((v, i) => (i % 2 ? v : v + 0.5)));
    expect(refused(k, { op: 'edit_copper', ids: ['t1'], width_mm: 1 }).code).toBe('INVALID_OP');
    ok(k, { op: 'place', ref: 'C1', x_mm: 20, y_mm: 15, rot: 0, lock: true });
    expect(k.board().drawn!.tracks[0]!.pts).toEqual([...L.flat(), 3.5, 7.5].map((v, i) => (i % 2 ? v : v + 0.5)));
  });

  it('neither tapers nor is tapered to: a track ending at its first corner keeps its round end', () => {
    const k = vbus();
    ok(k, { op: 'draw_polygon', points: L, net: 'VBUS' });
    expect(refused(k, { op: 'edit_copper', ids: ['t1'], taper_mm: 1 }).code).toBe('INVALID_OP');
    const r = ok(k, { op: 'draw_track', net: 'VBUS', from: [3.5, 7.5], to: [3.5, 3], width_mm: 1, taper_mm: 1 });
    expect(r.results[0]!.effect).toMatch(/nothing to taper/);
    expect(k.board().drawn!.tracks.every((t) => !t.taper)).toBe(true);
  });

  it('goes into the Gerbers as a region and into KiCad as a filled gr_poly on its net', async () => {
    const k = vbus();
    ok(k, { op: 'draw_polygon', points: L, net: 'VBUS' });
    const b = k.board();
    const { boardNetDesign, checkFabSet, fabFiles, gerbers, kicadBoard, readFabFiles } = await import('@4k7/fab');
    const g = gerbers(b, 'poly').find((f) => f.name.endsWith('F_Cu.gbr'))!.content;
    // read back, the files join J1.1 and C1.1 through it (files without it: VBUS open)
    const check = (v: BoardView) => checkFabSet(readFabFiles(fabFiles(v, 'poly')), boardNetDesign(b), { fresh: true })!.findings.filter((f) => f.nets.includes('VBUS'));
    expect(check(b)).toEqual([]);
    expect(check({ ...b, tracks: [] }).map((f) => f.kind)).toContain('open');
    expect(g).toMatch(/G36\*\nX3500000Y\d+D02\*\nX6500000Y\d+D01\*\nX6500000Y\d+D01\*\nX19000000Y\d+D01\*/);
    const pcb = kicadBoard(b, 'poly').pcb;
    const poly = pcb.match(/\(gr_poly[\s\S]*?\(uuid/g)!.find((p) => p.includes('(xy 119 '))!;
    expect(poly).toMatch(/\(fill (yes|solid)\)/);
    expect(poly).toMatch(/\(layer "?F\.Cu"?\)/);
    expect(poly).toMatch(/\(net "VBUS"\)/);
    expect(poly.match(/\(xy /g)).toHaveLength(10);
  });

  it('holds per board on twoBoards: on the LED board, the main board untouched', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' }, { op: 'draw_polygon', points: [[6, 1.5], [9.5, 1.5], [9.5, 2.5], [6, 3]], net: 'LED_A', board: 'LED board' });
    const b = k.board({}, led);
    expect(b.drawn!.tracks.map((t) => [t.fill, t.pts])).toEqual([[true, [6, 1.5, 9.5, 1.5, 9.5, 2.5, 6, 3, 6, 1.5]]]);
    expect(b.diagnostics.filter((x) => ['DRC.SHORT', 'DRC.CLEARANCE'].includes(x.code))).toEqual([]);
    expect(k.board().drawn).toBeUndefined();
  });
  // issue #451: a filled polygon has no width (stored 0 wide); the fab's narrowest track is not its rule
  describe('against a fab profile', () => {
    const issueL = [[3.3, 7.3], [12, 7.3], [12, 11.55], [7.4, 11.55], [7.4, 8.4], [3.3, 8.4]];
    const withCollinear = [[3.3, 7.3], [8, 7.3], [12, 7.3], [12, 11.55], [7.4, 11.55], [7.4, 8.4], [3.3, 8.4]];
    const fabCodes = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.FAB_TRACK');
    for (const [name, pts] of [['the L', issueL], ['the L with a collinear corner', withCollinear]] as const) {
      it(`${name} checks clear of DRC.FAB_TRACK, at once and on the board`, () => {
        const k = vbus();
        ok(k, { op: 'set_fab_profile', preset: 'jlcpcb' });
        const r = ok(k, { op: 'draw_polygon', points: pts, net: 'VBUS' });
        expect(r.results[0]!.effect).not.toMatch(/FAB_TRACK/);
        expect(fabCodes(k.board())).toEqual([]);
      });
    }
    it('a drawn track below the fab minimum is still flagged', () => {
      const k = vbus();
      ok(k, { op: 'set_fab_profile', preset: 'jlcpcb' });
      const r = ok(k, { op: 'draw_track', net: 'VBUS', from: [5, 8.73], to: [12, 8.73], width_mm: 0.05 });
      expect(r.results[0]!.effect).toMatch(/DRC\.FAB_TRACK/);
      expect(fabCodes(k.board()).length).toBeGreaterThan(0);
    });
    it('the L on the second board of twoBoards checks clear', () => {
      const k = twoBoards();
      const led = resolveBoard(k.draftDesign(), 'LED board').id;
      ok(k, { op: 'set_fab_profile', preset: 'jlcpcb', board: 'LED board' }, { op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' });
      const r = ok(k, { op: 'draw_polygon', points: [[6, 1.5], [9.5, 1.5], [9.5, 3.5], [8.4, 3.5], [8.4, 2.6], [6, 2.6]], net: 'LED_A', board: 'LED board' });
      expect(r.results[0]!.effect).not.toMatch(/FAB_TRACK/);
      expect(fabCodes(k.board({}, led))).toEqual([]);
    });
  });
});
