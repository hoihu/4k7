/**
 * Manufacturing outputs from a board view: Gerber RS-274X with X2 attributes (copper, mask,
 * paste, silkscreen, outline), Excellon drill, BOM and pick-and-place. Board coordinates are
 * y down from the top-left corner; fab files use y up from the bottom-left corner.
 */
import { fabNotes } from './fabnotes.ts';
import { ipc356 } from './ipc356.ts';
import { boardPolygon, bodyOutline, buttCorners, trackPieces, type Track, cutoutPolygon, figureDepths, MASK_MARGIN, planeGoesRound, pointBounds, refdesHeight, textStrokes, textWidth, type BoardGraphic, type BoardPad, type BoardView, type CopperLayer, type HousePlacement, type PanelView, type Zone, type ZoneCut, type ZoneShape, zoneAddPiece } from '@4k7/schema';

export interface FabFile {
  name: string;
  content: string;
}

/** Who wrote a set of files, from what and when: in each file, so a set can be told from another (X2 attributes, the drill file's and netlist's header). */
export interface FabStamp {
  /** The app's version ("0.6.1"; a build not released says so: "0.6.1-dev"). */
  version: string;
  /** The board's fingerprint (boardFingerprint): the same for the same copper, so two sets can be told the same or not. */
  board?: string;
  /** When the files were written (ISO 8601 with the offset); left out, the files are the same on every export. */
  date?: string;
}

/** For files made without a stamp (tests, a check of the board as it is): the version is not said. */
const UNSTAMPED: FabStamp = { version: 'unknown' };
/** Text kept to what a Gerber attribute or comment may hold (no * % , or line breaks). */
const plain = (s: string) => s.replace(/[*%,\r\n]+/g, ' ').trim();

/**
 * A board's fingerprint: 8 hex digits of a hash (FNV-1a) of what its copper is made of (the outline,
 * the layers, each part's pads with their nets, the tracks, vias and planes). The same board gives
 * the same fingerprint on every export, whatever else changed in the design.
 */
export function boardFingerprint(b: BoardView): string {
  const text = JSON.stringify([b.outline, b.layers, b.parts.map((p) => [p.refdes, p.pads.map((q) => [q.number, q.x, q.y, q.w, q.h, q.shape, q.drill, q.slot, q.npth, q.netId ? b.netNames[q.netId] : null])]), b.tracks.map((t) => [t.layer, t.width, t.pts, b.netNames[t.netId], ...(t.caps ? [t.caps] : [])]), b.vias.map((v) => [v.x, v.y, v.pad, v.drill, b.netNames[v.netId]]), b.zones.map((z) => [z.layer, b.netNames[z.netId], z.shape ?? z.rects])]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** The comment lines a file starts with: the program and its version, the design and its board's fingerprint, the date. */
export function stampLines(project: string, stamp: FabStamp = UNSTAMPED): string[] {
  return [
    `4k7 ${plain(stamp.version)}`,
    `${plain(project) || 'board'}${stamp.board ? `, board ${plain(stamp.board)}` : ''}`,
    ...(stamp.date ? [plain(stamp.date)] : []),
  ];
}

const SILK_WIDTH = 0.15;
const SILK_TO_PAD = 0.15;
const f6 = (v: number) => Math.round(v * 1e6).toString();

/* planes sharing a layer */

/** x0, y0, x1, y1 (mm, board coordinates). */
type Box = [number, number, number, number];
const EPS = 1e-6;
const overlap = (a: Box, b: Box) => a[0] < b[2] - EPS && b[0] < a[2] - EPS && a[1] < b[3] - EPS && b[1] < a[3] - EPS;
const within = (a: Box, b: Box) => a[0] >= b[0] - EPS && a[1] >= b[1] - EPS && a[2] <= b[2] + EPS && a[3] <= b[3] + EPS;
const grown = (b: Box, d: number): Box => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
const joined = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** A layer's planes and pours in drawing order: a plane before those it goes round, which lie on top of it. */
function layerZones(b: BoardView, layer: CopperLayer): Zone[] {
  const plane = (z: Zone) => b.planes.find((p) => p.netId === z.netId && p.layer === z.layer);
  const before = (u: Zone, v: Zone) => {
    const [p, q] = [plane(u), plane(v)];
    return !!p && !!q && planeGoesRound(b.planes, p, q);
  };
  return b.zones.filter((z) => z.layer === layer).sort((u, v) => (before(u, v) ? -1 : before(v, u) ? 1 : 0));
}

function cutBox(c: ZoneCut): Box {
  if (c.k === 'circle') return grown([c.x, c.y, c.x, c.y], c.d / 2);
  if (c.k === 'rect') return [c.x, c.y, c.x + c.w, c.y + c.h];
  return grown(pointBounds([c.pts]), c.k === 'stroke' ? c.w / 2 : 0);
}

/** How far what a plane draws reaches: its fill, its cuts, its spokes. */
function zoneReach(z: Zone): Box {
  const sh = z.shape;
  if (!sh) {
    let b: Box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 3 < z.rects.length; i += 4) b = joined(b, [z.rects[i]!, z.rects[i + 1]!, z.rects[i]! + z.rects[i + 2]!, z.rects[i + 1]! + z.rects[i + 3]!]);
    return b;
  }
  let b: Box = sh.clip ? pointBounds([sh.clip]) : sh.outline;
  for (const c of sh.cuts) b = joined(b, cutBox(c));
  for (const a of sh.adds) b = joined(b, cutBox({ k: 'stroke', pts: a.pts, w: a.w }));
  return b;
}

/** A circle's edge, written as a polygon round it, lies at most this far outside it (mm). */
const ROUND_TOL = 0.001;
/** Corners of a polygon round a whole circle of radius r. */
const corners = (r: number) => Math.max(12, Math.ceil(Math.PI / Math.acos(r / (r + ROUND_TOL))));

/** The segment a, b stroked with a round pen of radius r (a disc when a = b), as a polygon round it: each edge touches the stroke's edge or lies just outside it. */
function strokePolygon(ax: number, ay: number, bx: number, by: number, r: number): number[] {
  const m = Math.ceil(corners(r) / 2); // corners per half turn
  const far = r / Math.cos(Math.PI / (2 * m));
  const t = Math.atan2(by - ay, bx - ax);
  const pts: number[] = [];
  for (const [x, y, from] of [[bx, by, t - Math.PI / 2], [ax, ay, t + Math.PI / 2]] as const) {
    for (let k = 0; k <= m; k++) pts.push(x + far * Math.cos(from + (Math.PI * k) / m), y + far * Math.sin(from + (Math.PI * k) / m));
  }
  return pts;
}

/** The part of a polygon (flat x, y) inside a box, Sutherland–Hodgman; [] when nothing is left. */
function clipToBox(pts: number[], [x0, y0, x1, y1]: Box): number[] {
  let out = pts;
  for (const [c, v, s] of [[0, x0, 1], [0, x1, -1], [1, y0, 1], [1, y1, -1]] as const) {
    const src = out;
    out = [];
    const n = src.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + n - 1) % n;
      const p = [src[2 * j]!, src[2 * j + 1]!];
      const q = [src[2 * i]!, src[2 * i + 1]!];
      const [pin, qin] = [s * (p[c]! - v) >= 0, s * (q[c]! - v) >= 0];
      if (pin !== qin) {
        const f = (v - p[c]!) / (q[c]! - p[c]!);
        out.push(c === 0 ? v : p[0]! + f * (q[0]! - p[0]!), c === 1 ? v : p[1]! + f * (q[1]! - p[1]!));
      }
      if (qin) out.push(q[0]!, q[1]!);
    }
    if (out.length < 6) return [];
  }
  // (no corner twice in a row, and something left)
  const kept: number[] = [];
  for (let i = 0; i < out.length; i += 2) {
    const [px, py] = kept.length ? [kept[kept.length - 2]!, kept[kept.length - 1]!] : [out[out.length - 2]!, out[out.length - 1]!];
    if (Math.abs(out[i]! - px) > EPS || Math.abs(out[i + 1]! - py) > EPS) kept.push(out[i]!, out[i + 1]!);
  }
  let area = 0;
  for (let i = 0; i < kept.length; i += 2) area += kept[i]! * kept[(i + 3) % kept.length]! - kept[(i + 2) % kept.length]! * kept[i + 1]!;
  return kept.length >= 6 && Math.abs(area) > 1e-9 ? kept : [];
}

/** A plane's cut kept to a box: itself when inside it, nothing when outside, else the part inside (a rectangle, polygons). */
function cutWithin(c: ZoneCut, box: Box): ZoneCut[] {
  const b = cutBox(c);
  if (within(b, box)) return [c];
  if (!overlap(b, box)) return [];
  const poly = (pts: number[]): ZoneCut[] => {
    const inside = clipToBox(pts, box);
    return inside.length ? [{ k: 'poly', pts: inside }] : [];
  };
  if (c.k === 'rect') return [{ k: 'rect', x: Math.max(b[0], box[0]), y: Math.max(b[1], box[1]), w: Math.min(b[2], box[2]) - Math.max(b[0], box[0]), h: Math.min(b[3], box[3]) - Math.max(b[1], box[1]) }];
  if (c.k === 'circle') return poly(strokePolygon(c.x, c.y, c.x, c.y, c.d / 2));
  if (c.k === 'poly') return poly(c.pts);
  if (c.pts.length <= 4) return poly(strokePolygon(c.pts[0]!, c.pts[1]!, c.pts[2] ?? c.pts[0]!, c.pts[3] ?? c.pts[1]!, c.w / 2));
  // a polyline, segment by segment (the pen's round ends make its corners)
  return Array.from({ length: c.pts.length / 2 - 1 }, (_, i) => cutWithin({ k: 'stroke', pts: c.pts.slice(2 * i, 2 * i + 4), w: c.w }, box)).flat();
}

class Gerber {
  private apertures = new Map<string, number>();
  private body: string[] = [];
  private next = 10;
  private current = -1;
  constructor(
    private h: number,
    private attrs: string[],
    private head: { project: string; stamp: FabStamp },
  ) {}

  private aperture(def: string): number {
    let d = this.apertures.get(def);
    if (d === undefined) {
      d = this.next++;
      this.apertures.set(def, d);
    }
    if (d !== this.current) {
      this.body.push(`D${d}*`);
      this.current = d;
    }
    return d;
  }
  private xy(x: number, y: number) {
    return `X${f6(x)}Y${f6(this.h - y)}`;
  }
  /** A pad: rectangle or circle flash (w/h already rotated). */
  pad(p: { x: number; y: number; w: number; h: number; shape: 'rect' | 'round' }, grow = 0) {
    const w = p.w + 2 * grow;
    const h = p.h + 2 * grow;
    // round and longer one way: an oval (obround), as a slotted hole's pad is
    this.aperture(p.shape === 'rect' ? `R,${w.toFixed(6)}X${h.toFixed(6)}` : Math.abs(w - h) < 1e-6 ? `C,${w.toFixed(6)}` : `O,${w.toFixed(6)}X${h.toFixed(6)}`);
    this.body.push(`${this.xy(p.x, p.y)}D03*`);
  }
  /**
   * An exact plane: the outline filled, cutouts cleared (clear polarity), spokes drawn back.
   * `over`: drawn over another plane of the layer, one that goes round it. Clear polarity erases
   * whatever the file drew before, that plane's copper too (the spokes and joints round its own
   * vias and pads, all of it under a shaped board's fill), so this plane's fill and cuts are kept
   * to its own outline: a cut reaching out of it is written as the part inside, one outside left out.
   */
  plane(sh: ZoneShape, over = false) {
    const [x0, y0, x1, y1] = sh.outline;
    // the filled area: the clip polygon (a shaped board), else the rectangle
    this.region(sh.clip ? (over ? clipToBox(sh.clip, sh.outline) : sh.clip) : [x0, y0, x1, y0, x1, y1, x0, y1]);
    this.body.push('%LPC*%');
    for (const c of over ? sh.cuts.flatMap((c) => cutWithin(c, sh.outline)) : sh.cuts) {
      if (c.k === 'circle') this.circle(c.x, c.y, c.d);
      else if (c.k === 'rect') this.pad({ x: c.x + c.w / 2, y: c.y + c.h / 2, w: c.w, h: c.h, shape: 'rect' });
      else if (c.k === 'poly') this.region(c.pts); // (already in clear polarity)
      else if (c.pts.length === 2) this.circle(c.pts[0]!, c.pts[1]!, c.w);
      else this.line(c.pts, c.w);
    }
    this.body.push('%LPD*%');
    // the spokes: square-ended ones as the region they are (layout.md §5.1), older ones as round strokes
    for (const a of sh.adds) {
      const piece = zoneAddPiece(a);
      if ('poly' in piece) this.region(piece.poly);
      else this.line(piece.stroke, piece.w);
    }
  }
  /** One closed polygon as a region, in dark or clear polarity. */
  region(pts: number[], clear = false) {
    if (pts.length < 6) return;
    if (clear) this.body.push('%LPC*%');
    this.body.push('G36*', `${this.xy(pts[0]!, pts[1]!)}D02*`);
    for (let i = 2; i + 1 < pts.length; i += 2) this.body.push(`${this.xy(pts[i]!, pts[i + 1]!)}D01*`);
    this.body.push(`${this.xy(pts[0]!, pts[1]!)}D01*`, 'G37*');
    if (clear) this.body.push('%LPD*%');
  }
  polarity(clear: boolean) {
    this.body.push(clear ? '%LPC*%' : '%LPD*%');
  }
  /** A silkscreen graphic: filled figures (outermost first, holes cleared) or closed outlines. */
  graphic(g: BoardGraphic) {
    if (g.mode === 'outline') {
      for (const p of g.polys) this.line([...p, p[0]!, p[1]!], g.line);
      return;
    }
    const depth = figureDepths(g.polys);
    g.polys.map((p, i) => ({ p, d: depth[i]! })).sort((a, b) => a.d - b.d).forEach(({ p, d }) => this.region(p, d % 2 === 1));
  }
  /** Filled rectangles as regions (copper pours). */
  regions(rects: number[]) {
    for (let i = 0; i + 3 < rects.length; i += 4) {
      const [x, y, w, h] = [rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!];
      this.body.push('G36*', `${this.xy(x, y)}D02*`, `${this.xy(x + w, y)}D01*`, `${this.xy(x + w, y + h)}D01*`, `${this.xy(x, y + h)}D01*`, `${this.xy(x, y)}D01*`, 'G37*');
    }
  }
  circle(x: number, y: number, d: number) {
    this.aperture(`C,${d.toFixed(6)}`);
    this.body.push(`${this.xy(x, y)}D03*`);
  }
  /** A track: stroked with a round aperture, its square ends (Track.caps) and tapers (Track.taper) as regions; a filled polygon (Track.fill) as a region. */
  track(t: Track) {
    // a filled polygon (draw_polygon): a region of its outline
    if (t.fill) return this.region(t.pts.slice(0, -2));
    const { round, butt, poly } = trackPieces(t);
    this.line(round, t.width);
    for (const s of butt) this.region(buttCorners(s, t.width));
    for (const c of poly) this.region(c);
  }
  /** A polyline stroked with a round aperture. */
  line(pts: number[], width: number) {
    if (pts.length < 4) return;
    this.aperture(`C,${width.toFixed(6)}`);
    this.body.push(`${this.xy(pts[0]!, pts[1]!)}D02*`);
    for (let i = 2; i + 1 < pts.length; i += 2) this.body.push(`${this.xy(pts[i]!, pts[i + 1]!)}D01*`);
  }
  toString(): string {
    const ads = [...this.apertures.entries()].map(([def, d]) => {
      const [shape, params] = def.split(',');
      return `%ADD${d}${shape},${params}*%`;
    });
    const { project, stamp } = this.head;
    return [
      `%TF.GenerationSoftware,4k7,4k7,${plain(stamp.version)}*%`,
      ...(stamp.date ? [`%TF.CreationDate,${plain(stamp.date)}*%`] : []),
      ...this.attrs.map((a) => `%TF.${a}*%`),
      ...stampLines(project, stamp).slice(1, 2).map((l) => `G04 ${l}*`),
      '%FSLAX46Y46*%',
      '%MOMM*%',
      '%LPD*%',
      'G01*',
      ...ads,
      ...this.body,
      'M02*',
      '',
    ].join('\n');
  }
}

const onLayer = (p: BoardPad, layer: CopperLayer) => !p.npth && (!!p.drill || p.layers.includes(layer));

/** The Gerber set and drill files; with `panel`, `b` is the whole panel (panelBoard) and the panel's contours and fiducials are drawn. */
export function gerbers(b: BoardView, project: string, panel?: PanelView, stamp?: FabStamp): FabFile[] {
  const { w, h } = b.outline;
  const head = { project, stamp: stamp ?? UNSTAMPED };
  const base = project.replace(/[^\w.-]+/g, '_') || 'board';
  const files: FabFile[] = [];
  const pads = b.parts.flatMap((p) => p.pads);
  const n = b.layers.length;

  /* copper */
  b.layers.forEach((layer, i) => {
    const pos = i === 0 ? 'Top' : i === n - 1 ? 'Bot' : 'Inr';
    const g = new Gerber(h, [`FileFunction,Copper,L${i + 1},${pos}`, 'FilePolarity,Positive'], head);
    // planes and pours: the one that goes round another first, each drawn over another kept to itself
    const drawn: Box[] = [];
    for (const z of layerZones(b, layer)) {
      const reach = zoneReach(z);
      if (z.shape) g.plane(z.shape, drawn.some((o) => overlap(o, reach)));
      else g.regions(z.rects);
      drawn.push(reach);
    }
    for (const p of pads) if (onLayer(p, layer)) g.pad(p);
    for (const v of b.vias) g.circle(v.x, v.y, v.pad);
    for (const t of b.tracks) if (t.layer === layer) g.track(t);
    if (i === 0 || i === n - 1) for (const f of panel?.fiducials ?? []) g.circle(f.x, f.y, f.d);
    files.push({ name: `${base}-${layer.replace('.', '_')}.gbr`, content: g.toString() });
  });

  /* solder mask (openings; vias are tented) and paste (SMD pads only) */
  for (const [side, layer] of [['Top', 'F.Cu'], ['Bot', 'B.Cu']] as const) {
    const mask = new Gerber(h, [`FileFunction,Soldermask,${side}`, 'FilePolarity,Negative'], head);
    for (const p of pads) {
      if (p.npth) mask.circle(p.x, p.y, p.drill! + 2 * MASK_MARGIN); // bare hole: no mask over it
      else if (onLayer(p, layer)) mask.pad(p, MASK_MARGIN);
    }
    for (const f of panel?.fiducials ?? []) mask.circle(f.x, f.y, f.mask);
    files.push({ name: `${base}-${side === 'Top' ? 'F' : 'B'}_Mask.gbr`, content: mask.toString() });
    const paste = new Gerber(h, [`FileFunction,Paste,${side}`, 'FilePolarity,Positive'], head);
    for (const p of pads) if (!p.drill && p.layers.includes(layer)) paste.pad(p);
    files.push({ name: `${base}-${side === 'Top' ? 'F' : 'B'}_Paste.gbr`, content: paste.toString() });
  }

  /* silkscreen per side: graphics (logos), body outlines and refdes of the parts mounted there, kept off pads */
  for (const [side, layer] of [['top', 'F.Cu'], ['bottom', 'B.Cu']] as const) {
    const graphics = (b.graphics ?? []).filter((g) => g.side === side);
    const parts = b.parts.filter((p) => p.side === side && !p.componentId.startsWith('hole:')); // mounting holes carry no silkscreen
    // the bottom file only when something is printed there
    if (side === 'bottom' && !graphics.length && !parts.length) continue;
    const silk = new Gerber(h, [`FileFunction,Legend,${side === 'top' ? 'Top' : 'Bot'}`, 'FilePolarity,Positive'], head);
    // the pads exposed on this side
    const here = pads.filter((p) => p.npth || onLayer(p, layer));
    // graphics first; then the pads (with their clearance) are cleared out of them
    for (const g of graphics) silk.graphic(g);
    if (graphics.length) {
      silk.polarity(true);
      for (const p of here) silk.pad(p.npth ? { ...p, w: p.drill!, h: p.drill!, shape: 'round' } : p, SILK_TO_PAD);
      for (const v of b.vias) silk.circle(v.x, v.y, v.pad + 2 * SILK_TO_PAD);
      silk.polarity(false);
    }
    const clear = silkClear(b, side);
    const clipped = (pts: number[]) => {
      for (let i = 0; i + 3 < pts.length; i += 2) {
        const [ax, ay, bx, by] = [pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!];
        const len = Math.hypot(bx - ax, by - ay);
        const steps = Math.max(1, Math.ceil(len / 0.05));
        let run: number[] = [];
        for (let s = 0; s <= steps; s++) {
          const x = ax + ((bx - ax) * s) / steps;
          const y = ay + ((by - ay) * s) / steps;
          if (clear(x, y)) run.push(x, y);
          else {
            if (run.length >= 4) silk.line([run[0]!, run[1]!, run.at(-2)!, run.at(-1)!], SILK_WIDTH);
            run = [];
          }
        }
        if (run.length >= 4) silk.line([run[0]!, run[1]!, run.at(-2)!, run.at(-1)!], SILK_WIDTH);
      }
    };
    // the polarity marks first (the kernel placed them clear of copper, holes and the edge), and
    // the refdes texts keep off them (silkTexts)
    for (const part of parts) {
      for (const s of part.mark?.strokes ?? []) silk.line(s.pts, s.w);
      for (const d of part.mark?.dots ?? []) silk.circle(d.x, d.y, d.d);
    }
    const texts = silkTexts(b, side, parts);
    parts.forEach((part, i) => {
      const r = part.body;
      if (r.round) {
        const n = 48;
        clipped(Array.from({ length: n + 1 }, (_, i) => [r.x + r.w / 2 + (r.w / 2) * Math.cos((2 * Math.PI * i) / n), r.y + r.h / 2 + (r.w / 2) * Math.sin((2 * Math.PI * i) / n)]).flat());
      } else {
        // the body, with pin 1's corner chamfered
        const o = bodyOutline(r);
        clipped([...o, o[0]!, o[1]!]);
      }
      const at = texts[i];
      if (at) {
        // bottom text is mirrored in the file (top view), so it reads right on the board's underside
        for (const stroke of textStrokes(at.text, at.x, at.y, at.h)) silk.line(side === 'bottom' ? stroke.map((v, i) => (i % 2 === 0 ? 2 * at.x - v : v)) : stroke, SILK_WIDTH);
      }
    });
    files.push({ name: `${base}-${side === 'top' ? 'F' : 'B'}_Silkscreen.gbr`, content: silk.toString() });
  }

  /* outline */
  // the board outline (rounded corners too; a panel: its milled contours) and every milled cutout, as closed contours
  const edge = new Gerber(h, ['FileFunction,Profile,NP', 'FilePolarity,Positive'], head);
  const closed = (pts: number[]) => [...pts, pts[0]!, pts[1]!];
  for (const contour of panel ? panel.edges : [boardPolygon(b)]) edge.line(closed(contour), 0.1);
  for (const c of b.cutouts ?? []) edge.line(closed(cutoutPolygon(c)), 0.1);
  files.push({ name: `${base}-Edge_Cuts.gbr`, content: edge.toString() });

  files.push({ name: `${base}-PTH.drl`, content: drill(b, true, head) });
  if (b.parts.some((p) => p.pads.some((q) => q.npth))) files.push({ name: `${base}-NPTH.drl`, content: drill(b, false, head) });
  return files;
}

/** Whether ink may go at a point of a side's silkscreen: on the board, off the pads exposed on that side and off the vias (with their clearance). */
function silkClear(b: BoardView, side: 'top' | 'bottom'): (x: number, y: number) => boolean {
  const { w, h } = b.outline;
  const layer = side === 'top' ? 'F.Cu' : 'B.Cu';
  const here = b.parts.flatMap((p) => p.pads).filter((p) => p.npth || onLayer(p, layer));
  const keepOff = [
    ...here.map((p) => ({ x0: p.x - p.w / 2 - SILK_TO_PAD - SILK_WIDTH / 2, y0: p.y - p.h / 2 - SILK_TO_PAD - SILK_WIDTH / 2, x1: p.x + p.w / 2 + SILK_TO_PAD + SILK_WIDTH / 2, y1: p.y + p.h / 2 + SILK_TO_PAD + SILK_WIDTH / 2 })),
    // and off vias (ink on a via's ring prints badly)
    ...b.vias.map((v) => ({ x0: v.x - v.pad / 2 - SILK_WIDTH, y0: v.y - v.pad / 2 - SILK_WIDTH, x1: v.x + v.pad / 2 + SILK_WIDTH, y1: v.y + v.pad / 2 + SILK_WIDTH })),
  ];
  return (x, y) => x > SILK_WIDTH && y > SILK_WIDTH && x < w - SILK_WIDTH && y < h - SILK_WIDTH && !keepOff.some((r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1);
}

/** A part's text on the silkscreen: what is printed (its refdes, or a test point's TP_<net>), its centre and height (mm, board coordinates). */
export interface SilkText {
  text: string;
  x: number;
  y: number;
  h: number;
}

/**
 * Where the refdes of each part on a side is printed (null: there was no room for it), in the order of
 * `parts` (default: the side's parts, mounting holes left out): above the part, else below, else on
 * the body, clear of pads, vias, the edge, the polarity marks and the texts placed before it. The
 * Gerber silkscreen and the KiCad export (kicad/footprint.ts) print it there.
 */
export function silkTexts(b: BoardView, side: 'top' | 'bottom', parts = b.parts.filter((p) => p.side === side && !p.componentId.startsWith('hole:'))): (SilkText | null)[] {
  const clear = silkClear(b, side);
  const texts: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (const part of parts) {
    for (const s of part.mark?.strokes ?? []) {
      const xs = s.pts.filter((_, i) => i % 2 === 0);
      const ys = s.pts.filter((_, i) => i % 2 === 1);
      texts.push({ x0: Math.min(...xs) - s.w / 2, y0: Math.min(...ys) - s.w / 2, x1: Math.max(...xs) + s.w / 2, y1: Math.max(...ys) + s.w / 2 });
    }
    for (const d of part.mark?.dots ?? []) texts.push({ x0: d.x - d.d / 2, y0: d.y - d.d / 2, x1: d.x + d.d / 2, y1: d.y + d.d / 2 });
  }
  return parts.map((part) => {
    const text = part.silk ?? part.refdes;
    const th = refdesHeight(part.body);
    const tw = textWidth(text, th);
    const spots = [
      { x: part.x, y: part.courtyard.y - th / 2 - 0.2 },
      { x: part.x, y: part.courtyard.y + part.courtyard.h + th / 2 + 0.2 },
      { x: part.x, y: part.y },
    ];
    const box = (sx: number, sy: number) => ({ x0: sx - tw / 2 - 0.15, y0: sy - th / 2 - 0.15, x1: sx + tw / 2 + 0.15, y1: sy + th / 2 + 0.15 });
    const fits = (sx: number, sy: number) => {
      const bx = box(sx, sy);
      if (texts.some((t) => bx.x0 < t.x1 && t.x0 < bx.x1 && bx.y0 < t.y1 && t.y0 < bx.y1)) return false;
      return [0, 0.25, 0.5, 0.75, 1].every((fx) => [0, 0.5, 1].every((fy) => clear(sx - tw / 2 + fx * tw, sy - th / 2 + fy * th)));
    };
    const at = spots.find((s) => fits(s.x, s.y));
    if (!at) return null;
    texts.push(box(at.x, at.y));
    return { text, x: at.x, y: at.y, h: th };
  });
}

/**
 * Excellon, metric, decimal coordinates: plated holes (vias, through-hole pads, plated
 * mounting holes), or with `plated = false` the non-plated ones (mounting holes). A slotted
 * hole is routed with its width's tool from one end's centre to the other (G00 … M15 G01 … M16).
 */
export function drill(b: BoardView, plated = true, head: { project: string; stamp?: FabStamp } = { project: 'board' }): string {
  const holes: { d: number; x: number; y: number; to?: [number, number] }[] = [
    ...(plated ? b.vias.map((v) => ({ d: v.drill, x: v.x, y: v.y })) : []),
    ...b.parts.flatMap((p) => p.pads.filter((q) => q.drill && !!q.npth !== plated).map((q) => ({ d: q.drill!, ...slotEnds(q) }))),
  ];
  const sizes = [...new Set(holes.map((x) => x.d.toFixed(3)))].sort();
  const lines = ['M48', ...stampLines(head.project, head.stamp).map((l) => `; ${l}`), `; ${plated ? 'PLATED' : 'NON-PLATED'} holes`, '; FORMAT={-:-/ absolute / metric / decimal}', 'FMAT,2', 'METRIC,TZ'];
  sizes.forEach((s, i) => lines.push(`T${i + 1}C${s}`));
  lines.push('%', 'G90', 'G05');
  const at = (x: number, y: number) => `X${x.toFixed(3)}Y${(b.outline.h - y).toFixed(3)}`;
  sizes.forEach((s, i) => {
    lines.push(`T${i + 1}`);
    for (const hole of holes) {
      if (hole.d.toFixed(3) !== s) continue;
      if (hole.to) lines.push(`G00${at(hole.x, hole.y)}`, 'M15', `G01${at(...hole.to)}`, 'M16', 'G05');
      else lines.push(at(hole.x, hole.y));
    }
  });
  lines.push('M30', '');
  return lines.join('\n');
}

/** A hole's start, and for a slot the centre of its other end (along its longer side). */
function slotEnds(p: BoardPad): { x: number; y: number; to?: [number, number] } {
  if (!p.slot) return { x: p.x, y: p.y };
  const half = (Math.max(p.slot.w, p.slot.h) - Math.min(p.slot.w, p.slot.h)) / 2;
  const [dx, dy] = p.slot.w > p.slot.h ? [half, 0] : [0, half];
  return { x: p.x - dx, y: p.y - dy, to: [p.x + dx, p.y + dy] };
}

const csv = (rows: (string | number)[][]) => rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(',')).join('\n') + '\n';

export interface BomLine {
  /** The library part ("generic:R"), part of what groups the line. */
  part: string;
  value: string;
  pkg: string;
  mpn: string;
  mfr: string;
  lcsc: string;
  /** The part Eurocircuits assembles (a generic number or an MPN), when the components name one. */
  eurocircuits: string;
  /** What kind of part it is ("resistor"), and whether it is soldered through holes. */
  category: string;
  tht: boolean;
  /** Designators, in natural order. */
  refs: string[];
}

/** Bill of materials grouped by part, value and package, in the order of each line's first designator. Do-not-populate parts and bare pads (test points) are left out. */
export function bomLines(b: BoardView): BomLine[] {
  const groups = new Map<string, BomLine>();
  for (const p of b.parts) {
    if (p.componentId.startsWith('hole:') || p.dnp || p.padOnly) continue; // board features, parts not fitted and bare pads (test points): not parts to buy
    const key = `${p.part}|${p.value}|${p.pkg}|${p.mpn ?? ''}|${p.lcsc ?? ''}|${p.eurocircuits ?? ''}`;
    const plated = p.pads.filter((d) => !d.npth);
    const g = groups.get(key) ?? {
      part: p.part,
      value: p.value,
      pkg: p.pkg,
      mpn: p.mpn ?? '',
      mfr: p.manufacturer ?? '',
      lcsc: p.lcsc ?? '',
      eurocircuits: p.eurocircuits ?? '',
      category: p.category ?? '',
      tht: plated.length > 0 && plated.every((d) => d.drill !== undefined),
      refs: [],
    };
    g.refs.push(p.refdes);
    groups.set(key, g);
  }
  const natural = (a: string, c: string) => a.localeCompare(c, 'en', { numeric: true });
  for (const g of groups.values()) g.refs.sort(natural);
  return [...groups.values()].sort((a, c) => natural(a.refs[0]!, c.refs[0]!));
}

/** A part's kind in a BOM's description. */
const KINDS: Record<string, string> = { resistor: 'Resistor', capacitor: 'Capacitor', inductor: 'Inductor', diode: 'Diode', led: 'LED', ic: 'IC', connector: 'Connector', transistor: 'Transistor', crystal: 'Crystal' };

/** The BOM in the form an assembly house's upload reads ("jlcpcb", the default; "eurocircuits"; "pcbway"). */
export function bom(b: BoardView, house = 'jlcpcb'): string {
  return csv(bomTable(bomLines(b), house));
}

/** The BOM's header and one row per line, in the house's columns. */
function bomTable(lines: BomLine[], house: string): (string | number)[][] {
  const what = (g: BomLine) => [KINDS[g.category] ?? '', g.value].filter(Boolean).join(' ');
  if (house === 'eurocircuits') {
    // Eurocircuits reads the MPN column (its generic numbers go there too), the designators and quantity, a description, value and package
    return [['Reference Designators', 'Quantity', 'MPN', 'Manufacturer', 'Description', 'Value', 'Package'], ...lines.map((g) => [g.refs.join(','), g.refs.length, g.eurocircuits || g.mpn, g.eurocircuits && g.eurocircuits !== g.mpn ? '' : g.mfr, what(g), g.value, g.pkg])];
  }
  if (house === 'pcbway') {
    // PCBWay's BOM template; resistors and capacitors may go by value and package without a part number
    return [['Item #', 'Designator', 'Qty', 'Manufacturer', 'Mfg Part #', 'Description / Value', 'Package/Footprint', 'Type'], ...lines.map((g, i) => [i + 1, g.refs.join(','), g.refs.length, g.mfr, g.mpn, what(g), g.pkg, g.tht ? 'Thru-hole' : 'SMD'])];
  }
  // "LCSC Part #" is the column JLCPCB's assembly upload reads
  return [['Comment', 'Designator', 'Footprint', 'Quantity', 'MPN', 'Manufacturer', 'LCSC Part #'], ...lines.map((g) => [g.value, g.refs.join(','), g.pkg, g.refs.length, g.mpn, g.mfr, g.lcsc])];
}

/**
 * The parts of every board of a design of several boards in one list, for the user (to buy for the
 * whole product, or read): the house's BOM columns and a Boards column with each board's quantity
 * ("Main×2, LED board×1"). Lines are grouped as each board's BOM groups them, a part on two boards
 * is one line with the total; not-fitted parts are left out the same way. Not for upload: a house
 * assembles one board at a time from that board's own BOM. Null with one board (nothing to combine).
 * Each cable or wire mate in `cables` (the kernel's cableTable) is a line of its own after the parts,
 * designated by its two ends (J2–J3), identical cables not merged. See docs/design/multi-board.md §4.
 */
export function combinedBom(boards: { name: string; b: BoardView }[], project: string, house = 'jlcpcb', cables: BomCable[] = []): FabFile | null {
  if (boards.length < 2) return null;
  const natural = (a: string, c: string) => a.localeCompare(c, 'en', { numeric: true });
  const groups = new Map<string, { line: BomLine; on: Map<string, number> }>();
  for (const { name, b } of boards) {
    for (const l of bomLines(b)) {
      // (the per-board BOM's grouping: part, value, package and numbers)
      const key = `${l.part}|${l.value}|${l.pkg}|${l.mpn}|${l.lcsc}|${l.eurocircuits}`;
      const g = groups.get(key) ?? { line: { ...l, refs: [] }, on: new Map<string, number>() };
      g.line.refs.push(...l.refs);
      g.on.set(name, (g.on.get(name) ?? 0) + l.refs.length);
      groups.set(key, g);
    }
  }
  const all = [...groups.values()];
  for (const g of all) g.line.refs.sort(natural);
  all.sort((a, c) => natural(a.line.refs[0]!, c.line.refs[0]!));
  const [head, ...rows] = bomTable(all.map((g) => g.line), house);
  const boardsCol = (g: (typeof all)[number]) => [...g.on].map(([n, q]) => `${n}×${q}`).join(', ');
  const base = project.replace(/[^\w.-]+/g, '_') || 'board';
  const parts = rows.map((r, i) => [...r, boardsCol(all[i]!)]);
  const cableRows = cables.map((c, i) => [...cableLine(c, house, rows.length + i + 1), `${c.a.refdes} (${c.a.board}) ↔ ${c.b.refdes} (${c.b.board})`]);
  return { name: `${base}-combined-bom.csv`, content: csv([[...head!, 'Boards'], ...parts, ...cableRows]) };
}

/** What the combined BOM reads of a cable or wire mate: the fields of the kernel's CableEntry it needs (cableTable in kernel/src/mates.ts). */
export interface BomCable {
  kind: 'cable' | 'wire';
  cable?: 'straight' | 'reversed';
  length_mm?: number;
  a: { refdes: string; board: string };
  b: { refdes: string; board: string };
  rows: readonly unknown[];
}

/** A cable's line in the house's BOM columns (without Boards): "Cable, reversed, 2 wires, 150 mm", quantity 1, no part numbers. `item` is PCBWay's Item #. */
function cableLine(c: BomCable, house: string, item: number): (string | number)[] {
  const n = c.rows.length;
  const what = [c.kind === 'wire' ? 'Wire' : 'Cable', ...(c.cable === 'reversed' ? ['reversed'] : []), `${n} wire${n === 1 ? '' : 's'}`, c.length_mm ? `${c.length_mm} mm` : 'length not set'].join(', ');
  const ref = `${c.a.refdes}–${c.b.refdes}`;
  if (house === 'eurocircuits') return [ref, 1, '', '', what, '', ''];
  if (house === 'pcbway') return [item, ref, 1, '', '', what, '', ''];
  return [what, ref, '', 1, '', '', ''];
}

/**
 * Pick-and-place: centre, counter-clockwise rotation, y up from the bottom-left corner. A part with a
 * placement in the house's frame (by refdes: the house's own footprint for it, turned and placed on
 * our pads, see HousePlacement) gets that footprint's rotation and origin instead of the board's, so
 * the house places it without turning it first.
 *
 * A part on the bottom side is counted the way JLCPCB and the KiCad plugins for it count one: the
 * position in the board's own coordinates (not mirrored), the rotation as the footprint turns when the
 * board is turned over about its horizontal axis, 180° − the rotation of the mirrored footprint on the
 * board (KiCad's orientation of a bottom footprint; KiBot's notes on the position file). A bottom part
 * not turned is therefore 180°. This is the convention, not something the house documents: the
 * order's preview shows the parts as it will place them. Do-not-populate parts and bare pads are left out.
 */
export function pickAndPlace(b: BoardView, placements: Record<string, HousePlacement> = {}): string {
  return csv([
    ['Designator', 'Val', 'Package', 'Mid X', 'Mid Y', 'Rotation', 'Layer'],
    ...b.parts
      .filter((p) => !p.dnp && !p.padOnly && p.pads.some((q) => !q.drill))
      .map((p) => {
        const at = placements[p.refdes];
        const bottom = p.side === 'bottom';
        // counter-clockwise on the board, with the footprint mirrored on the bottom (fitLand's rotation, or ours)
        const [x, y, ccw] = at ? [p.x + at.at[0], p.y + at.at[1], at.rotation] : [p.x, p.y, 360 - p.rot];
        const rot = bottom ? 180 - ccw : ccw;
        return [p.refdes, p.value, p.pkg, x.toFixed(3), (b.outline.h - y).toFixed(3), (((rot % 360) + 360) % 360).toFixed(0), bottom ? 'Bottom' : 'Top'];
      }),
  ]);
}

/**
 * The vias to fill and cap, as a reference list beside the drill files: `<name>-filled-vias.txt`, "#"
 * comments, then one via a line, "x y hole" in mm in the Gerbers' frame (y up). A plain list, not
 * Excellon, so no fab's upload or Gerber viewer takes it for a second plated drill layer; the export's
 * check reads it (readFilledVias). None when the board has no such via.
 */
export function filledViaFiles(b: BoardView, project: string, stamp?: FabStamp): FabFile[] {
  const filled = b.vias.filter((v) => v.fill === 'filled-capped');
  if (!filled.length) return [];
  const base = project.replace(/[^\w.-]+/g, '_') || 'board';
  const head = [
    ...stampLines(project, stamp ?? UNSTAMPED),
    'Vias in pads to fill with epoxy and cap (IPC-4761 type VII, JLCPCB POFV).',
    `Reference only: these holes are in ${base}-PTH.drl too. Drill from that file; fill and cap these.`,
    'x y hole: mm from the board\'s bottom-left corner, as in the Gerbers',
  ];
  const rows = filled.map((v) => `${v.x.toFixed(3)} ${(b.outline.h - v.y).toFixed(3)} ${v.drill.toFixed(3)}`);
  return [{ name: `${base}-filled-vias.txt`, content: [...head.map((l) => `# ${l}`), ...rows, ''].join('\n') }];
}

/** The vias a filled-vias list (filledViaFiles) names, in the Gerbers' frame (mm, y up). */
export function readFilledVias(content: string): { x: number; y: number; d: number }[] {
  return content.split(/\r?\n/).flatMap((l) => {
    const m = /^\s*(-?[\d.]+)\s+(-?[\d.]+)\s+([\d.]+)\s*$/.exec(l);
    return m ? [{ x: Number(m[1]), y: Number(m[2]), d: Number(m[3]) }] : [];
  });
}

/** Gerbers, drill, the netlist (IPC-D-356A, for the house's electrical test), BOM (in the assembly house's form, see bom), pick-and-place (in the house's frame where `placements` say it) and the fabrication notes (stack-up, impedance, finish; see fabnotes.ts). */
export function fabFiles(b: BoardView, project: string, house?: string, placements?: Record<string, HousePlacement>, stamp?: FabStamp): FabFile[] {
  const base = project.replace(/[^\w.-]+/g, '_') || 'board';
  return [
    ...gerbers(b, project, undefined, stamp),
    ...filledViaFiles(b, project, stamp),
    { name: `${base}-IPC356.ipc`, content: ipc356(b, project, { stamp }) },
    { name: `${base}-BOM.csv`, content: bom(b, house) },
    { name: `${base}-PnP.csv`, content: pickAndPlace(b, placements) },
    { name: `${base}-fab-notes.txt`, content: fabNotes(b, project, `${base}-fab-notes.txt`, stamp) },
  ];
}
