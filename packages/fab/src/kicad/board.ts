/**
 * The board as a KiCad 10 board file (`.kicad_pcb`) and its footprints as the `4k7.pretty` library,
 * from a BoardView as the Gerber export reads it. See docs/design/kicad-export.md §§2–3.
 *
 * The tokens, the layer table and the order of the top-level sections follow KiCad 10.0's own writer
 * (PCB_IO_KICAD_SEXPR::format in pcbnew/pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.cpp, tag 10.0.0 of
 * KiCad/kicad-source-mirror) and a board saved by it (demos/pic_programmer, kept in part as
 * packages/fab/test/kicad/reference/). In 10.0 a board has no net table: every pad, track and via names
 * its net (`(net "GND")`).
 *
 * Written: the outline and cutouts, the copper layers and the stack-up, the footprints, the tracks, the
 * vias and the nets, the planes and pours as zones (unfilled: KiCad fills them), the keep-outs as rule
 * areas and the silkscreen graphics. The rules and net classes are in the project file (project.ts).
 */
import { boardPolygon, boardStackup, buttCorners, figureDepths, MASK_MARGIN, planeClearance, planeGoesRound, trackPieces, type BoardCutout, type BoardGraphic, type BoardView, type CopperLayer, type KeepoutForbid, type Stackup } from '@4k7/schema';
import { type FabFile, type FabStamp, silkTexts, type SilkText } from '../gerber.ts';
import { boardFootprint, footprintName, KICAD_FILE_VERSION, libraryFootprint, libraryKey, partFootprint, type PartFootprint } from './footprint.ts';
import { type SList, sym, write, yn } from './sexpr.ts';
import { kicadProjectFile, type KicadNets } from './project.ts';
import { uuidsFor } from './uuid.ts';

/** Where the outline's top-left corner goes on KiCad's page (mm): so the board lies on the sheet. The auxiliary origin is set there. */
export const KICAD_ORIGIN = 100;

/** KiCad's ids of the copper layers (layer_ids.h of KiCad 10: F.Cu 0, B.Cu 2, inner layers 4, 6, …). */
const COPPER_ID: Record<CopperLayer, number> = { 'F.Cu': 0, 'In1.Cu': 4, 'In2.Cu': 6, 'B.Cu': 2 };

/** The other layers a board has, as KiCad 10 lists them in a board it saved (id, name, user name). */
const OTHER_LAYERS: [number, string, string?][] = [
  [9, 'F.Adhes', 'F.Adhesive'],
  [11, 'B.Adhes', 'B.Adhesive'],
  [13, 'F.Paste'],
  [15, 'B.Paste'],
  [5, 'F.SilkS', 'F.Silkscreen'],
  [7, 'B.SilkS', 'B.Silkscreen'],
  [1, 'F.Mask'],
  [3, 'B.Mask'],
  [17, 'Dwgs.User', 'User.Drawings'],
  [19, 'Cmts.User', 'User.Comments'],
  [21, 'Eco1.User', 'User.Eco1'],
  [23, 'Eco2.User', 'User.Eco2'],
  [25, 'Edge.Cuts'],
  [27, 'Margin'],
  [31, 'F.CrtYd', 'F.Courtyard'],
  [29, 'B.CrtYd', 'B.Courtyard'],
  [35, 'F.Fab'],
  [33, 'B.Fab'],
];

/** Edge.Cuts' line width (mm), as the Gerber export draws the outline. */
const EDGE = 0.1;

const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;

/** The smallest ISO sheet that holds the board at the origin, with a margin. */
function paper(w: number, h: number): string {
  const sheets: [string, number, number][] = [['A4', 297, 210], ['A3', 420, 297], ['A2', 594, 420], ['A1', 841, 594], ['A0', 1189, 841]];
  const fit = sheets.find(([, sw, sh]) => KICAD_ORIGIN + w + 10 <= sw && KICAD_ORIGIN + h + 10 <= sh);
  return fit?.[0] ?? 'A0';
}

type Edge = { line: [number, number, number, number] } | { arc: [number, number, number, number, number, number] };

/**
 * A rounded rectangle's contour as lines and arcs (start, mid, end), centred at cx, cy with half sizes
 * hx, hy, corner radius r, turned by `angle` degrees as cutoutPolygon turns it (schema board.ts).
 */
function roundedBoxEdges(cx: number, cy: number, hx: number, hy: number, r: number, angle: number): Edge[] {
  const a = (angle * Math.PI) / 180;
  const p = (x: number, y: number): [number, number] => [r6(cx + x * Math.cos(a) - y * Math.sin(a)), r6(cy + x * Math.sin(a) + y * Math.cos(a))];
  const corners: [number, number, number][] = [
    [hx - r, -(hy - r), -90],
    [hx - r, hy - r, 0],
    [-(hx - r), hy - r, 90],
    [-(hx - r), -(hy - r), 180],
  ];
  const at = ([ox, oy]: [number, number, number], deg: number) => p(ox + r * Math.cos((deg * Math.PI) / 180), oy + r * Math.sin((deg * Math.PI) / 180));
  const out: Edge[] = [];
  corners.forEach((c, i) => {
    if (r > 1e-9) out.push({ arc: [...at(c, c[2]), ...at(c, c[2] + 45), ...at(c, c[2] + 90)] });
    const next = corners[(i + 1) % 4]!;
    const [x0, y0] = r > 1e-9 ? at(c, c[2] + 90) : p(c[0], c[1]);
    const [x1, y1] = r > 1e-9 ? at(next, next[2]) : p(next[0], next[1]);
    if (Math.hypot(x1 - x0, y1 - y0) > 1e-9) out.push({ line: [x0, y0, x1, y1] });
  });
  return out;
}

/** A cutout's contour: a circle, or lines and arcs. */
function cutoutEdges(c: BoardCutout): Edge[] | { circle: [number, number, number] } {
  if (c.shape === 'circle' || (c.shape === 'slot' && Math.abs(c.w - c.h) < 1e-9)) return { circle: [c.x, c.y, c.w / 2] };
  if (c.shape === 'slot') return roundedBoxEdges(c.x, c.y, c.w / 2, c.h / 2, Math.min(c.w, c.h) / 2, c.angle);
  return roundedBoxEdges(c.x, c.y, c.w / 2, c.h / 2, c.r, c.angle);
}

/** KiCad's solder mask thickness (mm) where the stack-up does not know its own (BOARD_STACKUP_ITEM's default). */
const KICAD_MASK = 0.01;

/**
 * The stack-up as KiCad writes it (BOARD_STACKUP::FormatBoardStackup in board_stackup.cpp): silkscreen,
 * paste and mask on top, the copper layers with the dielectric between them ("prepreg" or "core", FR4,
 * its εr), mask, paste and silkscreen below. Returns the list and the board's thickness as KiCad adds it
 * up from it (every layer with a thickness, the mask too).
 */
function stackupSetup(s: Stackup, layers: CopperLayer[]): { stackup: SList; thickness: number } {
  const mask = s.mask?.overCopper ?? KICAD_MASK;
  const maskLayer = (name: string, type: string): SList => ['layer', name, ['type', type], ['thickness', mask], ...(s.mask ? [['material', 'Liquid Ink'] as SList, ['epsilon_r', s.mask.er] as SList] : [])];
  const list: SList[] = [['layer', 'F.SilkS', ['type', 'Top Silk Screen']], ['layer', 'F.Paste', ['type', 'Top Solder Paste']], maskLayer('F.Mask', 'Top Solder Mask')];
  s.copper.forEach((cu, i) => {
    list.push(['layer', layers[i] ?? `In${i}.Cu`, ['type', 'copper'], ['thickness', cu]]);
    const d = s.dielectric[i];
    if (d && i < s.copper.length - 1) list.push(['layer', `dielectric ${i + 1}`, ['type', /prepreg/i.test(d.what ?? '') ? 'prepreg' : 'core'], ['thickness', d.mm], ['material', 'FR4'], ['epsilon_r', d.er]]);
  });
  list.push(maskLayer('B.Mask', 'Bottom Solder Mask'), ['layer', 'B.Paste', ['type', 'Bottom Solder Paste']], ['layer', 'B.SilkS', ['type', 'Bottom Silk Screen']]);
  const thickness = r6([...s.copper, ...s.dielectric.slice(0, s.copper.length - 1).map((d) => d.mm), 2 * mask].reduce((a, v) => a + v, 0));
  return { stackup: ['stackup', ...list, ['copper_finish', 'None'], ['dielectric_constraints', yn(false)]], thickness };
}

/** The narrowest a pour's copper is left (mm): 4k7's (POUR_MIN_WIDTH in the kernel's pours.ts, KiCad's own default), or the fab's narrowest track where that is more. */
const POUR_MIN_WIDTH = 0.25;

/** A closed polygon's points, shifted onto KiCad's page. */
const pts = (poly: number[], shift: (v: number) => number): SList => ['pts', ...Array.from({ length: Math.floor(poly.length / 2) }, (_, i): SList => ['xy', shift(poly[2 * i]!), shift(poly[2 * i + 1]!)])];

/**
 * Each plane and pour (BoardView.planes) as an unfilled zone: its net and layer, the board's outline or
 * the area's rectangle, and its PlaneStyle as 4k7's pours apply it (the kernel's pours.ts: the clearance
 * never below the board's, a relief gap of the clearance but at least 0.25 mm, spokes 0.3–0.4 mm, thermal
 * reliefs unless solid). An area plane lies over the plane round it: its priority is the number of planes
 * on its layer that go round it. KiCad fills the zones (docs/design/kicad-export.md §3).
 */
function planeZones(b: BoardView, uuid: (id: string) => string, shift: (v: number) => number): SList[] {
  const minWidth = Math.max(POUR_MIN_WIDTH, b.fab?.limits.track ?? 0);
  const outline = boardPolygon(b);
  return b.planes
    .filter((pl) => b.layers.includes(pl.layer))
    .map((pl) => {
      const st = pl.style ?? {};
      const clearance = planeClearance(b.rules.clearance, st);
      const spoke = st.spoke ?? Math.min(0.4, Math.max(0.3, b.rules.track));
      const priority = b.planes.filter((q) => planeGoesRound(b.planes, q, pl)).length;
      const name = b.netNames[pl.netId] ?? pl.netId;
      const [x0, y0, x1, y1] = pl.area ?? [0, 0, 0, 0];
      const poly = pl.area ? [x0, y0, x1, y0, x1, y1, x0, y1] : outline;
      return [
        'zone',
        ['net', name],
        ['layer', pl.layer],
        ['uuid', uuid(`zone/${name}/${pl.layer}${pl.area ? '/area' : ''}`)],
        ['hatch', sym('edge'), 0.5],
        ...(priority ? [['priority', priority] as SList] : []),
        ['connect_pads', ...(st.thermal === false ? [sym('yes')] : []), ['clearance', clearance]],
        ['min_thickness', minWidth],
        ['fill', ['thermal_gap', Math.max(clearance, 0.25)], ['thermal_bridge_width', spoke], ['island_removal_mode', 0]],
        ['polygon', pts(poly, shift)],
      ];
    });
}

/** What a keep-out forbids, as a KiCad rule area's (keepout …): 4k7's pours are KiCad's copperpour, its parts KiCad's footprints. */
const KEEPOUT_ITEMS: [string, KeepoutForbid | null][] = [['tracks', 'tracks'], ['vias', 'vias'], ['pads', null], ['copperpour', 'pours'], ['footprints', 'parts']];

/** Each keep-out on a layer of the board as a rule area: a zone without a net with (keepout …) on its copper layers. */
function keepoutZones(b: BoardView, uuid: (id: string) => string, shift: (v: number) => number): SList[] {
  return b.keepouts
    .filter((k) => k.layers.length && k.poly.length >= 6)
    .map((k) => [
      'zone',
      k.layers.length === 1 ? ['layer', k.layers[0]!] : ['layers', ...k.layers],
      ['uuid', uuid(`keepout/${k.id}`)],
      ['name', k.name ? `${k.id} ${k.name}` : k.id],
      ['hatch', sym('edge'), 0.5],
      ['connect_pads', ['clearance', 0]],
      ['min_thickness', POUR_MIN_WIDTH],
      ['keepout', ...KEEPOUT_ITEMS.map(([item, what]): SList => [item, sym(what && k.forbid.includes(what) ? 'not_allowed' : 'allowed')])],
      ['fill', ['thermal_gap', 0.5], ['thermal_bridge_width', 0.5]],
      ['polygon', pts(k.poly, shift)],
    ]);
}

/**
 * A filled figure with the holes directly inside it as one outline, as KiCad keeps a polygon with holes
 * (SHAPE_POLY_SET::Fracture): each hole, from the leftmost, joined to the outline by a cut running left
 * from its leftmost point to the nearest edge (an edge of the outline or of a hole joined before it).
 */
function fracture(outer: number[], holes: number[][]): number[] {
  let ring = outer.slice();
  const area = (p: number[]) => {
    let a = 0;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) a += p[j]! * p[i + 1]! - p[i]! * p[j + 1]!;
    return a;
  };
  // a hole runs the other way round from its outline
  const turn = (p: number[]) => Array.from({ length: p.length / 2 }, (_, i) => [p[p.length - 2 - 2 * i]!, p[p.length - 1 - 2 * i]!]).flat();
  const leftmost = (p: number[]) => {
    let k = 0;
    for (let i = 2; i < p.length; i += 2) if (p[i]! < p[k]!) k = i;
    return k;
  };
  const sense = Math.sign(area(outer));
  for (const h of holes.map((p) => (Math.sign(area(p)) === sense ? turn(p) : p)).sort((a, b) => a[leftmost(a)]! - b[leftmost(b)]!)) {
    const k = leftmost(h);
    const [hx, hy] = [h[k]!, h[k + 1]!];
    // the nearest crossing to the left of the hole's leftmost point
    let best = -1;
    let bx = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const j = (i + 2) % ring.length;
      const [ax, ay, cx, cy] = [ring[i]!, ring[i + 1]!, ring[j]!, ring[j + 1]!];
      if (ay > hy === cy > hy || ay === cy) continue;
      const x = ax + ((hy - ay) * (cx - ax)) / (cy - ay);
      if (x <= hx && x > bx) [best, bx] = [i, x];
    }
    if (best < 0) continue; // not inside after all: left out rather than drawn wrong
    const hole = [...h.slice(k), ...h.slice(0, k), hx, hy];
    ring = [...ring.slice(0, best + 2), bx, hy, ...hole, bx, hy, ...ring.slice(best + 2)];
  }
  return ring;
}

/**
 * A silkscreen graphic as KiCad's graphics on F.SilkS or B.SilkS: filled, each figure of ink with the
 * holes in it (figureDepths: even depth ink, odd a hole) as one filled gr_poly; drawn as outlines, each
 * figure as a closed gr_poly of the line's width.
 */
function silkGraphic(g: BoardGraphic, uuid: (id: string) => string, shift: (v: number) => number): SList[] {
  const layer = g.side === 'top' ? 'F.SilkS' : 'B.SilkS';
  const poly = (p: number[], i: number, fill: boolean): SList => ['gr_poly', pts(p, shift), ['stroke', ['width', fill ? 0 : g.line], ['type', sym('solid')]], ['fill', yn(fill)], ['layer', layer], ['uuid', uuid(`graphic/${g.id}/${i}`)]];
  const figures = g.polys.filter((p) => p.length >= 6);
  if (g.mode === 'outline') return figures.map((p, i) => poly(p, i, false));
  const depth = figureDepths(figures);
  const inside = (x: number, y: number, p: number[]) => {
    let hit = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) if (p[i + 1]! > y !== p[j + 1]! > y && x < ((p[j]! - p[i]!) * (y - p[i + 1]!)) / (p[j + 1]! - p[i + 1]!) + p[i]!) hit = !hit;
    return hit;
  };
  // each hole belongs to the figure of ink one level out that holds its first point
  const holes = new Map<number, number[][]>();
  figures.forEach((h, j) => {
    if (depth[j]! % 2 === 0) return;
    const at = figures.findIndex((p, i) => depth[i] === depth[j]! - 1 && inside(h[0]!, h[1]!, p));
    if (at >= 0) holes.set(at, [...(holes.get(at) ?? []), h]);
  });
  return figures.flatMap((p, i) => (depth[i]! % 2 === 0 ? [poly(fracture(p, holes.get(i) ?? []), i, true)] : []));
}

/** The files of a board in KiCad's form: what `kicadBoardFiles` returns, with the board's text apart. */
export interface KicadBoard {
  /** The `.kicad_pcb` file's text. */
  pcb: string;
  /** The `4k7.pretty` library: one `.kicad_mod` per package in use (file name in the folder, text). */
  library: FabFile[];
  /** Each part's footprint in the library (`4k7:<name>`), by component id: what its schematic symbol names. */
  footprints: Map<string, string>;
}

/**
 * A footprint's link to its schematic symbol (docs/design/kicad-export.md §4, "The link to the board"):
 * `path` is `/<sheet>/<symbol>` (kicadSchematic's `paths`), `sheetname` and `sheetfile` the page's.
 */
export interface KicadSymbolLink {
  path: string;
  sheetname: string;
  sheetfile: string;
}

/**
 * The library name of each part's footprint (by component id): one name per package, a second drawing
 * of a package (other pads or graphics) `<pkg>_2`. Its first part's footprint is the library's.
 */
function nameFootprints(b: BoardView, fps: PartFootprint[]): { names: string[]; first: Map<string, number> } {
  const byKey = new Map<string, string>();
  const taken = new Set<string>();
  const first = new Map<string, number>();
  const names = b.parts.map((part, i) => {
    const key = libraryKey(fps[i]!);
    let name = byKey.get(key);
    if (!name) {
      const base = footprintName(part.pkg);
      name = base;
      for (let k = 2; taken.has(name); k++) name = `${base}_${k}`;
      taken.add(name);
      byKey.set(key, name);
      first.set(name, i);
    }
    return name;
  });
  return { names, first };
}

/** Each part's footprint as the board file names it (`4k7:<name>`), by component id, without writing the board. */
export function kicadFootprintNames(b: BoardView): Map<string, string> {
  const { names } = nameFootprints(b, b.parts.map((part) => partFootprint(part, null, (id) => id)));
  return new Map(b.parts.map((p, i) => [p.componentId, `4k7:${names[i]!}`]));
}

/**
 * The board as KiCad's board file and footprint library. `project` names the design: the files' names
 * come from it, and every UUID is derived from it and the entity's id (uuid.ts), so the same design
 * gives the same bytes. `stamp.version` is written as the generator's version.
 */
export function kicadBoard(b: BoardView, project: string, stamp?: FabStamp, links?: (componentId: string) => KicadSymbolLink | undefined): KicadBoard {
  const uuid = uuidsFor(project);
  const generator = stamp?.version ?? 'unknown';
  const O = KICAD_ORIGIN;
  const net = (id: string) => b.netNames[id] ?? id;

  /* footprints, and the library's one per package (a second drawing of a package gets a name of its own) */
  const silk = new Map<string, SilkText | null>();
  for (const side of ['top', 'bottom'] as const) {
    const parts = b.parts.filter((p) => p.side === side && !p.componentId.startsWith('hole:'));
    silkTexts(b, side, parts).forEach((t, i) => silk.set(parts[i]!.componentId, t));
  }
  const fps = b.parts.map((part) => partFootprint(part, silk.get(part.componentId) ?? null, net));
  const { names, first: firstOfName } = nameFootprints(b, fps);
  const library: FabFile[] = [...firstOfName].map(([name, i]) => {
    const lib = uuidsFor(`${project}/4k7.pretty/${name}`);
    return { name: `${name}.kicad_mod`, content: write(libraryFootprint(fps[i]!, b.parts[i]!, name, generator, lib)) };
  });
  const footprints: SList[] = b.parts.map((part, i) => {
    const id = (x: string) => uuid(x ? `${part.componentId}/${x}` : part.componentId);
    return boardFootprint(fps[i]!, part, `4k7:${names[i]!}`, { x: r6(part.x + O), y: r6(part.y + O) }, id, links?.(part.componentId));
  });
  library.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));

  /* the outline and the cutouts on Edge.Cuts */
  const edgeStroke: SList = ['stroke', ['width', EDGE], ['type', sym('solid')]];
  const edge = (id: string): SList => [['layer', 'Edge.Cuts'], ['uuid', uuid(id)]];
  const shift = (v: number) => r6(v + O);
  const drawEdges = (edges: Edge[], id: string): SList[] =>
    edges.map((e, i) =>
      'line' in e
        ? ['gr_line', ['start', shift(e.line[0]), shift(e.line[1])], ['end', shift(e.line[2]), shift(e.line[3])], edgeStroke, ...edge(`${id}/${i}`)]
        : ['gr_arc', ['start', shift(e.arc[0]), shift(e.arc[1])], ['mid', shift(e.arc[2]), shift(e.arc[3])], ['end', shift(e.arc[4]), shift(e.arc[5])], edgeStroke, ...edge(`${id}/${i}`)],
    );
  const drawings: SList[] = [];
  if (b.shape) {
    const poly = boardPolygon(b);
    drawings.push(['gr_poly', ['pts', ...Array.from({ length: poly.length / 2 }, (_, i): SList => ['xy', shift(poly[2 * i]!), shift(poly[2 * i + 1]!)])], edgeStroke, ['fill', yn(false)], ...edge('outline')]);
  } else {
    const { w, h } = b.outline;
    drawings.push(...drawEdges(roundedBoxEdges(w / 2, h / 2, w / 2, h / 2, Math.min(b.cornerRadius ?? 0, Math.min(w, h) / 2), 0), 'outline'));
  }
  for (const c of b.cutouts ?? []) {
    const e = cutoutEdges(c);
    if ('circle' in e) drawings.push(['gr_circle', ['center', shift(e.circle[0]), shift(e.circle[1])], ['end', shift(e.circle[0] + e.circle[2]), shift(e.circle[1])], edgeStroke, ['fill', yn(false)], ...edge(`cutout/${c.id}`)]);
    else drawings.push(...drawEdges(e, `cutout/${c.id}`));
  }

  /* tracks as segments, one per piece; vias; each named by its net, its index on its net (and layer) */
  const count = new Map<string, number>();
  const next = (k: string) => {
    const n = count.get(k) ?? 0;
    count.set(k, n + 1);
    return n;
  };
  const tracks: SList[] = [];
  for (const t of b.tracks) {
    const k = next(`track/${net(t.netId)}/${t.layer}`);
    const at = (x: number, y: number): SList[] => [['xy', shift(x), shift(y)]];
    // a filled polygon (draw_polygon): a filled polygon on the net, as a square end is
    if (t.fill) {
      const c = t.pts.slice(0, -2);
      tracks.push(['gr_poly', ['pts', ...Array.from({ length: c.length / 2 }, (_, j) => at(c[2 * j]!, c[2 * j + 1]!)).flat()], ['stroke', ['width', 0], ['type', sym('solid')]], ['fill', yn(true)], ['layer', t.layer], ['net', net(t.netId)], ['uuid', uuid(`track/${net(t.netId)}/${t.layer}/${k}/polygon`)]]);
      continue;
    }
    const { round, butt, poly } = trackPieces(t);
    for (let j = 0; j + 3 < round.length; j += 2) {
      const [x0, y0, x1, y1] = [round[j]!, round[j + 1]!, round[j + 2]!, round[j + 3]!];
      if (Math.hypot(x1 - x0, y1 - y0) < 1e-9) {
        // a square-ended track's only round copper a dot (a corner between two short pieces): a filled circle
        if (butt.length && round.length === 4) tracks.push(['gr_circle', ['center', shift(x0), shift(y0)], ['end', shift(x0 + t.width / 2), shift(y0)], ['stroke', ['width', 0], ['type', sym('solid')]], ['fill', yn(true)], ['layer', t.layer], ['net', net(t.netId)], ['uuid', uuid(`track/${net(t.netId)}/${t.layer}/${k}/dot`)]]);
        continue; // a point repeated is no piece of track
      }
      tracks.push(['segment', ['start', shift(x0), shift(y0)], ['end', shift(x1), shift(y1)], ['width', t.width], ...(t.locked ? [['locked', yn(true)] as SList] : []), ['layer', t.layer], ['net', net(t.netId)], ['uuid', uuid(`track/${net(t.netId)}/${t.layer}/${k}/${j / 2}`)]]);
    }
    // a square end (Track.caps): KiCad's tracks end round, so the end is a filled polygon on the net
    butt.forEach((s, j) => {
      const c = buttCorners(s, t.width);
      tracks.push(['gr_poly', ['pts', ...at(c[0]!, c[1]!), ...at(c[2]!, c[3]!), ...at(c[4]!, c[5]!), ...at(c[6]!, c[7]!)], ['stroke', ['width', 0], ['type', sym('solid')]], ['fill', yn(true)], ['layer', t.layer], ['net', net(t.netId)], ['uuid', uuid(`track/${net(t.netId)}/${t.layer}/${k}/square${j}`)]]);
    });
    // a tapered end (Track.taper): KiCad's tracks have one width, so the taper is a filled polygon on the net
    poly.forEach((c, j) => {
      const xy: SList[] = [];
      for (let i = 0; i + 1 < c.length; i += 2) xy.push(...at(c[i]!, c[i + 1]!));
      tracks.push(['gr_poly', ['pts', ...xy], ['stroke', ['width', 0], ['type', sym('solid')]], ['fill', yn(true)], ['layer', t.layer], ['net', net(t.netId)], ['uuid', uuid(`track/${net(t.netId)}/${t.layer}/${k}/taper${j}`)]]);
    });
  }
  // every via goes through
  const [first, last] = [b.layers[0] ?? 'F.Cu', b.layers.at(-1) ?? 'B.Cu'];
  for (const v of b.vias) {
    const k = next(`via/${net(v.netId)}`);
    tracks.push(['via', ['at', shift(v.x), shift(v.y)], ['size', v.pad], ['drill', v.drill], ['layers', first, last], ...(v.locked ? [['locked', yn(true)] as SList] : []), ['net', net(v.netId)], ['uuid', uuid(`via/${net(v.netId)}/${k}`)]]);
  }

  /* silkscreen graphics; planes and pours as zones, after them the keep-outs as rule areas */
  for (const g of b.graphics ?? []) drawings.push(...silkGraphic(g, uuid, shift));
  const zones = [...planeZones(b, uuid, shift), ...keepoutZones(b, uuid, shift)];

  const { stackup, thickness } = stackupSetup(boardStackup({ layers: b.layers.length === 4 ? 4 : 2, ...(b.stackup ? { stackup: b.stackup } : {}), ...(b.fab ? { fab: b.fab } : {}) }), b.layers);
  const pcb: SList = [
    'kicad_pcb',
    ['version', KICAD_FILE_VERSION],
    ['generator', '4k7'],
    ['generator_version', generator],
    ['general', ['thickness', thickness], ['legacy_teardrops', yn(false)]],
    ['paper', paper(b.outline.w, b.outline.h)],
    ['title_block', ['title', project]],
    ['layers', ...b.layers.map((l): SList => [COPPER_ID[l], l, sym('signal')]), ...OTHER_LAYERS.map(([id, name, user]): SList => [id, name, sym('user'), ...(user ? [user] : [])])],
    [
      'setup',
      stackup,
      // 4k7's mask opening round each pad; vias are tented (gerber.ts)
      ['pad_to_mask_clearance', MASK_MARGIN],
      ['allow_soldermask_bridges_in_footprints', yn(false)],
      ['tenting', ['front', yn(true)], ['back', yn(true)]],
      ['aux_axis_origin', O, O],
    ],
    ...footprints,
    ...drawings,
    ...tracks,
    ...zones,
    ['embedded_fonts', yn(false)],
  ];
  return { pcb: write(pcb), library, footprints: new Map(b.parts.map((p, i) => [p.componentId, `4k7:${names[i]!}`])) };
}

/** The library table naming the footprint folder as library "4k7" (KiCad 10's fp-lib-table, LIBRARY_TABLE::Format: version 7). */
export function fpLibTable(): string {
  return write(['fp_lib_table', ['version', 7], ['lib', ['name', '4k7'], ['type', 'KiCad'], ['uri', '${KIPRJMOD}/4k7.pretty'], ['options', ''], ['descr', 'Footprints of the 4k7 design']]]);
}

/**
 * The board in KiCad 10's form: `<project>.kicad_pro` (rules and net classes, project.ts),
 * `<project>.kicad_pcb`, `fp-lib-table` and `4k7.pretty/<package>.kicad_mod`, for the zip (zip.ts).
 * `nets` says which nets are power nets and which have a width of their own (the net classes); without
 * it every net is in the Default class. `links` gives each part's schematic symbol (path, sheet), where the
 * project has a schematic. Nobody has yet opened these in KiCad: see docs/design/kicad-export.md §9.
 */
export function kicadBoardFiles(b: BoardView, project: string, stamp?: FabStamp, nets?: KicadNets, links?: (componentId: string) => KicadSymbolLink | undefined): FabFile[] {
  const base = project.replace(/[^\w.-]+/g, '_') || 'board';
  const { pcb, library } = kicadBoard(b, project, stamp, links);
  return [
    { name: `${base}.kicad_pro`, content: kicadProjectFile(b, `${base}.kicad_pro`, nets) },
    { name: `${base}.kicad_pcb`, content: pcb },
    { name: 'fp-lib-table', content: fpLibTable() },
    ...library.map((f) => ({ name: `4k7.pretty/${f.name}`, content: f.content })),
  ];
}
