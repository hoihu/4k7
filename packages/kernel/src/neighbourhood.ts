import { buttCorners, padCapsule, trackPieces, zoneRects, type BoardPad, type BoardView, type CopperLayer, type Track, type Via } from '@4k7/schema';

/**
 * get_neighbourhood: every piece of copper, courtyard and keep-out within r mm of a pad, a track,
 * a via or a point, with its direction from the centre and the edge-to-edge distance, nearest
 * first. The text answer to "what is next to this spot?". See docs/design/ops-api.md.
 */

/** At most this many items are listed; the rest are counted. */
export const NEIGHBOURHOOD_CAP = 40;

/** A shape: a point (2 numbers), a segment (4) or a closed polygon (more), grown by r. */
export interface Shape {
  pts: number[];
  r: number;
}

/** What the centre is, resolved by the kernel. */
export type Centre =
  | { kind: 'pad'; part: string; pad: BoardPad }
  | { kind: 'track'; id: string; track: Track }
  | { kind: 'via'; id: string; via: Via }
  | { kind: 'point'; x: number; y: number };

interface Item {
  info: Record<string, unknown>;
  shapes: Shape[];
  /** The centre's own (the pad itself, its part's courtyard): left out. */
  self?: boolean;
}

export const rect = (x: number, y: number, w: number, h: number): number[] => [x, y, x + w, y, x + w, y + h, x, y + h];

export function padShape(p: BoardPad): Shape {
  if (p.shape === 'round') {
    const c = padCapsule(p);
    return { pts: [c.ax, c.ay, c.bx, c.by], r: c.r };
  }
  return { pts: rect(p.x - p.w / 2, p.y - p.h / 2, p.w, p.h), r: 0 };
}

/**
 * A track's copper as DRC and the Gerbers have it (trackPieces): its round part as segments grown by
 * half its width, a square end (Track.caps, a draw_rect's ends) and a taper as the polygons they are.
 */
export function trackShapes(t: Track): Shape[] {
  const { round, butt, poly } = t.fill ? { round: t.pts, butt: [], poly: [] } : trackPieces(t);
  const r = t.fill ? 0 : t.width / 2;
  const out: Shape[] = [...butt.map((sq) => ({ pts: buttCorners(sq, t.width), r: 0 })), ...poly.map((pts) => ({ pts, r: 0 }))];
  if (round.length === 2) out.push({ pts: round.slice(0, 2), r });
  for (let i = 0; i + 3 < round.length; i += 2) out.push({ pts: round.slice(i, i + 4), r });
  return out;
}

const padLayer = (p: BoardPad): string => (p.layers.length > 1 ? 'through' : (p.layers[0] ?? 'F.Cu'));

/** The closest points of segments ab and cd (a degenerate one is a point). */
function segSeg(a: number[], b: number[], c: number[], d: number[]): [number, number[], number[]] {
  // crossing: distance 0 at the crossing
  const cross = (o: number[], p: number[], q: number[]) => (p[0]! - o[0]!) * (q[1]! - o[1]!) - (p[1]! - o[1]!) * (q[0]! - o[0]!);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const t = d3 / (d3 - d4);
    const p = [a[0]! + (b[0]! - a[0]!) * t, a[1]! + (b[1]! - a[1]!) * t];
    return [0, p, p];
  }
  const near = (p: number[], s: number[], e: number[]): number[] => {
    const [dx, dy] = [e[0]! - s[0]!, e[1]! - s[1]!];
    const l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p[0]! - s[0]!) * dx + (p[1]! - s[1]!) * dy) / l)) : 0;
    return [s[0]! + dx * t, s[1]! + dy * t];
  };
  let best: [number, number[], number[]] = [Infinity, a, c];
  const take = (p: number[], q: number[]) => {
    const dd = Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!);
    if (dd < best[0]) best = [dd, p, q];
  };
  take(a, near(a, c, d));
  take(b, near(b, c, d));
  take(near(c, a, b), c);
  take(near(d, a, b), d);
  return best;
}

function inside(poly: number[], x: number, y: number): boolean {
  if (poly.length < 6) return false;
  let ins = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const [xi, yi, xj, yj] = [poly[i]!, poly[i + 1]!, poly[j]!, poly[j + 1]!];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}

const edges = (pts: number[]): [number[], number[]][] => {
  if (pts.length <= 2) return [[pts.slice(0, 2), pts.slice(0, 2)]];
  if (pts.length === 4) return [[pts.slice(0, 2), pts.slice(2, 4)]];
  const out: [number[], number[]][] = [];
  for (let i = 0; i < pts.length; i += 2) out.push([pts.slice(i, i + 2), [pts[(i + 2) % pts.length]!, pts[(i + 3) % pts.length]!]]);
  return out;
};

/** Edge-to-edge distance of two shapes (0 when they touch or overlap) and the closest points of their cores. */
export function shapeDist(a: Shape, b: Shape): [number, number[], number[]] {
  for (let i = 0; i < b.pts.length; i += 2) if (inside(a.pts, b.pts[i]!, b.pts[i + 1]!)) return [0, [b.pts[i]!, b.pts[i + 1]!], [b.pts[i]!, b.pts[i + 1]!]];
  for (let i = 0; i < a.pts.length; i += 2) if (inside(b.pts, a.pts[i]!, a.pts[i + 1]!)) return [0, [a.pts[i]!, a.pts[i + 1]!], [a.pts[i]!, a.pts[i + 1]!]];
  let best: [number, number[], number[]] = [Infinity, [0, 0], [0, 0]];
  for (const [p, q] of edges(a.pts)) for (const [s, e] of edges(b.pts)) {
    const r = segSeg(p, q, s, e);
    if (r[0] < best[0]) best = r;
  }
  return [Math.max(0, best[0] - a.r - b.r), best[1], best[2]];
}

export const box = (s: Shape): [number, number, number, number] => {
  const xs = s.pts.filter((_, i) => i % 2 === 0);
  const ys = s.pts.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs) - s.r, Math.min(...ys) - s.r, Math.max(...xs) + s.r, Math.max(...ys) + s.r];
};

/** Board directions, y down: N is towards y−, E towards x+. */
const DIRS = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'];
export function direction(dx: number, dy: number): string {
  if (Math.hypot(dx, dy) < 1e-6) return 'here';
  const a = Math.atan2(dy, dx);
  return DIRS[(Math.round(a / (Math.PI / 4)) + 8) % 8]!;
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * The neighbourhood of `centre` on board `b`. `copper`: its tracks and vias with their ids (drawn,
 * or the router's by the ids a takeover would give them). `layer`: only what is on that layer
 * (vias and through-hole pads are on every layer; a courtyard on F.Cu is a top part's).
 */
export function neighbourhood(
  b: BoardView,
  copper: { tracks: [Track, string][]; vias: [Via, string | undefined][] },
  centre: Centre,
  rMm: number,
  layer: CopperLayer | undefined,
  name: (netId: string) => string,
) {
  const on = (l: CopperLayer | CopperLayer[]) => !layer || (Array.isArray(l) ? l.includes(layer) : l === layer);
  const items: Item[] = [];
  for (const p of b.parts) {
    const own = centre.kind === 'pad' && centre.part === p.refdes;
    const side: CopperLayer = p.side === 'bottom' ? 'B.Cu' : 'F.Cu';
    if (on(side)) items.push({ info: { kind: 'courtyard', ref: p.refdes, side: p.side }, shapes: [{ pts: rect(p.courtyard.x, p.courtyard.y, p.courtyard.w, p.courtyard.h), r: 0 }], self: own });
    for (const pad of p.pads) {
      if (!pad.npth && !on(pad.layers)) continue;
      const self = own && centre.pad === pad;
      if (pad.npth) items.push({ info: { kind: 'hole', ref: `${p.refdes}.${pad.number}`, layer: 'through' }, shapes: [padShape(pad)], self });
      else items.push({ info: { kind: 'pad', ref: `${p.refdes}.${pad.number}`, ...(pad.netId ? { net: name(pad.netId) } : {}), layer: padLayer(pad) }, shapes: [padShape(pad)], self });
    }
  }
  for (const [t, id] of copper.tracks) {
    if (!on(t.layer)) continue;
    items.push({ info: { kind: 'track', id, net: name(t.netId), layer: t.layer, width: t.width }, shapes: trackShapes(t), self: centre.kind === 'track' && centre.track === t });
  }
  for (const [v, id] of copper.vias) {
    items.push({ info: { kind: 'via', ...(id ? { id } : v.group ? { group: v.group } : {}), net: name(v.netId), layer: 'through', size: v.pad }, shapes: [{ pts: [v.x, v.y], r: v.pad / 2 }], self: centre.kind === 'via' && centre.via === v });
  }
  for (const z of b.zones) {
    if (!on(z.layer)) continue;
    const shapes: Shape[] = [];
    const rects = zoneRects(z);
    for (let i = 0; i + 3 < rects.length; i += 4) shapes.push({ pts: rect(rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!), r: 0 });
    items.push({ info: { kind: 'pour', net: name(z.netId), layer: z.layer }, shapes });
  }
  for (const k of b.keepouts) {
    if (!k.layers.some((l) => on(l))) continue;
    items.push({ info: { kind: 'keepout', id: k.id, ...(k.name ? { name: k.name } : {}), layers: k.layers, forbid: k.forbid }, shapes: [{ pts: k.poly, r: 0 }] });
  }

  const cs: Shape[] =
    centre.kind === 'pad' ? [padShape(centre.pad)] : centre.kind === 'track' ? trackShapes(centre.track) : centre.kind === 'via' ? [{ pts: [centre.via.x, centre.via.y], r: centre.via.pad / 2 }] : [{ pts: [centre.x, centre.y], r: 0 }];
  // where directions are taken from: the pad's, the via's centre, the point; a track's nearest point
  const from = centre.kind === 'pad' ? [centre.pad.x, centre.pad.y] : centre.kind === 'via' ? [centre.via.x, centre.via.y] : centre.kind === 'point' ? [centre.x, centre.y] : undefined;
  const cbox = cs.map(box).reduce((a, x) => [Math.min(a[0], x[0]), Math.min(a[1], x[1]), Math.max(a[2], x[2]), Math.max(a[3], x[3])]);

  const found: { info: Record<string, unknown>; dist: number }[] = [];
  for (const it of items) {
    if (it.self) continue;
    let best: [number, number[], number[]] | undefined;
    for (const s of it.shapes) {
      const bx = box(s);
      // far outside the reach: skip without measuring
      if (bx[0] > cbox[2] + rMm || bx[2] < cbox[0] - rMm || bx[1] > cbox[3] + rMm || bx[3] < cbox[1] - rMm) continue;
      for (const c of cs) {
        const m = shapeDist(c, s);
        if (!best || m[0] < best[0]) best = m;
      }
    }
    if (!best || best[0] > rMm) continue;
    // direction: from the centre to the item's nearest point (from a track: its nearest point)
    let dir: string;
    if (from) {
      let nb: [number, number[], number[]] | undefined;
      for (const s of it.shapes) {
        const m = shapeDist({ pts: from, r: 0 }, { pts: s.pts, r: 0 });
        if (!nb || m[0] < nb[0]) nb = m;
      }
      dir = nb && nb[0] > 1e-6 ? direction(nb[2][0]! - from[0]!, nb[2][1]! - from[1]!) : 'here';
      // a track through the centre (one ending on the pad): the way it leaves, to its nearest point off the centre
      if (dir === 'here' && it.info.kind === 'track') {
        const pts = it.shapes.flatMap((s) => [[s.pts[0]!, s.pts[1]!], [s.pts[2] ?? s.pts[0]!, s.pts[3] ?? s.pts[1]!]]);
        const off = pts.map((p) => [p, Math.hypot(p[0]! - from[0]!, p[1]! - from[1]!)] as const).filter(([, d]) => d > 0.01).sort((a, b) => a[1] - b[1])[0];
        if (off) dir = direction(off[0][0]! - from[0]!, off[0][1]! - from[1]!);
      }
    } else dir = direction(best[2][0]! - best[1][0]!, best[2][1]! - best[1][1]!);
    found.push({ info: { ...it.info, dir, dist_mm: r3(best[0]) }, dist: best[0] });
  }
  found.sort((a, b) => a.dist - b.dist);
  const more = found.length - NEIGHBOURHOOD_CAP;
  return {
    items: found.slice(0, NEIGHBOURHOOD_CAP).map((f) => f.info),
    ...(more > 0 ? { more: `and ${more} more within ${rMm} mm: narrow with layer or a smaller r_mm` } : {}),
  };
}
