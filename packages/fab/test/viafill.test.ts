import { afterAll, describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { draftToCard, registerUserParts, unregisterUserPart } from '@4k7/parts';
import { Kernel } from '@4k7/kernel';
import { resolveBoard } from '../../kernel/src/boards.ts';
import { boardNetDesign, checkExportFiles, drill, fabDiagnostics, fabFiles, filledViaFiles, fileMarks, gerbers, panelFabFiles, readExcellon, readFabFiles, readFilledVias, readGerber } from '../src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// Vias filled and capped on purpose (Via.fill): the notes ask for it, a reference list names them. Open vias (the default) get neither.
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
const FILL = 'filled-capped';
function board(viaInPad: boolean, layers = 4, fill?: string): BoardView {
  return kernel(viaInPad, layers, fill).board();
}
function kernel(viaInPad: boolean, layers = 4, fill?: string): Kernel {
  const k = new Kernel();
  ops(
    k,
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
    { op: 'add_part', part: epPart!.id, refdes: 'U1' },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V', package: '1206' } },
    { op: 'connect', pins: ['J1.1', 'U1.VIN', 'U1.EN', 'C1.1'], net: 'VIN' },
    { op: 'connect', pins: ['J1.2', 'U1.GND', 'U1.PAD', 'C1.2'], net: 'GND' },
    { op: 'set_board', layers, width_mm: 30, height_mm: 20 },
    ...(viaInPad ? [{ op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9', ...(fill ? { fill } : {}) }] : []),
    { op: 'route' },
  );
  return k;
}
const file = (fs: { name: string; content: string }[], end: string) => fs.find((f) => f.name.endsWith(end))?.content;
const hits = (excellon: string) => readExcellon(excellon).holes.map((o) => `${o.x.toFixed(3)},${o.y.toFixed(3)}`).sort();
const listed = (txt: string) => readFilledVias(txt).map((o) => `${o.x.toFixed(3)},${o.y.toFixed(3)}`).sort();
const unfilled = (b: BoardView): BoardView => ({ ...b, vias: b.vias.map(({ fill: _, ...v }) => v) });

describe('fab files ask for the vias filled on purpose to be filled and capped', () => {
  it('4 layers, fill opted in: the notes name the count, hole and JLCPCB option; a reference drill file lists exactly those vias; the main drill file keeps them all', () => {
    const b = board(true, 4, FILL);
    const filled = b.vias.filter((v) => v.fill === 'filled-capped');
    expect(filled.length).toBe(6);
    const fs = fabFiles(b, 'ep');
    const notes = file(fs, '-fab-notes.txt')!;
    expect(notes).toContain(`VIAS IN PADS\n  Via-in-pad: 6 vias epoxy filled and capped (POFV, IPC-4761 type VII), hole Ø${filled[0]!.drill} mm. Order option at JLCPCB: Via Covering = Epoxy Filled & Capped.`);
    expect(notes).toContain('Via Covering: Epoxy Filled & Capped');
    const ref = file(fs, 'ep-filled-vias.txt')!;
    expect(ref).toMatch(/^# .*Reference only/m);
    const at = (v: { x: number; y: number }) => `${v.x.toFixed(3)},${(b.outline.h - v.y).toFixed(3)}`;
    expect(listed(ref)).toEqual(filled.map(at).sort());
    // a plain list: no fab or viewer reads it as a second plated drill layer
    expect(fs.filter((f) => f.name.endsWith('.drl')).map((f) => f.name)).toEqual(['ep-PTH.drl']);
    const set = readFabFiles(fs);
    expect(set.files.filter((f) => f.layer.kind === 'drill').map((f) => f.name)).toEqual(['ep-PTH.drl']);
    expect(set.skipped).toContain('ep-filled-vias.txt');
    const pth = hits(file(fs, '-PTH.drl')!);
    for (const v of b.vias) expect(pth).toContain(at(v));
    // the main drill file is the one the board without fill gets
    expect(file(fs, '-PTH.drl')).toBe(drill(unfilled(b), true, { project: 'ep' }));
  });

  it('without filled vias (thermal vias left open by default too): no notes section, no reference file, the files as before', () => {
    const open4 = board(true);
    expect(open4.vias.filter((v) => v.inPad).length).toBe(6);
    for (const b of [board(false), buck().board(), open4, board(true, 2)]) {
      const fs = fabFiles(b, 'ep');
      expect(fs.some((f) => f.name.includes('filled-vias'))).toBe(false);
      expect(file(fs, '-fab-notes.txt')).not.toMatch(/VIAS IN PADS|Via Covering|POFV/);
    }
    // the same board with its fill taken away writes the files it wrote before, less the reference and the notes' lines
    const b = board(true, 4, FILL);
    const plain = fabFiles(unfilled(b), 'ep');
    const filled = fabFiles(b, 'ep').filter((f) => !f.name.endsWith('-filled-vias.txt'));
    expect(filled.map((f) => f.name)).toEqual(plain.map((f) => f.name));
    for (const [i, f] of filled.entries()) if (!f.name.endsWith('-fab-notes.txt')) expect(f.content, f.name).toBe(plain[i]!.content);
  });

  it('capped vias stay tented on the mask and get no paste', () => {
    const b = board(true, 4, FILL);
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
    const b2 = board(true, 2, FILL);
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
    expect(listed(file(fabFiles(led, 'led'), 'led-filled-vias.txt')!)).toEqual([`3.000,${(led.outline.h - 3).toFixed(3)}`]);
    expect(fabFiles(main, 'main').some((f) => f.name.includes('filled-vias'))).toBe(false);
    expect(file(fabFiles(main, 'main'), '-fab-notes.txt')).not.toContain('POFV');

    const k3 = new Kernel();
    ops(k3, { op: 'add_part', part: epPart!.id, refdes: 'U1' }, { op: 'connect', pins: ['U1.GND', 'U1.PAD'], net: 'GND' }, { op: 'set_board', layers: 4, width_mm: 15, height_mm: 12 }, { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9', fill: FILL }, { op: 'set_panel' });
    const p = k3.board();
    const copies = p.panel!.copies.length;
    expect(copies).toBeGreaterThan(1);
    const pf = panelFabFiles(p, 'ep');
    expect(file(pf, '-fab-notes.txt')).toContain(`Via-in-pad: ${6 * copies} vias epoxy filled`);
    expect(listed(file(pf, 'ep-panel-filled-vias.txt')!).length).toBe(6 * copies);
    // the same panel with its thermal vias left open: neither
    ops(k3, { op: 'remove_vias', id: 'V1' }, { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9' });
    const po = panelFabFiles(k3.board(), 'ep');
    expect(po.some((f) => f.name.includes('filled-vias'))).toBe(false);
    expect(file(po, '-fab-notes.txt')).not.toMatch(/VIAS IN PADS|Via Covering|POFV/);
  });
});

// The export's read-back holds the vias in pads of the files against the filled list (FAB.VIA_IN_PAD_OPEN).
describe('the files say which vias in pads are filled', () => {
  const check = (b: BoardView, fs = fabFiles(b, 'ep')) => checkExportFiles(fs, boardNetDesign(b), b.fab?.limits ?? {});
  const open = (b: BoardView, fs?: { name: string; content: string }[]) => fabDiagnostics(check(b, fs), b).filter((d) => d.code === 'FAB.VIA_IN_PAD_OPEN');

  it('4 layers: the thermal vias, filled and listed, give no finding', () => {
    const b = board(true, 4, FILL);
    expect(check(b)!.viasInPads).toEqual([]);
  }, 60_000);

  it('4 layers: thermal vias left open are a hint each, as the board\'s own check says', () => {
    const b = board(true);
    const ds = open(b);
    expect(ds.length).toBe(6);
    for (const d of ds) expect(d.severity).toBe('info');
    expect(b.diagnostics.filter((d) => d.code === 'DRC.VIA_IN_PAD_FILL').map((d) => d.severity)).toEqual(Array(6).fill('info'));
  }, 60_000);

  it('a via drawn into an SMD pad without fill is named with its spot and the pad\'s layers', () => {
    const k = kernel(true, 4, FILL);
    ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: true });
    const c1 = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [c1.x, c1.y], net: 'VIN', drill_mm: 0.3, size_mm: 0.6 });
    const b = k.board();
    expect(b.diagnostics.some((d) => d.code === 'DRC.VIA_IN_PAD')).toBe(true);
    const [d, ...rest] = open(b);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ severity: 'info', at: { x: c1.x, y: c1.y }, entities: ['C1.1', 'net:VIN'] });
    expect(d!.message).toBe('Production files: the via (VIN) with a 0.3 mm hole, not in the filled-vias list, is open in pad C1.1 (F.Cu, F.Mask): its hole draws some of the joint\'s solder. Fill and cap it (fill: "filled-capped"; JLCPCB charges extra for POFV on 4 layers), leave it open (vias are tented on the mask and get no paste of their own), or move it out of the pad.');
  }, 60_000);

  it('the Gerber viewer marks the open via in the pad on the pad\'s layers, and none of the filled ones', () => {
    const k = kernel(true, 4, FILL);
    ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: true });
    const c1 = k.board().parts.find((p) => p.refdes === 'C1')!.pads.find((q) => q.number === '1')!;
    ops(k, { op: 'draw_via', at: [c1.x, c1.y], net: 'VIN', drill_mm: 0.3, size_mm: 0.6 });
    const b = k.board();
    // (the files the viewer opens, with the filled list the export writes beside them)
    const marks = fileMarks(check(b, [...gerbers(b, 'ep'), ...filledViaFiles(b, 'ep')]), b);
    expect(marks.map((m) => [m.code, m.at, m.layers])).toEqual([['FAB.VIA_IN_PAD_OPEN', { x: c1.x, y: Math.round((b.outline.h - c1.y) * 1000) / 1000 }, ['F.Cu', 'F.Mask']]]);
  }, 60_000);

  it('files edited after export: a via dropped from the filled list is a finding', () => {
    const b = board(true, 4, FILL);
    const fs = fabFiles(b, 'ep').map((f) => (f.name.endsWith('-filled-vias.txt') ? { ...f, content: f.content.replace(/\n[\d.]+ [\d.]+ [\d.]+\n/, '\n') } : f));
    expect(open(b, fs).length).toBe(1);
    // and without the list at all, every one of them
    expect(open(b, fs.filter((f) => !f.name.endsWith('.txt'))).length).toBe(6);
  }, 60_000);

  it('2 layers, two boards and a panel: no finding', () => {
    expect(check(board(true, 2, FILL))!.viasInPads).toEqual([]);
    expect(check(buck().board())!.viasInPads).toEqual([]);
    const k = twoBoards();
    ops(k, { op: 'route', board: 'LED board' }, { op: 'route', board: 'Main' });
    for (const { id } of k.boardList()) expect(check(k.board({}, id))?.viasInPads ?? [], id).toEqual([]);
    const k3 = new Kernel();
    ops(k3, { op: 'add_part', part: epPart!.id, refdes: 'U1' }, { op: 'connect', pins: ['U1.GND', 'U1.PAD'], net: 'GND' }, { op: 'set_board', layers: 4, width_mm: 15, height_mm: 12 }, { op: 'add_vias', kind: 'pad', ref: 'U1', pad: '9', fill: FILL }, { op: 'set_panel' });
    const p = k3.board();
    expect(checkExportFiles(panelFabFiles(p, 'ep'), boardNetDesign(p, p.panel), {})!.viasInPads).toEqual([]);
  }, 120_000);
});
