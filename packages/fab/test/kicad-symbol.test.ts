/**
 * The schematic's symbol library (docs/design/kicad-export.md §4, step 5 of §8): one KiCad symbol per
 * drawing, its pins where the view has them once placed at its anchor, split symbols as units.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { focusBoard, Kernel } from '@4k7/kernel';
import { draftToCard, getBuiltinPart, planUnits, registerUserParts, unregisterUserPart } from '@4k7/parts';
import type { Design, PartCard, PartDraft, PinType, SchematicView, SymbolView } from '@4k7/schema';
import { KICAD_SYMBOL_LIB_VERSION, kicadSymbolLib, placementKey, type KicadSymbolLib } from '../src/index.ts';
import { flattenPath, PIN_ANGLES, PIN_TYPES } from '../src/kicad/symbol.ts';
import { child, children, read, type SList, text } from '../src/kicad/sexpr.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';
import { build, GOLDEN } from '../../kernel/bench/schematic-golden.ts';

const MM = 0.0254;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-3;

/** The library read back: each symbol by name. */
function symbolsOf(lib: KicadSymbolLib): Map<string, SList> {
  const root = read(lib.text);
  return new Map(children(root, 'symbol').map((s) => [s[1] as string, s]));
}

/** The unit `n` of a symbol and unit 0 (shared graphics). */
const unitOf = (s: SList, name: string, n: number) => children(s, 'symbol').find((u) => u[1] === `${name}_${n}_1`);

/**
 * Every symbol of the view has a library symbol and unit, with exactly its pins; each pin placed at the
 * anchor lands on the view's connection point (KiCad negates the library's y when it places a symbol),
 * runs the way its side says and has its card's type.
 */
function expectPlaced(design: Pick<Design, 'components' | 'parts'>, view: SchematicView, lib: KicadSymbolLib, cardOf: (id: string) => PartCard | undefined) {
  const syms = symbolsOf(lib);
  let n = 0;
  for (const sheet of view.sheets) {
    for (const s of sheet.symbols) {
      n++;
      const p = lib.placements.get(placementKey(s));
      expect(p, `${s.refdes}${s.unit ?? ''}`).toBeTruthy();
      const node = syms.get(p!.lib)!;
      expect(node, p!.lib).toBeTruthy();
      const unit = unitOf(node, p!.lib, p!.unit)!;
      expect(unit, `${p!.lib} unit ${p!.unit}`).toBeTruthy();
      const pins = children(unit, 'pin');
      expect(pins.map((q) => child(q, 'number')![1]).sort()).toEqual(s.pins.map((q) => q.number).sort());
      const card = cardOf(design.components[s.componentId]!.part)!;
      for (const pin of s.pins) {
        const q = pins.find((x) => child(x, 'number')![1] === pin.number)!;
        const at = child(q, 'at')!;
        expect(near(p!.at.x + (at[1] as number) / MM, pin.x) && near(p!.at.y - (at[2] as number) / MM, pin.y), `${s.refdes}.${pin.number}`).toBe(true);
        expect(at[3]).toBe(PIN_ANGLES[pin.side]);
        expect(text(q[1])).toBe(PIN_TYPES[card.pins.find((c) => c.number === pin.number)!.type]);
        // on KiCad's 50 mil grid where the view has it on its grid (a diode of a bridge turned 45° is not)
        if (pin.x % 100 === 0 && pin.y % 100 === 0) for (const v of [at[1] as number, at[2] as number]) expect(near(v / 1.27, Math.round(v / 1.27))).toBe(true);
      }
    }
  }
  expect(lib.placements.size).toBe(n);
}

/** A design of one component of a card, for symbols made by hand. */
function designOf(card: PartCard, ids: string[] = ['c_1']): Pick<Design, 'components' | 'parts'> {
  const components = Object.fromEntries(ids.map((id, i) => [id, { id, refdes: `U${i + 1}`, part: card.id, sheet: 's', params: {}, pins: {}, noConnect: [] }]));
  return { components, parts: { [card.id]: card } } as unknown as Pick<Design, 'components' | 'parts'>;
}

const viewOf = (symbols: SymbolView[]): SchematicView => ({
  paper: 'A4',
  sheets: [{ id: 's', name: 'Main', bbox: { x: 0, y: 0, w: 11700, h: 8300 }, pages: [], symbols, wires: [], junctions: [], labels: [], noConnects: [] }],
  constraintStatus: {},
});

const TYPES: PinType[] = ['in', 'out', 'bidir', 'tri', 'pwr_in', 'pwr_out', 'passive', 'oc', 'nc'];
const testCard: PartCard = {
  id: 'test:BOX9',
  mpn: 'BOX9',
  description: 'test box',
  category: 'ic',
  refPrefix: 'U',
  package: 'SOIC-8',
  datasheet: 'https://example.com/box9.pdf',
  pins: TYPES.map((type, i) => ({ number: String(i + 1), name: `P${i + 1}`, type })),
  params: {},
  provenance: { source: 'user' },
} as unknown as PartCard;

/** A box at (1000, 1000)–(1400, 2000): pins 1–9, 1–8 with standard strokes on the four sides, 9 a pin without a stroke. */
function boxSymbol(dx = 0, showAll = true): SymbolView {
  const sides = [
    ['left', 800, 1200, 1000, 1200],
    ['left', 800, 1300, 1000, 1300],
    ['right', 1600, 1200, 1400, 1200],
    ['right', 1600, 1300, 1400, 1300],
    ['top', 1100, 800, 1100, 1000],
    ['top', 1300, 800, 1300, 1000],
    ['bottom', 1100, 2200, 1100, 2000],
    ['bottom', 1300, 2200, 1300, 2000],
  ] as const;
  const prims: SymbolView['prims'] = [{ t: 'rect', x: 1000 + dx, y: 1000, w: 400, h: 1000, fill: true }];
  const pins: SymbolView['pins'] = [];
  sides.forEach(([side, x, y, bx, by], i) => {
    prims.push({ t: 'line', x1: x + dx, y1: y, x2: bx + dx, y2: by });
    pins.push({ number: String(i + 1), name: `P${i + 1}`, x: x + dx, y, side, showName: true, showNumber: showAll || i !== 0 });
  });
  // pin 9 sits on the body's edge with a short lead: no standard stroke
  prims.push({ t: 'line', x1: 900 + dx, y1: 1800, x2: 1000 + dx, y2: 1800 });
  pins.push({ number: '9', name: 'P9', x: 900 + dx, y: 1800, side: 'left', showName: true, showNumber: true });
  prims.push(
    { t: 'circle', x: 1200 + dx, y: 1500, r: 50, fill: true },
    { t: 'poly', pts: [1100 + dx, 1600, 1300 + dx, 1600, 1200 + dx, 1700], closed: true, fill: true },
    { t: 'path', d: `M${1100 + dx},1900 Q${1200 + dx},1800 ${1300 + dx},1900` },
    { t: 'text', x: 1200 + dx, y: 1400, text: 'θ' },
  );
  return {
    componentId: dx ? 'c_2' : 'c_1',
    refdes: dx ? 'U2' : 'U1',
    value: 'BOX9',
    bbox: { x: 800 + dx, y: 800, w: 800, h: 1400 },
    prims,
    pins,
    refPos: { x: 1000 + dx, y: 950, anchor: 'start' },
    valuePos: { x: 1000 + dx, y: 2100, anchor: 'start' },
  };
}

describe('kicadSymbolLib', () => {
  it('writes a KiCad 10 symbol library that reads back, the same bytes each time', () => {
    const k = buck();
    const d = k.committedDesign();
    const lib = kicadSymbolLib(d, k.state().view, { version: '0.6.1' });
    const root = read(lib.text);
    expect(root[0]).toBe('kicad_symbol_lib');
    expect(child(root, 'version')![1]).toBe(KICAD_SYMBOL_LIB_VERSION);
    expect(child(root, 'generator')![1]).toBe('4k7');
    expect(child(root, 'generator_version')![1]).toBe('0.6.1');
    expect(lib.text.endsWith(')\n')).toBe(true);
    expect(kicadSymbolLib(d, k.state().view, { version: '0.6.1' }).text).toBe(lib.text);
    // symbols by name, each name once, with KiCad's mandatory properties
    const names = children(root, 'symbol').map((s) => s[1] as string);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
    for (const s of children(root, 'symbol')) {
      expect(children(s, 'property').map((p) => p[1])).toEqual(['Reference', 'Value', 'Footprint', 'Datasheet', 'Description']);
      expect(children(s, 'symbol').length).toBeGreaterThan(0);
    }
    const u1 = lib.placements.get(placementKey(k.state().view.sheets[0]!.symbols.find((s) => s.refdes === 'U1')!))!;
    const node = symbolsOf(lib).get(u1.lib)!;
    expect(children(node, 'property').find((p) => p[1] === 'Footprint')![2]).toMatch(/^4k7:/);
    expectPlaced(d, k.state().view, lib, cardsOf(d));
  });

  it('converts mils to mm with y up, maps every pin type and side, and gives standard pins their length', () => {
    const design = designOf(testCard);
    const lib = kicadSymbolLib(design, viewOf([boxSymbol()]));
    const p = lib.placements.get('c_1/')!;
    // the anchor: the box's middle on the grid
    expect(p.at).toEqual({ x: 1200, y: 1500 });
    const s = symbolsOf(lib).get('test_BOX9')!;
    const unit = unitOf(s, 'test_BOX9', 1)!;
    const pins = new Map(children(unit, 'pin').map((q) => [child(q, 'number')![1] as string, q]));
    expect(TYPES.map((_, i) => text(pins.get(String(i + 1))![1]))).toEqual(['input', 'output', 'bidirectional', 'tri_state', 'power_in', 'power_out', 'passive', 'open_collector', 'no_connect']);
    // pin 1: left at (800, 1200) → (−400, 300 up) mils → (−10.16, 7.62) mm, running right (0)
    expect(child(pins.get('1')!, 'at')!.slice(1)).toEqual([-10.16, 7.62, 0]);
    expect(child(pins.get('3')!, 'at')!.slice(1)).toEqual([10.16, 7.62, 180]);
    expect(child(pins.get('5')!, 'at')!.slice(1)).toEqual([-2.54, 17.78, 270]);
    expect(child(pins.get('7')!, 'at')!.slice(1)).toEqual([-2.54, -17.78, 90]);
    for (let i = 1; i <= 8; i++) expect(child(pins.get(String(i))!, 'length')![1]).toBe(5.08);
    expect(child(pins.get('9')!, 'length')![1]).toBe(0);
    // the standard strokes are gone, pin 9's short lead stays; the box is a rectangle filled with the body colour
    const lines = children(unit, 'polyline').map((l) => children(child(l, 'pts')!, 'xy').map((x) => [x[1], x[2]]));
    expect(lines).toContainEqual([[-7.62, -7.62], [-5.08, -7.62]]);
    expect(lines.filter((l) => l.length === 2 && l.some(([x, y]) => near(Math.abs(x as number), 10.16) || near(Math.abs(y as number), 17.78)))).toEqual([]);
    const rect = child(unit, 'rectangle')!;
    expect([child(rect, 'start')!.slice(1), child(rect, 'end')!.slice(1)]).toEqual([[-5.08, 12.7], [5.08, -12.7]]);
    expect(text(child(child(rect, 'fill')!, 'type')![1])).toBe('background');
    // a circle, the closed polygon filled in the stroke's colour, the curve flattened, the mark as text
    const circle = child(unit, 'circle')!;
    expect([child(circle, 'center')!.slice(1), child(circle, 'radius')![1]]).toEqual([[0, 0], 1.27]);
    const tri = children(unit, 'polyline').find((l) => text(child(child(l, 'fill')!, 'type')![1]) === 'outline')!;
    expect(children(child(tri, 'pts')!, 'xy').map((x) => [x[1], x[2]])).toEqual([[-2.54, -2.54], [2.54, -2.54], [0, -5.08], [-2.54, -2.54]]);
    const curve = lines.find((l) => l.length === 9)!;
    expect(curve[0]).toEqual([-2.54, -10.16]);
    expect(curve[4]).toEqual([0, -8.89]);
    expect(curve[8]).toEqual([2.54, -10.16]);
    const mark = children(unit, 'text').find((t) => t[1] === 'θ')!;
    expect(child(mark, 'at')!.slice(1)).toEqual([0, 2.54, 0]);
    // pin 9 is not a standard pin: KiCad hides names and numbers, the app's are written as text
    expect(text(child(child(s, 'pin_names')!, 'hide')![1])).toBe('yes');
    expect(text(child(child(s, 'pin_numbers')!, 'hide')![1])).toBe('yes');
    expect(children(unit, 'text').map((t) => t[1])).toEqual(expect.arrayContaining(['P1', 'P9', '1', '9']));
    // properties: the card's prefix, part number, footprint and datasheet
    expect(Object.fromEntries(children(s, 'property').map((q) => [q[1], q[2]]))).toEqual({ Reference: 'U', Value: 'BOX9', Footprint: '4k7:SOIC-8', Datasheet: 'https://example.com/box9.pdf', Description: 'test box' });
    expectPlaced(design, viewOf([boxSymbol()]), lib, () => testCard);
  });

  it('lets KiCad draw names and numbers where every pin is a standard one that shows them, else hides them', () => {
    const standard = (s: SymbolView): SymbolView => ({ ...s, pins: s.pins.slice(0, 8), prims: s.prims.filter((p) => !(p.t === 'line' && p.x1 === 900)) });
    const shown = kicadSymbolLib(designOf(testCard), viewOf([standard(boxSymbol())]));
    const s = symbolsOf(shown).get('test_BOX9')!;
    expect(child(s, 'pin_numbers')).toBeUndefined();
    expect(child(s, 'pin_names')!.slice(1)).toEqual([['offset', 0.762]]);
    expect(children(unitOf(s, 'test_BOX9', 1)!, 'text').map((t) => t[1])).toEqual(['θ']);
    // one number hidden: KiCad cannot hide one, so the app's numbers are text, pin 1's left out
    const mixed = kicadSymbolLib(designOf(testCard), viewOf([standard(boxSymbol(0, false))]));
    const m = symbolsOf(mixed).get('test_BOX9')!;
    expect(text(child(child(m, 'pin_numbers')!, 'hide')![1])).toBe('yes');
    expect(child(m, 'pin_names')!.slice(1)).toEqual([['offset', 0.762]]);
    const texts = children(unitOf(m, 'test_BOX9', 1)!, 'text');
    expect(texts.map((t) => t[1]).sort()).toEqual(['2', '3', '4', '5', '6', '7', '8', 'θ']);
    // pin 2's number above its line, 100 mil in: (−300, 222 up) mils
    expect(child(texts.find((t) => t[1] === '2')!, 'at')!.slice(1)).toEqual([-7.62, 5.6388, 0]);
  });

  it('turns a symbol drawn turned (rotation about its origin) into the library, its mark with it', () => {
    const s = boxSymbol();
    const turned: SymbolView = { ...s, rotation: 90, origin: { x: 1200, y: 1500 }, prims: [{ t: 'line', x1: 1200, y1: 1300, x2: 1200, y2: 1500 }, { t: 'text', x: 1300, y: 1500, text: 'U' }], pins: [] };
    const lib = kicadSymbolLib(designOf(testCard), viewOf([turned]));
    const unit = unitOf(symbolsOf(lib).get('test_BOX9')!, 'test_BOX9', 1)!;
    // (0, −200) relative turned clockwise is (200, 0): in the library (5.08, 0)
    expect(children(child(child(unit, 'polyline')!, 'pts')!, 'xy').map((x) => [x[1], x[2]])).toEqual([[5.08, 0], [0, 0]]);
    expect(child(children(unit, 'text').find((t) => t[1] === 'U')!, 'at')!.slice(1)).toEqual([0, -2.54, 2700]);
  });

  it('flattens paths: lines, quadratic curves and arcs', () => {
    expect(flattenPath('M0,0 L100,0 l0,100 Z')).toEqual([[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 0 }]]);
    const arc = flattenPath('M0,0 a25,25 0 0 1 50,0')[0]!;
    expect(arc.length).toBe(9);
    expect(arc.at(-1)).toEqual({ x: 50, y: 0 });
    // sweep 1 from (0,0) to (50,0) with y down bulges up: the middle at (25, −25)
    expect(near(arc[4]!.x, 25) && near(arc[4]!.y, -25)).toBe(true);
    for (const p of arc) expect(near(Math.hypot(p.x - 25, p.y), 25)).toBe(true);
  });

  it('shares a library symbol between parts drawn alike, and gives another drawing a name of its own', () => {
    const second = { ...boxSymbol(2000) };
    const other = { ...boxSymbol(4000), componentId: 'c_3', refdes: 'U3', prims: boxSymbol(4000).prims.slice(1) };
    const lib = kicadSymbolLib(designOf(testCard, ['c_1', 'c_2', 'c_3']), viewOf([boxSymbol(), second, other]));
    expect(lib.symbols.map((s) => s.name)).toEqual(['test_BOX9', 'test_BOX9_2']);
    expect([...lib.placements.values()].map((p) => p.lib)).toEqual(['test_BOX9', 'test_BOX9', 'test_BOX9_2']);
    expect(lib.placements.get('c_2/')!.at).toEqual({ x: 3200, y: 1500 });
  });
});

/* ---- split symbols ---- */

function mcu(): PartCard {
  const pins: PartDraft['pins'] = [];
  const special: Record<number, [string, PinType]> = { 1: ['VBAT', 'pwr_in'], 7: ['NRST', 'in'], 8: ['VSSA', 'pwr_in'], 9: ['VDDA', 'pwr_in'], 23: ['VSS', 'pwr_in'], 24: ['VDD', 'pwr_in'], 35: ['VSS', 'pwr_in'], 36: ['VDD', 'pwr_in'], 44: ['BOOT0', 'in'], 47: ['VSS', 'pwr_in'], 48: ['VDD', 'pwr_in'] };
  let io = 0;
  for (let n = 1; n <= 48; n++) {
    const s = special[n];
    pins.push(s ? { number: String(n), name: s[0], type: s[1] } : { number: String(n), name: `P${'ABC'[Math.floor(io / 13)]}${io++ % 13}`, type: 'bidir' });
  }
  const { card } = draftToCard({ mpn: 'KSYMSPLIT48', manufacturer: 'Test', description: 'test MCU', package: { name: 'LQFP48', family: 'QFP', pins: 48, pitch_mm: 0.5, body_mm: [7, 7] }, pins });
  return { ...card!, units: planUnits(card!.pins) };
}
const split = mcu();
registerUserParts([split]);
afterAll(() => unregisterUserPart(split.id));

/** A card of the design or the library, as the export finds it. */
const cardsOf = (d: Pick<Design, 'parts'>) => (id: string) => d.parts[id] ?? getBuiltinPart(id);

describe('split symbols', () => {
  it('writes a part drawn as units (U1A, U1B, U1C) as one KiCad symbol with a unit per letter, two parts alike sharing it', () => {
    const k = new Kernel();
    const r = k.transact({ summary: 'mcu', ops: [{ op: 'add_part', part: split.id, refdes: 'U1' }, { op: 'add_part', part: split.id, refdes: 'U2' }] });
    expect(r.status).toBe('ok');
    k.accept();
    const d = k.committedDesign();
    const view = k.state().view;
    const lib = kicadSymbolLib(d, view);
    const u1 = view.sheets.flatMap((s) => s.symbols).filter((s) => s.refdes === 'U1');
    expect(u1.map((s) => s.unit)).toEqual(['A', 'B', 'C']);
    expect(u1.map((s) => lib.placements.get(placementKey(s))!.unit)).toEqual([1, 2, 3]);
    const names = new Set(u1.map((s) => lib.placements.get(placementKey(s))!.lib));
    expect(names.size).toBe(1);
    const name = [...names][0]!;
    const node = symbolsOf(lib).get(name)!;
    expect(children(node, 'symbol').map((u) => u[1]).filter((n) => !String(n).endsWith('_0_1'))).toEqual([`${name}_1_1`, `${name}_2_1`, `${name}_3_1`]);
    expect(children(node, 'symbol').filter((u) => child(u, 'unit_name')).length).toBe(3);
    expect(lib.symbols.find((s) => s.name === name)!.units).toBe(3);
    // every pin of the card in exactly one unit
    const all = children(node, 'symbol').flatMap((u) => children(u, 'pin').map((p) => child(p, 'number')![1]));
    expect(all.sort()).toEqual(split.pins.map((p) => p.number).sort());
    expectPlaced(d, view, lib, cardsOf(d));
  });
});

/* ---- the golden designs and a design of two boards ---- */

describe('golden designs', () => {
  for (const g of GOLDEN) {
    it(`${g.id}: every symbol placed on its library symbol and unit, pins where the view has them`, () => {
      const k = build(g);
      const d = k.committedDesign();
      const view = k.state().view;
      const lib = kicadSymbolLib(d, view, { version: 't' });
      expectPlaced(d, view, lib, cardsOf(d));
      expect(kicadSymbolLib(d, view, { version: 't' }).text).toBe(lib.text);
    });
  }
});

describe('several boards', () => {
  it('builds a library per board from the view of its focus, each holding its own parts', () => {
    const k = twoBoards();
    const d = k.committedDesign();
    const refsPer: string[][] = [];
    for (const b of k.exportBoards()) {
      const f = focusBoard(d, b.id);
      const view = new Kernel(f).state().view;
      const lib = kicadSymbolLib(f, view, { version: 't' });
      expectPlaced(f, view, lib, cardsOf(f));
      refsPer.push([...lib.placements.values()].map((p) => p.refdes).sort());
    }
    expect(refsPer).toHaveLength(2);
    expect(refsPer[1]).toEqual(['D2', 'J3', 'R4']);
    expect(refsPer[0]).toContain('U1');
    expect(refsPer[0]!.filter((r) => refsPer[1]!.includes(r))).toEqual([]);
  });
});
