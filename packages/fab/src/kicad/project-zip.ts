/**
 * The KiCad export as the app downloads it: one project folder per board (`<name>-kicad/`), each with
 * the board's files (kicadBoardFiles) and a `README.txt` saying the export is one way and what does not
 * carry over. See docs/design/kicad-export.md §§2, 6, 7.
 */
import type { BoardView, Design } from '@4k7/schema';
import type { FabFile, FabStamp } from '../gerber.ts';
import { kicadBoardFiles } from './board.ts';
import type { KicadNets } from './project.ts';

/** One board of the design for the export: its name, its view (routed, drawn or placed), and its nets as its focus has them (exportNets in the kernel). */
export interface KicadProjectBoard {
  name: string;
  view: BoardView;
  nets?: KicadNets;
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
function readme(project: string, board: KicadProjectBoard, folders: string[], mates: string[], stamp?: FabStamp): string {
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
    '',
  ];
  if (!b.drawn && b.routing !== 'done') lines.push('This board was not routed when it was exported: it has its parts and no tracks.', '');
  else if (b.unrouted.length) lines.push(`${b.unrouted.length} connection${b.unrouted.length === 1 ? ' was' : 's were'} left unrouted when the board was exported; KiCad shows them as unconnected.`, '');
  lines.push(
    'What does not carry over',
    '- The pours (planes and copper areas) are written unfilled: KiCad fills them. Press B in the',
    '  board editor (Edit > Fill All Zones) before you look at the copper or plot it. KiCad fills',
    "  them a little differently from 4k7 (thermal reliefs, islands, the gap round an area), and 4k7's",
    '  checks on its own fill (spoke currents, floating pours, a split under a line) do not apply to it.',
    "- 4k7's checks, waivers, constraints and spec. KiCad's DRC judges by its own rules: it will report",
    '  things 4k7 does not (silkscreen over pads, courtyards), and the other way round.',
    '- The enclosure, the panel, sourcing and cost.',
    "- 3D models: KiCad shows the board without part bodies. 4k7's STEP download has them.",
    "- Silkscreen text is drawn in KiCad's font; it can sit a little differently.",
    '- The schematic: this export holds the board only.',
  );
  if (folders.length > 1) {
    lines.push('', `The design has ${folders.length} boards, each a KiCad project of its own in this zip: ${folders.map((f) => `${f}/`).join(', ')}.`);
    if (mates.length) lines.push('They are joined by these mates, which only 4k7 knows of (KiCad has no link between projects):', ...mates);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The design as KiCad projects for one zip (zip.ts): with one board `<name>-kicad/`, with several
 * `<name>-<board>-kicad/` per board, each with its `.kicad_pro`, `.kicad_pcb`, `fp-lib-table`,
 * `4k7.pretty/` and `README.txt`. `boards` in the design's order, each from its own focus; `name`
 * the design's name the files are written under.
 */
export function kicadProject(design: Design, boards: KicadProjectBoard[], stamp?: FabStamp, name: string = design.name): FabFile[] {
  const base = fileName(name);
  const projects = boards.map((b) => (boards.length > 1 ? `${base}-${fileName(b.name)}` : base));
  const folders = projects.map((p) => `${p}-kicad`);
  const mates = boards.length > 1 ? mateLines(design, boards) : [];
  return boards.flatMap((b, i) => [
    ...kicadBoardFiles(b.view, projects[i]!, stamp, b.nets).map((f) => ({ ...f, name: `${folders[i]}/${f.name}` })),
    { name: `${folders[i]}/README.txt`, content: readme(projects[i]!, b, folders, mates, stamp) },
  ]);
}
