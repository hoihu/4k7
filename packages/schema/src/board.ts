import type { PackageInfo } from './ingest.ts';
import type { PartCategory } from './part.ts';
import { fabSummary, type FabProfile } from './fab.ts';
import type { PanelSettings, PanelView } from './panel.ts';
import type { Diagnostic, Severity } from './results.ts';
import { boardFacing, matingOf, type BoardFacing } from './enclosure.ts';
import { stackupPresets, stackupText, type ImpedanceRule, type ImpedanceView, type Stackup } from './stackup.ts';
import { r3 } from './units.ts';

/**
 * The board: settings stored in the design, and the derived board view (placement, routing,
 * DRC) the kernel computes from the netlist and the constraint ledger. Millimetres, origin at
 * the board's top-left corner, y down, viewed from the top.
 */

export interface BoardRules {
  /** Copper-to-copper clearance. */
  clearance: number;
  /** Default signal track width. */
  track: number;
  /** Track width for supply and ground nets. */
  powerTrack: number;
  viaDrill: number;
  viaPad: number;
  /** Keep copper this far from the board edge. */
  edgeClearance: number;
  /** Allow vias in pads (off by default: vias keep clear of every pad and of small parts' land patterns). */
  viaInPad?: boolean;
  /**
   * How much copper may heat with the net's current (°C): 10, 20 or 30; absent = 10. It sets the
   * capacity of tracks and vias in the current check (docs/design/layout.md §14), not the copper.
   */
  currentRise?: 10 | 20 | 30;
}

/** The id of a design's first board: its settings are `Design.board`. */
export const FIRST_BOARD = 'b_1';

/** A board of a design of several (Design.boards). See docs/design/multi-board.md. */
export interface BoardEntry {
  id: string;
  name: string;
  order: number;
  /** Its settings; absent for the first board (Design.board) and for a new board with the defaults. */
  settings?: BoardSettings;
  /** Where it stands in the assembly, set by hand (set_board placement3d): a board no stack mate places, e.g. one on a cable. Never on the first board. */
  placement3d?: BoardPlacement3d;
}

/** A board's place in the assembly as set by hand: BoardPlace's numbers (the first board's frame, mm, rot in degrees about z). */
export type BoardPlacement3d = Pick<BoardPlace, 'x' | 'y' | 'z' | 'rot' | 'flipped'>;

/**
 * Where a board stands in the assembly (docs/design/multi-board.md §6), in the first board's frame:
 * x right and y down from its top-left corner, z up from its top surface, mm. The board's own point
 * (u, v), w above its top, is at R(rot)·(flipped ? −u : u, v) + (x, y), height (flipped ? −w : w) + z;
 * rot in degrees, flipped: turned over (about its v axis).
 */
export interface BoardPlace {
  board: string;
  name: string;
  x: number;
  y: number;
  z: number;
  rot: number;
  flipped: boolean;
  /** What puts it there ("stacked on J2 ↔ J3", "beside the others …"). */
  by: string;
  /** A stack: the mated height between the boards (mm), and whether it is a guess (no height_mm on the mate). */
  height_mm?: number;
  height_assumed?: boolean;
}

export interface BoardSettings {
  /** Fixed outline; absent = sized to fit the placement. */
  width?: number;
  height?: number;
  layers: 2 | 4;
  rules: BoardRules;
  /** The manufacturer the board is made by: its limits, checked by the DRC (set_fab_profile). Absent = none chosen. */
  fab?: FabProfile;
  /** The layer build-up as ordered (set_stackup): what impedances depend on. Absent: the default for the fab and layer count. */
  stackup?: Stackup;
  /** Nets and differential pairs routed at a set impedance (set_impedance). */
  impedance?: ImpedanceRule[];
  /**
   * Copper planes: inner layers are dedicated planes, outer layers get a pour. One net fills a
   * layer; on an inner layer, planes with an area cover only that part of it (+3V3 under the MCU)
   * and the layer's full plane goes round them. Absent = automatic (2 layers: GND on B.Cu;
   * 4 layers: GND on In1.Cu, the main supply on In2.Cu).
   */
  planes?: { netId: string; layer: CopperLayer; area?: PlaneArea; style?: PlaneStyle }[];
  /** Mounting holes (board features, not parts). */
  holes?: MountingHole[];
  /** Vias placed on purpose (add_vias): thermal vias in a pad, stitching over an area, a fence round one, given spots. */
  vias?: ViaGroup[];
  /**
   * Connections the agent laid with draw_track while the router lays the copper: the router lays
   * them first on every route, as asked, and never rips them up (docs/design/layout.md §5.8).
   * Dropped when the copper becomes drawn (set_copper_mode drawn takes their copper over).
   */
  laid?: LaidTrack[];
  /**
   * Copper the agent locked (lock_copper): a net's routed tracks and vias as they lay, kept as
   * they are. The router lays what still holds on the board as it is (nothing a moved part broke
   * away from) before anything else, and never rips it up (docs/design/layout.md §5.9). Dropped
   * when the copper becomes drawn (set_copper_mode drawn takes it over as the agent's own).
   */
  locked?: LockedCopper[];
  /** Rounded board corners: the radius (mm); absent or 0 = square corners. */
  cornerRadius?: number;
  /**
   * A free-form outline (set_outline): a closed polygon, flat x, y list in mm, its bounding box
   * starting at 0, 0 and as big as width × height. Absent: the (rounded) rectangle.
   */
  shape?: number[];
  /** Milled cutouts inside the board (openings, slots). */
  cutouts?: Cutout[];
  /** Keep-outs: areas where tracks, vias, pours or parts are not allowed (add_keepout). */
  keepouts?: Keepout[];
  /** Graphics on the silkscreen (logos, clipart, decoration). */
  graphics?: SilkGraphic[];
  /** The fabrication panel the board is made in (set_panel). Absent: single boards. */
  panel?: PanelSettings;
  /**
   * The placement as last proposed or adjusted (propose_placement, place, route store it). Later
   * layouts start from it, so a change moves only what it has to. Absent: proposed afresh.
   */
  placement?: StoredPlacement;
  /** The route step: the placement key the board was routed for; routing shows while it matches. */
  routed?: string;
  /**
   * The router's result for the placement it was routed for, kept so a board is routed once, not
   * every time it is shown (routing a big board to completion takes a while). A cache, not a
   * change of its own: it is written when routing finishes and ignored once the key differs.
   */
  copper?: StoredCopper;
  /**
   * Copper drawn by the agent (set_copper_mode drawn). Present: the board's copper is this, as
   * drawn, and the router lays nothing on its own; it routes only what the agent asks for (route
   * nets / from, to), and what it lays is added here like any drawn copper. Pours and planes still
   * fill round it. Absent: the router's copper (route).
   */
  drawn?: DrawnCopper;
}

/** The agent's own copper (BoardSettings.drawn). */
export interface DrawnCopper {
  tracks: DrawnTrack[];
  vias: DrawnVia[];
  /** The next item number (ids t1, t2, … and v1, v2, …). */
  next: number;
}

/** A pad a drawn track ends on: the end follows the pad when its part moves or turns. */
export interface PadAnchor {
  /** Component id. */
  componentId: string;
  pad: string;
}

export interface DrawnTrack extends Track {
  id: string;
  /** The pad its first / last point lies on (that point follows the pad). */
  from?: PadAnchor;
  to?: PadAnchor;
  /** Laid by the route helper, or taken over from the router: route fresh may lay it again. Absent: the agent's own (drawn or edited by it). */
  by?: 'helper';
}

/**
 * A connection the agent laid with draw_track while the copper is the router's: pad to pad
 * through the given points, at the width given (else the net's), on the layer given (else the
 * router's choice). The router finds the exact way between the points, keeping the clearances,
 * before anything else is routed.
 */
export interface LaidTrack {
  /** "t1", "t2" … */
  id: string;
  netId: string;
  from: PadAnchor;
  to: PadAnchor;
  /** The layer it runs on from its start (absent: the router's choice, with vias where it likes). */
  layer?: CopperLayer;
  /** mm; absent: the net's width (its own, else the power or signal width). */
  width?: number;
  /** Laid exactly as given: the polyline from pad to pad through the points (only necked into a pad too small for it), not a way the router finds between them. */
  exact?: boolean;
  /**
   * The points it goes through, in order: each relative to the end pad it was nearer when laid
   * (mm from that pad's centre, not turned with the part), so it moves with that part; `layer`:
   * the layer it goes on from there (a via at the point where it changes).
   */
  through?: { end: 'from' | 'to'; dx: number; dy: number; layer?: CopperLayer }[];
}

/** One net's locked copper (BoardSettings.locked): its tracks and vias as they lay when locked. */
export interface LockedCopper {
  netId: string;
  tracks: Track[];
  vias: Via[];
}

/** How much of a net's locked copper still holds on the board (RouteResult.locked). */
export interface LockedStatus {
  netId: string;
  tracks: number;
  vias: number;
  heldTracks: number;
  heldVias: number;
}

/** Whether a laid connection could be laid as asked, and if not why and where (RouteResult.laid). */
export interface LaidStatus {
  id: string;
  laid: boolean;
  why?: string;
  at?: { x: number; y: number };
  /** The net (id) whose copper is in the way, where one is. */
  blockedBy?: string;
}

export interface DrawnVia extends Via {
  id: string;
  /** As DrawnTrack.by. */
  by?: 'helper';
}

/**
 * What the route helper found for one route op on drawn copper, in a form a transaction can be
 * given instead of routing (the app routes in a worker, with progress and a stop, then applies the
 * transaction with this): the copper it laid, and the connections of its scope still open.
 */
export interface RouteHelperResult {
  tracks: Track[];
  vias: Via[];
  open: { netId: string; from: string; to: string; blockedBy?: string[]; enclosed?: boolean }[];
  passes: number;
  timedOut?: boolean;
  /** The user stopped it: the best pass by then (nothing before the first one ended). */
  stopped?: boolean;
  /** The lines at a set impedance routed first, and whether a pair kept together. */
  lines?: RoutedLine[];
  /** route together: nets of the group that could not follow as a lane, routed on their own (ids). */
  fellBack?: string[];
}

/**
 * The part of an inner layer a plane covers (set_plane under / rect): under some parts (their
 * courtyards' box plus a margin, so it follows them when they move), or a rectangle in mm.
 */
export interface PlaneArea {
  /** Component ids. */
  under?: string[];
  /** Around the parts, mm (default PLANE_AREA_MARGIN). */
  margin?: number;
  /** x0, y0, x1, y1 in mm. */
  rect?: [number, number, number, number];
}
export const PLANE_AREA_MARGIN = 1.5;

/**
 * How a plane (or pour) is shaped (set_plane_style), where it differs from the defaults. Distances
 * in mm; never below the board's own clearance and edge clearance.
 */
export interface PlaneStyle {
  /** An area plane: the gap to the plane round it (default: the board's clearance, at least PLANE_SPLIT_GAP). */
  gap?: number;
  /** From other nets' pads, tracks and vias (default: the board's clearance). */
  clearance?: number;
  /** Pulled back from the board edge and cutouts (default: the board's edge clearance). */
  edge?: number;
  /** Thermal reliefs round the net's own pads (default true); false: joined solid. Its vias always join solid. */
  thermal?: boolean;
  /** Width of the relief spokes. */
  spoke?: number;
}

/**
 * The narrowest gap a split between two planes should have (mm): the default gap round an area
 * plane, and below it PLANE.GAP_NARROW. The board's clearance is set for fine-pitch signals; a
 * split between two supplies wants more. See docs/design/layout.md.
 */
export const PLANE_SPLIT_GAP = 0.3;

/** The gap in effect round an area plane: its own (set_plane_style), else the board's clearance but at least PLANE_SPLIT_GAP. */
export function planeAreaGap(clearance: number, style?: PlaneStyle): number {
  return style?.gap !== undefined ? Math.max(clearance, style.gap) : Math.max(clearance, PLANE_SPLIT_GAP);
}

/** The clearance in effect from a plane to other nets' copper: its own (set_plane_style), never below the board's. */
export function planeClearance(clearance: number, style?: PlaneStyle): number {
  return Math.max(clearance, style?.clearance ?? 0);
}

/** Why a connection stayed open (the router's probe: what its way would have to cross). */
export interface RouteBlockage {
  /** Nets (ids) whose copper lies across its way. */
  blockedBy?: string[];
  /** Where it first runs into that copper (mm), and on which layer. */
  at?: { x: number; y: number; layer: CopperLayer };
  /** No way even with every track and via taken away: pads, keep-outs or the board edge close it off. */
  enclosed?: boolean;
  /** The net is joined through a plane on this layer, and a pad found no room for its via down to it. */
  plane?: CopperLayer;
}

/**
 * What the router did with a line at a set impedance it routes first (docs/design/impedance.md §6):
 * a pair as one coupled track along a centre line, at the rule's width and gap, or each net alone.
 */
export interface RoutedLine {
  /** The rule (Z1). */
  id: string;
  /** The nets (ids), a pair positive first. */
  nets: string[];
  /** A pair routed side by side; for a single line, routed before the other nets. */
  coupled: boolean;
  /** Why the two nets are routed apart (or the line was not routed first), when they are. */
  why?: string;
}

/** A routed board as stored (see BoardSettings.copper). Pads are counted through all parts' pads in board order. */
export interface StoredCopper {
  /** The placement, rules and net widths it was routed for. */
  key: string;
  tracks: Track[];
  vias: Via[];
  /** Per pad: the group of pads its copper joins (equal numbers: connected). */
  groups: number[];
  /** Connections left open (pad indices), with what blocks them. */
  open: ({ netId: string; a: number; b: number } & RouteBlockage)[];
  nets: number;
  netsDone: number;
  timedOut: boolean;
  /** Routing passes it took. */
  passes: number;
  /** The user stopped the routing: this is the best pass it had finished (or nothing routed). */
  stopped?: boolean;
  /**
   * What it was routed under, so the next route keeps what still holds (incremental routing): the
   * board's hash (outline, layers, rules) and one per net (its width, current and planes). A net
   * whose hash differs is routed again; another board hash routes everything again.
   */
  basis?: { board: string; nets: Record<string, string> };
  /** Copper taken over from the routing before it (incremental routing), as it lies in this one. */
  reused?: { tracks: number; vias: number };
  /** The lines at a set impedance routed first, and whether a pair kept together. */
  lines?: RoutedLine[];
  /** The connections the agent laid (BoardSettings.laid): laid as asked, or why not. */
  laid?: LaidStatus[];
  /** Per net with locked copper (BoardSettings.locked): its tracks and vias, and how many of them still hold. */
  locked?: LockedStatus[];
}

export interface StoredPlacement {
  /** The proposed outline (a size set with set_board wins). */
  outline: { w: number; h: number };
  /** Component id → centre (mm) and clockwise rotation. */
  parts: Record<string, { x: number; y: number; rot: number }>;
}

export type HoleCorner = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';

/** Where a cutout is measured from: a board corner, the middle of an edge, or the centre. */
export type CutoutAnchor = 'top_left' | 'top' | 'top_right' | 'left' | 'center' | 'right' | 'bottom_left' | 'bottom' | 'bottom_right';

/**
 * A milled cutout (not plated): a rectangle (optionally with rounded corners), a circle, or a
 * slot (a rounded-end oblong). Its centre is given from an anchor point (default the top-left
 * corner), so a cutout anchored to an edge or corner follows the board size.
 */
export interface Cutout {
  /** "CO1", "CO2" … */
  id: string;
  shape: 'rect' | 'circle' | 'slot';
  /** Centre, mm from the anchor point (x right, y down). */
  x: number;
  y: number;
  anchor?: CutoutAnchor;
  /** rect: width; circle: diameter; slot: length, end to end. */
  w: number;
  /** rect: height; slot: width. */
  h?: number;
  /** rect: corner radius. */
  r?: number;
  /** rect, slot: rotation, degrees clockwise. */
  angle?: number;
}

/** What a keep-out forbids: tracks, vias, copper fill (pours and planes), parts (their courtyards). */
export type KeepoutForbid = 'tracks' | 'vias' | 'pours' | 'parts';
export const KEEPOUT_FORBID: readonly KeepoutForbid[] = ['tracks', 'vias', 'pours', 'parts'];

/**
 * A keep-out (add_keepout): a polygon on some copper layers where some kinds of things may not
 * be: an antenna's clearance, the plane cleared under a wide pad or a coil, a no-via zone. It is
 * not artwork: the pours are cut round it, nothing else is written to the fab files. With `part`
 * the polygon is in that part's own frame (origin at the part, as its footprint is drawn, turned
 * and mirrored with it), so the keep-out follows the part when it moves.
 */
export interface Keepout {
  /** "KO1", "KO2" … */
  id: string;
  /** What it is for ("antenna clearance"); drawn on it. */
  name?: string;
  /** The corners, flat x, y list in mm (board frame, or the part's). */
  poly: number[];
  layers: CopperLayer[] | 'all';
  forbid: KeepoutForbid[];
  /** Component id of the part the polygon belongs to; that part itself may stand in it. */
  part?: string;
}

/** A keep-out placed on the board: absolute corners, the layers that exist. */
export interface BoardKeepout {
  id: string;
  name?: string;
  poly: number[];
  layers: CopperLayer[];
  forbid: KeepoutForbid[];
  /** The part it follows (refdes, componentId). */
  part?: string;
  partId?: string;
  /** x0, y0, x1, y1 */
  bounds: [number, number, number, number];
}

/** The absolute keep-out on a board with these layers; `host` is where its part stands now. */
export function placeKeepout(k: Keepout, layers: CopperLayer[], host?: { x: number; y: number; rot: number; side: 'top' | 'bottom'; refdes: string }): BoardKeepout {
  const poly: number[] = [];
  const a = (((host?.rot ?? 0) % 360) * Math.PI) / 180;
  for (let i = 0; i + 1 < k.poly.length; i += 2) {
    if (!host) {
      poly.push(k.poly[i]!, k.poly[i + 1]!);
      continue;
    }
    // (mirrored about the part's vertical axis on the bottom, then turned clockwise, y down)
    const x = host.side === 'bottom' ? -k.poly[i]! : k.poly[i]!;
    const y = k.poly[i + 1]!;
    poly.push(Math.round((host.x + x * Math.cos(a) - y * Math.sin(a)) * 1000) / 1000, Math.round((host.y + x * Math.sin(a) + y * Math.cos(a)) * 1000) / 1000);
  }
  const xs = poly.filter((_, i) => i % 2 === 0);
  const ys = poly.filter((_, i) => i % 2 === 1);
  return {
    id: k.id,
    ...(k.name ? { name: k.name } : {}),
    poly,
    layers: k.layers === 'all' ? [...layers] : layers.filter((l) => (k.layers as CopperLayer[]).includes(l)),
    forbid: [...k.forbid],
    ...(host ? { part: host.refdes, partId: k.part } : {}),
    bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
  };
}

/** Signed distance from a point to a keep-out's area: negative inside, positive outside. */
export function keepoutDistance(k: Pick<BoardKeepout, 'poly'>, px: number, py: number): number {
  return -insidePolygon(k.poly, px, py);
}

/**
 * A graphic on the silkscreen, from an SVG path: filled (inner figures cut holes, even-odd, as in a
 * logo) or drawn as outlines. Its figures are stored in mm centred on 0, 0; it is placed like a
 * cutout (centre from an anchor point, turned by `angle`).
 */
export interface SilkGraphic {
  /** "G1", "G2" … */
  id: string;
  name?: string;
  side: 'top' | 'bottom';
  mode: 'fill' | 'outline';
  /** outline: the line width (mm). */
  line?: number;
  /** Text drawn in the stroke font (outline figures, each stroke out and back; mirrored on the bottom). */
  text?: string;
  /** Closed figures, flat x, y lists in mm around 0, 0 (y down), not yet turned. */
  polys: number[][];
  /** Size of the figures' bounding box (mm). */
  w: number;
  h: number;
  /** Centre, mm from the anchor point. */
  x: number;
  y: number;
  anchor?: CutoutAnchor;
  /** Rotation, degrees clockwise. */
  angle?: number;
}

/** Saved artwork (artwork library): a graphic's figures, centred, in mm at its saved size. */
export interface Artwork {
  /** Stable key, e.g. "snowflake-fern". */
  id: string;
  name: string;
  mode: 'fill' | 'outline';
  line?: number;
  polys: number[][];
  w: number;
  h: number;
  /** Where it came from: "board G3", "logo.svg". */
  source?: string;
  /** A traced picture: the picture (a data URL, scaled down) and the settings, so it can be adjusted later. */
  raster?: { src: string; widthMm: number; dotMm: number; threshold: number; invert: boolean; dither: boolean };
}

/** A silkscreen graphic placed on the board: absolute figures. */
export interface BoardGraphic {
  id: string;
  name?: string;
  side: 'top' | 'bottom';
  mode: 'fill' | 'outline';
  line: number;
  /** A text graphic's text. */
  text?: string;
  polys: number[][];
  /** x0, y0, x1, y1 */
  bounds: [number, number, number, number];
  /** Whether it lies wholly on the board (inside the outline, outside every cutout). */
  inside?: boolean;
  /** Parts it lies over (their courtyards); ink is kept off pads but covers the rest. */
  over?: string[];
}

/**
 * The bounding box (x0, y0, x1, y1) of flat x, y point lists. A loop, not Math.min(...xs): a
 * picture or a detailed outline has more points than a call can take arguments.
 */
export function pointBounds(lists: number[][]): [number, number, number, number] {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of lists) {
    for (let i = 0; i + 1 < p.length; i += 2) {
      const [x, y] = [p[i]!, p[i + 1]!];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return [x0, y0, x1, y1];
}

/** The absolute graphic for a board of w × h. */
export function placeGraphic(g: SilkGraphic, w: number, h: number): BoardGraphic {
  const a = g.anchor ?? 'top_left';
  const cx = (a.endsWith('left') ? 0 : a.endsWith('right') ? w : w / 2) + g.x;
  const cy = (a.startsWith('top') ? 0 : a.startsWith('bottom') ? h : h / 2) + g.y;
  const t = ((g.angle ?? 0) * Math.PI) / 180;
  const [c, s] = [Math.cos(t), Math.sin(t)];
  const polys = g.polys.map((p) => p.map((v, i) => (i % 2 === 0 ? r3(cx + v * c - p[i + 1]! * s) : r3(cy + p[i - 1]! * s + v * c))));
  return {
    id: g.id,
    ...(g.name ? { name: g.name } : {}),
    side: g.side,
    mode: g.mode,
    line: g.line ?? 0.2,
    ...(g.text ? { text: g.text } : {}),
    polys,
    bounds: pointBounds(polys),
  };
}

/** How deeply each figure is nested in the others (0 = outermost): even = ink, odd = a hole, when filled. */
export function figureDepths(polys: number[][]): number[] {
  const inside = (x: number, y: number, p: number[]) => {
    let hit = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const [xi, yi, xj, yj] = [p[i]!, p[i + 1]!, p[j]!, p[j + 1]!];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
  };
  // a point just inside each figure (off its first edge's middle), so figures touching at a corner
  // (traced pixel art) are told apart reliably
  const probe = (p: number[]): [number, number] => {
    const [x0, y0, x1, y1] = [p[0]!, p[1]!, p[2]!, p[3]!];
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    const e = len * 1e-3;
    const [mx, my, nx, ny] = [(x0 + x1) / 2, (y0 + y1) / 2, -(y1 - y0) / len, (x1 - x0) / len];
    return inside(mx + nx * e, my + ny * e, p) ? [mx + nx * e, my + ny * e] : [mx - nx * e, my - ny * e];
  };
  // only figures whose box holds the probe can contain it: a coarse grid of boxes keeps traced
  // pictures (thousands of dots) fast
  const boxes = polys.map((p) => {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 1 < p.length; i += 2) {
      x0 = Math.min(x0, p[i]!);
      x1 = Math.max(x1, p[i]!);
      y0 = Math.min(y0, p[i + 1]!);
      y1 = Math.max(y1, p[i + 1]!);
    }
    return [x0, y0, x1, y1] as const;
  });
  const gx0 = Math.min(...boxes.map((b) => b[0]));
  const gy0 = Math.min(...boxes.map((b) => b[1]));
  const span = Math.max(Math.max(...boxes.map((b) => b[2])) - gx0, Math.max(...boxes.map((b) => b[3])) - gy0, 1e-9);
  const n = Math.max(1, Math.min(64, Math.round(Math.sqrt(polys.length))));
  const cell = (v: number, o: number) => Math.min(n - 1, Math.max(0, Math.floor(((v - o) / span) * n)));
  const grid = new Map<number, number[]>();
  boxes.forEach((b, i) => {
    for (let cx = cell(b[0], gx0); cx <= cell(b[2], gx0); cx++) {
      for (let cy = cell(b[1], gy0); cy <= cell(b[3], gy0); cy++) {
        const k = cy * n + cx;
        const list = grid.get(k);
        if (list) list.push(i);
        else grid.set(k, [i]);
      }
    }
  });
  return polys.map((p, k) => {
    const [x, y] = probe(p);
    let depth = 0;
    for (const m of grid.get(cell(y, gy0) * n + cell(x, gx0)) ?? []) {
      const b = boxes[m]!;
      if (m !== k && x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && inside(x, y, polys[m]!)) depth++;
    }
    return depth;
  });
}

/** A cutout placed on the board: absolute centre, all sizes filled in. */
export interface BoardCutout {
  id: string;
  shape: 'rect' | 'circle' | 'slot';
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  angle: number;
}

/** The absolute cutout for a board of w × h. */
export function placeCutout(c: Cutout, w: number, h: number): BoardCutout {
  const a = c.anchor ?? 'top_left';
  const ax = a.endsWith('left') ? 0 : a.endsWith('right') ? w : w / 2;
  const ay = a.startsWith('top') ? 0 : a.startsWith('bottom') ? h : h / 2;
  const hh = c.shape === 'circle' ? c.w : (c.h ?? c.w);
  return { id: c.id, shape: c.shape, x: ax + c.x, y: ay + c.y, w: c.w, h: hh, r: c.shape === 'rect' ? Math.min(c.r ?? 0, Math.min(c.w, hh) / 2) : 0, angle: c.angle ?? 0 };
}

/** Signed distance from a point to a cutout: negative inside, positive outside. */
export function cutoutDistance(c: BoardCutout, px: number, py: number): number {
  const a = (-c.angle * Math.PI) / 180;
  const dx = px - c.x;
  const dy = py - c.y;
  const x = dx * Math.cos(a) - dy * Math.sin(a);
  const y = dx * Math.sin(a) + dy * Math.cos(a);
  if (c.shape === 'circle') return Math.hypot(x, y) - c.w / 2;
  if (c.shape === 'slot') {
    const half = Math.max(0, c.w / 2 - c.h / 2);
    return Math.hypot(Math.max(Math.abs(x) - half, 0), y) - c.h / 2;
  }
  return roundedBoxDistance(x, y, c.w / 2, c.h / 2, c.r);
}

/** Signed distance to a rounded rectangle centred at the origin (half sizes hx, hy, radius r). */
function roundedBoxDistance(x: number, y: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(x) - (hx - r);
  const qy = Math.abs(y) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** How far a point lies inside the board outline (w × h, corner radius r); negative outside. */
export function insideOutline(w: number, h: number, r: number, px: number, py: number): number {
  return -roundedBoxDistance(px - w / 2, py - h / 2, w / 2, h / 2, Math.min(r, Math.min(w, h) / 2));
}

/** A rounded rectangle as a closed polygon (flat x, y list), `seg` points per quarter circle. */
function roundedBox(cx: number, cy: number, hx: number, hy: number, r: number, angle: number, seg = 8): number[] {
  const pts: number[] = [];
  const corners: [number, number, number][] = [
    [hx - r, -(hy - r), -90],
    [hx - r, hy - r, 0],
    [-(hx - r), hy - r, 90],
    [-(hx - r), -(hy - r), 180],
  ];
  for (const [ox, oy, a0] of corners) {
    const n = r > 1e-9 ? seg : 1;
    for (let i = 0; i < n; i++) {
      const t = ((a0 + (90 * i) / Math.max(1, n - 1)) * Math.PI) / 180;
      pts.push(ox + r * Math.cos(t), oy + r * Math.sin(t));
    }
  }
  const a = (angle * Math.PI) / 180;
  const out: number[] = [];
  for (let i = 0; i < pts.length; i += 2) out.push(cx + pts[i]! * Math.cos(a) - pts[i + 1]! * Math.sin(a), cy + pts[i]! * Math.sin(a) + pts[i + 1]! * Math.cos(a));
  return out;
}

/** A cutout's contour as a closed polygon (flat x, y list, first point not repeated). */
export function cutoutPolygon(c: BoardCutout): number[] {
  if (c.shape === 'circle') return roundedBox(c.x, c.y, c.w / 2, c.w / 2, c.w / 2, 0, 12);
  if (c.shape === 'slot') return roundedBox(c.x, c.y, c.w / 2, c.h / 2, c.h / 2, c.angle, 12);
  return roundedBox(c.x, c.y, c.w / 2, c.h / 2, c.r, c.angle, 8);
}

/** The board outline (w × h, corner radius r) as a closed polygon. */
export function outlinePolygon(w: number, h: number, r: number): number[] {
  return roundedBox(w / 2, h / 2, w / 2, h / 2, Math.min(r, Math.min(w, h) / 2), 0, 10);
}

/** The distance from a point to edge i of a polygon (from corner i - 1 to corner i). */
function edgeDistance(poly: number[], n: number, i: number, px: number, py: number): number {
  const j = i === 0 ? n - 1 : i - 1;
  const [xi, yi, xj, yj] = [poly[2 * i]!, poly[2 * i + 1]!, poly[2 * j]!, poly[2 * j + 1]!];
  const dx = xj - xi;
  const dy = yj - yi;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - xi) * dx + (py - yi) * dy) / l2)) : 0;
  return Math.hypot(px - (xi + t * dx), py - (yi + t * dy));
}

/** Whether edge i of a polygon crosses the ray from a point to the right. */
function rayCrosses(poly: number[], n: number, i: number, px: number, py: number): boolean {
  const j = i === 0 ? n - 1 : i - 1;
  const [xi, yi, xj, yj] = [poly[2 * i]!, poly[2 * i + 1]!, poly[2 * j]!, poly[2 * j + 1]!];
  return yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
}

/** Polygons with fewer corners than this are searched edge by edge. */
const TREE_FROM = 32;
/** What a box may be off by when a branch is passed over (rounding, not geometry), mm. */
const TREE_SLACK = 1e-9;

/**
 * A big polygon's edges as a binary tree of boxes: an edge's neighbours in the list are its
 * neighbours on the outline, so the boxes are tight. Four numbers per node (x0, y0, x1, y1); the
 * children of node k are 2k + 1 and 2k + 2, halving the range of edges.
 */
const polygonTrees = new WeakMap<number[], Float64Array>();

function polygonTree(poly: number[]): Float64Array {
  let tree = polygonTrees.get(poly);
  if (tree) return tree;
  const n = poly.length / 2;
  const boxes = new Float64Array(16 * n); // (a range halved until it is one edge: fewer than 4n nodes)
  const fill = (k: number, lo: number, hi: number): void => {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    if (hi - lo === 1) {
      const j = lo === 0 ? n - 1 : lo - 1;
      x0 = Math.min(poly[2 * lo]!, poly[2 * j]!);
      x1 = Math.max(poly[2 * lo]!, poly[2 * j]!);
      y0 = Math.min(poly[2 * lo + 1]!, poly[2 * j + 1]!);
      y1 = Math.max(poly[2 * lo + 1]!, poly[2 * j + 1]!);
    } else {
      const mid = (lo + hi) >> 1;
      fill(2 * k + 1, lo, mid);
      fill(2 * k + 2, mid, hi);
      for (const c of [2 * k + 1, 2 * k + 2]) {
        x0 = Math.min(x0, boxes[4 * c]!);
        y0 = Math.min(y0, boxes[4 * c + 1]!);
        x1 = Math.max(x1, boxes[4 * c + 2]!);
        y1 = Math.max(y1, boxes[4 * c + 3]!);
      }
    }
    boxes.set([x0, y0, x1, y1], 4 * k);
  };
  fill(0, 0, n);
  polygonTrees.set(poly, (tree = boxes));
  return tree;
}

/** Signed distance from a point to a polygon's edge: positive inside, negative outside. */
export function insidePolygon(poly: number[], px: number, py: number): number {
  const n = poly.length / 2;
  let inside = false;
  let best = Infinity;
  if (n < TREE_FROM) {
    for (let i = 0; i < n; i++) {
      if (rayCrosses(poly, n, i, px, py)) inside = !inside;
      best = Math.min(best, edgeDistance(poly, n, i, px, py));
    }
    return inside ? best : -best;
  }
  // a free-form board's outline has hundreds of corners and is asked about thousands of points
  const tree = polygonTree(poly);
  const away = (k: number) => Math.hypot(Math.max(tree[4 * k]! - px, 0, px - tree[4 * k + 2]!), Math.max(tree[4 * k + 1]! - py, 0, py - tree[4 * k + 3]!));
  const nearest = (k: number, lo: number, hi: number): void => {
    if (hi - lo === 1) {
      best = Math.min(best, edgeDistance(poly, n, lo, px, py));
      return;
    }
    const mid = (lo + hi) >> 1;
    const [a, b] = [away(2 * k + 1), away(2 * k + 2)];
    // the nearer side first: then the other is mostly passed over
    if (a <= b) {
      if (a - TREE_SLACK <= best) nearest(2 * k + 1, lo, mid);
      if (b - TREE_SLACK <= best) nearest(2 * k + 2, mid, hi);
    } else {
      if (b - TREE_SLACK <= best) nearest(2 * k + 2, mid, hi);
      if (a - TREE_SLACK <= best) nearest(2 * k + 1, lo, mid);
    }
  };
  const crossings = (k: number, lo: number, hi: number): void => {
    if (py < tree[4 * k + 1]! || py > tree[4 * k + 3]! || px > tree[4 * k + 2]! + TREE_SLACK) return;
    if (hi - lo === 1) {
      if (rayCrosses(poly, n, lo, px, py)) inside = !inside;
      return;
    }
    const mid = (lo + hi) >> 1;
    crossings(2 * k + 1, lo, mid);
    crossings(2 * k + 2, mid, hi);
  };
  crossings(0, 0, n);
  nearest(0, 0, n);
  return inside ? best : -best;
}

/** The board outline as a polygon: the free-form shape, else the (rounded) rectangle. */
export function boardPolygon(b: { outline: { w: number; h: number }; cornerRadius?: number; shape?: number[] | null }): number[] {
  return b.shape ?? outlinePolygon(b.outline.w, b.outline.h, b.cornerRadius ?? 0);
}

/** How far a point lies inside the board outline (negative outside). */
export function insideBoard(b: { outline: { w: number; h: number }; cornerRadius?: number; shape?: number[] | null }, px: number, py: number): number {
  return b.shape ? insidePolygon(b.shape, px, py) : insideOutline(b.outline.w, b.outline.h, b.cornerRadius ?? 0, px, py);
}

/** A cutout's bounding box: x0, y0, x1, y1. */
export function cutoutBounds(c: BoardCutout): [number, number, number, number] {
  const p = cutoutPolygon(c);
  const xs = p.filter((_, i) => i % 2 === 0);
  const ys = p.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export interface MountingHole {
  /** "MH1", "MH2" … */
  id: string;
  /** Drill diameter, mm. */
  d: number;
  /** Plated (with an annular ring, optionally on a net, e.g. GND) or not plated (NPTH). */
  plated: boolean;
  netId?: string;
  /** Fixed position (centre, mm from the top-left corner) … */
  x?: number;
  y?: number;
  /** … or anchored to a corner, the centre `inset` mm from both edges (follows the board size). */
  corner?: HoleCorner;
  inset?: number;
}

/**
 * Vias the agent places on purpose, of one net (add_vias). `pad`: a grid filling a pad (thermal
 * vias under an exposed pad; they move with the part and may sit in the pad). `points`: at those
 * spots. Both are copper before the routing. `grid`: stitching, a grid over an area; `fence`: a row
 * round an area's edge (RF shielding): laid after the routing wherever a via fits and joins the
 * net's planes on two layers or more.
 */
export interface ViaGroup {
  /** "V1", "V2" … */
  id: string;
  netId: string;
  kind: ViaKind;
  /** pad, drop: the component and pad number. */
  pad?: { componentId: string; number: string };
  /** grid, fence: the area, as for an area plane (under parts, or a rectangle). */
  area?: PlaneArea;
  /** fence: along both sides of this net's tracks instead of round an area (a coplanar line, net id). */
  along?: string;
  /** points: centres, mm; tie: the spot (one point). */
  points?: [number, number][];
  /**
   * drop: the vias' centres relative to the pad's centre, mm, in the footprint's own frame (as
   * on the top side, not turned), so they move and turn with the part.
   */
  offsets?: [number, number][];
  /** tie: the current it carries (A), default the net's max_current, sets how many vias; drop: checked against the vias given. */
  amps?: number;
  /** drop, before the agent placed each via (older designs): how many. Nothing is laid for it now. */
  count?: number;
  /** Centre to centre, mm (pad, grid, fence). */
  pitch?: number;
  /** Drill and pad diameter, mm; default: the board's via. */
  drill?: number;
  size?: number;
  /** pad: the vias filled with epoxy and capped, as the user or agent asked (absent: open). */
  fill?: 'filled-capped';
}
/**
 * The hint for an open via whose hole is in a pad (DRC.VIA_IN_PAD_FILL, FAB.VIA_IN_PAD_OPEN), the same
 * advice in both: `what` names the via and its net, `pad` the pad. See docs/design/fab-rules.md, Via-in-pad.
 */
export const viaInPadOpen = (what: string, pad: string) =>
  `${what} is open in ${pad}: its hole draws some of the joint's solder. Fill and cap it (fill: "filled-capped"; JLCPCB charges extra for POFV on 4 layers), leave it open (vias are tented on the mask and get no paste of their own), or move it out of the pad.`;
export type ViaKind = 'pad' | 'points' | 'grid' | 'fence' | 'tie' | 'drop';
/** Default pitch per kind, mm (tie, drop: 0, as close as vias may stand). */
export const VIA_PITCH: Record<ViaKind, number> = { pad: 1, points: 0, grid: 3, fence: 2, tie: 0, drop: 0 };

export const DEFAULT_RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
export const DEFAULT_BOARD: BoardSettings = { layers: 2, rules: DEFAULT_RULES };

export type CopperLayer = 'F.Cu' | 'In1.Cu' | 'In2.Cu' | 'B.Cu';

export interface BoardPad {
  number: string;
  /** Centre, absolute. */
  x: number;
  y: number;
  /** Size after rotation. */
  w: number;
  h: number;
  shape: 'rect' | 'round';
  /** Drill diameter; a slot's width (its narrow side). */
  drill?: number;
  /** A slotted (oval) hole: its extent after rotation, round-ended along the longer side. */
  slot?: { w: number; h: number };
  /** Further pins on this pad (pins the part lands on one pad, a USB-C GND pad is A1 and B12). */
  also?: string[];
  /** Not plated (a mounting hole): no copper, only a keep-out of this pad's size. */
  npth?: boolean;
  netId?: string;
  /** Copper layers the pad is on (through-hole: all). */
  layers: CopperLayer[];
}

/**
 * A round pad as the capsule it is: the centre line along its longer side and the radius (a circle
 * when w = h; an oval pad, as round a slotted hole, when not).
 */
export function padCapsule(p: { x: number; y: number; w: number; h: number }): { ax: number; ay: number; bx: number; by: number; r: number } {
  const r = Math.min(p.w, p.h) / 2;
  const [hx, hy] = [p.w / 2 - r, p.h / 2 - r];
  return { ax: p.x - hx, ay: p.y - hy, bx: p.x + hx, by: p.y + hy, r };
}

/** Distance from a point to a round pad's edge (its capsule), negative inside. */
export function roundPadDist(p: { x: number; y: number; w: number; h: number }, x: number, y: number): number {
  const r = Math.min(p.w, p.h) / 2;
  return Math.hypot(Math.max(Math.abs(x - p.x) - (p.w / 2 - r), 0), Math.max(Math.abs(y - p.y) - (p.h / 2 - r), 0)) - r;
}

/** The pins a pad carries: its number, then the pins sharing it. */
export function padPins(p: { number: string; also?: string[] }): string[] {
  return p.also?.length ? [p.number, ...p.also] : [p.number];
}

/** Does the pad carry this pin (number, any case)? */
export function padHasPin(p: { number: string; also?: string[] }, pin: string): boolean {
  const n = pin.toUpperCase();
  return padPins(p).some((x) => x.toUpperCase() === n);
}

/** A corner of a part's body as it lies on the board (y down): top left, top right, bottom right, bottom left. */
export type BodyCorner = 'tl' | 'tr' | 'br' | 'bl';

/** What a part's polarity mark says: where pin 1 is (ICs, connectors), the cathode (diodes, LEDs), the plus terminal (polarised capacitors). */
export type PolarityKind = 'pin1' | 'cathode' | 'plus';

/**
 * A part's polarity mark as printed on its side's silkscreen (board coordinates, mm): a dot beside
 * pin 1, a band across the body at the cathode, a "+" beside the plus pad. It is placed clear of
 * copper, holes, the edge and the other marks, nearer its own pad than any other part's; with no
 * strokes and no dots there was no room for it (DRC.SILK_POLARITY).
 */
export interface PolarityMark {
  kind: PolarityKind;
  /** The pad it marks (its number). */
  pad: string;
  /** Polylines (x0, y0, x1, y1, …) with their line width. */
  strokes: { pts: number[]; w: number }[];
  /** Filled circles: centre and diameter. */
  dots: { x: number; y: number; d: number }[];
}

/** A body's silkscreen outline as a closed polygon (flat x, y list, clockwise from the top left), its chamfered corners cut. */
export function bodyOutline(body: BoardPart['body']): number[] {
  const { x, y, w, h } = body;
  const c = body.chamfer && body.chamfer.size > 0 ? Math.min(body.chamfer.size, w / 2, h / 2) : 0;
  const cut = (k: BodyCorner) => c > 0 && !!body.chamfer?.corners.includes(k);
  const pts: number[] = [];
  // each corner: its point, or the two ends of its chamfer (in the order the outline runs)
  if (cut('tl')) pts.push(x, y + c, x + c, y);
  else pts.push(x, y);
  if (cut('tr')) pts.push(x + w - c, y, x + w, y + c);
  else pts.push(x + w, y);
  if (cut('br')) pts.push(x + w, y + h - c, x + w - c, y + h);
  else pts.push(x + w, y + h);
  if (cut('bl')) pts.push(x + c, y + h, x, y + h - c);
  else pts.push(x, y + h);
  return pts;
}

export interface BoardPart {
  componentId: string;
  refdes: string;
  value: string;
  /** Part Card id, and orderable part number when known (BOM). */
  part: string;
  /** What kind of part it is (its card's category); absent for mounting holes. */
  category?: PartCategory;
  mpn?: string;
  manufacturer?: string;
  /** LCSC / JLCPCB part number chosen for assembly (the component's lcsc parameter). */
  lcsc?: string;
  /** The part Eurocircuits assembles: its generic number or an MPN (the component's eurocircuits parameter). */
  eurocircuits?: string;
  /** Do not populate (set_dnp): on the board with its pads and copper, but out of the BOM and the pick-and-place. */
  dnp?: true;
  /** A bare pad, no part (its card's padOnly: an SMD test point): out of the BOM, the pick-and-place and the 3D view. */
  padOnly?: true;
  /** The text on the silkscreen in place of the refdes (a test point's TP_<net>). */
  silk?: string;
  /** Package name ("0603", "SOIC-8", "LQFP100"). */
  pkg: string;
  /** Package data the footprint was built from (3D bodies come from the same). */
  pkgInfo: PackageInfo;
  x: number;
  y: number;
  /** Clockwise, degrees (0/90/180/270). */
  rot: number;
  /** The side it is mounted on (a `layer` constraint). On the bottom its footprint is mirrored: the board is viewed from the top. */
  side: 'top' | 'bottom';
  pads: BoardPad[];
  /**
   * Body outline and courtyard, absolute axis-aligned rectangles; a round body is the circle in its
   * box. `chamfer` cuts corners off the outline (pin 1's corner, the plus side of a capacitor's base).
   */
  body: { x: number; y: number; w: number; h: number; round?: boolean; chamfer?: { size: number; corners: BodyCorner[] } };
  courtyard: { x: number; y: number; w: number; h: number };
  /** Its orientation matters (diodes, polarized caps, ICs, connectors): `mark` shows which way round it goes. */
  polarized: boolean;
  /** Its polarity mark on the silkscreen; absent when its card does not say which pin to mark (DRC.POLARITY_UNKNOWN). */
  mark?: PolarityMark;
  /** A picture of the part from the top (from its part card), for the 3D view. */
  topImage?: { src: string; rot: 0 | 90 | 180 | 270 };
  /** Locked (a hard position constraint); the placer does not move it. */
  locked: boolean;
  /** Taken off the board (park): it stands beside the outline until it is placed (DRC.NOT_PLACED). See docs/design/layout.md §18. */
  parked?: true;
  /** Placed where someone put it (a soft position constraint), relative to this part if set. */
  intent?: { anchor?: string };
  /** Who placed or locked it: the user (a drag, the lock button, their words) or the agent on its own. */
  by?: 'user' | 'agent';
  /** The part it belongs with (refdes): it follows that part, and a choice for it is relative to it. */
  follows?: string;
  /** The pin of that part it sits at (number), when it serves one (a decoupling cap at its supply pin). */
  followsPin?: string;
  /** Who it belongs with is the agent's word (attach), not the placer's guess; without `follows`: it stands on its own. */
  belongsDeclared?: boolean;
}

export interface Track {
  netId: string;
  layer: CopperLayer;
  width: number;
  /** Polyline x0,y0,x1,y1,… */
  pts: number[];
  /** Laid as the agent asked (BoardSettings.laid): that connection's id. */
  laid?: string;
  /** Locked copper (BoardSettings.locked), laid as it was. */
  locked?: boolean;
  /**
   * How its first and last point end: absent or 'round', a half circle round the point, as every
   * track did before; 'square': cut off square at the point (where it narrows into a thinner track
   * or a neck, so no round bubble sticks out round the thinner one). See docs/design/layout.md.
   */
  caps?: [TrackCap, TrackCap];
  /**
   * Tapered ends (draw_track / edit_copper taper_mm): over its last `mm` (along its end piece) the
   * track narrows straight from its width to `to`, the width of the thinner track of its net that
   * ends there: a trapezoid of copper, the track itself ending square where it begins.
   * See docs/design/layout.md (drawn copper).
   */
  taper?: TrackTaper[];
  /**
   * A filled polygon of copper (draw_polygon): `pts` is its outline, closed (the last point is the
   * first), the copper is the area inside it, `width` 0. Checked, joined and exported as the area
   * it is. See docs/design/layout.md (drawn copper).
   */
  fill?: true;
}

export type TrackCap = 'round' | 'square';
export interface TrackTaper {
  /** 0: at its first point; 1: at its last. */
  end: 0 | 1;
  /** Its length along the track (mm). */
  mm: number;
  /** The width it narrows to at the end point (mm). */
  to: number;
}

/**
 * A track's copper in two kinds of piece, as the view, the Gerber and KiCad files and the DRC all
 * draw it: `round`, a polyline stroked with round ends and joints (the whole track when both ends are
 * round; one point twice: a dot as wide as the track); `butt`, pieces [x0, y0, x1, y1] as wide as
 * the track, cut off square at both ends (the last half width at a square end). Together: every
 * piece of the track square-ended, a disc at each corner and at each round end; `poly`, convex
 * polygons x0, y0, x1, y1, …: its tapered ends (Track.taper). See docs/design/layout.md.
 */
export function trackPieces(t: Pick<Track, 'pts' | 'width' | 'caps' | 'taper' | 'fill'>): { round: number[]; butt: number[][]; poly: number[][] } {
  // (a filled polygon: its outline, 0 wide; what draws or checks its area takes Track.fill)
  if (t.fill) return { round: t.pts, butt: [], poly: [] };
  if (!t.taper?.length) return { ...capPieces(t), poly: [] };
  // a tapered end: the track ends square where the taper begins, the taper a trapezoid (convex) on to the end point
  let pts = [...t.pts];
  const caps: [TrackCap, TrackCap] = [...(t.caps ?? ['round', 'round'])];
  const poly: number[][] = [];
  for (const { end, mm, to } of t.taper) {
    const n = pts.length;
    if (n < 4 || mm <= 0) continue;
    const [i, j] = end === 0 ? [0, 2] : [n - 2, n - 4];
    const [x0, y0, x1, y1] = [pts[i]!, pts[i + 1]!, pts[j]!, pts[j + 1]!];
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-9) continue;
    const s = Math.min(mm, len) / len;
    const q = [x0 + (x1 - x0) * s, y0 + (y1 - y0) * s];
    const [ux, uy] = [(x1 - x0) / len, (y1 - y0) / len];
    const [a, b] = [t.width / 2, to / 2];
    poly.push([x0 - uy * b, y0 + ux * b, q[0]! - uy * a, q[1]! + ux * a, q[0]! + uy * a, q[1]! - ux * a, x0 + uy * b, y0 - ux * b]);
    caps[end] = 'square';
    // (the end piece taken up whole: that point goes, the next one is the end)
    if (s >= 1 - 1e-9) pts = end === 0 ? pts.slice(2) : pts.slice(0, -2);
    else pts.splice(i, 2, q[0]!, q[1]!);
  }
  if (pts.length < 4) return { round: [], butt: [], poly };
  return { ...capPieces({ pts, width: t.width, caps }), poly };
}

function capPieces(t: Pick<Track, 'pts' | 'width' | 'caps'>): { round: number[]; butt: number[][] } {
  const [c0, c1] = t.caps ?? [];
  if (c0 !== 'square' && c1 !== 'square') return { round: t.pts, butt: [] };
  const p: number[] = [];
  for (let i = 0; i + 1 < t.pts.length; i += 2) if (!p.length || Math.hypot(t.pts[i]! - p.at(-2)!, t.pts[i + 1]! - p.at(-1)!) > 1e-9) p.push(t.pts[i]!, t.pts[i + 1]!);
  if (p.length < 4) return { round: t.pts, butt: [] };
  const r = t.width / 2;
  const butt: number[][] = [];
  // the square end at point i, towards point j: half the width long, at most that piece
  const end = (i: number, j: number): number[] => {
    const [x0, y0, x1, y1] = [p[2 * i]!, p[2 * i + 1]!, p[2 * j]!, p[2 * j + 1]!];
    const len = Math.hypot(x1 - x0, y1 - y0);
    const s = Math.min(r, len) / len;
    const q = [x0 + (x1 - x0) * s, y0 + (y1 - y0) * s];
    butt.push([x0, y0, q[0]!, q[1]!]);
    return q;
  };
  const n = p.length / 2 - 1;
  const len = Math.hypot(p[2]! - p[0]!, p[3]! - p[1]!);
  if (n === 1 && c0 === 'square' && c1 === 'square' && len <= 2 * r) return { round: [], butt: [[...p]] };
  const q0 = c0 === 'square' ? end(0, 1) : p.slice(0, 2);
  const q1 = c1 === 'square' ? end(n, n - 1) : p.slice(-2);
  const all = [...q0, ...p.slice(2, -2), ...q1];
  const round: number[] = [];
  for (let i = 0; i + 1 < all.length; i += 2) if (!round.length || Math.hypot(all[i]! - round.at(-2)!, all[i + 1]! - round.at(-1)!) > 1e-9) round.push(all[i]!, all[i + 1]!);
  // (one point left: a dot as wide as the track)
  return { round: round.length === 2 ? [...round, ...round] : round, butt };
}

/** The four corners of a square-ended piece [x0, y0, x1, y1] of width w (trackPieces' butt). */
export function buttCorners(s: number[], w: number): number[] {
  const [x0, y0, x1, y1] = s as [number, number, number, number];
  const len = Math.hypot(x1 - x0, y1 - y0) || 1;
  const [nx, ny] = [(-(y1 - y0) / len) * (w / 2), ((x1 - x0) / len) * (w / 2)];
  return [x0 + nx, y0 + ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, x0 - nx, y0 - ny];
}

export interface Via {
  netId: string;
  x: number;
  y: number;
  drill: number;
  pad: number;
  /** Placed on purpose (add_vias): the group's id. Joined to its planes solid, without reliefs. */
  group?: string;
  /** A thermal via in a pad (add_vias pad): allowed there whatever via_in_pad says. */
  inPad?: boolean;
  /** Filled with epoxy and capped (IPC-4761 type VII), only where the user or agent asked: a via in a pad then does not wick the joint's solder away. Absent: open (tented). See docs/design/fab-rules.md. */
  fill?: 'filled-capped';
  /** Laid as the agent asked (BoardSettings.laid): that connection's id. */
  laid?: string;
  /** Locked copper (BoardSettings.locked), laid as it was. */
  locked?: boolean;
}

/**
 * Copper pour or plane of one net on one layer, as it is made: closed polygons (flat x, y lists)
 * filled by the even-odd rule (a piece's outline, the holes in it, copper inside a hole). Worked
 * out from the board's copper whenever the board is built (pours.ts in the kernel), never stored:
 * the views, the Gerbers and the checks all read these polygons. See docs/design/layout.md §20.
 */
export interface Zone {
  netId: string;
  layer: CopperLayer;
  polys: number[][];
  /** The thermal-relief spokes that are part of `polys`: from a pad's centre outward (x0, y0, x1, y1), `w` wide, square-ended. */
  spokes: { pts: number[]; w: number }[];
  /** Pieces of the pour left out because they touched no copper of the net: how many (of 1 mm² and more), their area (mm²) and where the biggest is. */
  removed?: { islands: number; area: number; at: { x: number; y: number } };
  /** The fill touches no copper of its net at all (no pad, track or via of it reaches it): its area (mm²) and a point in it. Kept, so the plane shows where it was set, but joined to nothing. */
  floating?: { area: number; at: { x: number; y: number } };
}

/** Whether a point lies in a pour's copper (even-odd over its polygons). */
export function zoneContains(z: Pick<Zone, 'polys'>, x: number, y: number): boolean {
  let inside = false;
  for (const p of z.polys) {
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const [xi, yi, xj, yj] = [p[i]!, p[i + 1]!, p[j]!, p[j + 1]!];
      if (yi > y !== yj > y && x < xi + ((y - yi) * (xj - xi)) / (yj - yi)) inside = !inside;
    }
  }
  return inside;
}

/** The box round a pour's copper (x0, y0, x1, y1), or null for an empty one. */
export function zoneBox(z: Pick<Zone, 'polys'>): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  for (const p of z.polys) {
    for (let i = 0; i + 1 < p.length; i += 2) {
      const [x, y] = [p[i]!, p[i + 1]!];
      box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
    }
  }
  return box;
}

/** A pour's copper as SVG path data (to be filled with fill-rule evenodd). */
export function zonePath(z: Pick<Zone, 'polys'>, digits = 3): string {
  const n = (v: number) => String(Number(v.toFixed(digits)));
  return z.polys.map((p) => `M${Array.from({ length: p.length / 2 }, (_, i) => `${n(p[2 * i]!)} ${n(p[2 * i + 1]!)}`).join('L')}Z`).join('');
}

const zoneCells = new WeakMap<object, Map<number, number[]>>();

/**
 * A pour on a grid, for what reads it cell by cell (the current's mesh, the text pictures): the
 * cells of pitch `g` whose centre (a multiple of g) lies in its copper, as rectangles (flat x, y,
 * w, h), each a run of cells along a row joined with the equal runs below it. Remembered per pour.
 */
export function zoneRects(z: Pick<Zone, 'polys'>, g = 0.1): number[] {
  let byPitch = zoneCells.get(z.polys);
  if (!byPitch) zoneCells.set(z.polys, (byPitch = new Map()));
  const had = byPitch.get(g);
  if (had) return had;
  const rects: number[] = [];
  const box = zoneBox(z);
  if (box) {
    // the edges by the rows they cross: a row's runs are the pairs of its sorted crossings
    const [j0, j1] = [Math.ceil(box[1] / g - 1e-9), Math.floor(box[3] / g + 1e-9)];
    const rows: number[][] = Array.from({ length: Math.max(0, j1 - j0 + 1) }, () => []);
    for (const p of z.polys) {
      for (let i = 0, k = p.length - 2; i < p.length; k = i, i += 2) {
        const [xa, ya, xb, yb] = [p[k]!, p[k + 1]!, p[i]!, p[i + 1]!];
        if (ya === yb) continue;
        const [lo, hi] = ya < yb ? [ya, yb] : [yb, ya];
        for (let j = Math.max(j0, Math.ceil(lo / g)); j <= j1 && j * g < hi; j++) rows[j - j0]!.push(xa + ((j * g - ya) * (xb - xa)) / (yb - ya));
      }
    }
    let open = new Map<string, { i0: number; i1: number; j: number }>();
    const r = (v: number) => Math.round(v * 1000) / 1000;
    const close = (o: { i0: number; i1: number; j: number }, j: number) => rects.push(r(o.i0 * g - g / 2), r(o.j * g - g / 2), r((o.i1 - o.i0 + 1) * g), r((j - o.j) * g));
    for (let j = j0; j <= j1 + 1; j++) {
      const next = new Map<string, { i0: number; i1: number; j: number }>();
      const xs = j <= j1 ? rows[j - j0]!.sort((a, b) => a - b) : [];
      for (let q = 0; q + 1 < xs.length; q += 2) {
        const [i0, i1] = [Math.ceil(xs[q]! / g - 1e-9), Math.floor(xs[q + 1]! / g + 1e-9)];
        if (i1 < i0) continue;
        const key = `${i0}:${i1}`;
        next.set(key, open.get(key) ?? { i0, i1, j });
      }
      for (const [key, o] of open) if (!next.has(key)) close(o, j);
      open = next;
    }
  }
  byPitch.set(g, rects);
  return rects;
}

export interface RatsLine {
  netId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface UnroutedConnection extends RouteBlockage {
  netId: string;
  from: string;
  to: string;
  /** Parts within a few millimetres of where it is blocked (candidates to move or turn). */
  near: string[];
}

/**
 * The routed copper against its nets' current (kernel current.ts, docs/design/layout.md §14): what
 * the DRC checks, get_current_map lists and the layout view's heat map draws, worked out once per
 * routed board. `split`: the current the net's stated loads draw through each piece (set_net
 * loads), solved over its copper; `bound`: the net's whole max_current is assumed in each piece (a
 * branch may carry less); `unknown`: a power net without max_current, never fine. Status `over`: too
 * small for its split current; `unverified`: too small for the bound (or for what an unplaced rest
 * could add), nobody said whether that much flows there.
 */
export type CurrentBasis = 'split' | 'bound' | 'unknown';
export type CurrentStatus = 'ok' | 'over' | 'unverified' | 'unknown';

export interface CurrentTrack {
  netId: string;
  /** Index into BoardView.tracks. */
  index: number;
  /** Drawn copper: the track's id. */
  id?: string;
  /** A filled polygon (Track.fill): `width` is its narrowest section between the copper it joins. */
  polygon?: true;
  layer: CopperLayer;
  width: number;
  length: number;
  copperUm: number;
  /** What it is checked for: the bound, or its split share (plus the net's unplaced rest, if any). */
  amps: number;
  basis: CurrentBasis;
  /** split with an unplaced rest: its share of the stated loads alone (`amps` adds the rest). */
  split?: number;
  /** split with load scenarios: the one it carries the most in. */
  scenario?: string;
  status: CurrentStatus;
  capacity: number;
  ratio: number;
  /** split: the voltage drop along it (mV) from the stated loads. */
  dropMv?: number;
  /** Its estimated heating (°C) at `amps`. */
  rise: number;
  /** The width that carries `amps` on its layer. */
  needs: number;
  at: { x: number; y: number };
  /** The pads its ends lie on. */
  from?: string;
  to?: string;
}

export interface CurrentVias {
  netId: string;
  at: { x: number; y: number };
  vias: number;
  drill: number;
  /** Drawn copper: the vias' ids. */
  ids: string[];
  /** The layers whose copper they join. */
  layers: CopperLayer[];
  amps: number;
  basis: CurrentBasis;
  /** split with an unplaced rest: its share of the stated loads alone. */
  split?: number;
  /** split with load scenarios: the one it carries the most in. */
  scenario?: string;
  status: CurrentStatus;
  /** split: a group with another way round (not a cut), checked for the share it carries. */
  shared?: boolean;
  capacity: number;
  ratio: number;
  /** Vias of that drill that carry `amps`. */
  needs: number;
}

/**
 * A pad or via joined to its net's pour only through thermal-relief spokes, on the current's way
 * (DRC.SPOKE_CURRENT): the spokes that connect against what flows through them.
 */
export interface CurrentJoint {
  netId: string;
  kind: 'pad' | 'via';
  /** The pad ("U3.4"), or a drawn via's id. */
  ref?: string;
  at: { x: number; y: number };
  /** The pours' layers it joins through spokes. */
  layers: CopperLayer[];
  /** Spokes that connect, on all those layers. */
  spokes: number;
  /** The narrowest spoke (mm). */
  spokeWidth: number;
  amps: number;
  basis: CurrentBasis;
  /** split with an unplaced rest: its share of the stated loads alone. */
  split?: number;
  /** split with load scenarios: the one it carries the most in. */
  scenario?: string;
  status: CurrentStatus;
  /** spokes × one spoke's capacity (its width, the layer's copper, the allowed rise). */
  capacity: number;
  ratio: number;
  /** The spoke width that would carry `amps` (mm). */
  needs: number;
}

export interface CurrentNet {
  netId: string;
  name: string;
  /** max_current (or what bounds it: GND's from its rails, the loads' sum without one). */
  amps?: number;
  /** amps is GND's bound from the rails' max_current (it has none of its own). */
  fromRails?: boolean;
  basis: CurrentBasis;
  status: CurrentStatus;
  /** The worst ratio of current to capacity among the copper checked. */
  worst?: number;
  /** split: the stated loads that the copper reaches from the source (A; with scenarios, the heaviest's). */
  loads?: number;
  /** split with load scenarios: the heaviest (the one `loads` is of). */
  scenario?: string;
  /** split: what of max_current no stated load places (A); it may flow anywhere. */
  unplaced?: number;
  /** split: the worst drop from the source to a load (mV). */
  dropMv?: number;
  /** split: that drop against the rail's budget (DRC.IR_DROP). */
  irDrop?: IrDrop;
  /** bound with loads stated: why they are not split (two sources, no source on the board …). */
  why?: string;
}

/** A piece of copper on the way from a net's source to its worst load, with the drop across it. */
export type DropPiece =
  | { kind: 'track'; /** Into BoardView.tracks. */ index: number; id?: string; layer: CopperLayer; width: number; amps: number; dropMv: number; at: { x: number; y: number } }
  | { kind: 'via'; id?: string; drill: number; amps: number; dropMv: number; at: { x: number; y: number } };

/** A split net's IR drop: from its source to the load pin furthest down, against IR_BUDGET of the rail. */
export interface IrDrop {
  /** The load pad furthest down ("U3.2"). */
  load: string;
  mv: number;
  /** With load scenarios: the one it drops the most in. */
  scenario?: string;
  /** The rail's voltage (the net's voltage attribute); without it the budget is unknown. */
  railV?: number;
  budgetMv?: number;
  pct?: number;
  /** The pieces on the way, the largest drop first (up to 3). */
  worst: DropPiece[];
}

/** The IR-drop budget: a share of the rail's voltage (3 %). See docs/design/layout.md §14. */
export const IR_BUDGET = 0.03;

export interface CurrentView {
  /** The allowed heating (set_board current_rise_c, °C): the capacities and the heat map's colours are relative to it. */
  riseC: number;
  /** Each copper layer's thickness (µm) from the stack-up. */
  copperUm: Partial<Record<CopperLayer, number>>;
  /** Every net with a max_current and copper, and every power net with copper but none (unknown). */
  nets: CurrentNet[];
  /** Every track counted of a net with a current (not those inside the net's own pour, nor pieces up to 1 mm off its pads). */
  tracks: CurrentTrack[];
  /** The via groups that are the only way across between two layers' copper (cuts), of a net with a current. */
  vias: CurrentVias[];
  /** The pads and vias joined to a pour only through thermal reliefs, on the current's way. */
  joints: CurrentJoint[];
}

export interface BoardView {
  outline: { w: number; h: number };
  layers: CopperLayer[];
  rules: BoardRules;
  /** The fab profile the board is checked against, if one is chosen. */
  fab?: FabProfile;
  /** The stack-up in effect (set, or the default for the fab and layer count). */
  stackup?: Stackup;
  /** The impedance rules worked out for this board: each layer's width and gaps. */
  impedance?: ImpedanceView[];
  parts: BoardPart[];
  tracks: Track[];
  vias: Via[];
  zones: Zone[];
  /** Planes in effect (net, layer; automatic or set with set_plane), an area plane with its rectangle (x0, y0, x1, y1, mm) and the parts it lies under. */
  planes: { netId: string; layer: CopperLayer; auto: boolean; area?: [number, number, number, number]; under?: string[]; style?: PlaneStyle }[];
  /** The vias placed on purpose (add_vias), per group: how many it asks for (grid, fence: the spots it may use; tie: the vias its current wants). */
  viaGroups: { id: string; netId: string; kind: ViaKind; wanted: number; note?: string; pad?: string; along?: string }[];
  /** Connections not (yet) made by copper. */
  ratsnest: RatsLine[];
  diagnostics: Diagnostic[];
  stats: { nets: number; routed: number; unrouted: number; trackLength: number; vias: number };
  /** Connections the router left open, pad to pad (e.g. "U1.3" → "C2.1"), with what is in the way. */
  unrouted: UnroutedConnection[];
  /**
   * How well the placement lends itself to routing (lower is better): the ratsnest of the nets
   * routed as tracks (not those on a dedicated plane), its length and where its lines cross, and
   * the congestion: where those lines want more track than the layers carry (kernel congestion.ts).
   */
  measures: { ratsnestMm: number; crossings: number; congestion: { overflowMm: number; peak: number; hot: number } };
  /** Copper just routed, for the app to keep in the design (absent when it came from the design). */
  newCopper?: StoredCopper;
  /** The user stopped the routing; the copper is the best pass it had finished. */
  stopped?: boolean;
  /** Copper kept from the routing before (incremental routing): tracks and vias, of how many. */
  reused?: { tracks: number; vias: number };
  /** Components without a footprint (no package data). */
  missing: string[];
  /** Net id → name. */
  netNames: Record<string, string>;
  /** Routing: not done yet, done for an earlier placement (out of date), or done for this one. */
  routing: 'none' | 'stale' | 'done';
  /** The copper is the agent's (BoardSettings.drawn): routing is always 'done', open connections are what is not drawn yet. */
  drawn?: { tracks: DrawnTrack[]; vias: DrawnVia[] };
  /**
   * The connections the agent laid with draw_track (BoardSettings.laid), as they stand on this
   * placement: ends as "U1.3", points in board mm; after routing, whether each was laid as asked.
   */
  laid?: { id: string; netId: string; from: string; to: string; layer?: CopperLayer; width?: number; exact?: boolean; through: { x: number; y: number; layer?: CopperLayer }[]; laid?: boolean; why?: string; at?: { x: number; y: number } }[];
  /** Nets with locked copper (BoardSettings.locked): how much; after routing, how much of it still holds. */
  locked?: { netId: string; tracks: number; vias: number; heldTracks?: number; heldVias?: number }[];
  /** Identifies this placement (parts, nets, outline, rules); the route step records it. */
  placementKey: string;
  /** The outline: proposed by the placer, or set by the user. */
  sizeBy: 'proposal' | 'user';
  /** Rounded board corners (radius, mm; 0 = square). */
  cornerRadius: number;
  /** A free-form outline (closed polygon, flat x, y list), else null: the (rounded) rectangle. */
  shape: number[] | null;
  /** Milled cutouts, placed on this outline. */
  cutouts: BoardCutout[];
  /** Keep-outs, placed (those attached to a part where it stands). */
  keepouts: BoardKeepout[];
  /** Silkscreen graphics, placed on this outline. */
  graphics: BoardGraphic[];
  /** The fabrication panel, resolved for this outline (absent: none set). */
  panel?: PanelView;
  /** The copper against its nets' current, once routed (the current check: DRC, get_current_map, the heat map). */
  current?: CurrentView;
}

/** How get_board says where a part is plugged from (top view). */
const PLUGGED_FROM: Record<BoardFacing, string> = {
  left: 'the left (x−)',
  right: 'the right (x+)',
  top: 'the top edge side (y−)',
  bottom: 'the bottom edge side (y+)',
  above: 'above',
  below: 'below the board',
};

/** What to do about open connections: the agent is expected to get the board to 100 %. */
const OPEN_NEXT =
  'A board with an open connection does not work: get it to 100 %. Fix the placement first, not the copper: look at each spot (get_board_image region round at_mm); design_query suggest_moves tries the small parts at the open connections (turned, swapped, shifted, each routed) and lists the changes that close them, to apply with their place ops; refine_placement near the parts named there (the small parts moved and turned to untangle the ratsnest), and move or turn the main parts near it (place with rot, or try_placements with the arrangement as it is: the kernel improves on it and gives the parts to apply), so pads face the parts they connect to and the ratsnest lines stop crossing; give a crowded area more space (set_board size); route again (it keeps what holds and takes seconds). On a 2-layer board, 4 layers (set_board layers) only as the last resort, it costs more. Enclosed: pads or the edge close the pad off, move the part. Plane: no room for the via down to the plane next to the pad, move the part or what crowds it.';

/** Drawn copper: what to do about the connections not drawn yet. */
const DRAWN_NEXT =
  'Draw each open connection: draw_track from pad to pad (waypoints in via, bend for the 45° corners), draw_via where it changes layer or drops to a plane, or let route nets / from, to find a path round what is drawn and edit that. Look at the spot first (get_board_image region). Where one does not fit (the helper cannot close it, or only with a detour), try a small change of the parts there before drawing round it: suggest_moves lists the ones that close it. Errors in drc are hard rules (shorts, clearance, the edge, the fab\'s limits): fix them; warnings are soft (your call; say why where you keep one).';

function openSummary(b: BoardView, u: UnroutedConnection) {
  const name = (id: string) => b.netNames[id] ?? id;
  return {
    net: name(u.netId),
    from: u.from,
    to: u.to,
    ...(u.at ? { at_mm: [u.at.x, u.at.y], layer: u.at.layer } : {}),
    ...(u.blockedBy?.length ? { blocked_by: u.blockedBy.map((id) => `${name(id)}${b.locked?.some((l) => l.netId === id) ? ' (locked)' : b.laid?.some((t) => t.netId === id && t.laid) ? ' (your track)' : ''}`) } : {}),
    ...(u.enclosed ? { enclosed: true } : {}),
    ...(u.plane ? { plane: u.plane } : {}),
    ...(u.near.length ? { near: u.near } : {}),
  };
}

/** A plane's style in words: "gap 1 mm, clearance 0.5 mm, solid". */
export function planeStyleText(s: PlaneStyle): string {
  return [
    s.gap !== undefined ? `gap ${s.gap} mm` : '',
    s.clearance !== undefined ? `clearance ${s.clearance} mm` : '',
    s.edge !== undefined ? `edge ${s.edge} mm` : '',
    s.thermal === false ? 'solid' : '',
    s.spoke !== undefined ? `spokes ${s.spoke} mm` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * Whether plane `a` goes round plane `b` on their layer, with `b`'s gap (`b` lies on top): a full
 * plane goes round every area on its layer; of two areas the smaller lies on top (a +5V patch
 * inside a local GND pour), the later one in `planes` when they are as big. The router cuts the
 * planes so, and the Gerber writer draws `a` first.
 */
export function planeGoesRound<P extends { layer: CopperLayer; area?: [number, number, number, number] }>(planes: readonly P[], a: P, b: P): boolean {
  if (a === b || a.layer !== b.layer || !b.area) return false;
  if (!a.area) return true;
  const size = (r: [number, number, number, number]) => (r[2] - r[0]) * (r[3] - r[1]);
  const d = size(b.area) - size(a.area);
  return Math.abs(d) > 1e-6 ? d < 0 : planes.indexOf(b) > planes.indexOf(a);
}

/** The planes on a layer as a legend names them: "+5V, +3V3 under U1". */
export function planeNames(b: Pick<BoardView, 'planes' | 'netNames'>, layer: CopperLayer): string {
  return b.planes
    .filter((p) => p.layer === layer)
    .map((p) => `${b.netNames[p.netId] ?? p.netId}${p.area ? (p.under ? ` under ${p.under.join(', ')}` : ' (area)') : ''}`)
    .join(', ');
}

/** How a part got where it is, for the agent: "auto", "agent", "user (relative to U1)", "locked by the user". */
function placedLabel(p: BoardPart): string {
  if (p.locked) return p.by ? `locked by the ${p.by}` : 'locked';
  if (!p.intent) return 'auto';
  return `${p.by ?? 'user'}${p.intent.anchor ? ` (relative to ${p.intent.anchor})` : ''}`;
}

/**
 * Who a part belongs with, for the agent: "U1.12" (declared with attach), "U1.12 (guessed)", "none"
 * (declared). The placer's guess only where it has an effect: a part placed automatically goes with
 * the part it guessed when that moves; one that was placed or locked stays where it was put, so a
 * guess for it would only mislead (48 placed LEDs listed as belonging to the transistor on their rail).
 */
function belongsLabel(p: BoardPart): { belongs_to?: string } {
  if (p.follows && (p.belongsDeclared || (!p.locked && !p.intent))) return { belongs_to: `${p.follows}${p.followsPin ? `.${p.followsPin}` : ''}${p.belongsDeclared ? '' : ' (guessed)'}` };
  return p.belongsDeclared ? { belongs_to: 'none' } : {};
}

/** Whether a board part is a mounting hole rather than a component. */
export const isHole = (p: { componentId: string }) => p.componentId.startsWith('hole:');

/** The parts the user put or locked somewhere themselves (their drag, the lock button, their words). */
export const userPlaced = (b: Pick<BoardView, 'parts'>) => b.parts.filter((p) => !isHole(p) && p.by === 'user' && (p.locked || p.intent)).map((p) => p.refdes);

const USER_PLACED_NOTE =
  'The user put these parts where they are: their decisions. Arrange, plan the planes and route round them; propose_placement and try_placements refuse them. Move one only where routing cannot do without it (place, a small step), and tell the user which and why.';

/** A polyline's length (mm). */
const lineLength = (pts: number[]) => pts.reduce((s, _, i) => (i >= 2 && i % 2 === 0 ? s + Math.hypot(pts[i]! - pts[i - 2]!, pts[i + 1]! - pts[i - 1]!) : s), 0);

/** The impedance rules as get_board says them: target, each layer's geometry, and on routed copper the lengths. */
function impedanceSummary(b: BoardView, routed: boolean) {
  const name = (id: string) => b.netNames[id] ?? id;
  const copper = routed && (b.routing === 'done' || !!b.drawn);
  return (b.impedance ?? []).map((v) => {
    const lengths = Object.fromEntries(v.nets.map((id) => [name(id), Math.round(b.tracks.filter((t) => t.netId === id).reduce((s, t) => s + lineLength(t.pts), 0) * 100) / 100]));
    const vias = Object.fromEntries(v.nets.map((id) => [name(id), b.vias.filter((x) => x.netId === id).length]));
    const ls = Object.values(lengths);
    return {
      id: v.id,
      nets: v.nets.map(name),
      target: `${v.ohms} Ω${v.pair ? ' differential' : ''} ±${v.tolerance} %`,
      style: v.style,
      ...(v.label ? { label: v.label } : {}),
      layers: v.layers.map((l) => ({
        layer: l.layer,
        over: `${l.over}, ${l.h} mm, εr ${l.er}`,
        width_mm: l.width,
        ...(l.gap !== undefined ? { gap_mm: l.gap } : {}),
        ...(l.side !== undefined ? { coplanar_gap_mm: l.side } : {}),
        ohms: l.ohms,
        delay_ps_per_mm: l.delay,
        ...(l.pourGap !== undefined ? { pour_keeps_mm: l.pourGap } : {}),
      })),
      ...(v.unusable.length ? { not_on: v.unusable.map((u) => `${u.layer}: ${u.why}`) } : {}),
      ...(copper ? { lengths_mm: lengths, vias, ...(v.pair && ls.length === 2 ? { skew_mm: Math.round(Math.abs(ls[0]! - ls[1]!) * 100) / 100, max_skew_mm: v.skew } : {}) } : {}),
      ...(v.maxLength !== undefined ? { max_length_mm: v.maxLength } : {}),
      keep_others_mm: v.keep ?? (v.style === 'coplanar' ? `room for the ground beside it: twice its gap (${v.layers.map((l) => `${l.layer} ${Math.max(2 * (l.side ?? 0), 0.5)}`).join(', ')})` : `twice the width (${v.layers.map((l) => `${l.layer} ${Math.round(2 * l.width * 1000) / 1000}`).join(', ')})`),
    };
  });
}

/** Which DRC findings get_board lists (its drc parameter). */
export interface DrcFilter {
  code?: string;
  net?: string;
  ref?: string;
  offset?: number;
  limit?: number;
}

const DRC_LIMIT = 20;
const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/**
 * One page of findings, shared by get_board's DRC list and get_diagnostics: at most `limit` from
 * `offset` of `matching` (sorted already), and when that is not all of `all`, the matching ones
 * counted by code, with the nets (pairs where a finding names two) and parts each code names most,
 * and how to list the rest: `next` writes the call for the given extra arguments, `narrow` says which
 * filters there are and `unfiltered` the call without them. See docs/design/ops-api.md.
 */
function findingsPage(
  all: Diagnostic[],
  matching: Diagnostic[],
  filters: Record<string, string | undefined>,
  paging: { offset?: number; limit?: number },
  o: { netsOf: (x: Diagnostic) => string[]; refsOf: (x: Diagnostic) => string[]; next: (args: string) => string; narrow: string; unfiltered: string; limit: number },
) {
  const offset = paging.offset ?? 0;
  const limit = paging.limit ?? o.limit;
  const page = matching.slice(offset, offset + limit);
  if (page.length === all.length) return { page };
  const set = Object.entries(filters).filter((e): e is [string, string] => e[1] !== undefined);
  const filtered = set.length > 0;
  const top = (counts: Map<string, number>) => Object.fromEntries([...counts].sort((x, y) => y[1] - x[1]).slice(0, 6));
  const byCode = new Map<string, { severity: string; count: number; nets: Map<string, number>; parts: Map<string, number> }>();
  for (const x of matching) {
    const c = byCode.get(x.code) ?? { severity: x.severity, count: 0, nets: new Map(), parts: new Map() };
    byCode.set(x.code, c);
    c.count++;
    const nets = o.netsOf(x).sort();
    for (const n of nets.length === 2 ? [nets.join(' / ')] : nets) c.nets.set(n, (c.nets.get(n) ?? 0) + 1);
    for (const r of o.refsOf(x)) c.parts.set(r, (c.parts.get(r) ?? 0) + 1);
  }
  const after = matching.length - offset - page.length;
  const args = [`offset: ${offset + page.length}`, ...set.map(([k, v]) => `${k}: "${v}"`)].join(', ');
  return {
    page,
    found: {
      ...(filtered ? { matching: matching.length } : {}),
      listed: page.length ? `${offset + 1}–${offset + page.length} of ${matching.length}` : `none (offset ${offset} of ${matching.length})`,
      by_code: Object.fromEntries([...byCode].map(([code, c]) => [code, { severity: c.severity, count: c.count, ...(c.nets.size ? { nets: top(c.nets) } : {}), ...(c.parts.size ? { at: top(c.parts) } : {}) }])),
      more: `${matching.length - page.length} ${filtered ? 'matching ' : ''}finding(s) not listed${after > 0 ? `; ${o.next(args)} lists the next ${Math.min(after, limit)}` : ''}. ${o.narrow} (by_code counts them; nets and at name the six it finds most)${filtered ? `; ${o.unfiltered} without them lists all` : ''}.`,
    },
  };
}

/**
 * The board's DRC findings as get_board lists them: the open (not waived) ones, errors first, at most
 * `limit` from `offset` of those `filter` matches; findingsPage counts and pages them.
 */
function drcList(b: BoardView, filter: DrcFilter = {}) {
  const open = b.diagnostics.filter((x) => !x.waivedBy).sort((x, y) => SEVERITY_ORDER[x.severity] - SEVERITY_ORDER[y.severity]);
  // the nets a finding names: in its entities (net:NAME) or its message ("track GND", "C29.2 (GND)")
  const names = [...new Set(Object.values(b.netNames))].map((n) => ({ n, re: new RegExp(`(?<![\\w+~/-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w+~/-]|\\.\\d)`) }));
  const netsOf = (x: Diagnostic) => {
    const out = new Set(x.entities.filter((e) => e.startsWith('net:')).map((e) => e.slice(4)));
    for (const { n, re } of names) if (re.test(x.message)) out.add(n);
    return [...out];
  };
  const refsOf = (x: Diagnostic) => x.entities.filter((e) => !e.startsWith('net:'));
  const matching = open.filter((x) => (!filter.code || x.code === filter.code) && (!filter.ref || refsOf(x).includes(filter.ref)) && (!filter.net || netsOf(x).includes(filter.net)));
  const { page, found } = findingsPage(open, matching, { code: filter.code, net: filter.net, ref: filter.ref }, filter, {
    netsOf,
    refsOf,
    next: (args) => `get_board drc: { ${args} }`,
    narrow: 'drc: { code, net, ref } lists only the findings of one code, net or part',
    unfiltered: 'drc',
    limit: DRC_LIMIT,
  });
  // (drawn copper: with code and entities, which add_waiver takes for a soft rule kept on purpose)
  const drc = page.map((x) => (b.drawn ? `${x.severity} ${x.code}${x.entities.length ? ` [${x.entities.join(', ')}]` : ''}: ${x.message}` : `${x.severity}: ${x.message}`));
  return found ? { drc, drc_found: { open: open.length, ...found } } : { drc };
}

/** Which diagnostics get_diagnostics lists (its arguments). */
export interface DiagnosticsFilter {
  code?: string;
  severity?: Severity;
  offset?: number;
  limit?: number;
}

/** get_diagnostics' default page: 20 findings with their fix hints stay well under 8000 characters. */
const DIAGNOSTICS_LIMIT = 20;

/**
 * The design's diagnostics as get_diagnostics answers: errors first, then warnings and infos, the
 * waived ones (marked with waivedBy) after the open ones; at most `limit` from `offset` of those the
 * filter matches (code exact). When not all are listed, found counts them as get_board's drc_found
 * does and says the call that lists the next page. See docs/design/ops-api.md.
 */
export function diagnosticsAnswer(list: Diagnostic[], filter: DiagnosticsFilter = {}) {
  const rank = (x: Diagnostic) => (x.waivedBy ? 3 : 0) + SEVERITY_ORDER[x.severity];
  const all = [...list].sort((x, y) => rank(x) - rank(y));
  const matching = all.filter((x) => (!filter.code || x.code === filter.code) && (!filter.severity || x.severity === filter.severity));
  const { page, found } = findingsPage(all, matching, { code: filter.code, severity: filter.severity }, filter, {
    netsOf: (x) => x.entities.filter((e) => e.startsWith('net:')).map((e) => e.slice(4)),
    refsOf: (x) => x.entities.filter((e) => !e.startsWith('net:')),
    next: (args) => `get_diagnostics { ${args} }`,
    narrow: 'code or severity lists only the findings of one code or severity',
    unfiltered: 'get_diagnostics',
    limit: DIAGNOSTICS_LIMIT,
  });
  const waived = all.filter((x) => x.waivedBy).length;
  return found ? { diagnostics: page, found: { total: all.length, open: all.length - waived, waived, ...found } } : { diagnostics: page };
}

/** Compact board description for agents (design_query get_board). `drc`: which DRC findings to list (drcList). */
export function boardSummary(b: BoardView, routed?: boolean, drc?: DrcFilter): ReturnType<typeof boardFacts>;
export function boardSummary(b: BoardView, routed: boolean, drc: DrcFilter | undefined, brief: boolean | undefined): ReturnType<typeof boardFacts> | ReturnType<typeof briefFacts>;
export function boardSummary(b: BoardView, routed = true, drc?: DrcFilter, brief = false) {
  const all = boardFacts(b, routed, drc);
  return brief ? briefFacts(all) : all;
}

/** get_board brief: only what a check after an edit reads, the findings and the routing. */
function briefFacts(all: ReturnType<typeof boardFacts>) {
  const { outline_mm, layers, drc, routing, placement_measures } = all;
  return { outline_mm, layers, drc, ...('drc_found' in all ? { drc_found: all.drc_found } : {}), routing, placement_measures, brief: 'only the DRC findings and the routing: get_board without brief lists the parts, planes, stack-up and the rest' };
}

function boardFacts(b: BoardView, routed: boolean, drc?: DrcFilter) {
  return {
    outline_mm: b.outline,
    layers: b.layers.length,
    rules: b.rules,
    // early, so a long answer cut short for the agent still has its findings
    ...drcList(b, drc),
    ...(b.stackup
      ? {
          stackup: {
            name: b.stackup.name,
            id: b.stackup.id,
            build: stackupText(b.stackup),
            origin: b.stackup.origin,
            ...(b.stackup.source ? { source: b.stackup.source.url } : {}),
            ...(b.stackup.notes?.length ? { notes: b.stackup.notes } : {}),
            others: stackupPresets().filter((x) => x.copper.length === b.layers.length && x.id !== b.stackup!.id).map((x) => x.id),
          },
        }
      : {}),
    ...(b.impedance?.length ? { impedance: impedanceSummary(b, routed) } : {}),
    fab: b.fab
      ? { id: b.fab.id, summary: fabSummary(b.fab), limits: b.fab.limits, source: b.fab.source, ...(b.fab.notes?.length ? { notes: b.fab.notes } : {}) }
      : 'none chosen: set_fab_profile (a preset such as "jlcpcb" or "eurocircuits/6C", or limits read from the manufacturer\'s page) makes the DRC check the board against the manufacturer\'s limits',
    outline_by: b.sizeBy,
    parts: b.parts.map((p) => {
      const m = matingOf(p.pkgInfo);
      return {
        refdes: p.refdes,
        package: p.pkg,
        x: p.x,
        y: p.y,
        rot: p.rot,
        side: p.side,
        placed: placedLabel(p),
        ...belongsLabel(p),
        ...(m ? { plugged_from: PLUGGED_FROM[boardFacing(m.face, p.rot, p.side)] } : {}),
      };
    }),
    ...(b.parts.some((p) => p.side === 'bottom')
      ? { bottom_side: { parts: b.parts.filter((p) => p.side === 'bottom').map((p) => p.refdes), note: 'mounted on the bottom (mirrored, SMD pads on B.Cu): the assembly house sets up a second side for them (the cost check prices it). Nothing flips a part by itself; place side "top" brings one back' } }
      : {}),
    ...(userPlaced(b).length ? { user_placed: { parts: userPlaced(b), note: USER_PLACED_NOTE } } : {}),
    routing: !routed
      ? 'not computed here (see the Layout view)'
      : b.drawn
        ? {
            copper: 'drawn by you (get_copper lists it by id)',
            nets: b.stats.nets,
            connected: b.stats.routed,
            open_connections: b.stats.unrouted,
            tracks: b.drawn.tracks.length,
            vias: b.drawn.vias.length,
            ...(b.drawn.tracks.some((t) => t.by) || b.drawn.vias.some((v) => v.by) ? { laid_by_helper: { tracks: b.drawn.tracks.filter((t) => t.by).length, vias: b.drawn.vias.filter((v) => v.by).length, note: 'route fresh lays the helper\'s copper of some nets again round yours' } } : {}),
            track_mm: b.stats.trackLength,
            ...(b.unrouted.length ? { open: b.unrouted.slice(0, 40).map((u) => openSummary(b, u)), next: DRAWN_NEXT } : {}),
          }
      : b.routing === 'done'
        ? {
            nets: b.stats.nets,
            routed: b.stats.routed,
            unrouted_connections: b.stats.unrouted,
            vias: b.stats.vias,
            track_mm: b.stats.trackLength,
            ...(b.stopped ? { stopped: 'The user stopped the routing: this is the best pass it had finished. route runs it again from the start.' } : {}),
            ...(b.reused ? { incremental: `${b.reused.tracks} of ${b.tracks.length} tracks and ${b.reused.vias} vias kept from the routing before; only what the change touched was routed again (route fresh: true routes the whole board again)` } : {}),
            ...(b.unrouted.length ? { open: b.unrouted.slice(0, 20).map((u) => openSummary(b, u)), next: OPEN_NEXT } : {}),
          }
        : b.routing === 'stale'
          ? 'out of date: the placement changed since the route step (route again when the placement is final)'
          : 'not routed yet (the route op, once the placement is final)',
    placement_measures: { ratsnest_mm: b.measures.ratsnestMm, ratsnest_crossings: b.measures.crossings, congestion_mm: b.measures.congestion.overflowMm, congestion_peak: b.measures.congestion.peak },
    planes: b.planes.map((p) => ({ net: b.netNames[p.netId] ?? p.netId, layer: p.layer, dedicated: p.layer !== 'F.Cu' && p.layer !== 'B.Cu', automatic: p.auto, ...(p.area ? { area_mm: p.area, ...(p.under ? { under: p.under } : {}), gap_mm: planeAreaGap(b.rules.clearance, p.style) } : {}), clearance_mm: planeClearance(b.rules.clearance, p.style), ...(p.style ? { style_mm: p.style } : {}) })),
    ...(b.viaGroups.length
      ? {
          via_groups: b.viaGroups.map((g) => {
            const placed = b.vias.filter((v) => v.group === g.id).length;
            const filled = g.kind === 'grid' || g.kind === 'fence' || g.kind === 'tie';
            const later = filled && b.routing !== 'done';
            const vias = g.along
              ? `${later ? 'laid by the route step' : placed} along both sides of ${b.netNames[g.along] ?? g.along}${later ? ', where they fit' : ''}`
              : later
              ? `${g.kind === 'tie' || g.kind === 'drop' ? '' : 'up to '}${g.wanted}, laid by the route step where they fit`
              : g.kind === 'drop'
                ? `${placed} beside ${g.pad}, each on its own stub from the pad`
              : g.kind === 'tie'
                ? `${placed} of the ${g.wanted} its current wants${placed < g.wanted ? ' (no room for the rest round the spot, or it misses the net\'s copper on a second layer)' : ''}`
                : filled
                  ? `${placed} of ${g.wanted} spots (the others are blocked or miss the net's planes)`
                  : placed;
            // (a drop's vias where they stand, to check against the board image)
            const at = g.kind === 'drop' ? { at_mm: b.vias.filter((v) => v.group === g.id).map((v) => [v.x, v.y]) } : {};
            return { id: g.id, net: b.netNames[g.netId] ?? g.netId, kind: g.kind, vias, ...at, ...(g.note ? { note: g.note } : {}) };
          }),
        }
      : {}),
    ...(b.laid?.length
      ? {
          laid_tracks: b.laid.map((t) => ({
            id: t.id,
            net: b.netNames[t.netId] ?? t.netId,
            from: t.from,
            to: t.to,
            ...(t.layer ? { layer: t.layer } : {}),
            ...(t.width ? { width_mm: t.width } : {}),
            ...(t.through.length ? { through_mm: t.through.map((p) => (p.layer ? [p.x, p.y, p.layer] : [p.x, p.y])) } : {}),
            state: t.laid === undefined ? 'laid by the route step' : t.laid ? (t.why ? `laid, but ${t.why}` : 'laid as asked') : `not laid: ${t.why}; the router routed this connection its own way`,
          })),
        }
      : {}),
    ...(b.locked?.length
      ? {
          locked_copper: b.locked.map((l) => ({
            net: b.netNames[l.netId] ?? l.netId,
            tracks: l.tracks,
            vias: l.vias,
            state:
              l.heldTracks === undefined
                ? 'laid by the route step, as locked'
                : l.heldTracks === l.tracks && l.heldVias === l.vias
                  ? 'laid as locked'
                  : `${l.heldTracks} of ${l.tracks} tracks and ${l.heldVias} of ${l.vias} vias still fit the board as it is (a part moved off the rest, or something new comes too close); the router routed round them. Kept as locked: they come back if the part does`,
          })),
        }
      : {}),
    mounting_holes: b.parts.filter((p) => p.componentId.startsWith('hole:')).map((p) => ({ id: p.refdes, x: p.x, y: p.y, diameter: p.pads[0]?.drill, plated: !p.pads[0]?.npth })),
    corner_radius_mm: b.cornerRadius,
    cutouts: b.cutouts.map((c) => ({ id: c.id, shape: c.shape, x: c.x, y: c.y, ...(c.shape === 'circle' ? { diameter: c.w } : { w: c.w, h: c.h }), ...(c.r ? { corner_radius: c.r } : {}), ...(c.angle ? { angle: c.angle } : {}) })),
    ...(b.keepouts?.length
      ? {
          keepouts: b.keepouts!.map((k) => ({
            id: k.id,
            ...(k.name ? { name: k.name } : {}),
            forbids: k.forbid,
            layers: k.layers,
            bounds_mm: k.bounds.map((v) => Math.round(v * 100) / 100),
            ...(k.poly.length > 8 ? { polygon_mm: k.poly } : {}),
            ...(k.part ? { follows: k.part } : {}),
          })),
        }
      : {}),
    silkscreen_graphics: b.graphics.map((g) => ({
      id: g.id,
      ...(g.name ? { name: g.name } : {}),
      side: g.side,
      ...(g.text ? { text: g.text } : { mode: g.mode, figures: g.polys.length }),
      bounds_mm: g.bounds,
      centre_mm: [Math.round(((g.bounds[0] + g.bounds[2]) / 2) * 100) / 100, Math.round(((g.bounds[1] + g.bounds[3]) / 2) * 100) / 100],
      inside_board: g.inside ?? true,
      ...(g.over?.length ? { over_parts: g.over } : {}),
    })),
    ...(b.panel
      ? {
          panel: {
            copies: `${b.panel.settings.cols} × ${b.panel.settings.rows}`,
            size_mm: [b.panel.w, b.panel.h],
            gap_mm: b.panel.settings.gap,
            rails_mm: b.panel.settings.rails,
            tabs_per_board: b.panel.settings.tabs,
            tab: { width_mm: b.panel.settings.tab.width, hole_mm: b.panel.settings.tab.hole, pitch_mm: b.panel.settings.tab.pitch },
            tabs: b.panel.tabs.length,
            mouse_bites: b.panel.bites.length,
            fiducials: b.panel.fiducials.length,
            tooling_holes: b.panel.tooling.length,
          },
        }
      : {}),
    missing_footprints: b.missing,
    ...(b.drawn ? { copper_note: 'Drawn copper: you lay every track and via (draw_track, draw_rect, draw_polygon, draw_pair, draw_via, edit_copper, tune_length, erase_copper; route nets / from, to as a helper). Planes and pours still fill round your copper. Parts move only when moved on purpose; a part moved takes the copper by it along (its pads\' tracks as far as they stay by it, and the vias they end on), the piece beyond stretches: look at the spot after a move.' } : {}),
    note: 'Workflow: decide the main parts\' places and rotations (try_placements compares arrangements, propose_placement parts applies one; the placer puts the small parts round them), then fine-tune (place = a choice for a part, which stays where you put it when other parts move (relative to a parent only if you attached it to one), rot turns it; lock: true pins it exactly; set_board for the size; placement_measures say how the arrangement routes: shorter, fewer crossing ratsnest lines are better), then route as the last step, to 100 %. Later changes keep the placement and move only what they must; routing then shows as out of date until route runs again. Keep parts together with constrain near, put a part on the bottom side with constrain layer (value "bottom"; SMD parts on opposite sides may overlap), choose planes with set_plane (inner layers are dedicated planes, outer layers get a pour).',
  };
}
