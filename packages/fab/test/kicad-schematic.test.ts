/**
 * The schematic as KiCad schematic files (docs/design/kicad-export.md §4, §5, step 6 of §8): a root
 * sheet with a sheet symbol per page, a file per page, wires, junctions, no-connects, global labels,
 * power symbols and block frames; and the netlist read back from the files alone equal to the design's.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { focusBoard, Kernel } from '@4k7/kernel';
import { draftToCard, planUnits, registerUserParts, unregisterUserPart } from '@4k7/parts';
import type { Design, LabelView, PartCard, PartDraft, PinType, SchematicView } from '@4k7/schema';
import { KICAD_SCHEMATIC_VERSION, kicadSchematic, kicadSymbolLib, placementKey, type KicadSchematic } from '../src/index.ts';
import { child, children, read, type SList, text } from '../src/kicad/sexpr.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';
import { build, GOLDEN } from '../../kernel/bench/schematic-golden.ts';

const MM = 0.0254;
const STAMP = { version: 't' };

/** The schematic of a design as the app draws it. */
function exportOf(d: Design, view: SchematicView, project = 'proj'): KicadSchematic {
  return kicadSchematic(d, view, kicadSymbolLib(d, view, STAMP), project, { stamp: STAMP });
}

const fileOf = (s: KicadSchematic, name: string) => read(s.files.find((f) => f.name === name)!.content);

/* ---- the netlist, read back from the files alone ---- */

/**
 * The nets of an exported schematic, rebuilt from its files as KiCad joins things: wire pieces, pins and
 * power symbols' pins where their ends meet (on one page), global labels and power symbols by their
 * name across pages. Each net as its sorted pins (`R1.2`), and the names of the global ones.
 */
function readBack(s: KicadSchematic): { pins: string[]; names: string[] }[] {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  const join = (a: string, b: string) => {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parent.set(x, y);
  };
  const pinsAt = new Map<string, string>();
  const names = new Set<string>();
  const root = fileOf(s, s.root.file);
  for (const sheet of children(root, 'sheet')) {
    const file = children(sheet, 'property').find((p) => p[1] === 'Sheetfile')![2] as string;
    const page = fileOf(s, file);
    const key = (x: number, y: number) => `${file}|${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
    const lib = new Map(children(child(page, 'lib_symbols')!, 'symbol').map((n) => [n[1] as string, n]));
    for (const w of children(page, 'wire')) {
      const [a, b] = children(child(w, 'pts')!, 'xy');
      join(key(a![1] as number, a![2] as number), key(b![1] as number, b![2] as number));
    }
    for (const l of children(page, 'global_label')) {
      const at = child(l, 'at')!;
      names.add(l[1] as string);
      join(key(at[1] as number, at[2] as number), `net:${l[1] as string}`);
    }
    for (const sym of children(page, 'symbol')) {
      const libId = child(sym, 'lib_id')![1] as string;
      const node = lib.get(libId)!;
      const base = libId.replace(/^4k7:/, '');
      const unit = child(sym, 'unit')![1] as number;
      const [, x, y] = child(sym, 'at')! as [string, number, number];
      const pins = children(node, 'symbol')
        .filter((u) => u[1] === `${base}_0_1` || u[1] === `${base}_${unit}_1`)
        .flatMap((u) => children(u, 'pin'));
      const power = !!child(node, 'power');
      const value = children(sym, 'property').find((p) => p[1] === 'Value')![2] as string;
      const ref = child(child(child(child(sym, 'instances')!, 'project')!, 'path')!, 'reference')![1] as string;
      for (const p of pins) {
        const at = child(p, 'at')!;
        // KiCad negates the library's y when it places a symbol
        const k = key(x + (at[1] as number), y - (at[2] as number));
        if (power) {
          names.add(value);
          join(k, `net:${value}`);
        } else {
          const id = `pin:${ref}.${child(p, 'number')![1] as string}`;
          pinsAt.set(id, ref);
          join(id, k);
        }
      }
    }
  }
  const nets = new Map<string, { pins: string[]; names: string[] }>();
  const net = (k: string) => nets.get(find(k)) ?? nets.set(find(k), { pins: [], names: [] }).get(find(k))!;
  for (const id of pinsAt.keys()) net(id).pins.push(id.slice(4));
  for (const n of names) net(`net:${n}`).names.push(n);
  return [...nets.values()].map((n) => ({ pins: n.pins.sort(), names: n.names.sort() }));
}

/** The design's nets of two or more pins among the parts the view draws, each as its sorted pins. */
function designNets(d: Design, view: SchematicView): Map<string, string[]> {
  const drawn = new Set(view.sheets.flatMap((s) => s.symbols.map((x) => x.componentId)));
  const nets = new Map<string, string[]>();
  for (const c of Object.values(d.components)) {
    if (!drawn.has(c.id)) continue;
    for (const [pin, net] of Object.entries(c.pins)) nets.set(net, [...(nets.get(net) ?? []), `${c.refdes}.${pin}`]);
  }
  return new Map([...nets].filter(([, p]) => p.length > 1).map(([id, p]) => [id, p.sort()]));
}

/** The nets read back join exactly the pins the design's nets join, and a label's net is the net of its name. */
function expectNetlist(d: Design, view: SchematicView) {
  const s = exportOf(d, view);
  const back = readBack(s);
  const want = designNets(d, view);
  const got = back.filter((n) => n.pins.length > 1).map((n) => n.pins.join(' ')).sort();
  expect(got).toEqual([...want.values()].map((p) => p.join(' ')).sort());
  for (const n of back) {
    for (const name of n.names) {
      const id = Object.values(d.nets).find((x) => x.name === name)?.id;
      expect(id, name).toBeTruthy();
      if (n.pins.length > 1) expect(n.pins, name).toEqual(want.get(id!));
    }
  }
}

/* ---- a design with a part drawn as units, over two pages ---- */

function mcu(): PartCard {
  const pins: PartDraft['pins'] = [];
  const special: Record<number, [string, PinType]> = { 1: ['VBAT', 'pwr_in'], 7: ['NRST', 'in'], 8: ['VSSA', 'pwr_in'], 9: ['VDDA', 'pwr_in'], 23: ['VSS', 'pwr_in'], 24: ['VDD', 'pwr_in'], 35: ['VSS', 'pwr_in'], 36: ['VDD', 'pwr_in'], 44: ['BOOT0', 'in'], 47: ['VSS', 'pwr_in'], 48: ['VDD', 'pwr_in'] };
  let io = 0;
  for (let n = 1; n <= 48; n++) {
    const s = special[n];
    pins.push(s ? { number: String(n), name: s[0], type: s[1] } : { number: String(n), name: `P${'ABC'[Math.floor(io / 13)]}${io++ % 13}`, type: 'bidir' });
  }
  const { card } = draftToCard({ mpn: 'KSCHSPLIT48', manufacturer: 'Test', description: 'test MCU', package: { name: 'LQFP48', family: 'QFP', pins: 48, pitch_mm: 0.5, body_mm: [7, 7] }, pins });
  return { ...card!, units: planUnits(card!.pins) };
}
const split = mcu();
registerUserParts([split]);
afterAll(() => unregisterUserPart(split.id));

/** Two MCUs drawn as units (U1A…, U2A…), joined by a bus and a reset line, their supplies decoupled; the second on page 2. */
function splitDesign(): Kernel {
  const k = new Kernel();
  const r = k.transact({
    summary: 'two mcus',
    ops: [
      { op: 'add_part', part: split.id, refdes: 'U1' },
      { op: 'add_part', part: split.id, refdes: 'U2' },
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '100nF' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C2', params: { capacitance: '100nF' } },
      { op: 'connect', pins: ['U1.VDD', 'U1.VDDA', 'U1.VBAT', 'U2.VDD', 'U2.VDDA', 'U2.VBAT', 'C1.1', 'C2.1', 'R1.1'], net: '+3V3' },
      { op: 'connect', pins: ['U1.VSS', 'U1.VSSA', 'U2.VSS', 'U2.VSSA', 'C1.2', 'C2.2', 'U1.BOOT0', 'U2.BOOT0'], net: 'GND' },
      { op: 'connect', pins: ['U1.NRST', 'U2.NRST', 'R1.2'], net: 'NRST' },
      { op: 'connect', pins: ['U1.PA0', 'U2.PA0'], net: 'SDA' },
      { op: 'connect', pins: ['U1.PA1', 'U2.PA1'] },
      { op: 'describe', blocks: [{ title: 'Main MCU', refs: ['U1', 'R1', 'C1'] }, { title: 'Second MCU', refs: ['U2', 'C2'] }] },
    ],
  });
  expect(r.status).toBe('ok');
  k.accept();
  const p = k.transact({ summary: 'page 2', ops: [{ op: 'place_block', block: 'Second MCU', page: 2, x: 5000, y: 4000 }] });
  expect(p.status).toBe('ok');
  k.accept();
  return k;
}

/* ---- the files ---- */

describe('KiCad schematic files', () => {
  it('writes KiCad 10 files that read back, the same bytes each time', () => {
    const k = buck();
    const d = k.committedDesign();
    const view = k.state().view;
    const s = exportOf(d, view);
    expect(exportOf(d, view).files).toEqual(s.files);
    expect(s.files.map((f) => f.name)).toEqual(['proj.kicad_sch', 'proj-1.kicad_sch']);
    for (const f of s.files) {
      const root = read(f.content);
      expect(root[0]).toBe('kicad_sch');
      expect(child(root, 'version')![1]).toBe(KICAD_SCHEMATIC_VERSION);
      expect(child(root, 'generator')![1]).toBe('4k7');
      expect(child(root, 'generator_version')![1]).toBe('t');
      expect(child(root, 'paper')![1]).toBe('A4');
      expect(f.content.endsWith(')\n')).toBe(true);
    }
    // every UUID once
    const uuids = s.files.flatMap((f) => [...f.content.matchAll(/\(uuid "([^"]+)"\)/g)].map((m) => m[1]));
    expect(new Set(uuids).size).toBe(uuids.length);
    // another project name, other UUIDs
    expect(exportOf(d, view, 'other').files[1]!.content).not.toBe(s.files[1]!.content.replace(/proj/g, 'other'));
  });

  it('holds a sheet symbol per page on the root sheet and nothing else, each naming its page file', () => {
    const k = build(GOLDEN.find((g) => g.id === 'mixed-board-blocks')!);
    const d = k.committedDesign();
    const view = k.state().view;
    const pages = view.sheets.flatMap((s) => s.pages);
    expect(pages.length).toBe(2);
    const s = exportOf(d, view);
    const root = fileOf(s, 'proj.kicad_sch');
    expect(root.filter(Array.isArray).map((x) => x[0])).toEqual(['version', 'generator', 'generator_version', 'uuid', 'paper', 'title_block', 'lib_symbols', 'sheet', 'sheet', 'sheet_instances', 'embedded_fonts']);
    expect(child(root, 'uuid')![1]).toBe(s.root.uuid);
    expect(child(root, 'lib_symbols')!.length).toBe(1);
    expect(child(child(root, 'sheet_instances')!, 'path')).toEqual(['path', '/', ['page', '0']]);
    const sheets = children(root, 'sheet').sort((a, b) => (child(a, 'at')![1] as number) - (child(b, 'at')![1] as number));
    sheets.forEach((sh, i) => {
      const prop = (n: string) => children(sh, 'property').find((p) => p[1] === n)![2];
      expect(prop('Sheetfile')).toBe(`proj-${pages[i]!.number}.kicad_sch`);
      expect(prop('Sheetname')).toBe(pages[i]!.name);
      expect(child(sh, 'uuid')![1]).toBe(s.pages[i]!.sheet);
      const path = child(child(child(sh, 'instances')!, 'project')!, 'path')!;
      expect(path[1]).toBe(`/${s.root.uuid}`);
      expect(child(path, 'page')![1]).toBe(String(pages[i]!.number));
      // each page file holds the symbols on that page, their instances under its sheet
      const file = fileOf(s, prop('Sheetfile') as string);
      for (const sym of children(file, 'symbol')) {
        const p = child(child(child(sym, 'instances')!, 'project')!, 'path')!;
        expect(p[1]).toBe(`/${s.root.uuid}/${s.pages[i]!.sheet}`);
      }
    });
    // every symbol on a page, its path for the board's footprint
    for (const sym of view.sheets.flatMap((x) => x.symbols)) {
      const at = s.symbols.get(placementKey(sym))!;
      expect(at.path).toBe(`/${at.sheet}/${at.symbol}`);
      expect(s.paths.get(sym.componentId)).toBe(at.path);
    }
  });

  it('places each symbol at its anchor in mm on its page, with its fields, pins and instance', () => {
    const k = buck();
    const d = k.committedDesign();
    const view = k.state().view;
    const lib = kicadSymbolLib(d, view, STAMP);
    const s = kicadSchematic(d, view, lib, 'proj', { stamp: STAMP });
    const page = fileOf(s, 'proj-1.kicad_sch');
    const rect = view.sheets[0]!.pages[0]!.rect;
    const placed = children(page, 'symbol').filter((x) => !(child(x, 'lib_id')![1] as string).startsWith('4k7:PWR_'));
    const syms = view.sheets[0]!.symbols;
    expect(placed.length).toBe(syms.length);
    const embedded = new Set(children(child(page, 'lib_symbols')!, 'symbol').map((x) => x[1]));
    for (const sv of syms) {
      const p = lib.placements.get(placementKey(sv))!;
      const node = placed.find((x) => child(x, 'uuid')![1] === s.symbols.get(placementKey(sv))!.symbol)!;
      expect(child(node, 'lib_id')![1]).toBe(`4k7:${p.lib}`);
      expect(embedded.has(`4k7:${p.lib}`)).toBe(true);
      expect(child(node, 'at')).toEqual(['at', Math.round((p.at.x - rect.x) * MM * 1e6) / 1e6, Math.round((p.at.y - rect.y) * MM * 1e6) / 1e6, 0]);
      // on KiCad's 50 mil grid
      for (const v of (child(node, 'at')!.slice(1, 3) as number[])) expect(Math.abs(v / 1.27 - Math.round(v / 1.27))).toBeLessThan(1e-6);
      expect(child(node, 'mirror')).toBeUndefined();
      const prop = (n: string) => children(node, 'property').find((x) => x[1] === n)?.[2];
      expect(prop('Reference')).toBe(sv.refdes);
      expect(prop('Value')).toBe(sv.value);
      expect(prop('Footprint')).toMatch(/^4k7:\S+$/);
      expect(children(node, 'pin').map((x) => x[1]).sort()).toEqual(sv.pins.map((x) => x.number).sort());
      const inst = child(child(child(node, 'instances')!, 'project')!, 'path')!;
      expect(child(inst, 'reference')![1]).toBe(sv.refdes);
      expect(child(inst, 'unit')![1]).toBe(p.unit);
    }
    // a footprint the board names overrides the package's
    const named = kicadSchematic(d, view, lib, 'proj', { stamp: STAMP, footprint: () => '4k7:Mine' });
    expect(named.files[1]!.content).toContain('"Footprint" "4k7:Mine"');
  });

  it('writes wires, junctions and no-connects, net labels as global labels and supplies as power symbols, blocks as frames', () => {
    const k = build(GOLDEN.find((g) => g.id === 'mixed-board-blocks')!);
    const d = k.committedDesign();
    const view = k.state().view;
    const sheet = view.sheets[0]!;
    expect(sheet.pages.length).toBe(2);
    const s = exportOf(d, view);
    // the items of every page, as one list
    const files = s.pages.map((p) => fileOf(s, p.file));
    const page: SList = ['kicad_sch', ['lib_symbols', ...files.flatMap((f) => children(child(f, 'lib_symbols')!, 'symbol'))], ...files.flatMap((f) => f.slice(1).filter((x): x is SList => Array.isArray(x) && x[0] !== 'lib_symbols'))];
    const pieces = sheet.wires.reduce((n, w) => n + w.pts.length / 2 - 1, 0);
    expect(children(page, 'wire').length).toBeGreaterThanOrEqual(pieces);
    expect(children(page, 'junction').length).toBe(sheet.junctions.length);
    expect(children(page, 'no_connect').length).toBe(sheet.noConnects.length);
    const nets = sheet.labels.filter((l) => l.kind === 'net');
    const globals = children(page, 'global_label');
    expect(globals.map((g) => g[1]).sort()).toEqual(nets.map((l) => l.text).sort());
    const shapes = new Set(globals.map((g) => text(child(g, 'shape')![1])));
    expect([...shapes].sort()).toEqual(expect.arrayContaining(['bidirectional', 'output', 'passive']));
    const supplies = sheet.labels.filter((l) => l.kind !== 'net');
    const power = children(page, 'symbol').filter((x) => (child(x, 'lib_id')![1] as string).startsWith('4k7:PWR_'));
    expect(power.length).toBe(supplies.length);
    const refs = power.map((x) => children(x, 'property').find((p) => p[1] === 'Reference')![2] as string);
    expect(refs.every((r) => r.startsWith('#PWR'))).toBe(true);
    expect(new Set(refs).size).toBe(refs.length);
    for (const node of children(child(page, 'lib_symbols')!, 'symbol').filter((x) => (x[1] as string).startsWith('4k7:PWR_'))) {
      expect(child(node, 'power')).toEqual(['power', expect.objectContaining({ name: 'global' })]);
      const pin = children(children(node, 'symbol').find((u) => (u[1] as string).endsWith('_1_1'))!, 'pin')[0]!;
      expect(text(pin[1])).toBe('power_in');
      expect(child(pin, 'name')![1]).toBe(children(node, 'property').find((p) => p[1] === 'Value')![2]);
    }
    const blocks = sheet.blocks ?? [];
    expect(blocks.length).toBeGreaterThan(0);
    expect(children(page, 'rectangle').length).toBe(blocks.length);
    expect(children(page, 'text').map((t) => t[1]).sort()).toEqual(blocks.map((b) => b.title.toUpperCase()).sort());
  });

  it('cuts a wire where a point of its own net lies on it, not where another net crosses it, and draws a supply’s stub and stem as wires', () => {
    const label = (l: Partial<LabelView>): LabelView => ({ x: 0, y: 0, text: 'N', netId: 'n', kind: 'net', dir: 'right', ...l });
    const view: SchematicView = {
      paper: 'A4',
      constraintStatus: {},
      sheets: [
        {
          id: 's',
          name: 'Main',
          bbox: { x: 0, y: 0, w: 11700, h: 8300 },
          pages: [{ number: 1, name: 'Main', rect: { x: 0, y: 0, w: 11700, h: 8300 } }],
          symbols: [],
          wires: [
            { netId: 'a', pts: [1000, 1000, 3000, 1000] },
            { netId: 'a', pts: [2000, 1000, 2000, 2000] },
            { netId: 'b', pts: [2500, 500, 2500, 1000] },
          ],
          junctions: [{ x: 2000, y: 1000 }],
          labels: [
            label({ x: 1500, y: 1000, netId: 'a', text: 'A', dir: 'on' }),
            label({ x: 1000, y: 1000, netId: 'a', text: 'A', dir: 'left', flow: 'in' }),
            label({ x: 3000, y: 1000, netId: 'a', text: 'A', dir: 'right', flow: 'out' }),
            label({ x: 2000, y: 2000, netId: 'a', text: 'A', dir: 'down', flow: 'io' }),
            label({ x: 2500, y: 500, netId: 'b', text: 'VCC', kind: 'rail', dir: 'up', stub: 'right', stubLen: 200, rise: 100 }),
            label({ x: 5000, y: 5000, netId: 'g', text: 'GND', kind: 'ground', dir: 'down' }),
          ],
          noConnects: [{ x: 6000, y: 6000 }],
          blocks: [{ title: 'Power', rect: { x: 800, y: 300, w: 3000, h: 2000 } }],
        },
      ],
    };
    const d = { components: {}, parts: {}, nets: {} } as unknown as Design;
    const s = exportOf(d, view);
    const page = fileOf(s, 'proj-1.kicad_sch');
    const ends = children(page, 'wire').map((w) => children(child(w, 'pts')!, 'xy').map((p) => [(p[1] as number) / MM, (p[2] as number) / MM].map(Math.round).join(',')).join(' ')).sort();
    // net a's long wire cut at the label on it and at the junction, not where net b's wire ends on it; net b's stub and stem
    expect(ends).toEqual(['1000,1000 1500,1000', '1500,1000 2000,1000', '2000,1000 2000,2000', '2000,1000 3000,1000', '2500,500 2500,1000', '2500,500 2700,500', '2700,500 2700,400'].sort());
    const globals = children(page, 'global_label').map((g) => [g[1], text(child(g, 'shape')![1]), child(g, 'at')![3]]);
    expect(globals).toEqual(
      expect.arrayContaining([
        ['A', 'passive', 0],
        ['A', 'input', 180],
        ['A', 'output', 0],
        ['A', 'bidirectional', 270],
      ]),
    );
    const power = children(page, 'symbol');
    const at = (v: string) => child(power.find((p) => children(p, 'property').find((q) => q[1] === 'Value')![2] === v)!, 'at')!.slice(1, 3).map((x) => Math.round((x as number) / MM));
    expect(at('VCC')).toEqual([2700, 400]);
    expect(at('GND')).toEqual([5000, 5000]);
    expect(children(child(page, 'lib_symbols')!, 'symbol').map((x) => x[1]).sort()).toEqual(['4k7:PWR_GND', '4k7:PWR_VCC']);
    expect(children(page, 'no_connect').length).toBe(1);
    expect(children(page, 'rectangle').length).toBe(1);
    expect(child(page, 'paper')).toEqual(['paper', 'A4']);
    // an oversized page is on paper of its own size
    view.sheets[0]!.pages[0]!.rect = { x: 0, y: 0, w: 15000, h: 8300 };
    expect(child(fileOf(exportOf(d, view), 'proj-1.kicad_sch'), 'paper')).toEqual(['paper', 'User', 381, 210.82]);
  });
});

/* ---- the netlist (§5) ---- */

describe('netlist read back from the files', () => {
  for (const g of GOLDEN) {
    it(`${g.id}: the pins of each net as the design has them`, () => {
      const k = build(g);
      expectNetlist(k.committedDesign(), k.state().view);
    });
  }

  it('a part drawn as units over two pages', () => {
    const k = splitDesign();
    const d = k.committedDesign();
    const view = k.state().view;
    expect(view.sheets.flatMap((s) => s.pages).length).toBe(2);
    const syms = view.sheets.flatMap((s) => s.symbols);
    expect(syms.filter((x) => x.refdes === 'U1').map((x) => x.unit)).toEqual(['A', 'B', 'C']);
    const s = exportOf(d, view);
    expect(new Set(syms.map((x) => s.symbols.get(placementKey(x))!.page)).size).toBe(2);
    expectNetlist(d, view);
  });

  it('each board of a design of two, from its focus', () => {
    const k = twoBoards();
    const d = k.committedDesign();
    const boards = k.exportBoards();
    expect(boards.length).toBe(2);
    for (const b of boards) {
      const f = focusBoard(d, b.id);
      expectNetlist(f, new Kernel(f).state().view);
    }
  });
});
