import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { boardNetDesign, checkExportFiles, fabFiles, panelFabFiles } from '@4k7/fab';
import type { BoardView, Design } from '@4k7/schema';
import { buck, twoBoards } from '../../../packages/kernel/test/fixtures.ts';
import { fabExportWarning } from '../src/lib/fabExportWarning.ts';

// What the export asks before it downloads files whose read-back has findings. See docs/design/fab-check.md.
const ops = (k: Kernel, ...o: unknown[]) => k.transact({ summary: 'test', ops: o as never });
const jlc4 = () => {
  const k = buck();
  expect(ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, { op: 'set_plane', layer: 'In1.Cu', net: 'GND' }, { op: 'route' }).status).toBe('ok');
  return k;
};
/** The files made and read back as the export does (one read for the netlist check and the holes), and its warning. */
const exportWarning = (b: BoardView, panel = false) => {
  const files = panel ? panelFabFiles(b, 'test') : fabFiles(b, 'test');
  return fabExportWarning(checkExportFiles(files, boardNetDesign(b, panel ? b.panel : undefined), b.fab?.limits ?? {}), null, b, panel);
};

describe('the warning before the production files are exported', () => {
  it('lists a via\'s thin ring in the files, its layers and sizes, with what to do about it', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
    const d = k.draftDesign();
    const bd = d.board!;
    const m = new Kernel();
    m.load({ ...d, board: { ...bd, drawn: { ...bd.drawn!, vias: bd.drawn!.vias.map((v) => (Math.hypot(v.x - 21.8, v.y - 3) < 0.01 ? { ...v, drill: 0.5, pad: 0.55 } : v)) } } } as Design);
    expect(exportWarning(m.board())).toEqual({
      lines: ['FAB.HOLE_RING at 21.8, 3 mm: the via (+3V3): its 0.5 mm hole has a 0.025 mm copper ring on F.Cu, In1.Cu, In2.Cu, B.Cu; JLCPCB needs 0.05 mm.'],
      advice: ['Thin ring: the hole has too little copper round it to be drilled safely. Raise the via pad or lower the via drill under Design rules (a pin: its footprint\'s pad), and export again.'],
    });
  }, 120_000);

  it('lists a thin ring on every copy of a panel once, saying so', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_panel' }, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
    const d = k.draftDesign();
    const bd = d.board!;
    const m = new Kernel();
    m.load({ ...d, board: { ...bd, drawn: { ...bd.drawn!, vias: bd.drawn!.vias.map((v) => (Math.hypot(v.x - 21.8, v.y - 3) < 0.01 ? { ...v, drill: 0.5, pad: 0.55 } : v)) } } } as Design);
    expect(m.board().panel?.copies.length).toBe(4);
    expect(exportWarning(m.board(), true)?.lines).toEqual(['FAB.HOLE_RING: the via (+3V3): its 0.5 mm hole has a 0.025 mm copper ring on F.Cu, In1.Cu, In2.Cu, B.Cu; JLCPCB needs 0.05 mm (on all 4 copies).']);
  }, 120_000);

  it('lists a via in a pad the files leave open, with what to do about it, only beside another finding', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: true }).status).toBe('ok');
    const pad = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    expect(ops(k, { op: 'draw_via', at: [pad.x, pad.y], net: '+12V', drill_mm: 0.3, size_mm: 0.6 }).status).toBe('ok');
    // a hint: it does not ask on its own
    expect(exportWarning(k.board())).toBeNull();
    // listed, with what to do, when something else is asked about
    const b = k.board();
    const w = exportWarning({ ...b, fab: { ...b.fab!, limits: { ...b.fab!.limits, holeToCopperInner: 0.5 } } })!;
    expect(w.lines.some((l) => l.startsWith(`FAB.VIA_IN_PAD_OPEN at ${pad.x}, ${pad.y} mm: the via (+12V) with a 0.3 mm hole, not in the filled-vias list, is open in pad C1.1 (F.Cu, F.Mask)`))).toBe(true);
    expect(w.advice).toContain('Via in a pad left open (a hint): its hole draws some of the joint\'s solder. Fill and cap it (JLCPCB charges extra on 4 layers), leave it open (vias are tented and get no paste), or move it out of the pad; the layout\'s checks list it as DRC.VIA_IN_PAD_FILL.');
  }, 120_000);

  it('lists copper too near a via\'s wall on tight rules', () => {
    const b = jlc4().board();
    const strict = { ...b, fab: { ...b.fab!, limits: { ...b.fab!.limits, holeToCopperInner: 0.5 } } };
    const w = exportWarning(strict);
    expect(w?.lines.length).toBeGreaterThan(0);
    expect(w!.lines[0]).toMatch(/^FAB\.HOLE_COPPER at [\d.]+, [\d.]+ mm: the via \(.+\): its 0\.3 mm hole has other copper 0\.3[45]\d* mm from its wall on In\d\.Cu(, In\d\.Cu)?; JLCPCB needs 0\.5 mm\.$/);
    expect(w!.advice).toEqual(['Copper near a hole: the drill may cut into it and join it to the hole. Give the hole more clearance there, or route again so the planes are cut round it.']);
  }, 120_000);

  it('says nothing for a routed 4-layer and 2-layer board, both boards of a design of two and a panel', () => {
    expect(exportWarning(jlc4().board())).toBeNull();
    const two = buck();
    expect(ops(two, { op: 'route' }).status).toBe('ok');
    expect(exportWarning(two.board())).toBeNull();
    const k = twoBoards();
    for (const { id, name } of k.boardList()) {
      expect(ops(k, { op: 'route', board: name }).status).toBe('ok');
      expect(exportWarning(k.board({}, id)), id).toBeNull();
    }
    const p = buck();
    expect(ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' }).status).toBe('ok');
    expect(exportWarning(p.board(), true)).toBeNull();
  }, 240_000);

  it('asks too when the files could not be checked, and explains a short', () => {
    const b = buck().board();
    expect(fabExportWarning(null, 'out of memory', b)).toEqual({ lines: ['The files could not be checked (out of memory).'], advice: ['Nothing is known about their copper: look at them in Tools → Gerber viewer before you order.'] });
    const short = { kind: 'short', nets: ['+5V', 'GND'], text: 'GND and +5V are joined in the files', layer: 'F.Cu', at: { x: 5, y: 7 }, area: [4, 6, 6, 8], pads: [] } as const;
    const c = { findings: [short], found: 1, total: 1, notFound: [], openInDesign: 0, copper: {}, nets: 2, layers: ['F.Cu'], holes: 0, resolution: 0.02, ms: 1 };
    const w = fabExportWarning(c, null, b);
    expect(w?.lines).toEqual([`FAB.SHORT at 5, ${b.outline.h - 7} mm: GND and +5V are joined in the files`]);
    expect(w?.advice).toEqual(['Short: two nets touch in the files\' copper and would be joined on the boards made. Move or reroute the copper at the spot (Tools → Gerber viewer shows it).']);
    expect(fabExportWarning(null, null, b)).toBeNull();
  });
});
