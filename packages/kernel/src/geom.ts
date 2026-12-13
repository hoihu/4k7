/** Plain geometry the kernel's modules share: boxes, polylines as flat x, y lists, distances to segments. */
import { r3, type Rect, type Track, type TrackCap, type TrackTaper } from '@4k7/schema';

export { r3 } from '@4k7/schema';

/** Whether a via of radius r at (x, y) reaches into the box round a part's pads (under its body). */
export function underBody(part: { pads: readonly { x: number; y: number; w: number; h: number }[] }, x: number, y: number, r: number): boolean {
  const xs = part.pads.flatMap((p) => [p.x - p.w / 2, p.x + p.w / 2]);
  const ys = part.pads.flatMap((p) => [p.y - p.h / 2, p.y + p.h / 2]);
  return x > Math.min(...xs) - r && x < Math.max(...xs) + r && y > Math.min(...ys) - r && y < Math.max(...ys) + r;
}

/** A drop via further than this off the pad's edge (mm) is on a stub DRC.BULK_CAP_VIAS names. */
export const BULK_CAP_STUB = 1;

/**
 * Whether a via of net `netId` (radius r at x, y) stands beside a pad of that net on the part: its
 * centre within `stub` mm of the pad's edge, not under the part's body. The route helper drops a
 * bulk cap's pad there, in the courtyard's margin (docs/design/layout.md, issue #409).
 */
export function besideOwnPad(part: { pads: readonly { x: number; y: number; w: number; h: number; netId?: string | null }[] }, x: number, y: number, r: number, netId: string, stub: number): boolean {
  if (underBody(part, x, y, r)) return false;
  return part.pads.some((p) => p.netId === netId && Math.hypot(Math.max(Math.abs(x - p.x) - p.w / 2, 0), Math.max(Math.abs(y - p.y) - p.h / 2, 0)) <= stub + 1e-6);
}

/** A segment: x0, y0, x1, y1. */
export type Seg = [number, number, number, number];

/** Whether two boxes share more than an edge. */
export const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** A box with this much more on every side. */
export const grow = (r: Rect, by: number): Rect => ({ x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by });

/** A flat polyline's segments. */
export function segmentsOf(pts: number[]): Seg[] {
  const out: Seg[] = [];
  for (let q = 0; q + 3 < pts.length; q += 2) out.push([pts[q]!, pts[q + 1]!, pts[q + 2]!, pts[q + 3]!]);
  return out;
}

/**
 * A simple polygon (flat x, y list, either winding; a closing repeat of the first point is
 * dropped) cut into triangles, each a flat list of 3 corners (ear clipping). For a filled polygon
 * of copper (Track.fill) as convex pieces.
 */
export function triangles(pts: number[]): number[][] {
  const v: [number, number][] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) v.push([pts[i]!, pts[i + 1]!]);
  if (v.length > 3 && v[0]![0] === v.at(-1)![0] && v[0]![1] === v.at(-1)![1]) v.pop();
  let area = 0;
  for (let i = 0; i < v.length; i++) area += v[i]![0] * v[(i + 1) % v.length]![1] - v[(i + 1) % v.length]![0] * v[i]![1];
  if (area < 0) v.reverse();
  const cross = (a: [number, number], b: [number, number], c: [number, number]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const out: number[][] = [];
  for (let guard = 0; v.length > 3 && guard < 10000; guard++) {
    let cut = false;
    for (let i = 0; i < v.length; i++) {
      const [a, b, c] = [v[(i + v.length - 1) % v.length]!, v[i]!, v[(i + 1) % v.length]!];
      if (cross(a, b, c) <= 1e-12) continue;
      // an ear: no other corner inside (or on) the triangle
      if (v.some((p) => p !== a && p !== b && p !== c && cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0)) continue;
      out.push([...a, ...b, ...c]);
      v.splice(i, 1);
      cut = true;
      break;
    }
    if (!cut) v.splice(v.findIndex((_, i) => Math.abs(cross(v[(i + v.length - 1) % v.length]!, v[i]!, v[(i + 1) % v.length]!)) <= 1e-12), 1);
  }
  if (v.length === 3) out.push(v.flat());
  return out;
}

/** A flat polyline, back to front. */
export function reversePts(pts: number[]): number[] {
  const out: number[] = [];
  for (let i = pts.length - 2; i >= 0; i -= 2) out.push(pts[i]!, pts[i + 1]!);
  return out;
}

/** A flat polyline's length. */
export function polyLength(pts: number[]): number {
  let len = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) len += Math.hypot(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!);
  return len;
}

/** Whether (x, y) lies on the segment, ends included. */
export function onSegment(x: number, y: number, x1: number, y1: number, x2: number, y2: number): boolean {
  if (x < Math.min(x1, x2) || x > Math.max(x1, x2) || y < Math.min(y1, y2) || y > Math.max(y1, y2)) return false;
  return (x2 - x1) * (y - y1) === (y2 - y1) * (x - x1);
}

/** Distance from a point to the segment a–b. */
export function pointSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** The distance to the segment a–b, as a function of the point (for many points). */
export function segDist(ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  return (x: number, y: number) => {
    const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
  };
}

/** The shortest distance between two segments. */
export function segSegDist(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const ccw = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = ccw(cx, cy, dx, dy, ax, ay);
  const d2 = ccw(cx, cy, dx, dy, bx, by);
  const d3 = ccw(ax, ay, bx, by, cx, cy);
  const d4 = ccw(ax, ay, bx, by, dx, dy);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(pointSegDist(ax, ay, cx, cy, dx, dy), pointSegDist(bx, by, cx, cy, dx, dy), pointSegDist(cx, cy, ax, ay, bx, by), pointSegDist(dx, dy, ax, ay, bx, by));
}

/** A drawn track's or via's id (the router's copper has none). */
/**
 * A neck zone round a pad too small for a track of width w (mm): the router narrows the track only
 * this close to the pad, 1 mm or twice the width (see docs/design/layout.md §5.7).
 */
export const neckReach = (w: number) => Math.max(1, 2 * w);

export const idOf = (x: object): string | undefined => (x as { id?: string }).id;

/**
 * Tracks from index `from` on, less the stretches that run along a track of the same net and
 * layer at least as wide (on its centre line, overlapping it): copper laid twice is laid once, the
 * rest of such a track meeting that one where it leaves it. Of two equally wide, the later gives
 * way. Tracks before `from`, locked ones and drawn ones (with an id) stay as they are; what is left
 * of a trimmed track keeps its fields. See docs/design/layout.md §5.8.
 */
export function trimOverlaps<T extends Track>(tracks: T[], from: number): T[] {
  const EPS = 1e-3;
  const out: T[] = tracks.slice(0, from);
  // the tracks of each net and layer, by index
  const alike = new Map<string, number[]>();
  tracks.forEach((t, j) => {
    const key = `${t.netId} ${t.layer}`;
    (alike.get(key) ?? alike.set(key, []).get(key)!).push(j);
  });
  for (let i = from; i < tracks.length; i++) {
    const b = tracks[i]!;
    if (b.locked || 'id' in b) {
      out.push(b);
      continue;
    }
    // the segments that cover b's copper: of the same net and layer, wider, or as wide and before it
    const cover: Seg[] = [];
    for (const j of alike.get(`${b.netId} ${b.layer}`)!) {
      const a = tracks[j]!;
      if (j !== i && (a.width > b.width + 1e-9 || (Math.abs(a.width - b.width) <= 1e-9 && j < i))) cover.push(...segmentsOf(a.pts));
    }
    if (!cover.length) {
      out.push(b);
      continue;
    }
    // per segment of b, the stretches (0…1 along it) no collinear segment of those covers
    const pieces: number[][] = [];
    let trimmed = false;
    for (const [ax, ay, bx, by] of segmentsOf(b.pts)) {
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 1e-9) continue;
      const [ux, uy] = [(bx - ax) / len, (by - ay) / len];
      const off = (x: number, y: number) => Math.abs((x - ax) * uy - (y - ay) * ux);
      const along = (x: number, y: number) => ((x - ax) * ux + (y - ay) * uy) / len;
      const covered: [number, number][] = [];
      for (const [cx, cy, dx, dy] of cover) {
        if (off(cx, cy) > EPS || off(dx, dy) > EPS) continue;
        const [s0, s1] = [along(cx, cy), along(dx, dy)].sort((p, q) => p - q) as [number, number];
        const [lo, hi] = [Math.max(0, s0), Math.min(1, s1)];
        if ((hi - lo) * len > EPS) covered.push([lo, hi]);
      }
      covered.sort((p, q) => p[0] - q[0]);
      let at = 0;
      const keep: [number, number][] = [];
      for (const [lo, hi] of covered) {
        if (lo > at) keep.push([at, lo]);
        at = Math.max(at, hi);
      }
      if (at < 1) keep.push([at, 1]);
      if (covered.length) trimmed = true;
      for (const [lo, hi] of keep) {
        if ((hi - lo) * len <= EPS) continue;
        const p = [ax + (bx - ax) * lo, ay + (by - ay) * lo, ax + (bx - ax) * hi, ay + (by - ay) * hi].map(r3);
        const last = pieces.at(-1);
        // (a piece going on from where the one before ended: the same polyline)
        if (last && Math.abs(last.at(-2)! - p[0]!) < 1e-6 && Math.abs(last.at(-1)! - p[1]!) < 1e-6) last.push(p[2]!, p[3]!);
        else pieces.push(p);
      }
    }
    if (!trimmed) {
      out.push(b);
      continue;
    }
    for (const pts of pieces) out.push({ ...b, pts });
  }
  return out;
}

/**
 * A width change at a track's end: where `t` meets the end of a thinner track of its net on its
 * layer (and of no track as wide), its end is cut square, so no round bubble sticks out round the
 * thinner one; where a wider one ends at one of its ends, that one's end is (unless something as wide
 * as it ends there too). Sets `t.caps`, and those of `others` it changes (it is not among them):
 * their ids. See docs/design/layout.md.
 */
export function squareSteps(others: (Track & { id?: string })[], t: Track): string[] {
  const near = (x: number, y: number, u: Track, i: number) => Math.hypot(u.pts[i]! - x, u.pts[i + 1]! - y) < 1e-6;
  const endsAt = (x: number, y: number) => others.flatMap((u) => (u.netId !== t.netId || u.layer !== t.layer || u.fill || u.pts.length < 4 ? [] : [0, u.pts.length - 2].filter((i) => near(x, y, u, i)).map((i) => ({ u, end: i === 0 ? 0 : 1 }))));
  const square = (u: Track, end: number) => {
    const caps: [TrackCap, TrackCap] = [...(u.caps ?? ['round', 'round'])];
    caps[end] = 'square';
    u.caps = caps;
  };
  const changed: string[] = [];
  [0, t.pts.length - 2].forEach((i, end) => {
    const [x, y] = [t.pts[i]!, t.pts[i + 1]!];
    const at = endsAt(x, y);
    if (!at.length) return;
    if (at.every(({ u }) => u.width < t.width - 1e-9)) square(t, end);
    const widest = at.reduce((m, { u }) => Math.max(m, u.width), t.width);
    const wide = at.filter(({ u }) => u.width >= widest - 1e-9);
    // the one widest there, wider than this one
    if (wide.length === 1 && widest > t.width + 1e-9 && wide[0]!.u.caps?.[wide[0]!.end] !== 'square') {
      square(wide[0]!.u, wide[0]!.end);
      changed.push(wide[0]!.u.id ?? 'a track');
    }
  });
  return changed;
}

/**
 * draw_track / edit_copper taper_mm: at each end of `t` where tracks of its net on its layer end
 * too and one is the widest there, that one narrows over its last `mm` (at most its end piece) to
 * the width of the next widest (Track.taper): a trapezoid instead of a step or a round bubble. mm 0
 * takes the tapers at `t`'s ends away. `others` must not hold `t`. What it did, per track tapered.
 * See docs/design/layout.md (drawn copper).
 */
export function taperSteps(others: (Track & { id?: string })[], t: Track & { id?: string }, mm: number): { id: string; mm: number; from: number; to: number }[] {
  const near = (x: number, y: number, u: Track, i: number) => Math.hypot(u.pts[i]! - x, u.pts[i + 1]! - y) < 1e-6;
  const done: { id: string; mm: number; from: number; to: number }[] = [];
  const set = (u: Track & { id?: string }, end: 0 | 1, taper: TrackTaper | undefined) => {
    const rest = (u.taper ?? []).filter((x) => x.end !== end);
    if (taper) rest.push(taper);
    if (rest.length) u.taper = rest;
    else delete u.taper;
  };
  // (a filled polygon, Track.fill, has no ends: it neither tapers nor is tapered to)
  if (t.fill) return done;
  ([0, 1] as const).forEach((end) => {
    const i = end === 0 ? 0 : t.pts.length - 2;
    const [x, y] = [t.pts[i]!, t.pts[i + 1]!];
    const at = [{ u: t, end }, ...others.flatMap((u) => (u.netId !== t.netId || u.layer !== t.layer || u.fill || u.pts.length < 4 ? [] : ([0, 1] as const).filter((e) => near(x, y, u, e === 0 ? 0 : u.pts.length - 2)).map((e) => ({ u, end: e }))))];
    if (at.length < 2) return;
    if (mm <= 0) {
      for (const a of at) if (a.u.taper?.some((x) => x.end === a.end)) set(a.u, a.end, undefined);
      return;
    }
    const byWidth = [...at].sort((a, b) => b.u.width - a.u.width);
    const [wide, next] = [byWidth[0]!, byWidth[1]!];
    if (wide.u.width - next.u.width < 1e-9) return;
    // (along its end piece, no further)
    const p = wide.u.pts;
    const k = wide.end === 0 ? 0 : p.length - 2;
    const j = wide.end === 0 ? 2 : p.length - 4;
    const len = r3(Math.min(mm, Math.hypot(p[j]! - p[k]!, p[j + 1]! - p[k + 1]!)));
    set(wide.u, wide.end, { end: wide.end, mm: len, to: next.u.width });
    done.push({ id: wide.u.id ?? 'a track', mm: len, from: wide.u.width, to: next.u.width });
  });
  return done;
}
