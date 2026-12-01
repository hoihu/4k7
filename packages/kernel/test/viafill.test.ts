import { afterAll, describe, expect, it } from 'vitest';
import type { BoardView, Design } from '@4k7/schema';
import { draftToCard, registerUserParts, unregisterUserPart } from '@4k7/parts';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// Via-in-pad: a via whose hole lies in a pad is filled and capped (Via.fill), else DRC.VIA_IN_PAD_FILL.
const ops = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'via fill', ops: o as never });
  expect(r.status, JSON.stringify(r).slice(0, 400)).toBe('ok');
  k.accept();
  return r;
};
const fillDiags = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.VIA_IN_PAD_FILL');
const fabFill = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.FAB_VIA_FILL');
const holeInPad = (b: BoardView, v: BoardView['vias'][number]) =>
  b.parts.some((p) => p.pads.some((q) => Math.abs(v.x - q.x) < q.w / 2 + v.drill / 2 && Math.abs(v.y - q.y) < q.h / 2 + v.drill / 2));

const { card: epPart } = draftToCard({
  mpn: 'VIAFILLQFN',
  manufacturer: 'Test',
  description: 'test regulator with an exposed pad',
  package: { name: 'SOIC-8-EP', family: 'SOIC', pins: 8, pitch_mm: 1.27, body_mm: [3.9, 4.9], span_mm: [6, 4.9], exposed_pad_mm: [2.4, 3.1] },
  pins: [['VIN', 'pwr_in'], ['EN', 'in'], ['FB', 'in'], ['GND', 'pwr_in'], ['SW', 'pwr_out'], ['NC1', 'passive'], ['NC2', 'passive'], ['NC3', 'passive'], ['PAD', 'pwr_in']].map(([name, type], i) => ({ number: String(i + 1), name: name!, type: type as 'in' })),
});
registerUserParts([epPart!]);
afterAll(() => unregisterUserPart(epPart!.id));

describe('vias in pads are filled and capped', () => {
  it('reports a via left open in a pad once, as DRC.VIA_IN_PAD_FILL, while vias in pads are off', () => {
    const k = buck();
    ops(k, { op: 'route' }, { op: 'set_copper_mode', mode: 'drawn', keep: true });
    const pad = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V', drill_mm: 0.3, size_mm: 0.6 });
    const at = k.board().diagnostics.filter((x) => x.at && Math.hypot(x.at.x - pad.x, x.at.y - pad.y) < 0.01 && x.code.startsWith('DRC.VIA_IN_PAD'));
    expect(at.map((x) => [x.code, x.entities])).toEqual([['DRC.VIA_IN_PAD_FILL', ['C1', 'v1']]]);
  });

  it('4 layers: add_vias kind pad fills the thermal pad with filled-capped vias, and the DRC is clean', () => {
    const k = new Kernel();
    ops(
      k,
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
      { op: 'add_part', part: epPart!.id, refdes: 'U1' },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V', package: '1206' } },
      { op: 'connect', pins: ['J1.1', 'U1.VIN', 'U1.EN', 'C1.1'], net: 'VIN' },
      { op: 'connect', pins: ['J1.2', 'U1.GND', 'U1.PAD', 'C1.2'], net: 'GND' },
      { op: 'set_board', layers: 4 },
      { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9' },
      { op: 'route' },
    );
    const b = k.board();
    const mine = b.vias.filter((v) => v.inPad);
    expect(mine.length).toBe(6);
    for (const v of mine) expect(v.fill).toBe('filled-capped');
    expect(fillDiags(b)).toEqual([]);
  });

  it('the router marks the vias it puts in pads (via_in_pad) filled-capped', () => {
    const k = buck();
    ops(k, { op: 'set_board', layers: 4, via_in_pad: true }, { op: 'route' });
    const b = k.board();
    for (const v of b.vias.filter((v) => holeInPad(b, v))) expect(v.fill, `${v.x},${v.y}`).toBe('filled-capped');
    for (const v of b.vias.filter((v) => !holeInPad(b, v))) expect(v.fill).toBeUndefined();
    expect(fillDiags(b)).toEqual([]);
  });

  it('a via drawn into an SMD pad without fill is an error naming via and pad; with fill it is clean', () => {
    const k = buck();
    ops(k, { op: 'set_board', layers: 4 }, { op: 'set_copper_mode', mode: 'drawn', keep: false });
    const pad = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V' });
    const [x, ...rest] = fillDiags(k.board());
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ severity: 'error', entities: ['C1', 'v1'] });
    expect(x!.message).toMatch(/v1 \(\+12V\).*C1\.1.*fill: "filled-capped"/);
    ops(k, { op: 'erase_copper', ids: ['v1'] }, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V', fill: 'filled-capped' });
    expect(k.board().vias.find((v) => v.fill)).toBeDefined();
    expect(fillDiags(k.board())).toEqual([]);
  });

  it('a design saved without fill loads unchanged: clean unless a via sits in a pad', () => {
    const k = buck();
    ops(k, { op: 'route' });
    expect(fillDiags(k.board())).toEqual([]);
    ops(k, { op: 'set_copper_mode', mode: 'drawn' });
    const d = k.draftDesign();
    const m = new Kernel();
    m.load(d as Design);
    expect(fillDiags(m.board())).toEqual([]);
  });

  it('JLCPCB: filled vias keep to the POFV limits (hole 0.2–0.5 mm, ring 0.05 mm, 0.45 mm to other holes)', () => {
    const k = buck();
    ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, { op: 'set_copper_mode', mode: 'drawn', keep: false });
    const fill = 'filled-capped';
    // 0.3 hole, 0.6 pad, on its own: clean
    ops(k, { op: 'draw_via', at: [3, 3], net: 'GND', drill_mm: 0.3, size_mm: 0.6, fill });
    expect(fabFill(k.board())).toEqual([]);
    // hole 0.6: too big to fill
    ops(k, { op: 'draw_via', at: [3, 8], net: 'GND', drill_mm: 0.6, size_mm: 0.8, fill });
    expect(fabFill(k.board()).map((x) => x.entities)).toEqual([['v2']]);
    ops(k, { op: 'erase_copper', ids: ['v2'] });
    // two filled vias with 0.3 mm between their holes (plain vias need only 0.2)
    ops(k, { op: 'draw_via', at: [3.6, 3], net: 'GND', drill_mm: 0.3, size_mm: 0.6, fill });
    const [x, ...rest] = fabFill(k.board());
    expect(rest).toEqual([]);
    expect(x!.message).toMatch(/0\.3 mm.*0\.45 mm/);
    ops(k, { op: 'erase_copper', ids: ['v3'] });
    expect(fabFill(k.board())).toEqual([]);
    // a filled via 0.3 mm from a component hole (J1)
    const j = k.board().parts.find((p) => p.refdes === 'J1')!.pads[0]!;
    ops(k, { op: 'draw_via', at: [j.x + j.drill! / 2 + 0.3 + 0.15, j.y], net: j.netId === undefined ? 'GND' : k.draftDesign().nets[j.netId]!.name, drill_mm: 0.3, size_mm: 0.6, fill });
    expect(fabFill(k.board()).length).toBe(1);
    // no fab profile: no fab limits
    ops(k, { op: 'set_fab_profile', none: true });
    expect(fabFill(k.board())).toEqual([]);
  });

  it('2 layers, two boards and a panel: no findings on the routed fixtures; a via in a pad is flagged on its own board', () => {
    const k2 = buck();
    ops(k2, { op: 'route' });
    expect(fillDiags(k2.board())).toEqual([]);
    const p = buck();
    ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' });
    expect(fillDiags(p.board())).toEqual([]);

    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ops(k, { op: 'route', board: 'LED board' }, { op: 'route', board: 'Main' });
    expect(fillDiags(k.board({}, led))).toEqual([]);
    ops(k, { op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false });
    const pad = k.board({}, led).parts.find((q) => q.refdes === 'R4')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', board: 'LED board', at: [pad.x, pad.y], net: '+3V3' });
    expect(fillDiags(k.board({}, led)).map((x) => x.entities)).toEqual([['R4', 'v1']]);
    expect(fillDiags(k.board())).toEqual([]);
  });
});
