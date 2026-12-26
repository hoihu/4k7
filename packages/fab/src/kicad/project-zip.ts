/**
 * The KiCad export as the app downloads it: one project folder per board (`<name>-kicad/`), each with
 * the board's files (kicadBoardFiles), its schematic (kicadSchematic) and symbol library
 * (kicadSymbolLib) linked to the board's footprints, and a `README.txt` saying the export is one way and
 * what does not carry over. See docs/design/kicad-export.md §§2, 4, 6, 7.
 */
import type { BoardView, Design, SchematicView } from '@4k7/schema';
import { write } from './sexpr.ts';
import type { FabFile, FabStamp } from '../gerber.ts';
import { kicadBoardFiles, kicadFootprintNames, type KicadSymbolLink } from './board.ts';
import type { KicadNets } from './project.ts';
import { kicadSchematic } from './schematic.ts';
import { kicadSymbolLib } from './symbol.ts';

/**
 * One board of the design for the export: its name, its view (routed, drawn or placed), its nets as its
 * focus has them (exportNets in the kernel), and its schematic as drawn for that focus (without it the
 * folder holds the board only).
 */
export interface KicadProjectBoard {
  name: string;
  view: BoardView;
  nets?: KicadNets;
  schematic?: SchematicView;
}

/** The library table naming the symbol library as library "4k7", as fp-lib-table names the footprints (LIBRARY_TABLE::Format: version 7). */
export function symLibTable(): string {
  return write(['sym_lib_table', ['version', 7], ['lib', ['name', '4k7'], ['type', 'KiCad'], ['uri', '${KIPRJMOD}/4k7.kicad_sym'], ['options', ''], ['descr', 'Symbols of the 4k7 design']]]);
}

/** A name as a file or folder can hold it. */
const fileName = (s: string) => s.replace(/[^\w.-]+/g, '_') || 'board';

/** The mates between boards, one line each: which connector on which board meets which, and how. */
function mateLines(d: Design, boards: KicadProjectBoard[]): string[] {
  const boardOf = (refdes: string) => boards.find((b) => b.view.parts.some((p) => p.refdes === refdes))?.name;
  const end = (id: string) => {
    const refdes = d.components[id]?.refdes ?? id;
    const on = boardOf(refdes);
    return on ? `${refdes} on ${on}` : refdes;
  };
  return Object.values(d.mates ?? {}).map((m) => {
    const how = m.kind === 'stack' ? 'stacked' : m.kind === 'edge' ? 'edge connector' : m.kind === 'wire' ? 'wires' : `cable${m.cable === 'reversed' ? ', reversed' : ''}`;
    const length = m.length_mm !== undefined ? `, ${m.length_mm} mm` : '';
    const pins = m.map?.length ? ` (pins ${m.map.map(([a, b]) => `${a}-${b}`).join(', ')})` : '';
    return `  ${end(m.a)} - ${end(m.b)}: ${how}${length}${pins}`;
  });
}

/** The README of one project folder: one way, the files, what does not carry over, and (several boards) the other folders and the mates. */
function readme(project: string, board: KicadProjectBoard, folders: string[], mates: string[], stamp?: FabStamp, pages: string[] = []): string {
  const b = board.view;
  const lines = [
    `${project}: exported from 4k7${stamp?.version ? ` ${stamp.version}` : ''} as a KiCad 10 project.`,
    '',
    `Open ${project}.kicad_pro in KiCad 10 or later.`,
    '',
    'This export is one way. What you change in KiCad does not come back into 4k7; exporting again',
    'writes the project afresh from the design in 4k7.',
    '',
    'Files',
    `  ${project}.kicad_pro   the project: the board's design rules and net classes`,
    `  ${project}.kicad_pcb   the board`,
    '  fp-lib-table           names 4k7.pretty as the footprint library "4k7"',
    '  4k7.pretty/            one footprint per package, as on the board',
  ];
  if (pages.length) {
    lines.push(
      `  ${project}.kicad_sch   the root sheet: one sheet per page of 4k7's schematic`,
      ...pages.map((f) => `  ${f}   a page of the schematic, as drawn in 4k7`),
      '  4k7.kicad_sym          the symbols, as drawn in 4k7',
      '  sym-lib-table          names 4k7.kicad_sym as the symbol library "4k7"',
    );
  }
  lines.push('');
  if (pages.length) {
    lines.push(
      'The schematic and the board are linked: each footprint knows its symbol, so',
      'Tools > Update PCB from Schematic finds them all and adds nothing.',
      'Every net keeps its 4k7 name. A net 4k7 draws with wires only, without a label, has a small',
      'global label of its name at one of its pins, so KiCad does not name it after a pin',
      '(Net-(R1-Pad1)) and the board keeps its net names.',
      '',
    );
  }
  if (!b.drawn && b.routing !== 'done') lines.push('This board was not routed when it was exported: it has its parts and no tracks.', '');
  else if (b.unrouted.length) lines.push(`${b.unrouted.length} connection${b.unrouted.length === 1 ? ' was' : 's were'} left unrouted when the board was exported; KiCad shows them as unconnected.`, '');
  lines.push(
    'What does not carry over',
    '- The pours (planes and copper areas) are written unfilled: KiCad fills them. Press B in the',
    '  board editor (Edit > Fill All Zones) before you look at the copper or plot it. KiCad fills',
    "  them a little differently from 4k7 (thermal reliefs, islands, the gap round an area), and 4k7's",
    '  checks on its own fill (spoke currents, floating pours, a split under a line) do not apply to it.',
    "- 4k7's checks, waivers, constraints and spec. KiCad's ERC and DRC judge by their own rules: they",
    '  will report things 4k7 does not (silkscreen over pads, courtyards), and the other way round.',
    '- The enclosure, the panel, sourcing and cost.',
    "- 3D models: KiCad shows the board without part bodies. 4k7's STEP download has them.",
    "- Silkscreen text is drawn in KiCad's font; it can sit a little differently.",
    pages.length
      ? "- The schematic's symbols are drawn as 4k7 draws them, each placed unturned; the descriptions of the blocks stay in 4k7's design document."
      : '- The schematic: this export holds the board only.',
  );
  if (folders.length > 1) {
    lines.push('', `The design has ${folders.length} boards, each a KiCad project of its own in this zip: ${folders.map((f) => `${f}/`).join(', ')}.`);
    if (pages.length) lines.push("Each project's schematic holds the parts of its board.");
    if (mates.length) lines.push('They are joined by these mates, which only 4k7 knows of (KiCad has no link between projects):', ...mates);
  }
  return `${lines.join('\n')}\n`;
}

/** One board's folder: the schematic (where the board has one) first, so the board's footprints can carry their symbols' paths. */
function boardFolder(design: Design, b: KicadProjectBoard, project: string, folder: string, folders: string[], mates: string[], stamp?: FabStamp): FabFile[] {
  const at = (files: FabFile[]) => files.map((f) => ({ ...f, name: `${folder}/${f.name}` }));
  if (!b.schematic) return at([...kicadBoardFiles(b.view, project, stamp, b.nets), { name: 'README.txt', content: readme(project, b, folders, mates, stamp) }]);
  const footprints = kicadFootprintNames(b.view);
  const lib = kicadSymbolLib(design, b.schematic, stamp);
  const sch = kicadSchematic(design, b.schematic, lib, project, { stamp, footprint: (id) => footprints.get(id) });
  const pageOf = new Map(sch.pages.map((p) => [p.sheet, p]));
  const links = (id: string): KicadSymbolLink | undefined => {
    const path = sch.paths.get(id);
    const page = path ? pageOf.get(path.split('/')[1]!) : undefined;
    return path && page ? { path, sheetname: `/${page.name}/`, sheetfile: page.file } : undefined;
  };
  return at([
    ...kicadBoardFiles(b.view, project, stamp, b.nets, links),
    { name: 'sym-lib-table', content: symLibTable() },
    { name: '4k7.kicad_sym', content: lib.text },
    ...sch.files,
    { name: 'README.txt', content: readme(project, b, folders, mates, stamp, sch.pages.map((p) => p.file)) },
  ]);
}

/**
 * The design as KiCad projects for one zip (zip.ts): with one board `<name>-kicad/`, with several
 * `<name>-<board>-kicad/` per board, each with its `.kicad_pro`, `.kicad_pcb`, `fp-lib-table`,
 * `4k7.pretty/`, and (with its schematic) `sym-lib-table`, `4k7.kicad_sym`, `<project>.kicad_sch` and a
 * `<project>-<n>.kicad_sch` per page, and `README.txt`. `boards` in the design's order, each from its own
 * focus; `name` the design's name the files are written under.
 */
export function kicadProject(design: Design, boards: KicadProjectBoard[], stamp?: FabStamp, name: string = design.name): FabFile[] {
  const base = fileName(name);
  const projects = boards.map((b) => (boards.length > 1 ? `${base}-${fileName(b.name)}` : base));
  const folders = projects.map((p) => `${p}-kicad`);
  const mates = boards.length > 1 ? mateLines(design, boards) : [];
  return boards.flatMap((b, i) => boardFolder(design, b, projects[i]!, folders[i]!, folders, mates, stamp));
}
