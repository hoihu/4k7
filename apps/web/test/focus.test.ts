import { describe, expect, it } from 'vitest';
import type { BoardView, Diagnostic, FocusHint, SheetView } from '@4k7/schema';
import { chooseFocusView, padBoardRect, padSchematicRect, resolveBoardFocus, resolveSchematicFocus } from '../src/lib/focus.ts';
import { buck, twoBoards } from '../../../packages/kernel/test/fixtures.ts';

describe('kernel focus hints on hunks and ledger entries', () => {
  it('populates focus hints on component, net, board, waiver and constraint hunks', () => {
    const k = buck();
    const r = k.transact({
      summary: 'layout edits',
      ops: [
        { op: 'set_param', ref: 'C1', params: { capacitance: '22uF' } },
        { op: 'set_net', net: '+3V3', track_mm: 0.6 },
        { op: 'set_board', width_mm: 60, height_mm: 40, layers: 4 },
        { op: 'place', ref: 'C1', x_mm: 15, y_mm: 20, lock: true },
        { op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3 },
        { op: 'constrain', kind: 'left_of', a: 'C1', b: 'U1' },
        { op: 'constrain', kind: 'note', value: 'general note' },
        { op: 'add_waiver', code: 'DRC.NECK', entities: ['t1421'], reason: 'pad neck' },
        { op: 'add_waiver', code: 'ERC.PIN_UNCONNECTED', entities: ['U1.EN'], reason: 'internal pull-up' },
      ],
    });
    expect(r.status).toBe('ok');

    const hunks = k.proposal()!.hunks;
    const byKind = (kind: string) => hunks.filter((h) => h.kind === kind);

    const comp = byKind('component')[0]!;
    expect(comp.focus).toMatchObject({ view: 'either', refs: ['C1'] });
    expect(comp.focus!.sheet).toBeTruthy();

    const net = byKind('net')[0]!;
    expect(net.focus).toMatchObject({ view: 'either', net: net.entityId });

    const brd = hunks.find((h) => h.id === 'board:board')!;
    expect(brd.focus).toEqual({ view: 'board', board: 'b_1' });

    const neck = byKind('waiver').find((h) => h.title === 'waive DRC.NECK')!;
    expect(neck.focus).toEqual({ view: 'board', waiver: neck.entityId, entities: ['t1421'] });

    const erc = byKind('waiver').find((h) => h.title === 'waive ERC.PIN_UNCONNECTED')!;
    expect(erc.focus).toEqual({ view: 'schematic', waiver: erc.entityId, entities: ['U1.EN'] });

    const pos = byKind('constraint').find((h) => h.title.startsWith('position(C1)'))!;
    expect(pos.focus).toMatchObject({ view: 'board', refs: ['C1'], boardAt: { x: 15, y: 20 } });

    const near = byKind('constraint').find((h) => h.title.startsWith('near(C1,'))!;
    expect(near.focus).toMatchObject({ view: 'board', entities: ['C1', 'U1.2'] });

    const left = byKind('constraint').find((h) => h.title.startsWith('left_of(C1, U1)'))!;
    expect(left.focus).toMatchObject({ view: 'schematic', refs: ['C1', 'U1'] });

    // a note without a component has no canvas location
    const note = byKind('constraint').find((h) => h.title.includes('general note'))!;
    expect(note.focus).toBeUndefined();

    // Inspector's Ledger tab receives the same structured focus hints
    const ledger = k.state().ledger;
    expect(ledger.find((l) => l.text.startsWith('position(C1)'))?.focus).toMatchObject({ view: 'board', refs: ['C1'] });
    expect(ledger.find((l) => l.text.startsWith('left_of(C1, U1)'))?.focus).toMatchObject({ view: 'schematic', refs: ['C1', 'U1'] });
    expect(ledger.find((l) => l.text.includes('general note'))?.focus).toBeUndefined();
  });

  it('gives board-specific focus hints on multi-board designs and sheet/drawing hunks', () => {
    const k = twoBoards();
    // take over the schematic drawing first so a later move records only the moved symbol
    expect(k.transact({ summary: 'arrange', ops: [{ op: 'place_symbol', ref: 'U1', page: 1, x: 4000, y: 4000 }] }).status).toBe('ok');
    k.accept();

    const r = k.transact({
      summary: 'second board and drawing',
      ops: [
        { op: 'set_param', ref: 'R4', params: { resistance: '2.2k' } },
        { op: 'add_waiver', code: 'DRC.VIA_IN_PAD', entities: ['D2', 'v7'], reason: 'thermal drop via in pad' },
        { op: 'place_symbol', ref: 'J1', page: 1, x: 1500, y: 6500 },
        { op: 'set_package_defaults', resistor: '0402' },
        { op: 'set_paper', size: 'A3' },
      ],
    });
    expect(r.rejection).toBeUndefined();
    expect(r.status).toBe('ok');
    const hunks = k.proposal()!.hunks;
    const ledBoardId = k.state().boards.find((b) => b.name === 'LED board')!.id;

    expect(hunks.find((h) => h.title.startsWith('R4'))?.focus).toMatchObject({ view: 'either', refs: ['R4'], board: ledBoardId });
    expect(hunks.find((h) => h.kind === 'waiver')?.focus).toMatchObject({ view: 'board', board: ledBoardId, entities: ['D2', 'v7'] });
    expect(hunks.find((h) => h.kind === 'drawing')?.focus).toMatchObject({ view: 'schematic', refs: ['J1'] });
    expect(hunks.find((h) => h.id === 'board:packages')?.focus).toBeUndefined();
    expect(hunks.find((h) => h.id === 'board:paper')?.focus).toEqual({ view: 'schematic' });
  });

  it('gives room constraints their board rectangle', () => {
    const k = buck();
    const r = k.transact({
      summary: 'describe and room',
      ops: [
        { op: 'describe', overview: 'Buck', blocks: [{ title: 'Power', refs: ['U1', 'C1'], text: 'Input stage' }] },
        { op: 'constrain', kind: 'room', block: 'Power', rect: { x: 5, y: 8, w: 20, h: 15 } },
      ],
    });
    expect(r.status).toBe('ok');
    const room = k.state().ledger.find((l) => l.text.startsWith('room("Power")'))!;
    expect(room.focus).toMatchObject({ view: 'board', block: 'Power', boardRect: { x: 5, y: 8, w: 20, h: 15 } });
  });
});

describe('chooseFocusView', () => {
  const board = {
    parts: [{ refdes: 'C1', pads: [{ netId: 'n1' }] }],
    tracks: [],
    vias: [],
    ratsnest: [],
    zones: [],
  } as unknown as BoardView;

  it('honours board-only and schematic-only hints regardless of current view', () => {
    expect(chooseFocusView({ view: 'board' }, 'sch', board, 'b_1')).toBe('lay');
    expect(chooseFocusView({ view: 'schematic' }, 'lay', board, 'b_1')).toBe('sch');
  });

  it('keeps either-view hints in the current workspace, falling back to schematic when absent from the board', () => {
    expect(chooseFocusView({ view: 'either', refs: ['C1'] }, 'lay', board, 'b_1')).toBe('lay');
    expect(chooseFocusView({ view: 'either', refs: ['C1'] }, 'sch', board, 'b_1')).toBe('sch');
    // component with no footprint is missing from board.parts: fall back to schematic
    expect(chooseFocusView({ view: 'either', refs: ['U9'] }, 'lay', board, 'b_1')).toBe('sch');
    expect(chooseFocusView({ view: 'either', net: 'n1' }, 'lay', board, 'b_1')).toBe('lay');
    expect(chooseFocusView({ view: 'either', net: 'n_other' }, 'lay', board, 'b_1')).toBe('sch');
    // non-canvas views default to schematic
    expect(chooseFocusView({ view: 'either', refs: ['C1'] }, 'parts', board, 'b_1')).toBe('sch');
  });
});

describe('resolveSchematicFocus', () => {
  const k = twoBoards();
  const state = k.state();
  const sheets = state.view.sheets;

  it('switches to the right sheet and frames a component with padding', () => {
    const res = resolveSchematicFocus({ view: 'either', refs: ['D2'] }, sheets, 0, []);
    expect(res).not.toBeNull();
    expect(sheets[res!.sheetIndex]!.name).toBe('LED');
    expect(res!.refs).toEqual(['D2']);
    expect(res!.rect!.w).toBeGreaterThanOrEqual(2400);
    expect(res!.rect!.h).toBeGreaterThanOrEqual(1600);
  });

  it('rings a specific pin named by an ERC waiver', () => {
    const diags: Diagnostic[] = [{ code: 'ERC.PIN_UNCONNECTED', severity: 'warning', message: 'EN open', entities: ['U1.EN'], waivedBy: 'w_1' }];
    const res = resolveSchematicFocus({ view: 'schematic', waiver: 'w_1', entities: ['U1.EN'] }, sheets, 0, diags);
    expect(res).not.toBeNull();
    expect(res!.refs).toEqual(['U1']);
    expect(res!.pin).not.toBeNull();
    const u1 = sheets[res!.sheetIndex]!.symbols.find((s) => s.refdes === 'U1')!;
    const en = u1.pins.find((p) => p.name === 'EN')!;
    expect(res!.pin).toEqual({ x: en.x, y: en.y });
  });

  it('frames a net and highlights its netId', () => {
    const sw = sheets[0]!.labels.find((l) => l.text === 'SW')?.netId ?? sheets[0]!.wires[0]!.netId;
    const res = resolveSchematicFocus({ view: 'either', net: sw }, sheets, 0, []);
    expect(res).not.toBeNull();
    expect(res!.netId).toBe(sw);
    expect(res!.rect).not.toBeNull();
  });

  it('fits the whole sheet for a sheet-level hint and highlights blocks when named', () => {
    const fakeSheet: SheetView = {
      ...sheets[0]!,
      blocks: [{ title: 'Buck', rect: { x: 1000, y: 1000, w: 3000, h: 2000 } }],
    };
    const blk = resolveSchematicFocus({ view: 'schematic', block: 'Buck' }, [fakeSheet], 0, []);
    expect(blk!.blockRect).toEqual({ x: 1000, y: 1000, w: 3000, h: 2000 });
    expect(blk!.rect).toEqual(padSchematicRect({ x: 1000, y: 1000, w: 3000, h: 2000 }));

    const whole = resolveSchematicFocus({ view: 'schematic', sheet: sheets[1]!.id }, sheets, 0, []);
    expect(whole).toEqual({ sheetIndex: 1, rect: null, refs: [], netId: null, pin: null, blockRect: null });
  });
});

describe('resolveBoardFocus', () => {
  const board = {
    outline: { w: 110, h: 150 },
    layers: ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'],
    netNames: { n1: '+5V', n2: 'GND', n3: 'SW' },
    parts: [
      {
        componentId: 'c_u1',
        refdes: 'U1',
        x: 50,
        y: 60,
        side: 'top',
        courtyard: { x: 40, y: 50, w: 20, h: 20 },
        pads: [
          { number: '1', x: 42, y: 55, w: 1.2, h: 0.6, netId: 'n1', layers: ['F.Cu'] },
          { number: '2', x: 42, y: 57, w: 1.2, h: 0.6, netId: 'n3', layers: ['F.Cu'] },
        ],
      },
      {
        componentId: 'c_c3',
        refdes: 'C3',
        x: 36,
        y: 55,
        side: 'bottom',
        courtyard: { x: 34.5, y: 54, w: 3, h: 2 },
        pads: [{ number: '1', x: 35, y: 55, w: 0.9, h: 1.0, netId: 'n1', layers: ['B.Cu'] }],
      },
    ],
    tracks: [
      { id: 't1421', netId: 'n1', layer: 'B.Cu', width: 0.25, pts: [80, 110, 82, 110, 83, 111] },
      { netId: 'n3', layer: 'F.Cu', width: 0.4, pts: [42, 57, 48, 57] },
    ],
    vias: [{ id: 'v42', netId: 'n2', x: 42, y: 55, drill: 0.3, pad: 0.6 }],
    drawn: {
      tracks: [{ id: 't1421', netId: 'n1', layer: 'B.Cu', width: 0.25, pts: [80, 110, 82, 110, 83, 111] }],
      vias: [{ id: 'v42', netId: 'n2', x: 42, y: 55, drill: 0.3, pad: 0.6 }],
    },
    zones: [],
    ratsnest: [],
    keepouts: [{ id: 'k1', bounds: [10, 10, 25, 20], layers: ['F.Cu', 'B.Cu'] }],
    graphics: [{ id: 'g1', bounds: [90, 5, 100, 12] }],
    diagnostics: [
      { code: 'DRC.NECK', severity: 'warning', message: 'Track t1421 neck', at: { x: 80, y: 110 }, entities: ['t1421'], waivedBy: 'w_neck' },
      { code: 'DRC.VIA_IN_PAD', severity: 'warning', message: 'Via v42 in U1', at: { x: 42, y: 55 }, entities: ['U1', 'v42'], waivedBy: 'w_vip' },
      { code: 'DRC.FAB_MASK_WEB', severity: 'warning', message: 'U1.1 and U1.2 web', at: { x: 42, y: 56 }, entities: ['U1'], waivedBy: 'w_web' },
    ],
  } as unknown as BoardView;

  it('zooms tightly onto a waived DRC.NECK drawn track and enables its layer', () => {
    const res = resolveBoardFocus({ view: 'board', waiver: 'w_neck', entities: ['t1421'] }, board);
    expect(res).not.toBeNull();
    expect(res!.trackIds).toEqual(['t1421']);
    expect(res!.layers).toEqual(['B.Cu']);
    expect(res!.spot).toEqual({ x: 80, y: 110 });
    expect(res!.rect!.w).toBeCloseTo(10, 1);
    expect(res!.rect!.x).toBeLessThan(80);
    expect(res!.rect!.x + res!.rect!.w).toBeGreaterThan(83);
  });

  it('zooms tightly onto a waived DRC.VIA_IN_PAD via instead of the whole large IC', () => {
    const res = resolveBoardFocus({ view: 'board', waiver: 'w_vip', entities: ['U1', 'v42'] }, board);
    expect(res).not.toBeNull();
    expect(res!.viaIds).toEqual(['v42']);
    expect(res!.refs).toEqual(['U1']);
    expect(res!.spot).toEqual({ x: 42, y: 55 });
    expect(res!.rect!.w).toBeCloseTo(10, 1);
  });

  it('zooms tightly onto the exact pad spot for DRC.FAB_MASK_WEB', () => {
    const res = resolveBoardFocus({ view: 'board', waiver: 'w_web', entities: ['U1'] }, board);
    expect(res).not.toBeNull();
    expect(res!.refs).toEqual(['U1']);
    expect(res!.spot).toEqual({ x: 42, y: 56 });
    expect(res!.rect!.w).toBeCloseTo(10, 1);
  });

  it('highlights and frames a net on the board', () => {
    const res = resolveBoardFocus({ view: 'either', net: 'n3' }, board);
    expect(res).not.toBeNull();
    expect(res!.netId).toBe('n3');
    expect(res!.rect!.x).toBeLessThan(42);
    expect(res!.rect!.x + res!.rect!.w).toBeGreaterThan(48);
  });

  it('fits the whole board for a board hunk', () => {
    const res = resolveBoardFocus({ view: 'board', board: 'b_1' }, board);
    expect(res).toEqual({ rect: null, refs: [], netId: null, trackIds: [], viaIds: [], layers: [], spot: null, area: null });
  });

  it('frames a room rectangle and a pin-level near constraint', () => {
    const room = resolveBoardFocus({ view: 'board', block: 'Power', boardRect: { x: 10, y: 12, w: 18, h: 14 } }, board);
    expect(room!.area).toEqual({ x: 10, y: 12, w: 18, h: 14 });
    expect(room!.rect).toEqual(padBoardRect({ x: 10, y: 12, w: 18, h: 14 }, board.outline));

    const near = resolveBoardFocus({ view: 'board', entities: ['C3', 'U1.1'] }, board);
    expect(near!.refs).toEqual(['C3', 'U1']);
    expect(near!.spot).toEqual({ x: 42, y: 55 });
    // frames C3 (x=34.5..37.5) and pad U1.1 (x=42), NOT U1's far edge at x=60
    expect(near!.rect!.w).toBeLessThan(20);
  });

  it('frames keepouts and silkscreen graphics by id', () => {
    expect(resolveBoardFocus({ view: 'board', entities: ['k1'] }, board)!.area).toEqual({ x: 10, y: 10, w: 15, h: 10 });
    expect(resolveBoardFocus({ view: 'board', entities: ['g1'] }, board)!.area).toEqual({ x: 90, y: 5, w: 10, h: 7 });
  });

  it('marks needsRouted when a routed-only waiver is checked on a placed-stage board', () => {
    const placed: BoardView = { ...board, tracks: [], vias: [], drawn: undefined, diagnostics: [] };
    const hint: FocusHint = { view: 'board', waiver: 'w_neck', entities: ['t1421'] };
    const res = resolveBoardFocus(hint, placed, 'placed');
    expect(res?.needsRouted).toBe(true);
  });
});
