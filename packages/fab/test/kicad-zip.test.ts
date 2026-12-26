/**
 * The KiCad export as the app downloads it (docs/design/kicad-export.md §§2, 4, 6, 7, steps 4 and 7 of §8): a
 * project folder per board with its schematic and README, on a design of one board and on one of two boards
 * joined by a mate; each footprint linked to its symbol, and the nets of schematic and board alike by name.
 */
import { describe, expect, it } from 'vitest';
import { exportNets, focusBoard, type Kernel } from '@4k7/kernel';
import type { EditOp } from '@4k7/schema';
import { kicadProject, unzip, zip, type KicadProjectBoard } from '../src/index.ts';
import { child, children, read, type SList } from '../src/kicad/sexpr.ts';
import { buck as buckFixture, twoBoards } from '../../kernel/test/fixtures.ts';
import { build, GOLDEN } from '../../kernel/bench/schematic-golden.ts';
import { readBack } from './kicad-readback.ts';

function ok(k: Kernel, ops: unknown[]) {
  const r = k.transact({ summary: 'test', ops: ops as EditOp[] });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r).slice(0, 600));
}

/** The boards as the app hands them over (Kernel.exportBoards), each routed, with its schematic. */
function boardsOf(k: Kernel): KicadProjectBoard[] {
  return k.exportBoards().map((x) => ({ name: x.name, view: k.board({}, x.id), nets: x.nets, schematic: x.schematic }));
}

const file = (files: { name: string; content: string }[], name: string) => files.find((f) => f.name === name)?.content;
const classes = (pro: string) => Object.fromEntries(JSON.parse(pro).net_settings.netclass_patterns.map((p: { pattern: string; netclass: string }) => [p.pattern, p.netclass]));
const refs = (pcb: string) => children(read(pcb), 'footprint').map((f) => children(f, 'property').find((p) => p[1] === 'Reference')![2]);

type Files = { name: string; content: string }[];
const prop = (n: SList, name: string) => children(n, 'property').find((p) => p[1] === name)?.[2] as string | undefined;

/**
 * One folder's board and schematic are linked: every footprint of a part carries the path of its
 * component's (first) symbol and its page's sheet, every symbol names its footprint as the board does,
 * and the nets read back from the schematic are the board's, name for name and pin for pin. `all`: every
 * symbol's part is on the board (else those without a package to place are left out).
 */
function expectLinked(files: Files, folder: string, project: string, all = true) {
  const inFolder = files.filter((f) => f.name.startsWith(`${folder}/`)).map((f) => ({ ...f, name: f.name.slice(folder.length + 1) }));
  const pcb = read(file(inFolder, `${project}.kicad_pcb`)!);
  const root = read(file(inFolder, `${project}.kicad_sch`)!);
  // the schematic's symbols: reference → each unit's path, page file and sheet name, and footprint
  const syms = new Map<string, { path: string; file: string; sheet: string; footprint: string }[]>();
  for (const sheet of children(root, 'sheet')) {
    const page = read(file(inFolder, prop(sheet, 'Sheetfile')!)!);
    for (const sym of children(page, 'symbol')) {
      const ref = prop(sym, 'Reference')!;
      if (ref.startsWith('#PWR')) continue;
      syms.set(ref, [...(syms.get(ref) ?? []), { path: `/${child(sheet, 'uuid')![1] as string}/${child(sym, 'uuid')![1] as string}`, file: prop(sheet, 'Sheetfile')!, sheet: prop(sheet, 'Sheetname')!, footprint: prop(sym, 'Footprint')! }]);
    }
  }
  expect(syms.size).toBeGreaterThan(0);
  const boardPins = new Map<string, string[]>();
  const free = new Set<string>();
  let linked = 0;
  for (const fp of children(pcb, 'footprint')) {
    const ref = prop(fp, 'Reference')!;
    const units = syms.get(ref);
    if (!units) {
      // only a mounting hole has no symbol
      expect(fp[1] as string, ref).toMatch(/^4k7:MH-/);
      expect(child(fp, 'path')).toBeUndefined();
      continue;
    }
    linked++;
    const path = child(fp, 'path')![1] as string;
    const unit = units.find((u) => u.path === path);
    expect(unit, `${ref} ${path}`).toBeTruthy();
    expect(child(fp, 'sheetfile')![1]).toBe(unit!.file);
    expect(child(fp, 'sheetname')![1]).toBe(`/${unit!.sheet}/`);
    for (const u of units) expect(u.footprint, ref).toBe(fp[1]);
    for (const pad of children(fp, 'pad')) {
      const net = child(pad, 'net')?.[1] as string | undefined;
      const pin = `${ref}.${pad[1] as string}`;
      if (net) boardPins.set(net, [...new Set([...(boardPins.get(net) ?? []), pin])]);
      else free.add(pin);
    }
  }
  // every symbol has its footprint, but where its part has no package to place (the golden designs' test parts)
  const onBoard = new Set(children(pcb, 'footprint').map((fp) => prop(fp, 'Reference')!));
  expect(linked).toBe(syms.size - [...syms.keys()].filter((r) => !onBoard.has(r)).length);
  if (all) expect(linked).toBe(syms.size);
  // the nets: each net of the schematic has one name, the board's, and the board's pins
  const back = readBack(inFolder, `${project}.kicad_sch`);
  const schPins = new Map<string, string[]>();
  for (const n of back.map((x) => ({ ...x, pins: x.pins.filter((p) => onBoard.has(p.split('.')[0]!)) }))) {
    if (!n.names.length) {
      // a net KiCad would name itself: only pins on no net (not connected)
      for (const p of n.pins) expect(free.has(p), p).toBe(true);
      continue;
    }
    expect(n.names.length, n.names.join(' ')).toBe(1);
    schPins.set(n.names[0]!, n.pins);
  }
  expect(new Map([...schPins].filter(([, p]) => p.length))).toEqual(new Map([...boardPins].map(([n, p]) => [n, p.sort()])));
}

describe('kicadProject', () => {
  it('one board: a folder with the project, board, library and README, the power nets in Power, as a zip', async () => {
    const k = buckFixture();
    ok(k, [{ op: 'set_net', net: 'SW', track_mm: 0.6 }, { op: 'route' }]);
    const files = kicadProject(k.draftDesign(), boardsOf(k), { version: '0.6.1' }, 'buck');
    const names = files.map((f) => f.name);
    expect(names.slice(0, 3)).toEqual(['buck-kicad/buck.kicad_pro', 'buck-kicad/buck.kicad_pcb', 'buck-kicad/fp-lib-table']);
    expect(names.filter((n) => n.startsWith('buck-kicad/4k7.pretty/') && n.endsWith('.kicad_mod')).length).toBeGreaterThan(3);
    expect(names.slice(-5)).toEqual(['buck-kicad/sym-lib-table', 'buck-kicad/4k7.kicad_sym', 'buck-kicad/buck.kicad_sch', 'buck-kicad/buck-1.kicad_sch', 'buck-kicad/README.txt']);
    expect(file(files, 'buck-kicad/sym-lib-table')).toBe('(sym_lib_table\n\t(version 7)\n\t(lib\n\t\t(name "4k7")\n\t\t(type "KiCad")\n\t\t(uri "${KIPRJMOD}/4k7.kicad_sym")\n\t\t(options "")\n\t\t(descr "Symbols of the 4k7 design")\n\t)\n)\n');
    expectLinked(files, 'buck-kicad', 'buck');
    expect(names.every((n) => n.startsWith('buck-kicad/'))).toBe(true);
    // the nets' classes from the design: supplies and ground Power, SW a width of its own
    const cls = classes(file(files, 'buck-kicad/buck.kicad_pro')!);
    expect(cls).toMatchObject({ '+12V': 'Power', '+3V3': 'Power', GND: 'Power', SW: 'Track_0.6mm' });
    // the README: one way, and everything of §6
    const text = file(files, 'buck-kicad/README.txt')!;
    expect(text).toMatch(/exported from 4k7 0\.6\.1/);
    expect(text).toMatch(/one way\. What you change in KiCad does not come back/);
    for (const what of [/written unfilled: KiCad fills them/, /checks, waivers, constraints and spec/, /enclosure, the panel, sourcing and cost/, /3D models/, /KiCad's font/]) expect(text).toMatch(what);
    for (const what of ['buck.kicad_sch', 'buck-1.kicad_sch', '4k7.kicad_sym', 'sym-lib-table', 'Update PCB from Schematic']) expect(text).toContain(what);
    expect(text).toMatch(/small\s+global label of its name at one of its pins/);
    expect(text).not.toMatch(/board only/);
    expect(text).not.toMatch(/mates|boards, each/);
    // the zip holds them all, byte for byte
    const back = await unzip(zip(files));
    expect(back.map((f) => f.name)).toEqual(names);
    expect(new TextDecoder().decode(back.find((f) => f.name === 'buck-kicad/README.txt')!.data)).toBe(text);
    // the same design, the same files
    expect(kicadProject(k.draftDesign(), boardsOf(k), { version: '0.6.1' }, 'buck')).toEqual(files);
  });

  it('without a schematic, the board only, and its README says so', () => {
    const k = buckFixture();
    const files = kicadProject(k.draftDesign(), k.exportBoards().map((x) => ({ name: x.name, view: k.boardPlacement(x.id), nets: x.nets })), undefined, 'buck');
    expect(files.some((f) => /kicad_sch|kicad_sym|sym-lib-table/.test(f.name))).toBe(false);
    expect(file(files, 'buck-kicad/README.txt')).toMatch(/board only/);
  });

  for (const g of GOLDEN) {
    it(`${g.id}: footprints linked to their symbols, the nets alike in schematic and board`, () => {
      const k = build(g);
      const files = kicadProject(k.draftDesign(), k.exportBoards().map((x) => ({ name: x.name, view: k.boardPlacement(x.id), nets: x.nets, schematic: x.schematic })), undefined, 'g');
      expectLinked(files, 'g-kicad', 'g', false);
    });
  }

  it('a board not routed says so in its README', () => {
    const k = buckFixture();
    const files = kicadProject(k.draftDesign(), k.exportBoards().map((x) => ({ name: x.name, view: k.boardPlacement(x.id), nets: x.nets })), undefined, 'buck');
    expect(file(files, 'buck-kicad/README.txt')).toMatch(/not routed when it was exported/);
  });

  it('two boards joined by a cable: a folder per board with its own parts and classes, the mate named in each README', () => {
    const k = twoBoards();
    ok(k, [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable', length_mm: 120 }, { op: 'route', board: 'Main' }, { op: 'route', board: 'LED board' }]);
    const boards = boardsOf(k);
    expect(boards.map((b) => b.name)).toEqual(['Main', 'LED board']);
    const files = kicadProject(k.draftDesign(), boards, { version: '0.6.1' }, 'buck');
    const folders = [...new Set(files.map((f) => f.name.split('/')[0]))];
    expect(folders).toEqual(['buck-Main-kicad', 'buck-LED_board-kicad']);
    const main = file(files, 'buck-Main-kicad/buck-Main.kicad_pcb')!;
    const led = file(files, 'buck-LED_board-kicad/buck-LED_board.kicad_pcb')!;
    expect(refs(led).sort()).toEqual(['D2', 'J3', 'R4']);
    expect(refs(main)).toEqual(expect.arrayContaining(['U1', 'J2']));
    expect(refs(main)).not.toContain('D2');
    // each board's classes from its own focus: LED_A is on the LED board only, SW on Main only
    const ledCls = classes(file(files, 'buck-LED_board-kicad/buck-LED_board.kicad_pro')!);
    expect(ledCls).toEqual({ '+3V3': 'Power', GND: 'Power' });
    expect(classes(file(files, 'buck-Main-kicad/buck-Main.kicad_pro')!)).toMatchObject({ '+12V': 'Power', '+3V3': 'Power', GND: 'Power' });
    expect(boards[1]!.nets).toEqual(exportNets(focusBoard(k.draftDesign(), k.exportBoards()[1]!.id)));
    // each folder its own schematic, of its board's parts, linked to its board
    expectLinked(files, 'buck-Main-kicad', 'buck-Main');
    expectLinked(files, 'buck-LED_board-kicad', 'buck-LED_board');
    const ledSch = files.filter((f) => /^buck-LED_board-kicad\/buck-LED_board-\d+\.kicad_sch$/.test(f.name)).map((f) => f.content).join('');
    expect(ledSch).toContain('"Reference" "D2"');
    expect(ledSch).not.toContain('"Reference" "U1"');
    expect(kicadProject(k.draftDesign(), boardsOf(k), { version: '0.6.1' }, 'buck')).toEqual(files);
    // both READMEs name the other folder and the mate
    for (const f of folders) {
      const text = file(files, `${f}/README.txt`)!;
      expect(text).toMatch(/2 boards, each a KiCad project of its own in this zip: buck-Main-kicad\/, buck-LED_board-kicad\//);
      expect(text).toMatch(/J2 on Main - J3 on LED board: cable, 120 mm/);
    }
  });
});
