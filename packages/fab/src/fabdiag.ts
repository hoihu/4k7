/**
 * The netlist check of the board's own production files (netcheck.ts), and the ring and wall
 * clearance of their plated holes (filecheck.ts), as diagnostics, so the layout's checks and
 * get_diagnostics carry what the files would build beside the DRC. One code per kind of finding;
 * positions in the board's coordinates. See docs/design/fab-check.md.
 */
import type { BoardView, Diagnostic, FabLimits, Severity } from '@4k7/schema';
import { readFabFiles, type FabSet } from './fabread.ts';
import { gerbers } from './gerber.ts';
import { checkHoleClearance, checkHoleRings, type ClearanceFinding, type RingFinding } from './filecheck.ts';
import { checkFabSet, type CopperCheck, type CopperFindingKind, type NetDesign } from './netcheck.ts';
import { boardNetDesign } from './netdesign.ts';

export const FAB_CODES = { short: 'FAB.SHORT', open: 'FAB.OPEN', pad: 'FAB.PAD_MISSING', floating: 'FAB.FLOATING' } as const satisfies Record<CopperFindingKind, string>;

const SEVERITY: Record<CopperFindingKind, Severity> = { short: 'error', open: 'error', pad: 'error', floating: 'warning' };

/** A finding about more pads than this names its nets only (a short of GND lists every GND pad). */
const NAMED_PADS = 6;

/** The ring the holes are held to where the board's fab profile gives none (mm): the thinnest any preset allows. */
const RING = 0.05;

/** The netlist check, with the plated holes' rings and walls measured in the same files (absent: not measured). */
export type BoardFilesCheck = CopperCheck & { rings?: RingFinding[]; holeCopper?: ClearanceFinding[] };

/** The board's files made as the export makes them (not stamped), read back and held against it; null without copper. */
export function checkBoardFiles(b: BoardView): BoardFilesCheck | null {
  return checkFileSet(readFabFiles(gerbers(b, 'board')), boardNetDesign(b), b.fab?.limits ?? {}, { fresh: true });
}

/** Files read back (the board's, or its panel's as the export writes them): the netlist check and the holes against the fab's limits, from one read. */
export function checkFileSet(set: FabSet, design: NetDesign, l: Partial<FabLimits>, opts: { fresh?: boolean } = {}): BoardFilesCheck | null {
  const c = checkFabSet(set, design, opts);
  if (!c) return null;
  const rings = checkHoleRings(set, { viaRing: l.viaRing ?? RING, pthRing: l.annularRing ?? RING }, design);
  return { ...c, rings, holeCopper: checkHoleClearance(set, l, design) };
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
    .concat(holeDiagnostics([...(c.rings ?? []), ...(c.holeCopper ?? [])], b));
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
