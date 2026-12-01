import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import type { BoardView, Design, GerberViewInfo, SheetView } from '@4k7/schema';
import { boardNetDesign, checkExportFiles, fabDiagnostics, filledViaFiles, gerbers, mergeFindings, panelBoard } from '../../fab/src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';
import { boardViewInfo, fileFindingLines, formatDesignContext, formatView, schematicViewInfo } from '../src/index.ts';

const sym = (refdes: string, x: number, y: number, unit?: string) => ({ refdes, componentId: refdes, ...(unit ? { unit } : {}), bbox: { x, y, w: 400, h: 300 } });
// two pages side by side, 11000 × 8000 mils each
const sheet = {
  name: 'Power',
  bbox: { x: 0, y: 0, w: 22000, h: 8000 },
  pages: [
    { number: 2, rect: { x: 0, y: 0, w: 11000, h: 8000 } },
    { number: 3, rect: { x: 11000, y: 0, w: 11000, h: 8000 } },
  ],
  symbols: [sym('U1', 1000, 1000), sym('C2', 1600, 1000), sym('R10', 3000, 3000), sym('U3', 10800, 1000, 'B'), sym('R2', 1700, 1000)],
} as unknown as SheetView;

const base = {
  summary: { name: 'x', sheets: ['Power'], pages: 2, components: [], nets: [], counts: { errors: 0, warnings: 0, infos: 0, waived: 0, drawing: 0 }, ledger: 0, waivers: 0 },
  diagnostics: [],
  ledger: [],
  selection: [],
};

describe('the sheets in the design state', () => {
  const lineOf = (sheets: string[], on: string[]) =>
    formatDesignContext({ ...base, summary: { ...base.summary, sheets, components: on.map((sheet, i) => ({ refdes: `R${i + 1}`, part: 'generic:R', value: '1k', sheet })) } }).split('\n')[1];

  it('marks the empty ones, which can be taken away', () => {
    expect(lineOf(['Main', 'MCU', 'LEDs'], ['Main', 'LEDs'])).toBe('name: x; sheets: Main, MCU (empty), LEDs; pages: 2');
  });

  it('does not mark the only sheet, which stays', () => {
    expect(lineOf(['Main'], [])).toBe('name: x; sheets: Main; pages: 2');
  });
});

describe('the user\'s view', () => {
  it('lists the parts in a zoomed schematic area and gives it in page coordinates', () => {
    const v = schematicViewInfo(sheet, { x: 500, y: 500, w: 11000, h: 2000 });
    expect(v.whole).toBe(false);
    expect(v.parts).toEqual(['C2', 'R2', 'U1', 'U3B']);
    expect(v.partly).toEqual([]);
    expect(v.pages).toEqual([
      { number: 2, rect: { x: 500, y: 500, w: 10500, h: 2000 } },
      { number: 3, rect: { x: 0, y: 500, w: 500, h: 2000 } },
    ]);
    const t = formatView(v);
    expect(t).toContain('<view kind="schematic" sheet="Power" zoomed="yes">');
    expect(t).toContain('page 2 x 500–11000, y 500–2500; page 3 x 0–500, y 500–2500');
    expect(t).toContain('parts in view: C2 R2 U1 U3B');
    expect(t).toContain('get_schematic_image with area: true');
  });

  it('names the parts the edge cuts', () => {
    const v = schematicViewInfo(sheet, { x: 1300, y: 900, w: 500, h: 500 });
    expect(v.parts).toEqual([]);
    expect(v.partly).toEqual(['C2', 'R2', 'U1']);
    expect(formatView(v)).toContain('no whole part in view');
  });

  it('says so when the whole sheet is shown, without listing every part', () => {
    const t = formatView(schematicViewInfo(sheet, { x: -100, y: -500, w: 22200, h: 9000 }));
    expect(t).toContain('zoomed="no"');
    expect(t).toContain('the whole sheet (pages 2, 3)');
    expect(t).not.toContain('parts in view');
  });

  it('gives a zoomed board area in mm with the parts in it', () => {
    const part = (refdes: string, x: number, y: number) => ({ refdes, componentId: refdes, courtyard: { x, y, w: 2, h: 1 } });
    const board = { outline: { w: 50, h: 40 }, parts: [part('U1', 10, 10), part('C1', 13, 10), part('J1', 40, 30), { ...part('H1', 11, 11), componentId: 'hole:1' }] } as unknown as BoardView;
    const v = boardViewInfo(board, { x: 8.04, y: 8, w: 9.5, h: 6.33 });
    expect(v.parts).toEqual(['C1', 'U1']);
    const t = formatView(v);
    expect(t).toContain('<view kind="board" zoomed="yes">');
    expect(t).toContain('x 8–17.5, y 8–14.3 mm');
    expect(t).toContain('get_board_image with area: true');
    expect(boardViewInfo(board, { x: -3, y: -3, w: 56, h: 46 }).whole).toBe(true);
  });

  it('gives the production files the user looks at in the Gerber viewer, and the call that shows them', () => {
    const v: GerberViewInfo = { view: 'gerbers', source: 'files', title: 'spiral2-fab.zip', rect: { x: 10, y: 5, w: 20.5, h: 12 }, whole: false, below: true, layers: ['F.Cu', 'F.Mask', 'PTH'], hidden: ['B.Cu'] };
    const t = formatView(v);
    expect(t).toContain('<view kind="gerbers" zoomed="yes">');
    expect(t).toContain('files the user opened (spiral2-fab.zip), seen from below (mirrored)');
    expect(t).toContain('layers shown: F.Cu F.Mask PTH; switched off: B.Cu');
    expect(t).toContain("x 10–30.5, y 5–17 mm (the files' coordinates, y up); view_gerbers with area: true shows it");
    expect(formatView({ ...v, whole: true, source: 'board', below: false })).toContain("the Gerber viewer (Tools): this board's production files\nlayers shown: F.Cu F.Mask PTH; switched off: B.Cu\nall of them in view");
    // the netlist check of the files, and the finding the user picked
    const checked = formatView({ ...v, check: 'netlist check against this board: 1 short', focused: 'GND and +3V3 are joined in the files: C13.2 (GND) touches U2.2 (+3V3) on F.Cu' });
    expect(checked).toContain('view_gerbers with area: true shows it\nnetlist check against this board: 1 short\nthe finding the user picked: GND and +3V3 are joined in the files: C13.2 (GND) touches U2.2 (+3V3) on F.Cu\n</view>');
  });

  it('gives the cut through the box the user looks at, and the render that shows it', () => {
    const t = formatView({ view: 'enclosure', axis: 'y', at_mm: 13.7, removed: '-', opened: false });
    expect(t).toBe('<view kind="enclosure">\nthe box cut open across y: the plane y = 13.7 mm (board coordinates); the −y half cut away\nrender_enclosure section: { axis: "y", at_mm: 13.7 } shows this plane\n</view>');
    const moved = formatView({ view: 'enclosure', axis: 'x', at_mm: 4, removed: '+', opened: true });
    expect(moved).toContain('the plane x = 4 mm (board coordinates); the +x half cut away; the pieces lifted apart');
  });

  it('travels in the design context after the selection; an Optimize scope replaces it', () => {
    const view = schematicViewInfo(sheet, { x: 500, y: 500, w: 3000, h: 2000 });
    const t = formatDesignContext({ ...base, selection: ['R10'], view });
    expect(t.indexOf('<selection>')).toBeLessThan(t.indexOf('<view'));
    expect(formatDesignContext({ ...base, view: null })).not.toContain('<view');
  });
});

// view_gerbers lists the files' findings of the holes as Layout → Checks lists them. See docs/design/fab-check.md.
describe('the findings of the holes in view_gerbers', () => {
  const ops = (k: Kernel, ...o: unknown[]) => expect(k.transact({ summary: 'test', ops: o as never }).status).toBe('ok');
  const jlc4 = () => {
    const k = buck();
    ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, { op: 'set_plane', layer: 'In1.Cu', net: 'GND' }, { op: 'route' });
    return k;
  };
  /** A drawn via at (21.8, 3) made 0.5 / 0.55: a 0.025 mm ring (`panel`: in a panel). */
  const thinVia = (panel = false) => {
    const k = jlc4();
    ops(k, ...(panel ? [{ op: 'set_panel' }] : []), { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' });
    const d = k.draftDesign();
    const m = new Kernel();
    m.load({ ...d, board: { ...d.board!, drawn: { ...d.board!.drawn!, vias: d.board!.drawn!.vias.map((v) => (Math.hypot(v.x - 21.8, v.y - 3) < 0.01 ? { ...v, drill: 0.5, pad: 0.55 } : v)) } } } as Design);
    return m.board();
  };
  /** The lines as the app gives them for the files the viewer opens (gerberViewer.fromBoard). */
  const lines = (b: BoardView, panel = false) => {
    const pb = panel ? panelBoard(b, b.panel!) : b;
    const c = checkExportFiles([...gerbers(pb, 'x', panel ? b.panel : undefined), ...filledViaFiles(pb, 'x')], boardNetDesign(b, panel ? b.panel : undefined), b.fab?.limits ?? {});
    return fileFindingLines(mergeFindings([], fabDiagnostics({ ...c!, findings: [] }, b), panel ? b : undefined));
  };

  it('gives a via\'s thin ring in one line: code, spot, layers, what is wrong', () => {
    expect(lines(thinVia())).toEqual([
      'File check of the holes (1; positions in board coordinates, y down from the top edge, as Layout → Checks gives them):',
      '- FAB.HOLE_RING at 21.80, 3.00: the via (+3V3): its 0.5 mm hole has a 0.025 mm copper ring on F.Cu, In1.Cu, In2.Cu, B.Cu; JLCPCB needs 0.05 mm.',
    ]);
  }, 120_000);

  it('gives a panel\'s once, on all its copies', () => {
    const b = thinVia(true);
    expect(lines(b, true)).toEqual([
      expect.stringMatching(/^File check of the holes \(1;/),
      `- FAB.HOLE_RING at 21.80, 3.00: the via (+3V3): its 0.5 mm hole has a 0.025 mm copper ring on F.Cu, In1.Cu, In2.Cu, B.Cu; JLCPCB needs 0.05 mm (on all ${b.panel!.copies.length} copies).`,
    ]);
  }, 120_000);

  it('adds nothing for clean files: 4 and 2 layers, a design of two boards, a panel', () => {
    expect(lines(jlc4().board())).toEqual([]);
    const two = buck();
    ops(two, { op: 'route' });
    expect(lines(two.board())).toEqual([]);
    const k = twoBoards();
    for (const { id, name } of k.boardList()) {
      ops(k, { op: 'route', board: name });
      expect(lines(k.board({}, id)), id).toEqual([]);
    }
    const p = buck();
    ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' });
    expect(lines(p.board(), true)).toEqual([]);
  }, 240_000);

  it('lists the first 20 and counts the rest', () => {
    const ds = Array.from({ length: 23 }, (_, i) => ({ code: 'FAB.HOLE_COPPER', severity: 'warning' as const, message: `Production files: hole ${i}.`, entities: [], at: { x: i, y: 1 } }));
    const t = fileFindingLines(ds);
    expect(t.length).toBe(22);
    expect(t[1]).toBe('- FAB.HOLE_COPPER at 0.00, 1.00: hole 0.');
    expect(t.at(-1)).toBe('- and 3 more.');
  });
});
