/**
 * What the export asks before it downloads production files whose read-back found something: one
 * line per finding and one line of advice per kind. The export warns, it never refuses: the user may
 * export anyway. See docs/design/fab-check.md.
 */
import { fabDiagnostics, mergeFindings, type BoardFilesCheck } from '@4k7/fab';
import type { BoardView } from '@4k7/schema';

/** Lines shown at most; the rest are counted. */
const SHOWN = 20;

const ADVICE: Record<string, string> = {
  'FAB.SHORT': "Short: two nets touch in the files' copper and would be joined on the boards made. Move or reroute the copper at the spot (Tools → Gerber viewer shows it).",
  'FAB.OPEN': "Open: a net is split in the files' copper and would not be connected on the boards made. Reroute it, or look at the spot in Tools → Gerber viewer.",
  'FAB.PAD_MISSING': 'Pad without copper: a pad of the design is not in the files, so nothing could be soldered there. Look at the spot in Tools → Gerber viewer.',
  'FAB.CLEARANCE': "Copper too close: two nets' copper is nearer each other in the files than the clearance, which the fab may reject or etch into a short. Look at the spot in Tools → Gerber viewer, then route again (or move the copper there) and export again.",
  'FAB.FLOATING': 'Copper joined to nothing: it is made but carries no net. Remove it, or mark the plane floating if that is meant.',
  'FAB.HOLE_RING': "Thin ring: the hole has too little copper round it to be drilled safely. Raise the via pad or lower the via drill under Design rules (a pin: its footprint's pad), and export again.",
  'FAB.VIA_IN_PAD_OPEN': "Via in a pad left open (a hint): its hole draws some of the joint's solder. Fill and cap it (JLCPCB charges extra on 4 layers), leave it open (vias are tented and get no paste), or move it out of the pad; the layout's checks list it as DRC.VIA_IN_PAD_FILL.",
  'FAB.HOLE_COPPER': 'Copper near a hole: the drill may cut into it and join it to the hole. Give the hole more clearance there, or route again so the planes are cut round it.',
};

/**
 * The warning for files read back as `check` (null: no copper, or not checked), or null when there is
 * nothing to ask. `unchecked`: why the check could not run. `panel`: the files are the panel's (a
 * problem on every copy is one line saying so; no positions are given).
 */
export function fabExportWarning(check: BoardFilesCheck | null, unchecked: string | null, b: BoardView, panel = false): { lines: string[]; advice: string[] } | null {
  if (unchecked) return { lines: [`The files could not be checked (${unchecked}).`], advice: ['Nothing is known about their copper: look at them in Tools → Gerber viewer before you order.'] };
  // (one line per problem: a panel's copies of one as one)
  const ds = mergeFindings([], fabDiagnostics(check, b), panel ? b : undefined);
  // (hints, such as a via left open in a pad, are listed when there is something else to ask about, but do not ask on their own)
  if (!ds.some((d) => d.severity !== 'info')) return null;
  const lines = ds.slice(0, SHOWN).map((d) => `${d.code}${d.at && !panel ? ` at ${d.at.x}, ${d.at.y} mm` : ''}: ${d.message.replace(/^Production files: /, '')}`);
  if (ds.length > SHOWN) lines.push(`… and ${ds.length - SHOWN} more (the layout's checks list them all)`);
  const advice = [...new Set(ds.map((d) => d.code))].flatMap((c) => (ADVICE[c] ? [ADVICE[c]] : []));
  return { lines, advice };
}
