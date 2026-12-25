/**
 * The KiCad export as the app downloads it (docs/design/kicad-export.md §§2, 6, 7, step 4 of §8): a project
 * folder per board with its README, on a design of one board and on one of two boards joined by a mate.
 */
import { describe, expect, it } from 'vitest';
import { exportNets, focusBoard, type Kernel } from '@4k7/kernel';
import type { EditOp } from '@4k7/schema';
import { kicadProject, unzip, zip, type KicadProjectBoard } from '../src/index.ts';
import { children, read } from '../src/kicad/sexpr.ts';
import { buck as buckFixture, twoBoards } from '../../kernel/test/fixtures.ts';

function ok(k: Kernel, ops: unknown[]) {
  const r = k.transact({ summary: 'test', ops: ops as EditOp[] });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r).slice(0, 600));
}

/** The boards as the app hands them over (Kernel.exportBoards), each routed. */
function boardsOf(k: Kernel): KicadProjectBoard[] {
  return k.exportBoards().map((x) => ({ name: x.name, view: k.board({}, x.id), nets: x.nets }));
}

const file = (files: { name: string; content: string }[], name: string) => files.find((f) => f.name === name)?.content;
const classes = (pro: string) => Object.fromEntries(JSON.parse(pro).net_settings.netclass_patterns.map((p: { pattern: string; netclass: string }) => [p.pattern, p.netclass]));
const refs = (pcb: string) => children(read(pcb), 'footprint').map((f) => children(f, 'property').find((p) => p[1] === 'Reference')![2]);

describe('kicadProject', () => {
  it('one board: a folder with the project, board, library and README, the power nets in Power, as a zip', async () => {
    const k = buckFixture();
    ok(k, [{ op: 'set_net', net: 'SW', track_mm: 0.6 }, { op: 'route' }]);
    const files = kicadProject(k.draftDesign(), boardsOf(k), { version: '0.6.1' }, 'buck');
    const names = files.map((f) => f.name);
    expect(names.slice(0, 3)).toEqual(['buck-kicad/buck.kicad_pro', 'buck-kicad/buck.kicad_pcb', 'buck-kicad/fp-lib-table']);
    expect(names.filter((n) => n.startsWith('buck-kicad/4k7.pretty/') && n.endsWith('.kicad_mod')).length).toBeGreaterThan(3);
    expect(names.at(-1)).toBe('buck-kicad/README.txt');
    expect(names.every((n) => n.startsWith('buck-kicad/'))).toBe(true);
    // the nets' classes from the design: supplies and ground Power, SW a width of its own
    const cls = classes(file(files, 'buck-kicad/buck.kicad_pro')!);
    expect(cls).toMatchObject({ '+12V': 'Power', '+3V3': 'Power', GND: 'Power', SW: 'Track_0.6mm' });
    // the README: one way, and everything of §6
    const text = file(files, 'buck-kicad/README.txt')!;
    expect(text).toMatch(/exported from 4k7 0\.6\.1/);
    expect(text).toMatch(/one way\. What you change in KiCad does not come back/);
    for (const what of [/written unfilled: KiCad fills them/, /checks, waivers, constraints and spec/, /enclosure, the panel, sourcing and cost/, /3D models/, /KiCad's font/, /board only/]) expect(text).toMatch(what);
    expect(text).not.toMatch(/mates|boards, each/);
    // the zip holds them all, byte for byte
    const back = await unzip(zip(files));
    expect(back.map((f) => f.name)).toEqual(names);
    expect(new TextDecoder().decode(back.find((f) => f.name === 'buck-kicad/README.txt')!.data)).toBe(text);
    // the same design, the same files
    expect(kicadProject(k.draftDesign(), boardsOf(k), { version: '0.6.1' }, 'buck')).toEqual(files);
  });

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
    // both READMEs name the other folder and the mate
    for (const f of folders) {
      const text = file(files, `${f}/README.txt`)!;
      expect(text).toMatch(/2 boards, each a KiCad project of its own in this zip: buck-Main-kicad\/, buck-LED_board-kicad\//);
      expect(text).toMatch(/J2 on Main - J3 on LED board: cable, 120 mm/);
    }
  });
});
