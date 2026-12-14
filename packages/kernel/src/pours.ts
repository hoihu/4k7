/**
 * Pours and planes as polygons. A pour is what its layer leaves it: the board less the edge
 * clearance, less every other net's copper grown by the clearance, less the relief rings round its
 * own pads, with nothing narrower than the minimum width, plus the spokes; of its pieces, those
 * that touch copper of its net stay. All of it polygon arithmetic on the copper as it lies
 * (clipper2), no grid: the copper keeps its clearance by construction, and what a pour joins is
 * what its polygons touch. Worked out whenever the board is built and never stored.
 * See docs/design/layout.md §20.
 */
import { ClipType, EndType, FillRule, JoinType, PolyTreeD, areaD, booleanOpDWithPolyTree, differenceD, inflatePathsD, intersectD, isPositiveD, pointInPolygonD, PointInPolygonResult, unionD, type PathD, type PathsD, type PolyPathD } from 'clipper2-ts';
import { boardPolygon, buttCorners, cutoutPolygon, holeToCopper, padCapsule, planeAreaGap, planeClearance, planeGoesRound, trackPieces, type BoardPad, type CopperLayer, type Track, type Via, type Zone } from '@4k7/schema';
import { r3 } from './geom.ts';
import { padPointDist } from './keep.ts';
import type { RouteInput } from './router.ts';

/** The narrowest a pour's copper is left, mm (KiCad's default zone minimum width); the fab's narrowest track where that is more. */
export const POUR_MIN_WIDTH = 0.25;
/** A pour smaller than this is not made, and a piece left out is counted from this size, mm². */
const MIN_AREA = 1;
/** How far a spoke reaches past its relief ring into the pour, mm. */
const SPOKE_REACH = 0.1;
/** Decimals the polygon arithmetic keeps (0.1 µm), and how far a polygon's edge may lie from the arc it stands for, mm. */
const PREC = 4;
const ARC = 0.002;
/** What another net's copper is grown by on top of the clearance, mm: the arcs' chords lie inside their arcs, and the result is kept to the µm. */
const SLACK = 2 * ARC;
const NZ = FillRule.NonZero;

export type Paths = PathsD;

const path = (pts: number[]): PathD => {
  const p: PathD = [];
  for (let i = 0; i + 1 < pts.length; i += 2) p.push({ x: pts[i]!, y: pts[i + 1]! });
  return isPositiveD(p) ? p : p.reverse();
};
/** A path kept to the µm, without the corners that fall together then. */
const flat = (p: PathD): number[] => {
  const out: number[] = [];
  for (const q of p) {
    const [x, y] = [r3(q.x), r3(q.y)];
    if (out.length && out.at(-2) === x && out.at(-1) === y) continue;
    out.push(x, y);
  }
  if (out.length >= 4 && out[0] === out.at(-2) && out[1] === out.at(-1)) out.length -= 2;
  return out;
};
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
const grow = (p: PathsD, d: number): PathsD => (p.length && Math.abs(d) > 1e-9 ? inflatePathsD(p, d, JoinType.Round, EndType.Polygon, 2, PREC, ARC) : p);

/** A pad's copper grown by `g` (a rectangle keeps its square corners, as a plane's cut round it does). */
export function padPaths(p: Pick<BoardPad, 'x' | 'y' | 'w' | 'h' | 'shape'>, g = 0): PathsD {
  if (p.shape !== 'round') return [box(p.x - p.w / 2 - g, p.y - p.h / 2 - g, p.x + p.w / 2 + g, p.y + p.h / 2 + g)];
  if (Math.abs(p.w - p.h) < 1e-9) return [disc(p.x, p.y, p.w / 2 + g)];
  const c = padCapsule(p); // an oval pad
  return stroke([c.ax, c.ay, c.bx, c.by], 2 * c.r + 2 * g);
}

/** A track's copper as it is (a square end, a taper's trapezoid, a filled polygon) grown by `g`. */
export function trackPaths(t: Pick<Track, 'pts' | 'width' | 'caps' | 'taper' | 'fill'>, g = 0): PathsD {
  if (t.fill) return grow([path(t.pts)], g);
  const { round, butt, poly } = trackPieces(t);
  return [...(round.length ? stroke(round, t.width + 2 * g) : []), ...grow([...butt.map((s) => path(buttCorners(s, t.width))), ...poly.map(path)], g)];
}

/** Polygons as their connected pieces, each an outline with its holes (a piece inside a hole is a piece of its own). */
function piecesOf(paths: PathsD): PathsD[] {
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
        walk(outer.child(h));
      }
      out.push(piece);
    }
  };
  walk(tree);
  return out;
}

type Box = [number, number, number, number];
const boxOf = (p: PathD): Box => {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const q of p) {
    if (q.x < b[0]) b[0] = q.x;
    if (q.y < b[1]) b[1] = q.y;
    if (q.x > b[2]) b[2] = q.x;
    if (q.y > b[3]) b[3] = q.y;
  }
  return b;
};
/** Whether a point lies in a piece (its outline less its holes; on an edge counts). */
const inPiece = (piece: PathsD, bx: Box, x: number, y: number) => {
  if (x < bx[0] - 1e-6 || y < bx[1] - 1e-6 || x > bx[2] + 1e-6 || y > bx[3] + 1e-6) return false;
  if (pointInPolygonD({ x, y }, piece[0]!, PREC) === PointInPolygonResult.IsOutside) return false;
  for (let h = 1; h < piece.length; h++) if (pointInPolygonD({ x, y }, piece[h]!, PREC) === PointInPolygonResult.IsInside) return false;
  return true;
};
/** A point strictly inside a piece: the middle of the first stretch a row through it crosses. */
const pointIn = (piece: PathsD): { x: number; y: number } => {
  const b = boxOf(piece[0]!);
  for (const f of [0.5, 0.37, 0.61, 0.23, 0.79]) {
    const y = b[1] + (b[3] - b[1]) * f;
    const xs: number[] = [];
    for (const p of piece) for (let i = 0, j = p.length - 1; i < p.length; j = i++) if (p[i]!.y > y !== p[j]!.y > y) xs.push(p[i]!.x + ((y - p[i]!.y) * (p[j]!.x - p[i]!.x)) / (p[j]!.y - p[i]!.y));
    xs.sort((u, v) => u - v);
    for (let q = 0; q + 1 < xs.length; q += 2) if (xs[q + 1]! - xs[q]! > 1e-4) return { x: (xs[q]! + xs[q + 1]!) / 2, y };
  }
  return { x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 };
};

export type PourInput = Pick<RouteInput, 'outline' | 'layers' | 'rules' | 'parts'> & Partial<Pick<RouteInput, 'cornerRadius' | 'shape' | 'cutouts' | 'keepouts' | 'planes' | 'holeCopper' | 'pourGaps' | 'pourMinWidth'>>;

export interface Pours {
  zones: Zone[];
  /**
   * What the copper of each net with a plane joins, by its polygons on every layer (pads, tracks,
   * vias and the pour itself; a via and a drilled pad are on every layer): the pads (indices into
   * all parts' pads in order) of each piece of copper. A pad its copper joins to nothing is a group
   * of one.
   */
  groups: { netId: string; pads: number[] }[];
}

/**
 * The pours and planes of a board for the tracks and vias as they lie, and what they join. Nothing
 * narrower than the minimum width is left of a pour (its copper is opened by a disc that wide).
 */
export function fillPours(input: PourInput, tracks: Track[], vias: Via[]): Pours {
  const { rules } = input;
  const pads = input.parts.flatMap((p) => p.pads);
  const planes = (input.planes ?? []).filter((pl) => input.layers.includes(pl.layer));
  const minW = Math.max(POUR_MIN_WIDTH, input.pourMinWidth ?? 0);
  const zones: Zone[] = [];
  const outline = [path(boardPolygon({ outline: input.outline, cornerRadius: input.cornerRadius ?? 0, shape: input.shape ?? null }))];
  const onLayer = (p: BoardPad, layer: CopperLayer) => !!p.drill || p.layers.includes(layer);
  // a pad the agent's vias stand in (thermal vias) joins its plane solid, as its vias do
  const solid = new Set(pads.filter((p) => p.netId && vias.some((v) => v.inPad && v.netId === p.netId && padPointDist(p, v.x, v.y) <= 1e-6)));
  /** The net's copper on a layer, each thing with a point inside it. */
  const ownCopper = (netId: string, layer: CopperLayer) => {
    const items: { paths: PathsD; x: number; y: number; pad?: number; via?: number }[] = [];
    pads.forEach((p, idx) => p.netId === netId && !p.npth && onLayer(p, layer) && items.push({ paths: padPaths(p), x: p.x, y: p.y, pad: idx }));
    for (const t of tracks) if (t.netId === netId && t.layer === layer && t.pts.length >= 2) items.push({ paths: trackPaths(t), x: t.fill ? pointIn([path(t.pts)]).x : t.pts[0]!, y: t.fill ? pointIn([path(t.pts)]).y : t.pts[1]! });
    vias.forEach((v, idx) => v.netId === netId && items.push({ paths: [disc(v.x, v.y, v.pad / 2)], x: v.x, y: v.y, via: idx }));
    return items;
  };
  /** The pieces the net's copper on a layer is in (with `fill`, its pour there), and the piece each thing lies in. */
  const joined = (items: ReturnType<typeof ownCopper>, fill: PathsD) => {
    const pieces = piecesOf([...fill, ...items.flatMap((it) => it.paths)]).map((piece) => ({ piece, box: boxOf(piece[0]!), size: Math.abs(areaD(piece[0]!)) }));
    // (the smallest piece holding a point: a piece inside another's hole lies in that one's box too)
    const at = (x: number, y: number) => pieces.reduce((best, pc, q) => (inPiece(pc.piece, pc.box, x, y) && (best < 0 || pc.size < pieces[best]!.size) ? q : best), -1);
    return { at, of: items.map((it) => at(it.x, it.y)) };
  };

  const fills = new Map<string, PathsD>(); // net and layer → the pour's copper there
  for (const pl of planes) {
    const st = pl.style ?? {};
    const clear = planeClearance(rules.clearance, st);
    const edge = Math.max(rules.edgeClearance, st.edge ?? 0);
    const ring = Math.max(clear, 0.25);
    const spokeW = st.spoke ?? Math.min(0.4, Math.max(0.3, rules.track));
    const inner = pl.layer.startsWith('In');
    // where the board lets this plane's copper be
    let room = grow(outline, -edge);
    const not: PathsD = [];
    for (const c of input.cutouts ?? []) not.push(...grow([path(cutoutPolygon(c))], edge));
    for (const ko of input.keepouts ?? []) if (ko.forbid.includes('pours') && ko.layers.includes(pl.layer)) not.push(path(ko.poly));
    // split planes: an area plane only inside its rectangle; the layer's other planes round each area on it, with its gap
    if (pl.area) room = intersectD(room, [box(pl.area[0], pl.area[1], pl.area[2], pl.area[3])], NZ, PREC);
    for (const q of planes) {
      if (q === pl || !q.area || q.layer !== pl.layer || !planeGoesRound(planes, pl, q)) continue;
      const g = planeAreaGap(rules.clearance, q.style);
      not.push(box(q.area[0] - g, q.area[1] - g, q.area[2] + g, q.area[3] + g));
    }
    // the other nets' copper, grown by the clearance (a line at a set impedance by its own gap, on
    // the layers it runs on; a plated hole by the fab's distance from its wall where that is more)
    const gapOf = (netId: string | undefined) => (netId && input.pourGaps?.[netId] !== undefined && tracks.some((t) => t.netId === netId && t.layer === pl.layer) ? Math.max(clear, input.pourGaps[netId]) : clear) + SLACK;
    for (const p of pads) {
      if (p.netId === pl.netId || !onLayer(p, pl.layer)) continue;
      const g = gapOf(p.netId);
      not.push(...padPaths(p, g));
      if (!p.drill || p.npth) continue;
      const h = p.slot ? padCapsule({ x: p.x, y: p.y, w: p.slot.w, h: p.slot.h }) : { ax: p.x, ay: p.y, bx: p.x, by: p.y, r: p.drill / 2 };
      const r = h.r + holeToCopper(input.holeCopper ?? {}, true, inner) + SLACK;
      if (r > Math.min(p.w, p.h) / 2 + g) not.push(...stroke([h.ax, h.ay, h.bx, h.by], 2 * r));
    }
    for (const t of tracks) if (t.netId !== pl.netId && t.layer === pl.layer) not.push(...trackPaths(t, gapOf(t.netId)));
    for (const v of vias) if (v.netId !== pl.netId) not.push(disc(v.x, v.y, Math.max(v.pad / 2 + gapOf(v.netId), v.drill / 2 + holeToCopper(input.holeCopper ?? {}, false, inner) + SLACK)));
    const allowed = differenceD(room, not, NZ, PREC);
    // thermal reliefs round its own pads (not its vias, nor a pad joined solid): a ring cut, spokes back
    const relieved = st.thermal === false ? [] : pads.filter((p) => p.netId === pl.netId && !p.npth && onLayer(p, pl.layer) && !solid.has(p));
    const rings = relieved.flatMap((p) => padPaths(p, ring));
    // nothing narrower than the minimum width: opened by a disc that wide
    const body = grow(grow(rings.length ? differenceD(allowed, rings, NZ, PREC) : allowed, -minW / 2), minW / 2);
    // a spoke stays where all of it beyond its pad lies clear of other nets and its end stands in the pour
    const spokes: (Zone['spokes'][number] & { out: PathD; on: PathD; tip: { x: number; y: number }[] })[] = [];
    for (const p of relieved) {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const half = dx ? p.w / 2 : p.h / 2;
        const [x0, y0, x1, y1] = [p.x + dx * half, p.y + dy * half, p.x + dx * (half + ring + SPOKE_REACH), p.y + dy * (half + ring + SPOKE_REACH)];
        const side = (s: number) => ({ x: x1 - dx * SPOKE_REACH * 0.5 + dy * s * spokeW * 0.4, y: y1 - dy * SPOKE_REACH * 0.5 + dx * s * spokeW * 0.4 });
        // (on its pad no wider than the pad: it would stick out of the pad's sides unchecked)
        const on = path(buttCorners([p.x, p.y, x0, y0], Math.min(spokeW, dx ? p.h : p.w)));
        spokes.push({ pts: [r3(p.x), r3(p.y), r3(x1), r3(y1)], w: spokeW, out: path(buttCorners([x0, y0, x1, y1], spokeW)), on, tip: [side(-1), side(0), side(1)] });
      }
    }
    const blocked = spokes.length ? differenceD(spokes.map((s) => s.out), allowed, NZ, PREC).filter((b) => Math.abs(areaD(b)) > 1e-5) : [];
    const bodyPieces = piecesOf(body).map((piece) => ({ piece, box: boxOf(piece[0]!) }));
    const inBody = (q: { x: number; y: number }) => bodyPieces.some((pc) => inPiece(pc.piece, pc.box, q.x, q.y));
    const kept = spokes.filter((s) => {
      const b = boxOf(s.out);
      const hit = blocked.some((bad) => bad.some((q) => q.x >= b[0] - 1e-4 && q.x <= b[2] + 1e-4 && q.y >= b[1] - 1e-4 && q.y <= b[3] + 1e-4));
      return !hit && s.tip.every(inBody);
    });
    const fill = kept.length ? unionD([...body, ...kept.flatMap((s) => [s.out, s.on])], [], NZ, PREC) : body;
    // its pieces: those that touch copper of the net stay (a pour that touches none keeps its largest, and says so)
    const pieces = piecesOf(fill).map((piece) => ({ piece, size: Math.abs(areaD(piece[0]!)) - piece.slice(1).reduce((s, h) => s + Math.abs(areaD(h)), 0) }));
    if (!pieces.length) continue;
    const own = ownCopper(pl.netId, pl.layer);
    const net = joined(own, fill);
    const touched = new Set(net.of);
    const where = pieces.map((pc) => pointIn(pc.piece));
    let alive = pieces.filter((_, q) => touched.has(net.at(where[q]!.x, where[q]!.y)));
    const largest = (list: typeof pieces) => list.reduce((best, pc) => (pc.size > best.size ? pc : best), list[0]!);
    const floating = !alive.length;
    if (floating) alive = [largest(pieces)];
    if (largest(alive).size < MIN_AREA) continue;
    const dead = pieces.filter((pc) => !alive.includes(pc) && pc.size >= MIN_AREA).sort((a, b) => b.size - a.size);
    const spot = (pc: (typeof pieces)[number]) => ({ x: r3(where[pieces.indexOf(pc)]!.x), y: r3(where[pieces.indexOf(pc)]!.y) });
    const copper = alive.flatMap((pc) => pc.piece);
    fills.set(`${pl.netId}|${pl.layer}`, [...(fills.get(`${pl.netId}|${pl.layer}`) ?? []), ...copper]);
    const inFill = (s: (typeof kept)[number]) => alive.some((pc) => inPiece(pc.piece, boxOf(pc.piece[0]!), s.tip[1]!.x, s.tip[1]!.y));
    zones.push({
      netId: pl.netId,
      layer: pl.layer,
      polys: copper.map(flat).filter((p) => p.length >= 6),
      spokes: kept.filter(inFill).map(({ pts, w }) => ({ pts, w })),
      ...(dead.length ? { removed: { islands: dead.length, area: Math.round(dead.reduce((s, pc) => s + pc.size, 0) * 10) / 10, at: spot(dead[0]!) } } : {}),
      ...(floating ? { floating: { area: Math.round(alive[0]!.size * 10) / 10, at: spot(alive[0]!) } } : {}),
    });
  }

  // what each plane net's copper joins: its things that lie in one piece on some layer are joined
  const groups: Pours['groups'] = [];
  for (const netId of new Set(planes.map((pl) => pl.netId))) {
    const parent = new Map<string, string>();
    const find = (k: string): string => {
      const p = parent.get(k) ?? k;
      if (p === k) return k;
      const r = find(p);
      parent.set(k, r);
      return r;
    };
    for (const layer of input.layers) {
      const items = ownCopper(netId, layer);
      if (!items.length) continue;
      const net = joined(items, fills.get(`${netId}|${layer}`) ?? []);
      const first = new Map<number, string>();
      items.forEach((it, q) => {
        const key = it.pad !== undefined ? `p${it.pad}` : it.via !== undefined ? `v${it.via}` : `t${layer}${q}`;
        const piece = net.of[q]!;
        if (piece < 0) return;
        if (first.has(piece)) parent.set(find(key), find(first.get(piece)!));
        else first.set(piece, key);
      });
    }
    const byRoot = new Map<string, number[]>();
    pads.forEach((p, idx) => {
      if (p.netId !== netId) return;
      const r = find(`p${idx}`);
      byRoot.set(r, [...(byRoot.get(r) ?? []), idx]);
    });
    for (const list of byRoot.values()) groups.push({ netId, pads: list });
  }
  return { zones, groups };
}
