import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import type { BoardView, Design } from '@4k7/schema';
import { boardNetDesign, checkHoleRings, gerbers, panelBoard, readFabFiles, type RingFinding } from '../src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// The copper ring round every plated hole, measured in the files themselves. See docs/design/fab-check.md.
const JLC = { viaRing: 0.05, pthRing: 0.15 };
const xy = (x: number, y: number) => `X${Math.round(x * 1e6)}Y${Math.round(y * 1e6)}`;
const copper = (n: number, pos: string, ...body: string[]) => ({
  name: `L${n}.gbr`,
  content: [`%TF.FileFunction,Copper,L${n},${pos}*%`, '%FSLAX46Y46*%', '%MOMM*%', '%ADD10C,0.600000*%', '%ADD11C,0.300000*%', '%ADD12C,0.400000*%', ...body, 'M02*'].join('\n'),
});
const drill = (d: number, ...holes: [number, number][]) => ({
  name: 'PTH.drl',
  content: ['M48', '; PLATED holes', 'METRIC,TZ', `T1C${d.toFixed(3)}`, '%', 'G90', 'G05', 'T1', ...holes.map(([x, y]) => `X${x.toFixed(3)}Y${y.toFixed(3)}`), 'M30'].join('\n'),
});
const check = (files: { name: string; content: string }[], ...rest: Parameters<typeof checkHoleRings> extends [unknown, unknown, ...infer R] ? R : never) => checkHoleRings(readFabFiles(files), JLC, ...rest);
const brief = (f: RingFinding[]) => f.map((x) => `${x.code} ${x.layer}`);

describe('the ring round every plated hole, read from the files', () => {
  it('passes a good via: 0.6 pad on a 0.3 drill on both sides', () => {
    expect(check([copper(1, 'Top', 'D10*', `${xy(5, 5)}D03*`), copper(2, 'Bot', 'D10*', `${xy(5, 5)}D03*`), drill(0.3, [5, 5])])).toEqual([]);
  });

  it('measures an eccentric drill exactly: the offset and the ring left on the thin side', () => {
    // the hole 0.13 mm off the 0.6 pad's centre: ring 0.3 − 0.15 − 0.13 = 0.02
    const f = check([copper(1, 'Top', 'D10*', `${xy(5, 5)}D03*`), drill(0.3, [5.13, 5])]);
    expect(brief(f)).toEqual(['OFFSET F.Cu', 'RING F.Cu']);
    expect(f[0]!.measured).toBeCloseTo(0.13, 6);
    expect(f[1]).toMatchObject({ x: 5.13, y: 5, drill: 0.3, required: 0.05, rule: 'via' });
    expect(f[1]!.measured).toBeCloseTo(0.02, 6);
  });

  it('gives a zero ring where the pad is the drill', () => {
    const f = check([copper(1, 'Top', 'D11*', `${xy(5, 5)}D03*`), drill(0.3, [5, 5])]);
    expect(f).toMatchObject([{ code: 'RING', layer: 'F.Cu', measured: 0, required: 0.05 }]);
  });

  it('names the inner layer where the pad is missing', () => {
    const pad = ['D10*', `${xy(5, 5)}D03*`];
    const f = check([copper(1, 'Top', ...pad), copper(2, 'Inr'), copper(3, 'Inr', ...pad), copper(4, 'Bot', ...pad), drill(0.3, [5, 5])]);
    expect(f).toMatchObject([{ code: 'NO_PAD', layer: 'In1.Cu', x: 5, y: 5 }]);
  });

  it('measures a via in a plane on the raster: clean, and the plane\'s cut-out edge when it comes close', () => {
    const plane = ['G36*', `${xy(0, 0)}D02*`, `${xy(10, 0)}D01*`, `${xy(10, 10)}D01*`, `${xy(0, 10)}D01*`, `${xy(0, 0)}D01*`, 'G37*'];
    expect(check([copper(1, 'Top', ...plane), drill(0.3, [5, 5])])).toEqual([]);
    // a clear square whose edge is 0.18 mm from the hole's centre: ring 0.03 on that side
    const cut = ['%LPC*%', 'G36*', `${xy(5.18, 4)}D02*`, `${xy(7, 4)}D01*`, `${xy(7, 6)}D01*`, `${xy(5.18, 6)}D01*`, `${xy(5.18, 4)}D01*`, 'G37*', '%LPD*%'];
    const [f, ...rest] = check([copper(1, 'Top', ...plane, ...cut), drill(0.3, [5, 5])]);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ code: 'RING', layer: 'F.Cu', required: 0.05 });
    expect(Math.abs(f!.measured - 0.03)).toBeLessThan(0.01); // the raster's 5 µm cells
  });

  it('holds a hole at a design pad to the component-hole ring, others to the via ring', () => {
    const files = [copper(1, 'Top', 'D12*', `${xy(5, 5)}D03*`), drill(0.3, [5, 5])];
    expect(check(files)).toEqual([]); // ring 0.05: a via's is enough
    const pad = { name: 'J1.1', net: 'VIN', x: 5, y: 5, w: 0.4, h: 0.4, shape: 'round' as const, layers: ['F.Cu'], drill: 0.3 };
    expect(check(files, { pads: [pad], vias: [] })).toMatchObject([{ code: 'RING', required: 0.15, rule: 'pth', pad: 'J1.1', net: 'VIN' }]);
  });
});

/* the files 4k7 writes */

const filesOf = (b: BoardView) => readFabFiles(gerbers(b, 'x'));
const ops = (k: Kernel, ...o: unknown[]) => k.transact({ summary: 'test', ops: o as never });
const jlc4 = () => {
  const k = buck();
  expect(ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }).status).toBe('ok');
  return k;
};

describe('the ring in the files 4k7 writes', () => {
  it('finds nothing on a routed 4-layer board with a plane, nor on a 2-layer one', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_plane', layer: 'In1.Cu', net: 'GND' }, { op: 'route' }).status).toBe('ok');
    const b = k.board();
    expect(b.vias.length).toBeGreaterThan(0);
    expect(checkHoleRings(filesOf(b), JLC, boardNetDesign(b))).toEqual([]);
    const two = buck();
    expect(ops(two, { op: 'route' }).status).toBe('ok');
    expect(checkHoleRings(filesOf(two.board()), JLC, boardNetDesign(two.board()))).toEqual([]);
  });

  it('finds the plane solid round its own vias: the full pad ring and copper past it, no relief', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_plane', layer: 'In1.Cu', net: 'GND' }, { op: 'route' }).status).toBe('ok');
    const b = k.board();
    const d = boardNetDesign(b);
    const gnd = d.vias.filter((v) => v.net === 'GND');
    expect(gnd.length).toBeGreaterThan(0);
    const ring = Math.min(...b.vias.map((v) => (v.pad - v.drill) / 2));
    const onGnd = (f: RingFinding) => f.layer === 'In1.Cu' && gnd.some((v) => Math.hypot(v.x - f.x, v.y - f.y) < 1e-3);
    // at least the pad's ring round every via's hole
    expect(checkHoleRings(filesOf(b), { viaRing: ring, pthRing: 0 }, d)).toEqual([]);
    // the plane alone (the vias' flashes taken out, so the ring is measured on the raster): copper
    // 0.1 mm past the pad all round each GND via, no relief gap
    const set = filesOf(b);
    const plane = { ...set, files: set.files.map((f) => (f.layer.id !== 'In1.Cu' ? f : { ...f, objects: f.objects.filter((o) => !(o.dark && o.kind === 'flash' && d.vias.some((v) => { const s = o.parts[0]!.shape; return s.k === 'circle' && Math.hypot(s.x - v.x, s.y - v.y) < 1e-3; }))) })) };
    expect(checkHoleRings(plane, { viaRing: ring + 0.1, pthRing: 0 }, d).filter(onGnd)).toEqual([]);
  });

  it('flags a 0.55 / 0.5 via on every copper layer: 0.025 against 0.05', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
    const d = k.draftDesign();
    const m = new Kernel();
    const bd = d.board!;
    m.load({ ...d, board: { ...bd, drawn: { ...bd.drawn!, vias: bd.drawn!.vias.map((v) => ({ ...v, drill: 0.5, pad: 0.55 })) } } } as Design);
    const b = m.board();
    const f = checkHoleRings(filesOf(b), JLC, boardNetDesign(b));
    expect(brief(f)).toEqual(['RING F.Cu', 'RING In1.Cu', 'RING In2.Cu', 'RING B.Cu']);
    for (const x of f) {
      expect(x).toMatchObject({ rule: 'via', net: '+3V3', drill: 0.5, required: 0.05 });
      expect(x.measured).toBeCloseTo(0.025, 6);
    }
  });

  it('keeps a via pad on every inner layer, even where nothing connects to it there', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
    const b = k.board();
    expect(b.layers).toEqual(['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu']);
    // no track, and the inner layers' planes are GND and +12V: the +3V3 via stands in their antipads
    expect(b.tracks).toEqual([]);
    expect(b.zones.some((z) => b.netNames[z.netId] === '+3V3')).toBe(false);
    // a pad missing from a layer would be NO_PAD there; the full pad's ring passes on all four
    expect(checkHoleRings(filesOf(b), { viaRing: (b.vias[0]!.pad - b.vias[0]!.drill) / 2 - 1e-6, pthRing: 0 }, boardNetDesign(b))).toEqual([]);
    expect(checkHoleRings(filesOf(b), { viaRing: (b.vias[0]!.pad - b.vias[0]!.drill) / 2 + 0.01, pthRing: 0 }, boardNetDesign(b)).map((f) => f.layer)).toEqual(b.layers);
  });

  it('finds nothing on either board of a design of two, nor on a panel', () => {
    const k = twoBoards();
    for (const { id, name } of k.boardList()) {
      expect(ops(k, { op: 'route', board: name }).status).toBe('ok');
      const b = k.board({}, id);
      expect(b.parts.length).toBeGreaterThan(0);
      expect(checkHoleRings(filesOf(b), JLC, boardNetDesign(b)), id).toEqual([]);
    }
    const p = buck();
    expect(ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' }).status).toBe('ok');
    const b = p.board();
    const set = readFabFiles(gerbers(panelBoard(b, b.panel!), 'x', b.panel));
    expect(set.files.find((f) => f.layer.kind === 'drill')!.holes.length).toBeGreaterThan(b.panel!.copies.length);
    expect(checkHoleRings(set, JLC, boardNetDesign(b, b.panel))).toEqual([]);
  });
});
