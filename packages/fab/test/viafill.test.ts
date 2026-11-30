import { afterAll, describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { draftToCard, registerUserParts, unregisterUserPart } from '@4k7/parts';
import { Kernel } from '@4k7/kernel';
import { resolveBoard } from '../../kernel/src/boards.ts';
import { drill, fabFiles, gerbers, panelFabFiles, readExcellon, readGerber } from '../src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// Vias in pads are filled and capped (Via.fill): the notes ask for it, a reference drill file lists them.
const { card: epPart } = draftToCard({
  mpn: 'VIAFILLFAB',
  manufacturer: 'Test',
  description: 'test regulator with an exposed pad',
  package: { name: 'SOIC-8-EP', family: 'SOIC', pins: 8, pitch_mm: 1.27, body_mm: [3.9, 4.9], span_mm: [6, 4.9], exposed_pad_mm: [2.4, 3.1] },
  pins: [['VIN', 'pwr_in'], ['EN', 'in'], ['FB', 'in'], ['GND', 'pwr_in'], ['SW', 'pwr_out'], ['NC1', 'passive'], ['NC2', 'passive'], ['NC3', 'passive'], ['PAD', 'pwr_in']].map(([name, type], i) => ({ number: String(i + 1), name: name!, type: type as 'in' })),
});
registerUserParts([epPart!]);
afterAll(() => unregisterUserPart(epPart!.id));

const ops = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'via fill', ops: o as never });
  expect(r.status, JSON.stringify(r).slice(0, 400)).toBe('ok');
  k.accept();
};
function board(viaInPad: boolean, layers = 4): BoardView {
  const k = new Kernel();
  ops(
    k,
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
    { op: 'add_part', part: epPart!.id, refdes: 'U1' },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V', package: '1206' } },
    { op: 'connect', pins: ['J1.1', 'U1.VIN', 'U1.EN', 'C1.1'], net: 'VIN' },
    { op: 'connect', pins: ['J1.2', 'U1.GND', 'U1.PAD', 'C1.2'], net: 'GND' },
    { op: 'set_board', layers, width_mm: 30, height_mm: 20 },
    ...(viaInPad ? [{ op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9' }] : []),
    { op: 'route' },
  );
  return k.board();
}
const file = (fs: { name: string; content: string }[], end: string) => fs.find((f) => f.name.endsWith(end))?.content;
const hits = (excellon: string) => readExcellon(excellon).holes.map((o) => `${o.x.toFixed(3)},${o.y.toFixed(3)}`).sort();
const unfilled = (b: BoardView): BoardView => ({ ...b, vias: b.vias.map(({ fill: _, ...v }) => v) });

describe('fab files ask for the vias in pads to be filled and capped', () => {
  it('4 layers: the notes name the count, hole and JLCPCB option; a reference drill file lists exactly those vias; the main drill file keeps them all', () => {
    const b = board(true);
    const filled = b.vias.filter((v) => v.fill === 'filled-capped');
    expect(filled.length).toBe(6);
    const fs = fabFiles(b, 'ep');
    const notes = file(fs, '-fab-notes.txt')!;
    expect(notes).toContain(`VIAS IN PADS\n  Via-in-pad: 6 vias epoxy filled and capped (POFV, IPC-4761 type VII), hole Ø${filled[0]!.drill} mm. Order option at JLCPCB: Via Covering = Epoxy Filled & Capped.`);
    expect(notes).toContain('Via Covering: Epoxy Filled & Capped');
    const ref = file(fs, 'ep-filled-vias.drl')!;
    expect(ref).toMatch(/; Reference only/);
    const at = (v: { x: number; y: number }) => `${v.x.toFixed(3)},${(b.outline.h - v.y).toFixed(3)}`;
    expect(hits(ref)).toEqual(filled.map(at).sort());
    const pth = hits(file(fs, '-PTH.drl')!);
    for (const v of b.vias) expect(pth).toContain(at(v));
    // the main drill file is the one the board without fill gets
    expect(file(fs, '-PTH.drl')).toBe(drill(unfilled(b), true, { project: 'ep' }));
  });

  it('without vias in pads: no notes section, no reference file, the files as before', () => {
    for (const b of [board(false), buck().board()]) {
      const fs = fabFiles(b, 'ep');
      expect(fs.some((f) => f.name.includes('filled-vias'))).toBe(false);
      expect(file(fs, '-fab-notes.txt')).not.toMatch(/VIAS IN PADS|Via Covering|POFV/);
    }
    // the same board with its fill taken away writes the files it wrote before, less the reference and the notes' lines
    const b = board(true);
    const plain = fabFiles(unfilled(b), 'ep');
    const filled = fabFiles(b, 'ep').filter((f) => !f.name.endsWith('-filled-vias.drl'));
    expect(filled.map((f) => f.name)).toEqual(plain.map((f) => f.name));
    for (const [i, f] of filled.entries()) if (!f.name.endsWith('-fab-notes.txt')) expect(f.content, f.name).toBe(plain[i]!.content);
  });

  it('capped vias stay tented on the mask and get no paste', () => {
    const b = board(true);
    const gs = gerbers(b, 'ep');
    const filled = b.vias.filter((v) => v.fill);
    for (const side of ['F_Mask', 'B_Mask', 'F_Paste', 'B_Paste']) {
      const g = readGerber(file(gs, `${side}.gbr`)!);
      for (const v of filled) {
        const y = b.outline.h - v.y;
        // no via-sized opening or paste dot on a via
        const at = (o: (typeof g.objects)[number]) => Math.abs((o.box[0] + o.box[2]) / 2 - v.x) < 1e-3 && Math.abs((o.box[1] + o.box[3]) / 2 - y) < 1e-3 && o.box[2] - o.box[0] < 1;
        expect(g.objects.some(at), `${side} ${v.x},${v.y}`).toBe(false);
      }
    }
    // the exposed pad's opening and paste are the same with the vias as without them
    const plain = gerbers(unfilled(b), 'ep');
    for (const side of ['F_Mask', 'B_Mask', 'F_Paste', 'B_Paste']) expect(file(gs, `${side}.gbr`)).toBe(file(plain, `${side}.gbr`));
  });

  it('2 layers, two boards and a panel: only the boards with filled vias get the line and the file; a panel counts every copy', () => {
    const b2 = board(true, 2);
    const n2 = b2.vias.filter((v) => v.fill).length;
    expect(n2).toBeGreaterThan(0);
    expect(file(fabFiles(b2, 'ep'), '-fab-notes.txt')).toContain(`Via-in-pad: ${n2} vias epoxy filled`);

    const k = twoBoards();
    ops(k, { op: 'route', board: 'LED board' }, { op: 'route', board: 'Main' });
    ops(k, { op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false });
    ops(k, { op: 'draw_via', board: 'LED board', at: [3, 3], net: '+3V3', drill_mm: 0.3, size_mm: 0.6, fill: 'filled-capped' });
    const led = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    const main = k.board();
    expect(file(fabFiles(led, 'led'), '-fab-notes.txt')).toContain('Via-in-pad: 1 via epoxy filled and capped (POFV, IPC-4761 type VII), hole Ø0.3 mm.');
    expect(hits(file(fabFiles(led, 'led'), 'led-filled-vias.drl')!)).toEqual([`3.000,${(led.outline.h - 3).toFixed(3)}`]);
    expect(fabFiles(main, 'main').some((f) => f.name.includes('filled-vias'))).toBe(false);
    expect(file(fabFiles(main, 'main'), '-fab-notes.txt')).not.toContain('POFV');

    const k3 = new Kernel();
    ops(k3, { op: 'add_part', part: epPart!.id, refdes: 'U1' }, { op: 'connect', pins: ['U1.GND', 'U1.PAD'], net: 'GND' }, { op: 'set_board', layers: 4, width_mm: 15, height_mm: 12 }, { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9' }, { op: 'set_panel' });
    const p = k3.board();
    const copies = p.panel!.copies.length;
    expect(copies).toBeGreaterThan(1);
    const pf = panelFabFiles(p, 'ep');
    expect(file(pf, '-fab-notes.txt')).toContain(`Via-in-pad: ${6 * copies} vias epoxy filled`);
    expect(hits(file(pf, 'ep-panel-filled-vias.drl')!).length).toBe(6 * copies);
  });
});
