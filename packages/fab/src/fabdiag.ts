/**
 * The netlist check of the board's own production files (netcheck.ts), and the ring and wall
 * clearance of their plated holes (filecheck.ts), as diagnostics, so the layout's checks and
 * get_diagnostics carry what the files would build beside the DRC. One code per kind of finding;
 * positions in the board's coordinates. See docs/design/fab-check.md.
 */
import { viaInPadOpen, type BoardView, type Diagnostic, type FabLimits, type Severity } from '@4k7/schema';
import { readFabFiles, type Box, type FabSet } from './fabread.ts';
import { gerbers, readFilledVias } from './gerber.ts';
import { checkHoleClearance, checkHoleRings, checkViasInPads, type ClearanceFinding, type RingFinding, type ViaPadFinding } from './filecheck.ts';
import { checkFabSet, type CopperCheck, type CopperFindingKind, type NetDesign } from './netcheck.ts';
import { boardNetDesign } from './netdesign.ts';

export const FAB_CODES = { short: 'FAB.SHORT', open: 'FAB.OPEN', pad: 'FAB.PAD_MISSING', clearance: 'FAB.CLEARANCE', floating: 'FAB.FLOATING' } as const satisfies Record<CopperFindingKind, string>;

// (FAB.CLEARANCE a warning, as FAB.HOLE_COPPER: the board's DRC.CLEARANCE holds the copper to the rule itself)
const SEVERITY: Record<CopperFindingKind, Severity> = { short: 'error', open: 'error', pad: 'error', clearance: 'warning', floating: 'warning' };

/** A finding about more pads than this names its nets only (a short of GND lists every GND pad). */
const NAMED_PADS = 6;

/** The ring the holes are held to where the board's fab profile gives none (mm): the thinnest any preset allows. */
const RING = 0.05;

/** The netlist check, with the plated holes' rings and walls measured in the same files, and the vias in pads held against the filled list (absent: not measured). */
export type BoardFilesCheck = CopperCheck & { rings?: RingFinding[]; holeCopper?: ClearanceFinding[]; viasInPads?: ViaPadFinding[] };

/** The board's files made as the export makes them (not stamped), read back and held against it; null without copper. */
export function checkBoardFiles(b: BoardView): BoardFilesCheck | null {
  return checkFileSet(readFabFiles(gerbers(b, 'board')), boardNetDesign(b), b.fab?.limits ?? {}, { fresh: true });
}

/**
 * Files read back (the board's, or its panel's as the export writes them): the netlist check and the
 * holes against the fab's limits, from one read. With `filled` (the filled-vias list), the vias in
 * pads not in it too (a hint: vias are open unless filled on purpose); the board's own checks leave that to DRC.VIA_IN_PAD_FILL.
 */
export function checkFileSet(set: FabSet, design: NetDesign, l: Partial<FabLimits>, opts: { fresh?: boolean; filled?: { x: number; y: number }[] } = {}): BoardFilesCheck | null {
  const c = checkFabSet(set, design, opts);
  if (!c) return null;
  const rings = checkHoleRings(set, { viaRing: l.viaRing ?? RING, pthRing: l.annularRing ?? RING }, design);
  return { ...c, rings, holeCopper: checkHoleClearance(set, l, design), ...(opts.filled ? { viasInPads: checkViasInPads(set, opts.filled, design) } : {}) };
}

/** The files the export writes (the Gerbers, drill files and `<name>-filled-vias.txt`; others are skipped) checked as checkFileSet does, the vias in pads against the list (none without it). */
export function checkExportFiles(files: { name: string; content: string }[], design: NetDesign, l: Partial<FabLimits>): BoardFilesCheck | null {
  const list = files.find((f) => f.name.endsWith('-filled-vias.txt'));
  return checkFileSet(readFabFiles(files), design, l, { fresh: true, filled: list ? readFilledVias(list.content) : [] });
}

/**
 * The check's findings as FAB.* diagnostics of board `b` (the one the files were made from). Copper
 * joined to nothing where the board marks the plane floating itself is left to DRC.FLOATING_PLANE.
 */
export function fabDiagnostics(c: BoardFilesCheck | null, b: BoardView): Diagnostic[] {
  if (!c) return [];
  const floating = new Set(b.zones.filter((z) => z.floating).map((z) => `${z.layer}|${b.netNames[z.netId] ?? z.netId}`));
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return c.findings
    .filter((f) => !(f.kind === 'floating' && f.nets.length && f.nets.every((n) => floating.has(`${f.layer}|${n}`))))
    .map<Diagnostic>((f) => ({
      code: FAB_CODES[f.kind],
      severity: SEVERITY[f.kind],
      message: `Production files: ${f.text}`,
      entities: [...(f.pads.length <= NAMED_PADS ? f.pads : []), ...f.nets.map((n) => `net:${n}`)],
      // (the files count y up from the board's bottom edge)
      at: { x: r(f.at.x), y: r(b.outline.h - f.at.y) },
      source: 'the Gerber and drill files read back (docs/design/fab-check.md)',
    }))
    .concat(holeDiagnostics([...(c.rings ?? []), ...(c.holeCopper ?? [])], b))
    .concat((c.viasInPads ?? []).map((f) => ({
      code: 'FAB.VIA_IN_PAD_OPEN',
      severity: 'info',
      message: `Production files: ${viaInPadOpen(`the via${f.net ? ` (${f.net})` : ''} with a ${Math.round(f.drill * 1000) / 1000} mm hole, not in the filled-vias list,`, `${f.pad ? `pad ${f.pad}` : 'a pad'} (${f.layers.join(', ')})`)}`,
      entities: [...(f.pad ? [f.pad] : []), ...(f.net ? [`net:${f.net}`] : [])],
      at: { x: r(f.x), y: r(b.outline.h - f.y) },
      source: 'the Gerber and drill files and the filled-vias list read back (docs/design/fab-check.md)',
    })));
}

/** A finding of the files at its spot in them (files' mm, y up), for the Gerber viewer: the layers it names (none: all). */
export interface FileMark {
  code: string;
  severity: Severity;
  text: string;
  at: { x: number; y: number };
  layers: string[];
  /** An area round it to show. */
  area: Box;
}

/**
 * Every finding of a check of files as marks where the files have it: the netlist check's, and, with
 * `b` (the board the files were made from, or whose panel), the holes' and the vias in pads, one per
 * hole as fabDiagnostics gives them (on a panel, one on each copy). See docs/design/fab-check.md.
 */
export function fileMarks(c: BoardFilesCheck | null, b?: BoardView): FileMark[] {
  if (!c) return [];
  const marks: FileMark[] = c.findings.map((f) => ({ code: FAB_CODES[f.kind], severity: SEVERITY[f.kind], text: f.text, at: f.at, layers: f.layer ? [f.layer] : [], area: f.area }));
  if (!b) return marks;
  const near = (a: { x: number; y: number }, p: { x: number; y: number }) => Math.hypot(a.x - p.x, a.y - p.y) < 0.01;
  for (const d of fabDiagnostics({ ...c, findings: [] }, b)) {
    // (fabDiagnostics turned y with the board's height: turned back)
    const at = { x: d.at!.x, y: Math.round((b.outline.h - d.at!.y) * 1000) / 1000 };
    const of =
      d.code === 'FAB.VIA_IN_PAD_OPEN'
        ? (c.viasInPads ?? []).filter((f) => near(f, at)).flatMap((f) => f.layers)
        : [...(c.rings ?? []), ...(c.holeCopper ?? [])].filter((f) => (f.code === 'HOLE_COPPER') === (d.code === 'FAB.HOLE_COPPER') && near(f, at)).map((f) => f.layer);
    marks.push({ code: d.code, severity: d.severity, text: d.message.replace(/^Production files: /, ''), at, layers: [...new Set(of)], area: [at.x - 1.5, at.y - 1.5, at.x + 1.5, at.y + 1.5] });
  }
  return marks;
}

/**
 * FAB.HOLE_RING (too little copper round a plated hole, none, or the hole off its pad's centre: all
 * the ring a fab measures) and FAB.HOLE_COPPER (other copper too near its wall): warnings, as the
 * model's own DRC already holds the vias and pads to the profile. One per hole and finding, its layers
 * listed; the thinnest ring or nearest copper of them.
 */
function holeDiagnostics(fs: (RingFinding | ClearanceFinding)[], b: BoardView): Diagnostic[] {
  const by = new Map<string, (RingFinding | ClearanceFinding)[]>();
  for (const f of fs) {
    const k = `${f.code}|${f.x}|${f.y}|${f.required}`; // (outer and inner layers may ask different limits)
    by.set(k, [...(by.get(k) ?? []), f]);
  }
  const mm = (v: number) => `${Math.round(v * 1000) / 1000} mm`;
  const fab = b.fab?.house ?? 'the fab';
  // the worst of a hole's layers: the least copper, the nearest copper, the farthest off
  const worse = (x: RingFinding | ClearanceFinding) => (x.code === 'OFFSET' ? -x.measured : x.measured);
  return [...by.values()].map((g) => {
    const f = g.reduce((a, x) => (worse(x) < worse(a) ? x : a));
    const layers = g.map((x) => x.layer).join(', ');
    const hole = `${f.pad ? `pin ${f.pad}` : 'the via'}${f.net ? ` (${f.net})` : ''}: its ${mm(f.drill)} hole`;
    const text =
      f.code === 'HOLE_COPPER'
        ? `${hole} has other copper ${mm(f.measured)} from its wall on ${layers}; ${fab} needs ${mm(f.required)}`
        : f.code === 'NO_PAD'
          ? `${hole} has no copper round it on ${layers}; ${fab} needs a ${mm(f.required)} ring`
          : f.code === 'OFFSET'
            ? `${hole} is ${mm(f.measured)} off its pad's centre on ${layers}`
            : `${hole} has a ${mm(f.measured)} copper ring on ${layers}; ${fab} needs ${mm(f.required)}`;
    return {
      code: f.code === 'HOLE_COPPER' ? 'FAB.HOLE_COPPER' : 'FAB.HOLE_RING',
      severity: 'warning',
      message: `Production files: ${text}.`,
      entities: [...(f.pad ? [f.pad] : []), ...(f.net ? [`net:${f.net}`] : [])],
      at: { x: Math.round(f.x * 1000) / 1000, y: Math.round((b.outline.h - f.y) * 1000) / 1000 },
      source: 'the Gerber and drill files read back (docs/design/fab-check.md)',
    };
  });
}

/** The DRC checks that report the same ring as a FAB.HOLE_RING at their spot: the via's and the pad's. */
const RING_TWINS = new Set(['DRC.FAB_VIA_RING', 'DRC.FAB_RING']);
/** How near (mm) two findings are to stand for one hole. */
const SAME_SPOT = 0.05;

/**
 * The board's checks (`list`) with the production files' findings (`files`), one message per
 * problem. A FAB.HOLE_RING where the list's DRC already reports the ring of that via or pad is left
 * out (the DRC names it and its fix); two file findings of one code at one hole are one. With
 * `panel` (the board whose panel the files were made from), a finding on every copy comes once, at
 * its place on the board, saying on how many copies. See docs/design/fab-check.md.
 */
export function mergeFindings(list: Diagnostic[], files: Diagnostic[], panel?: BoardView): Diagnostic[] {
  const near = (a: Diagnostic, b: Diagnostic) => !!a.at && !!b.at && Math.hypot(a.at.x - b.at.x, a.at.y - b.at.y) < SAME_SPOT;
  const kept: Diagnostic[] = [];
  for (const d of panel?.panel ? perBoard(files, panel) : files) {
    if (d.code === 'FAB.HOLE_RING' && list.some((x) => RING_TWINS.has(x.code) && near(x, d))) continue;
    if ((d.code === 'FAB.HOLE_RING' || d.code === 'FAB.HOLE_COPPER') && kept.some((x) => x.code === d.code && near(x, d))) continue;
    kept.push(d);
  }
  return [...list, ...kept];
}

/** The panel's findings at their place on the board, those of the copies of one problem as one. */
function perBoard(files: Diagnostic[], b: BoardView): Diagnostic[] {
  const p = b.panel!;
  const o = b.outline;
  const by = new Map<string, number[]>();
  const copiesOf = new Map<Diagnostic, number[]>();
  const out: Diagnostic[] = [];
  for (const d of files) {
    // (fabDiagnostics turned the panel's y with the board's height)
    const at = d.at && { x: d.at.x, y: d.at.y - o.h + p.h };
    const n = at ? p.copies.findIndex((c) => Math.abs(at.x - c.dx - o.w / 2) <= o.w / 2 + SAME_SPOT && Math.abs(at.y - c.dy - o.h / 2) <= o.h / 2 + SAME_SPOT) : -1;
    if (n < 0) {
      out.push(d); // (on the rails, or nowhere)
      continue;
    }
    // the copy's nets and parts by the board's names: "+3V3 (copy 2)", "C1_2.1"
    const own = (s: string) => s.replaceAll(` (copy ${n + 1})`, '').replace(new RegExp(`_${n + 1}(?=\\.)`, 'g'), '');
    const r = (v: number) => Math.round(v * 1000) / 1000;
    const base = { ...d, message: own(d.message), entities: d.entities.map(own), at: { x: r(at!.x - p.copies[n]!.dx), y: r(at!.y - p.copies[n]!.dy) } };
    const key = `${base.code}|${base.message}|${Math.round(base.at.x * 20)},${Math.round(base.at.y * 20)}`;
    const g = by.get(key);
    if (g) g.push(n + 1);
    else {
      by.set(key, [n + 1]);
      copiesOf.set(base, by.get(key)!);
      out.push(base);
    }
  }
  const all = p.copies.length;
  return out.map((d) => {
    const g = copiesOf.get(d);
    if (!g || all < 2) return d;
    const on = g.length === all ? `on all ${all} copies` : `on ${g.length > 1 ? 'copies' : 'copy'} ${g.join(', ')} of ${all}`;
    return { ...d, message: /\.$/.test(d.message) ? `${d.message.slice(0, -1)} (${on}).` : `${d.message} (${on})` };
  });
}
