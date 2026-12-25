/**
 * The project file (`<project>.kicad_pro`) of the KiCad export: the board's design rules and its net
 * classes, in KiCad 10's JSON (PROJECT_FILE, BOARD_DESIGN_SETTINGS and NET_SETTINGS in KiCad's source at
 * tag 10.0.0, and demos/pic_programmer/pic_programmer.kicad_pro saved by it: keys in order, two spaces).
 * KiCad fills every setting left out with its default. See docs/design/kicad-export.md §3.
 *
 * The board rules are KiCad's minimums (board setup → constraints): the fab profile's limits where one is
 * chosen, else the board's own rules. What a net is routed with is its net class: `Default` (the
 * rules' signal width and clearance, the via), `Power` (the power width), one per further width set on
 * a net (set_net track_mm), and one per impedance rule (its width on its first layer, a pair's gap).
 * Nets are put in their class by name (netclass_patterns).
 */
import type { BoardView } from '@4k7/schema';

/**
 * What the board view does not say about the nets, as the kernel has it for the board (focusBoard):
 * the power and ground nets, and the track width set on a net (its own on this board, else the net's).
 * By net id.
 */
export interface KicadNets {
  power?: string[];
  widths?: Record<string, number>;
}

/** KiCad 10's versions of the project file, its board design settings and its net settings. */
const PROJECT_VERSION = 3;
const DESIGN_SETTINGS_VERSION = 2;
const NET_SETTINGS_VERSION = 5;
/** The priority KiCad gives its Default class (the lowest). */
const DEFAULT_PRIORITY = 2147483647;

const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;

/** A net class with every field KiCad 10 writes, those 4k7 has no say in at KiCad's defaults. */
function netClass(name: string, priority: number, c: { clearance: number; track: number; viaPad: number; viaDrill: number; pairWidth?: number; pairGap?: number }) {
  return {
    bus_width: 12,
    clearance: r6(c.clearance),
    diff_pair_gap: r6(c.pairGap ?? c.clearance),
    diff_pair_via_gap: r6(c.clearance),
    diff_pair_width: r6(c.pairWidth ?? c.track),
    line_style: 0,
    microvia_diameter: 0.3,
    microvia_drill: 0.1,
    name,
    pcb_color: 'rgba(0, 0, 0, 0.000)',
    priority,
    schematic_color: 'rgba(0, 0, 0, 0.000)',
    track_width: r6(c.track),
    tuning_profile: '',
    via_diameter: r6(c.viaPad),
    via_drill: r6(c.viaDrill),
    wire_width: 6,
  };
}

/** JSON as KiCad writes it: the keys of every object in order, two spaces, a line break at the end. */
function kicadJson(v: unknown): string {
  const sorted = (x: unknown): unknown => (Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted((x as Record<string, unknown>)[k])])) : x);
  return `${JSON.stringify(sorted(v), null, 2)}\n`;
}

/** The project file's text for a board: `file` is its name (`lamp.kicad_pro`), as KiCad records it. */
export function kicadProjectFile(b: BoardView, file: string, nets: KicadNets = {}): string {
  const r = b.rules;
  const l = b.fab?.limits;
  const name = (id: string) => b.netNames[id] ?? id;
  const min = (...v: (number | undefined)[]) => {
    const xs = v.filter((x): x is number => x !== undefined);
    return xs.length ? Math.min(...xs) : undefined;
  };
  const via = { viaPad: r.viaPad, viaDrill: r.viaDrill };

  /* each net in one class: its impedance rule, else its own width, else Power for a power net; Default the rest */
  const power = new Set(nets.power ?? []);
  const classes: ReturnType<typeof netClass>[] = [];
  const of = new Map<string, string>();
  const pairs: { width: number; gap: number }[] = [];
  for (const z of b.impedance ?? []) {
    const at = z.layers[0];
    const cls = `${z.id}_${z.ohms}ohm`;
    classes.push(netClass(cls, classes.length, { clearance: r.clearance, track: at?.width ?? r.track, ...via, ...(z.pair && at ? { pairWidth: at.width, pairGap: at.gap ?? r.clearance } : {}) }));
    if (z.pair && at && !pairs.some((p) => p.width === at.width && p.gap === (at.gap ?? r.clearance))) pairs.push({ width: at.width, gap: at.gap ?? r.clearance });
    for (const id of z.nets) if (!of.has(id)) of.set(id, cls);
  }
  const widths = [...new Set(Object.entries(nets.widths ?? {}).filter(([id, w]) => !of.has(id) && Math.abs(w - (power.has(id) ? r.powerTrack : r.track)) > 1e-9).map(([, w]) => r6(w)))].sort((x, y) => x - y);
  for (const w of widths) classes.push(netClass(`Track_${w}mm`, classes.length, { clearance: r.clearance, track: w, ...via }));
  for (const [id, w] of Object.entries(nets.widths ?? {})) if (!of.has(id) && widths.includes(r6(w))) of.set(id, `Track_${r6(w)}mm`);
  classes.push(netClass('Power', classes.length, { clearance: r.clearance, track: r.powerTrack, ...via }));
  for (const id of power) if (!of.has(id)) of.set(id, 'Power');
  classes.push(netClass('Default', DEFAULT_PRIORITY, { clearance: r.clearance, track: r.track, ...via }));
  // (only the nets of this board, by name; a name is a pattern in KiCad, and 4k7's names hold no * or ?)
  const patterns = [...of].filter(([id]) => b.netNames[id] !== undefined).map(([id, netclass]) => ({ netclass, pattern: name(id) })).sort((x, y) => (x.pattern < y.pattern ? -1 : x.pattern > y.pattern ? 1 : 0));

  const rules: Record<string, number | boolean> = {
    allow_blind_buried_vias: false,
    allow_microvias: false,
    max_error: 0.005,
    min_clearance: r6(l?.clearance ?? r.clearance),
    min_copper_edge_clearance: r6(Math.max(r.edgeClearance, l?.copperToEdge ?? 0)),
    min_track_width: r6(l?.track ?? r.track),
    min_via_diameter: r6(l?.viaPad ?? r.viaPad),
    min_via_annular_width: r6(l?.viaRing ?? (r.viaPad - r.viaDrill) / 2),
    min_through_hole_diameter: r6(min(l?.viaDrill, l?.pthDrill) ?? r.viaDrill),
  };
  const hole = min(l?.viaHoleToTrack, l?.pthHoleToTrack);
  if (hole !== undefined) rules.min_hole_clearance = r6(hole);
  if (l?.holeToHole !== undefined) rules.min_hole_to_hole = r6(l.holeToHole);
  if (l?.silkHeight !== undefined) rules.min_text_height = r6(l.silkHeight);
  if (l?.silkWidth !== undefined) rules.min_text_thickness = r6(l.silkWidth);

  return kicadJson({
    board: {
      design_settings: {
        meta: { version: DESIGN_SETTINGS_VERSION },
        rules,
        // (the first entry of each list stands for "the net class's", as KiCad keeps them)
        track_widths: [0, ...[...new Set([r.track, r.powerTrack, ...widths].map(r6))].sort((x, y) => x - y)],
        via_dimensions: [{ diameter: 0, drill: 0 }, { diameter: r6(r.viaPad), drill: r6(r.viaDrill) }],
        diff_pair_dimensions: [{ gap: 0, via_gap: 0, width: 0 }, ...pairs.map((p) => ({ gap: r6(p.gap), via_gap: r6(r.clearance), width: r6(p.width) }))],
      },
    },
    meta: { filename: file, version: PROJECT_VERSION },
    net_settings: { classes, meta: { version: NET_SETTINGS_VERSION }, netclass_patterns: patterns },
  });
}
