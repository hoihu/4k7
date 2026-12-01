import { afterAll, describe, expect, it } from 'vitest';
import type { BoardView, Design } from '@4k7/schema';
import { draftToCard, registerUserParts, unregisterUserPart } from '@4k7/parts';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// Via-in-pad: vias stay open unless filled on purpose (Via.fill); an open one in a pad is the hint DRC.VIA_IN_PAD_FILL.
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

describe('vias in pads stay open unless filled on purpose', () => {
  it('reports a via left open in a pad once, as DRC.VIA_IN_PAD (not the hint), while vias in pads are off', () => {
    const k = buck();
    ops(k, { op: 'route' }, { op: 'set_copper_mode', mode: 'drawn', keep: true });
    const pad = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V', drill_mm: 0.3, size_mm: 0.6 });
    const at = k.board().diagnostics.filter((x) => x.at && Math.hypot(x.at.x - pad.x, x.at.y - pad.y) < 0.01 && x.code.startsWith('DRC.VIA_IN_PAD'));
    expect(at.map((x) => [x.code, x.entities])).toEqual([['DRC.VIA_IN_PAD', ['C1', 'v1']]]);
  });

  const thermal = (fill?: string) => {
    const k = new Kernel();
    ops(
      k,
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
      { op: 'add_part', part: epPart!.id, refdes: 'U1' },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V', package: '1206' } },
      { op: 'connect', pins: ['J1.1', 'U1.VIN', 'U1.EN', 'C1.1'], net: 'VIN' },
      { op: 'connect', pins: ['J1.2', 'U1.GND', 'U1.PAD', 'C1.2'], net: 'GND' },
      { op: 'set_board', layers: 4 },
      { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' },
      { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9', ...(fill ? { fill } : {}) },
      { op: 'route' },
    );
    return k;
  };

  it('4 layers: add_vias kind pad leaves its thermal vias open, with a hint per via and no error', () => {
    const b = thermal().board();
    const mine = b.vias.filter((v) => v.inPad);
    expect(mine.length).toBe(6);
    for (const v of mine) expect(v.fill).toBeUndefined();
    const hints = fillDiags(b);
    expect(hints.length).toBe(6);
    for (const x of hints) expect(x).toMatchObject({ severity: 'info', entities: ['U1'] });
    expect(hints[0]!.message).toMatch(/\(GND\) is open in pad U1\.9.*fill: "filled-capped".*4 layers.*leave it open.*move it out of the pad/);
    expect(fabFill(b)).toEqual([]);
    expect(b.diagnostics.filter((x) => x.severity === 'error' && x.code.startsWith('DRC.VIA'))).toEqual([]);
  });

  it('4 layers: add_vias kind pad fill: "filled-capped" fills them, clean; the JLC limits still apply to them', () => {
    const b = thermal('filled-capped').board();
    const mine = b.vias.filter((v) => v.inPad);
    expect(mine.length).toBe(6);
    for (const v of mine) expect(v.fill).toBe('filled-capped');
    expect(fillDiags(b)).toEqual([]);
    expect(fabFill(b)).toEqual([]);
    // 0.6 mm holes are too big to fill at JLCPCB
    const k = thermal('filled-capped');
    ops(k, { op: 'remove_vias', id: 'V1' }, { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9', drill_mm: 0.6, size_mm: 0.8, pitch_mm: 1.2, fill: 'filled-capped' }, { op: 'route' });
    expect(fabFill(k.board()).length).toBeGreaterThan(0);
    // fill is for thermal vias only
    expect(k.transact({ summary: 'x', ops: [{ op: 'add_vias', kind: 'points', net: 'GND', at: [{ x_mm: 2, y_mm: 2 }], fill: 'filled-capped' }] as never }).status).not.toBe('ok');
  });

  it('the router leaves the vias it puts in pads (via_in_pad) open, as hints; a via drawn filled stays filled', () => {
    const k = buck();
    ops(k, { op: 'set_board', layers: 4, via_in_pad: true }, { op: 'route' });
    const b = k.board();
    for (const v of b.vias) expect(v.fill, `${v.x},${v.y}`).toBeUndefined();
    const inPad = b.vias.filter((v) => holeInPad(b, v)).length;
    expect(fillDiags(b).length).toBeLessThanOrEqual(inPad);
    for (const x of fillDiags(b)) expect(x.severity).toBe('info');
    // a drawn via with fill, kept while the router routes the rest
    const pad = b.parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: true }, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V', fill: 'filled-capped' }, { op: 'route' });
    expect(k.board().vias.find((v) => v.x === pad.x && v.y === pad.y)?.fill).toBe('filled-capped');
  });

  it('a via drawn into an SMD pad without fill is a hint naming via and pad; with fill (or edit_copper fill) it is clean', () => {
    const k = buck();
    ops(k, { op: 'set_board', layers: 4, via_in_pad: true }, { op: 'set_copper_mode', mode: 'drawn', keep: false });
    const pad = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V' });
    const [x, ...rest] = fillDiags(k.board());
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ severity: 'info', entities: ['C1', 'v1'] });
    expect(x!.message).toMatch(/v1 \(\+12V\).*C1\.1.*fill: "filled-capped"/);
    ops(k, { op: 'edit_copper', ids: ['v1'], fill: 'filled-capped' });
    expect(k.board().vias.find((v) => v.x === pad.x && v.y === pad.y)?.fill).toBe('filled-capped');
    expect(fillDiags(k.board())).toEqual([]);
    ops(k, { op: 'edit_copper', ids: ['v1'], fill: 'open' });
    expect(fillDiags(k.board()).length).toBe(1);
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

  it('a design saved with a filled via keeps it filled on load', () => {
    const k = buck();
    ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false });
    const pad = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V', fill: 'filled-capped' });
    const d = JSON.parse(JSON.stringify(k.draftDesign())) as Design;
    expect(d.board!.drawn!.vias[0]!.fill).toBe('filled-capped');
    const m = new Kernel();
    m.load(d);
    expect(m.draftDesign().board!.drawn!.vias[0]!.fill).toBe('filled-capped');
    expect(m.board().vias.find((v) => v.x === pad.x && v.y === pad.y)?.fill).toBe('filled-capped');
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
    ops(k, { op: 'set_board', board: 'LED board', via_in_pad: true }, { op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false });
    const pad = k.board({}, led).parts.find((q) => q.refdes === 'R4')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', board: 'LED board', at: [pad.x, pad.y], net: '+3V3' });
    expect(fillDiags(k.board({}, led)).map((x) => [x.entities, x.severity])).toEqual([[['R4', 'v1'], 'info']]);
    expect(fillDiags(k.board())).toEqual([]);
    // filled on the LED board: its hint goes, the main board is untouched
    ops(k, { op: 'edit_copper', board: 'LED board', ids: ['v1'], fill: 'filled-capped' });
    expect(fillDiags(k.board({}, led))).toEqual([]);
    expect(k.board().vias.some((v) => v.fill)).toBe(false);
  });
});
