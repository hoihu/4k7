/**
 * A pour's minimum width. The router fills a pour on its 0.1 mm grid and works out what the pour
 * joins from those cells; the exact shape (ZoneShape: the outline less the cuts) is what the views
 * and the Gerbers draw, and it keeps copper the grid never filled: a finger between the clearances
 * of two pads, a strip between two tracks, the point where two clearances meet. This takes that
 * copper out of the exact shape, as polygons: no routing again, the grid and the stored copper are
 * not touched. See docs/design/layout.md §5.1 (a pour's minimum width).
 */
import { ClipType, EndType, FillRule, JoinType, PolyTreeD, areaD, booleanOpDWithPolyTree, differenceD, inflatePathsD, intersectD, isPositiveD, unionD, type PathD, type PathsD, type PolyPathD } from 'clipper2-ts';
import { buttCorners, padCapsule, trackPieces, zoneAddPiece, type BoardPad, type BoardView, type Track, type Via, type Zone, type ZoneCut } from '@4k7/schema';
import { r3 } from './geom.ts';
import { G } from './routegrid.ts';

/** The narrowest a pour's copper is left, mm (KiCad's default zone minimum width); the fab's narrowest track where that is more. */
export const POUR_MIN_WIDTH = 0.25;
/** A piece narrower than the minimum but smaller than this stays, mm² (a square corner of the pour; the point of a 45° corner is larger). */
const PIECE_MIN_AREA = 0.01;
/** How much a cut reaches past the piece it takes out, mm (abutting cuts leave a hairline when drawn). */
const OVERLAP = 0.005;
/** Copper thinner than twice this is no piece to cut, mm (the opened shape's corners lie a few µm off the cuts' along round edges). */
const HAIR = 0.004;
/** Decimals the polygon arithmetic keeps (0.1 µm), and how far a polygon's edge may lie from the arc it stands for, mm. */
const PREC = 4;
const ARC = 0.002;

const NZ = FillRule.NonZero;
const grow = (p: PathsD, d: number, join = JoinType.Round) => (p.length ? inflatePathsD(p, d, join, EndType.Polygon, 2, PREC, ARC) : []);
/** A polygon (flat x, y) as a path, counter-clockwise or clockwise as given, turned positive. */
const path = (pts: number[]): PathD => {
  const p: PathD = [];
  for (let i = 0; i + 1 < pts.length; i += 2) p.push({ x: pts[i]!, y: pts[i + 1]! });
  return isPositiveD(p) ? p : p.reverse();
};
const flat = (p: PathD): number[] => p.flatMap((q) => [r3(q.x), r3(q.y)]);
const box = (x0: number, y0: number, x1: number, y1: number): PathD => path([x0, y0, x1, y0, x1, y1, x0, y1]);
const disc = (x: number, y: number, r: number): PathD => {
  const n = Math.max(16, Math.ceil(Math.PI / Math.acos(Math.max(0, 1 - ARC / Math.max(r, ARC)))));
  return path(Array.from({ length: n }, (_, k) => [x + r * Math.cos((2 * Math.PI * k) / n), y + r * Math.sin((2 * Math.PI * k) / n)]).flat());
};
/** A polyline stroked with a round pen `w` wide. */
const stroke = (pts: number[], w: number): PathsD => {
  if (pts.length < 4 || (pts.length === 4 && Math.hypot(pts[2]! - pts[0]!, pts[3]! - pts[1]!) < 1e-6)) return [disc(pts[0]!, pts[1]!, w / 2)];
  const line: PathD = [];
  for (let i = 0; i + 1 < pts.length; i += 2) line.push({ x: pts[i]!, y: pts[i + 1]! });
  return inflatePathsD([line], w / 2, JoinType.Round, EndType.Round, 2, PREC, ARC);
};
const cutPaths = (c: ZoneCut): PathsD => (c.k === 'circle' ? [disc(c.x, c.y, c.d / 2)] : c.k === 'rect' ? [box(c.x, c.y, c.x + c.w, c.y + c.h)] : c.k === 'poly' ? [path(c.pts)] : stroke(c.pts, c.w));

/** Polygons as their connected pieces: each an outline with its holes. */
function pieces(paths: PathsD): PathsD[] {
  if (!paths.length) return [];
  const tree = new PolyTreeD();
  booleanOpDWithPolyTree(ClipType.Union, paths, null, tree, NZ, PREC);
  const out: PathsD[] = [];
  const walk = (n: PolyPathD) => {
    for (let i = 0; i < n.count; i++) {
      const outer = n.child(i);
      const piece: PathsD = [outer.poly!];
      for (let h = 0; h < outer.count; h++) {
        piece.push(outer.child(h).poly!);
        walk(outer.child(h)); // (copper inside a hole is a piece of its own)
      }
      out.push(piece);
    }
  };
  walk(tree);
  return out;
}
const areaOf = (piece: PathsD) => piece.reduce((s, p) => s + areaD(p), 0);
/** Whether a point lies in a piece (even-odd over its outline and holes). */
function within(piece: PathsD, x: number, y: number): boolean {
  let inside = false;
  for (const p of piece) {
    for (let a = 0, b = p.length - 1; a < p.length; b = a++) {
      const [u, v] = [p[a]!, p[b]!];
      if (u.y > y !== v.y > y && x < u.x + ((y - u.y) / (v.y - u.y)) * (v.x - u.x)) inside = !inside;
    }
  }
  return inside;
}

/** The grid cells a pour's fill holds (Zone.rects), cell i, j at i·G, j·G. */
class Cells {
  readonly W: number;
  readonly H: number;
  readonly kept: Uint8Array;
  constructor(rects: number[]) {
    const cell = (q: number): [number, number, number, number] => [Math.round((rects[q]! + G / 2) / G), Math.round((rects[q + 1]! + G / 2) / G), Math.round(rects[q + 2]! / G), Math.round(rects[q + 3]! / G)];
    let [W, H] = [1, 1];
    for (let q = 0; q + 3 < rects.length; q += 4) {
      const [i, j, n, m] = cell(q);
      [W, H] = [Math.max(W, i + n + 1), Math.max(H, j + m + 1)];
    }
    [this.W, this.H] = [W, H];
    this.kept = new Uint8Array(W * H);
    for (let q = 0; q + 3 < rects.length; q += 4) {
      const [i, j, n, m] = cell(q);
      for (let y = Math.max(0, j); y < j + m; y++) this.kept.fill(1, y * W + Math.max(0, i), y * W + i + n);
    }
  }
  /** The kept cells whose centre lies in a piece (even-odd over its outline and holes): each handed to `hit`, until it returns true. */
  inside(piece: PathsD, hit: (cell: number) => boolean): boolean {
    const rows = new Map<number, number[]>();
    for (const p of piece) {
      for (let a = 0; a < p.length; a++) {
        const [u, v] = [p[a]!, p[(a + 1) % p.length]!];
        if (u.y === v.y) continue;
        const [lo, hi] = u.y < v.y ? [u, v] : [v, u];
        // (a row counts an edge from its lower end up to, not at, its upper end)
        for (let j = Math.max(0, Math.ceil(lo.y / G - 1e-9)); j < this.H && j * G < hi.y - 1e-9; j++) {
          if (j * G < lo.y - 1e-9) continue;
          let xs = rows.get(j);
          if (!xs) rows.set(j, (xs = []));
          xs.push(lo.x + ((j * G - lo.y) / (hi.y - lo.y)) * (hi.x - lo.x));
        }
      }
    }
    for (const [j, xs] of rows) {
      xs.sort((a, b) => a - b);
      for (let q = 0; q + 1 < xs.length; q += 2) {
        for (let i = Math.max(0, Math.ceil(xs[q]! / G - 1e-9)); i < this.W && i * G <= xs[q + 1]! + 1e-9; i++) if (this.kept[j * this.W + i] && hit(j * this.W + i)) return true;
      }
    }
    return false;
  }
  /** The kept cells beside a cell (4 neighbours). */
  beside(c: number): number[] {
    const { W, H, kept } = this;
    const i = c % W;
    return [i > 0 ? c - 1 : -1, i < W - 1 ? c + 1 : -1, c - W, c + W].filter((n) => n >= 0 && n < W * H && kept[n]);
  }
  /** The kept cells numbered by the group they touch each other in (4 neighbours). */
  groups(): Int32Array {
    const { W, H, kept } = this;
    const group = new Int32Array(W * H).fill(-1);
    const stack: number[] = [];
    let n = 0;
    for (let s = 0; s < W * H; s++) {
      if (!kept[s] || group[s]! >= 0) continue;
      group[s] = n;
      stack.push(s);
      while (stack.length) {
        const c = stack.pop()!;
        for (const q of this.beside(c)) if (group[q]! < 0) (group[q] = n), stack.push(q);
      }
      n++;
    }
    return group;
  }
  /**
   * Whether the kept cells that touch (4 neighbours) and lay in one piece of copper before (`base`)
   * still lie in one (`label`); each holds a cell's piece, −1 for none.
   */
  agree(label: Int32Array, base: Int32Array): boolean {
    const group = this.groups();
    const piece = new Map<string, number>();
    for (let c = 0; c < group.length; c++) {
      if (group[c]! < 0 || label[c]! < 0 || base[c]! < 0) continue;
      const key = `${group[c]}:${base[c]}`;
      const was = piece.get(key);
      if (was === undefined) piece.set(key, label[c]!);
      else if (was !== label[c]) return false;
    }
    return true;
  }
}

type Box = [number, number, number, number];
const bounds = (paths: PathsD): Box => {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of paths) for (const q of p) [b[0], b[1], b[2], b[3]] = [Math.min(b[0], q.x), Math.min(b[1], q.y), Math.max(b[2], q.x), Math.max(b[3], q.y)];
  return b;
};
const overlap = (a: Box, b: Box) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
/** Copper of a pour's own net, with the box round it. */
interface Terminal {
  paths: PathsD;
  box: Box;
}

/** What a pour's own net has on its layer that joins it: its pads, vias, tracks and the pour's spokes. */
function terminals(z: Zone, b: Pick<BoardView, 'tracks' | 'vias'>, pads: BoardPad[]): Terminal[] {
  const out: PathsD[] = [];
  for (const p of pads) {
    if (p.netId !== z.netId || p.npth || !(p.drill || p.layers.includes(z.layer))) continue;
    if (p.shape === 'rect') out.push([box(p.x - p.w / 2, p.y - p.h / 2, p.x + p.w / 2, p.y + p.h / 2)]);
    else {
      const c = padCapsule(p);
      out.push(stroke([c.ax, c.ay, c.bx, c.by], 2 * c.r));
    }
  }
  for (const v of b.vias) if (v.netId === z.netId) out.push([disc(v.x, v.y, v.pad / 2)]);
  for (const t of b.tracks) {
    if (t.netId !== z.netId || t.layer !== z.layer) continue;
    if (t.fill) out.push([path(t.pts.slice(0, -2))]);
    else {
      const { round, butt, poly } = trackPieces(t);
      // (a track's pieces lie on one another: one copper)
      out.push([...(round.length >= 4 ? stroke(round, t.width) : []), ...butt.map((s) => path(buttCorners(s, t.width))), ...poly.map(path)]);
    }
  }
  for (const a of z.shape?.adds ?? []) {
    const piece = zoneAddPiece(a);
    out.push('poly' in piece ? [path(piece.poly)] : stroke(piece.stroke, piece.w));
  }
  return out.map((paths) => ({ paths, box: bounds(paths) }));
}

/** A piece as cuts: itself where it has no hole, else halves either side of its first hole, a little over each other. */
function asCuts(piece: PathsD, out: ZoneCut[], depth = 0) {
  if (piece.length === 1 || depth > 12) {
    const pts = flat(piece[0]!);
    if (pts.length >= 6) out.push({ k: 'poly', pts });
    return;
  }
  const hole = piece[1]!;
  const mid = (Math.min(...hole.map((p) => p.x)) + Math.max(...hole.map((p) => p.x))) / 2;
  const xs = piece[0]!.map((p) => p.x);
  const ys = piece[0]!.map((p) => p.y);
  const [x0, x1, y0, y1] = [Math.min(...xs) - 1, Math.max(...xs) + 1, Math.min(...ys) - 1, Math.max(...ys) + 1];
  for (const half of [box(x0, y0, mid + OVERLAP / 2, y1), box(mid - OVERLAP / 2, y0, x1, y1)]) for (const part of pieces(intersectD(piece, [half], NZ, PREC))) asCuts(part, out, depth + 1);
}

/**
 * The cuts that take the copper narrower than `min` out of a pour's exact shape, [] where it has
 * none. With A the shape's copper and Aw the copper a disc of `min` covers (A opened by it), what
 * goes is A less Aw, except:
 *  - a neck: a narrow piece that joins two wider pieces holding cells of the fill, or one and
 *    copper of its net that reaches no wider copper (a via, a pad, a track's end, a spoke);
 *  - a piece smaller than PIECE_MIN_AREA that hangs on copper that stays (a square corner).
 * A dead-end finger, a strip from a part of the pour back to the same part and a sharp point go;
 * what then holds no cell of the fill (a speck by itself) goes too.
 *
 * The grid is what the router joined the net by, so no cut may part cells the grid joins that lay
 * in one piece of copper before. Three rules for a neck are tried until that holds: 'used', only
 * where the fill runs through it (a cell's centre in it, or the step from a cell to the next
 * across it); 'joins', whether or not it does; 'any', every narrow piece the fill runs through or
 * that joins two wider ones. Where none holds the pour is left as it is ([]).
 */
function narrowCuts(z: Zone, min: number, own: Terminal[]): ZoneCut[] {
  const sh = z.shape!;
  const fill = sh.clip ? [path(sh.clip)] : [box(sh.outline[0], sh.outline[1], sh.outline[2], sh.outline[3])];
  const A = differenceD(fill, sh.cuts.flatMap(cutPaths), NZ, PREC);
  if (!A.length) return [];
  const wide = intersectD(grow(grow(A, -min / 2), min / 2), A, NZ, PREC);
  const thin = pieces(differenceD(A, wide, NZ, PREC));
  if (!thin.length) return [];
  const cells = new Cells(z.rects);
  const { W, H, kept } = cells;
  // whether the fill runs through a narrow piece
  const used = thin.map((p) => {
    const b = bounds(p);
    for (let j = Math.max(0, Math.floor(b[1] / G) - 1); j <= Math.min(H - 1, Math.ceil(b[3] / G)); j++) {
      for (let i = Math.max(0, Math.floor(b[0] / G) - 1); i <= Math.min(W - 1, Math.ceil(b[2] / G)); i++) {
        const c = j * W + i;
        if (!kept[c]) continue;
        if (within(p, i * G, j * G)) return true;
        for (const [q, dx, dy] of [[c + 1, G, 0], [c + W, 0, G]] as const) {
          if ((dx && i === W - 1) || (dy && j === H - 1) || !kept[q]) continue;
          for (let t = 0.1; t < 0.95; t += 0.1) if (within(p, i * G + t * dx, j * G + t * dy)) return true;
        }
      }
    }
    return false;
  });
  // the wider pieces a narrow piece joins (those it shares a corner with, along the arc where they
  // meet), and how many of them, or of its net's copper that reaches no wider copper, hold the fill
  const parts = pieces(wide);
  const fed = parts.map((p) => cells.inside(p, () => true));
  const at = new Map<string, number>();
  const spot = (q: PathD[number]) => `${Math.round(q.x * 1e4)},${Math.round(q.y * 1e4)}`;
  parts.forEach((p, n) => p.forEach((ring) => ring.forEach((q) => at.set(spot(q), n))));
  const joins = thin.map((p) => {
    const set = new Set<number>();
    for (const ring of p) for (const q of ring) if (at.has(spot(q))) set.add(at.get(spot(q))!);
    return set;
  });
  const ends = thin.map((p, n) => {
    const live = [...joins[n]!].filter((j) => fed[j]).length;
    if (live !== 1) return live;
    const b = bounds([p[0]!]);
    return live + own.filter((t) => overlap(b, t.box) && intersectD(t.paths, [p[0]!], NZ, PREC).length && !intersectD(t.paths, wide, NZ, PREC).length).length;
  });
  /*
   * What holds a cell of the fill stays. The cells the grid joins, where they lay in one piece of
   * copper before, must still lie in one: the pour's copper with its net's (the fill runs on
   * through a pad and its spokes, a via, a track).
   */
  const net = own.flatMap((t) => t.paths);
  const labelled = (copper: PathsD) => {
    const label = new Int32Array(W * H).fill(-1);
    const alive = pieces(net.length ? unionD(copper, net, NZ, PREC) : copper).filter((p, n) => {
      let any = false;
      cells.inside(p, (c) => {
        label[c] = n;
        any = true;
        return false;
      });
      return any;
    });
    return { label, alive: alive.flat() };
  };
  const before = labelled(A).label;
  const stays = (copper: PathsD): PathsD | null => {
    const { label, alive } = labelled(copper);
    if (!cells.agree(label, before)) return null;
    return net.length ? intersectD(copper, alive, NZ, PREC) : alive;
  };
  for (const rule of ['used', 'joins', 'any'] as const) {
    const necks = thin.filter((_, n) => (rule === 'any' ? used[n] || joins[n]!.size >= 2 : ends[n]! >= 2 && (rule === 'joins' || used[n])));
    let keep = necks.length ? unionD(wide, necks.flat(), NZ, PREC) : wide;
    // small pieces stay where they hang on copper that stays
    const small = pieces(differenceD(A, keep, NZ, PREC)).filter((p) => areaOf(p) < PIECE_MIN_AREA);
    if (small.length) keep = unionD(keep, grow(small.flat(), 0.001, JoinType.Miter), NZ, PREC);
    const alive = stays(keep);
    if (!alive) continue;
    // (less the hairlines along round edges, where the opened shape's corners lie a few µm off the cuts')
    const gone = pieces(grow(grow(differenceD(A, alive, NZ, PREC), -HAIR, JoinType.Miter), HAIR, JoinType.Miter)).filter((p) => areaOf(p) >= 1e-5);
    if (!gone.length) return [];
    /*
     * Where a piece that goes met the copper that stays, the edge left is an arc of the disc,
     * bulging into the gap: a bump across the mouth of a finger. The copper between each such arc
     * and its chord goes too, so the edge runs straight from one cut to the other. (An arc is at
     * most about half the disc; a longer edge, round copper the piece lay round, is left as it is.)
     */
    const taken = grow(gone.flat(), OVERLAP, JoinType.Miter);
    const caps: PathsD = [];
    for (const edge of pieces(intersectD(taken, alive, NZ, PREC))) {
      const hull = convexHull(edge[0]!);
      if (edge.length === 1 && areaD(hull) <= 0.6 * Math.PI * (min / 2) ** 2) caps.push(hull);
    }
    const flatter = caps.length ? stays(differenceD(alive, caps, NZ, PREC)) : null;
    const out: ZoneCut[] = [];
    for (const part of pieces(flatter ? unionD(taken, grow(caps, 0.001, JoinType.Miter), NZ, PREC) : taken)) asCuts(part, out);
    return out;
  }
  return [];
}

/** The convex hull of a path's points (Andrew's monotone chain), counter-clockwise. */
function convexHull(p: PathD): PathD {
  const pts = [...p].sort((a, b) => a.x - b.x || a.y - b.y);
  const turn = (o: PathD[number], a: PathD[number], b: PathD[number]) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list: PathD) => {
    const h: PathD = [];
    for (const q of list) {
      while (h.length >= 2 && turn(h[h.length - 2]!, h[h.length - 1]!, q) <= 0) h.pop();
      h.push(q);
    }
    h.pop();
    return h;
  };
  const hull = [...half(pts), ...half(pts.reverse())];
  return isPositiveD(hull) ? hull : hull.reverse();
}

/** The pours trimmed last, by what they were trimmed from (a board is built again on every edit, most leaving a pour as it was). */
const trimmed = new Map<string, ZoneCut[]>();
const TRIMMED_MAX = 16;
const same = new WeakMap<Zone, { key: string; zone: Zone }>();

/**
 * Takes the copper narrower than a pour's minimum width (POUR_MIN_WIDTH, the fab's narrowest track
 * where that is more) out of every pour and plane of a board, as polygon cuts of its exact shape
 * (narrowCuts). Replaces the zones in `b` (they may be the stored copper's); a pour without a fill
 * on the grid is left as it is. See docs/design/layout.md §5.1.
 */
export function trimPours(b: BoardView): void {
  const min = Math.max(POUR_MIN_WIDTH, b.fab?.limits.track ?? 0);
  const pads = b.parts.flatMap((p) => p.pads);
  b.zones = b.zones.map((z) => {
    if (!z.shape || !z.rects.length) return z;
    const mine = <T extends { netId?: string }>(xs: T[]) => xs.filter((x) => x.netId === z.netId);
    const net = JSON.stringify([min, z.layer, mine(pads).map((p) => [p.x, p.y, p.w, p.h, p.shape, p.drill ? 1 : p.layers.includes(z.layer)]), mine(b.vias).map((v: Via) => [v.x, v.y, v.pad]), mine(b.tracks).map((t: Track) => (t.layer === z.layer ? [t.pts, t.width, t.caps, t.taper, t.fill] : 0))]);
    const done = same.get(z);
    if (done?.key === net) return done.zone;
    const key = `${net}${JSON.stringify(z.shape)}${z.rects.join()}`;
    let cuts = trimmed.get(key);
    if (cuts) trimmed.delete(key);
    else cuts = narrowCuts(z, min, terminals(z, b, pads));
    trimmed.set(key, cuts);
    if (trimmed.size > TRIMMED_MAX) trimmed.delete(trimmed.keys().next().value!);
    const zone = cuts.length ? { ...z, shape: { ...z.shape, cuts: [...z.shape.cuts, ...cuts] } } : z;
    same.set(z, { key: net, zone });
    return zone;
  });
}
