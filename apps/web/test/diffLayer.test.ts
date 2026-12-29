import { describe, expect, it } from 'vitest';
import type { OverlayItem } from '@4k7/kernel';
import type { SheetView, SymbolView } from '@4k7/schema';
import { arrowHead, diffLayer, schematicLayer } from '../src/lib/diffLayer.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

/** The board's Changes layer: overlay items to the shapes the canvas draws. See docs/design/diff-overlay.md §3. */

const rect = (x: number) => ({ x, y: 0, w: 2, h: 1 });
const brd = (row: string, mark: OverlayItem['mark'], board: string, shape: Extract<OverlayItem, { view: 'board' }>['shape'], label?: string): OverlayItem => ({ row, mark, view: 'board', board, shape, ...(label ? { label } : {}) });

/** A two-board overlay as Kernel.compare gives it: parts added, removed, moved (also to the other board), a net, copper, and a schematic item. */
const items: OverlayItem[] = [
  brd('parts:R9', 'added', 'main', { t: 'frame', rect: rect(1) }),
  brd('parts:D1', 'removed', 'main', { t: 'ghost', rect: rect(5) }),
  brd('parts:R1', 'changed', 'main', { t: 'frame', rect: rect(9) }, '10k → 33k'),
  brd('parts:C2', 'moved', 'main', { t: 'frame', rect: rect(20) }, 'moved 3 mm'),
  brd('parts:C2', 'moved', 'main', { t: 'ghost', rect: rect(17) }),
  brd('parts:C2', 'moved', 'main', { t: 'arrow', from: { x: 18, y: 0.5 }, to: { x: 21, y: 0.5 } }),
  brd('parts:R4', 'moved', 'led', { t: 'ghost', rect: rect(3) }, 'moved to Main'),
  brd('parts:R4', 'moved', 'main', { t: 'frame', rect: rect(30) }, 'moved from LED board'),
  brd('nets:LED_A', 'changed', 'main', { t: 'net', netId: 'n7' }),
  brd('nets:LED_A', 'added', 'main', { t: 'pin', at: { x: 31, y: 0 }, joined: true }),
  brd('copper:main', 'added', 'main', { t: 'track', pts: [0, 0, 5, 0], width: 0.25, layer: 'F.Cu' }),
  brd('copper:main', 'removed', 'main', { t: 'via', x: 4, y: 4, d: 0.6 }),
  { row: 'parts:R9', mark: 'added', view: 'schematic', sheet: 's1', shape: { t: 'frame', rect: rect(0) } },
];
/** The pending changeset's rows → hunks (Comparison.hunks, rowHunks in the kernel): parts by component id, the net by id, copper with the board's settings. */
const hunks = { 'parts:R9': 'component:c9', 'parts:D1': 'component:c4', 'parts:R1': 'component:c1', 'parts:R4': 'component:c5', 'nets:LED_A': 'net:n7', 'copper:main': 'board:board' };

describe('diffLayer', () => {
  it('turns the shown board\'s items into shapes, in the mark\'s colour class, ghosts and removed copper dashed', () => {
    const l = diffLayer(items, { board: 'main', hunks });
    expect(l.shapes.map((s) => [s.row, s.t, s.cls])).toEqual([
      ['parts:R9', 'frame', 'add'],
      ['parts:D1', 'ghost', 'remove'],
      ['parts:R1', 'frame', 'change'],
      ['parts:C2', 'frame', 'change'],
      ['parts:C2', 'ghost', 'change'],
      ['parts:C2', 'arrow', 'change'],
      ['parts:R4', 'frame', 'change'],
      ['nets:LED_A', 'pin', 'add'],
      ['copper:main', 'track', 'add'],
      ['copper:main', 'via', 'remove'],
    ]);
    expect(l.shapes.find((s) => s.row === 'parts:R1')?.label).toBe('10k → 33k');
    expect(l.shapes.find((s) => s.t === 'track')).toMatchObject({ ghost: false, pts: [0, 0, 5, 0], width: 0.25, layer: 'F.Cu' });
    expect(l.shapes.find((s) => s.t === 'via')).toMatchObject({ ghost: true });
    // a net is lit in the canvas's own copper, not drawn as a shape
    expect([...l.nets]).toEqual([['n7', { cls: 'change', hot: false }]]);
    expect(l.shapes.some((s) => s.hot)).toBe(false);
  });

  it('several boards: only the shown board\'s items, a part moved between them a ghost on one and a frame on the other', () => {
    const led = diffLayer(items, { board: 'led', hunks });
    expect(led.shapes).toEqual([{ row: 'parts:R4', cls: 'change', hot: false, label: 'moved to Main', t: 'ghost', rect: rect(3) }]);
    expect(led.nets.size).toBe(0);
    expect(diffLayer(items, { board: 'main', hunks }).shapes.filter((s) => s.row === 'parts:R4').map((s) => s.t)).toEqual(['frame']);
    expect(diffLayer(items, { board: 'other', hunks }).shapes).toEqual([]);
  });

  it('a hunk switched off on the changeset card hides its rows\' items; a row with no hunk stays', () => {
    const l = diffLayer(items, { board: 'main', hunks, off: { 'component:c4': true, 'net:n7': true, 'board:board': true } });
    const rows = new Set(l.shapes.map((s) => s.row));
    expect(rows.has('parts:D1')).toBe(false);
    expect(rows.has('nets:LED_A')).toBe(false);
    expect(rows.has('copper:main')).toBe(false);
    expect(l.nets.size).toBe(0);
    // C2 has no hunk (the placer moved it): no switch hides it
    expect(rows.has('parts:C2')).toBe(true);
    expect(rows.has('parts:R9')).toBe(true);
    // switched back on (false), shown again
    expect(diffLayer(items, { board: 'main', hunks, off: { 'component:c4': false } }).shapes.some((s) => s.row === 'parts:D1')).toBe(true);
  });

  it('the hovered row thickens: by its hunk (the changeset card) or by its row, drawn last', () => {
    const byHunk = diffLayer(items, { board: 'main', hunks, hot: 'component:c1' });
    expect(byHunk.shapes.filter((s) => s.hot).map((s) => s.row)).toEqual(['parts:R1']);
    expect(byHunk.shapes.at(-1)?.row).toBe('parts:R1');
    const byRow = diffLayer(items, { board: 'main', hunks, hot: 'parts:C2' });
    expect(byRow.shapes.filter((s) => s.hot).map((s) => s.t)).toEqual(['frame', 'ghost', 'arrow']);
    expect(byRow.shapes.slice(-3).every((s) => s.hot)).toBe(true);
    expect(diffLayer(items, { board: 'main', hunks, hot: 'net:n7' }).nets.get('n7')).toEqual({ cls: 'change', hot: true });
  });

  it('an arrowhead points along the move, and a move of nothing has none', () => {
    expect(arrowHead({ x: 0, y: 0 }, { x: 10, y: 0 }, 2)).toBe('M8 1L10 0L8 -1');
    expect(arrowHead({ x: 1, y: 1 }, { x: 1, y: 1 }, 2)).toBe('');
  });
});

/** A symbol of a hand-made sheet: its frame, value and one pin. */
const sym = (componentId: string, refdes: string, x: number): SymbolView =>
  ({ componentId, refdes, bbox: { x, y: 0, w: 200, h: 400 }, valuePos: { x: x + 250, y: 300, anchor: 'start' }, value: '1k', pins: [{ number: '1', x, y: 0 }] }) as unknown as SymbolView;
const sheetOf = (id: string, symbols: SymbolView[]): SheetView => ({ id, name: id, bbox: { x: 0, y: 0, w: 5000, h: 3000 }, pages: [], symbols, wires: [], junctions: [], labels: [], noConnects: [] });
const sch = (row: string, mark: OverlayItem['mark'], sheet: string | undefined, shape: Extract<OverlayItem, { view: 'schematic' }>['shape'], label?: string): OverlayItem =>
  ({ row, mark, view: 'schematic', ...(sheet ? { sheet } : {}), shape, ...(label ? { label } : {}) });

describe('schematicLayer', () => {
  const s1 = sheetOf('s1', [sym('c9', 'R9', 0), sym('c1', 'R1', 1000), sym('c2', 'C2', 2000)]);
  const s2 = sheetOf('s2', [sym('c5', 'R4', 0)]);
  /** As Kernel.compare gives them: R9 added, R1's value changed, D1 removed (its ghost from the old s1), LED_A lost C2.1, R4 changed on s2. */
  const schItems: OverlayItem[] = [
    sch('parts:R9', 'added', 's1', { t: 'frame', rect: s1.symbols[0]!.bbox }),
    sch('parts:R1', 'changed', 's1', { t: 'frame', rect: s1.symbols[1]!.bbox }, '10k → 33k'),
    sch('parts:D1', 'removed', 's1', { t: 'ghost', rect: { x: 3000, y: 0, w: 200, h: 400 } }),
    sch('nets:LED_A', 'changed', undefined, { t: 'net', netId: 'n7' }),
    sch('nets:LED_A', 'removed', 's1', { t: 'pin', at: { x: 2000, y: 0 }, joined: false }),
    sch('parts:R4', 'changed', 's2', { t: 'frame', rect: s2.symbols[0]!.bbox }, '1k → 2k'),
    items[0]!, // a board item: never on the schematic
  ];
  const schHunks = { 'parts:R9': 'component:c9', 'parts:R1': 'component:c1', 'parts:D1': 'component:c4', 'parts:R4': 'component:c5' };

  it('turns the shown sheet\'s items into shapes: frames on their symbols, the value label below the value, the ghost, the pin, the net', () => {
    const l = schematicLayer(schItems, s1, { hunks: schHunks });
    expect(l.shapes.map((s) => [s.row, s.t, s.cls])).toEqual([
      ['parts:R9', 'frame', 'add'],
      ['parts:R1', 'frame', 'change'],
      ['parts:D1', 'ghost', 'remove'],
      ['nets:LED_A', 'pin', 'remove'],
    ]);
    expect(l.shapes[0]).toMatchObject({ sym: 0 });
    expect(l.shapes[1]).toMatchObject({ sym: 1, label: '10k → 33k', labelAt: { x: 1250, y: 385, anchor: 'start' } });
    expect([...l.nets]).toEqual([['n7', { cls: 'change', hot: false }]]);
  });

  it('a removed part\'s ghost only on its own sheet; a net on every sheet', () => {
    const l = schematicLayer(schItems, s2, { hunks: schHunks });
    expect(l.shapes.map((s) => [s.row, s.t])).toEqual([['parts:R4', 'frame']]);
    expect(l.nets.has('n7')).toBe(true);
  });

  it('a hunk switched off hides its items; the hovered hunk or row thickens, drawn last', () => {
    const off = schematicLayer(schItems, s1, { hunks: schHunks, off: { 'component:c4': true, 'component:c1': true } });
    expect(off.shapes.map((s) => s.row)).toEqual(['parts:R9', 'nets:LED_A']);
    const hot = schematicLayer(schItems, s1, { hunks: schHunks, hot: 'component:c1' });
    expect(hot.shapes.filter((s) => s.hot).map((s) => s.row)).toEqual(['parts:R1']);
    expect(hot.shapes.at(-1)?.row).toBe('parts:R1');
    expect(schematicLayer(schItems, s1, { hunks: schHunks, hot: 'parts:D1' }).shapes.at(-1)).toMatchObject({ row: 'parts:D1', hot: true });
  });

  it('a part the changeset changed but the word diff draws nothing for (a pin to another net) keeps its frame, as before', () => {
    const parts = [
      { id: 'component:c2', entityId: 'c2', change: 'change' as const },
      { id: 'component:c1', entityId: 'c1', change: 'change' as const },
      { id: 'component:c4', entityId: 'c4', change: 'remove' as const },
    ];
    const l = schematicLayer(schItems, s1, { hunks: schHunks, parts });
    // C2 framed amber; R1 not twice; a removed part's hunk frames nothing
    expect(l.shapes.filter((s) => s.t === 'frame').map((s) => s.row)).toEqual(['parts:R9', 'parts:R1', 'parts:C2']);
    expect(l.shapes.find((s) => s.row === 'parts:C2')).toMatchObject({ cls: 'change', sym: 2, hot: false });
    expect(schematicLayer(schItems, s1, { hunks: schHunks, parts, hot: 'component:c2' }).shapes.at(-1)).toMatchObject({ row: 'parts:C2', hot: true });
    expect(schematicLayer(schItems, s1, { hunks: schHunks, parts, off: { 'component:c2': true } }).shapes.some((s) => s.row === 'parts:C2')).toBe(false);
    // before the comparison arrives (no items yet), the changeset's frames show on their own
    expect(schematicLayer([], s1, { parts }).shapes.map((s) => s.row)).toEqual(['parts:C2', 'parts:R1']);
  });

  it('two boards: a changeset gives marks on the sheets of both (the schematic is shared)', () => {
    const k = twoBoards();
    const r = k.transact({
      summary: 'test',
      ops: [
        { op: 'remove', ref: 'D1' },
        { op: 'disconnect', pins: ['C2.1'] },
        { op: 'set_param', ref: 'R4', params: { resistance: '2k' } },
        { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' }, sheet: 'LED' },
      ] as never,
    });
    expect(r.status).toBe('ok');
    const c = k.compare('pending');
    if ('error' in c) throw new Error(c.error);
    const st = k.state();
    const parts = st.proposal!.hunks.filter((h) => h.kind === 'component');
    const [main, led] = st.view.sheets as [SheetView, SheetView];
    const layer = (s: SheetView) => schematicLayer(c.overlay.items, s, { hunks: c.hunks, parts });
    const rows = (s: SheetView) => layer(s).shapes.map((x) => `${x.row} ${x.t} ${x.cls}`);

    // the main board's sheet: D1's ghost, C2's pin that left +3V3 ringed (and C2 framed, as the card lists it), +3V3 lit
    expect(rows(main)).toEqual(expect.arrayContaining(['parts:D1 ghost remove', 'nets:+3V3 pin remove', 'parts:C2 frame change']));
    const plus3v3 = Object.values(k['draft'].nets as Record<string, { id: string; name: string }>).find((n) => n.name === '+3V3')!.id;
    expect(layer(main).nets.get(plus3v3)).toMatchObject({ cls: 'change' });
    const c2 = main.symbols.find((x) => x.refdes === 'C2')!;
    const pin = c2.pins.find((p) => p.number === '1')!;
    expect(layer(main).shapes.find((x) => x.t === 'pin')).toMatchObject({ at: { x: pin.x, y: pin.y }, joined: false });
    expect(rows(main).some((x) => x.startsWith('parts:R4') || x.startsWith('parts:R9'))).toBe(false);

    // the LED board's sheet: R4's new value labelled by its symbol, R9 added; no ghost of D1
    expect(rows(led)).toEqual(expect.arrayContaining(['parts:R4 frame change', 'parts:R9 frame add']));
    expect(layer(led).shapes.find((x) => x.row === 'parts:R4')).toMatchObject({ label: '1k → 2k', labelAt: expect.any(Object) });
    expect(rows(led).some((x) => x.startsWith('parts:D1'))).toBe(false);

    // the card's row for D1 switched off: its ghost goes
    const d1 = parts.find((h) => h.change === 'remove')!.id;
    expect(schematicLayer(c.overlay.items, main, { hunks: c.hunks, parts, off: { [d1]: true } }).shapes.some((x) => x.row === 'parts:D1')).toBe(false);
  });
});
