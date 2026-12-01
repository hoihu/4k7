/**
 * The copper ring round every plated hole, measured in the production files themselves, on every
 * copper layer, the way a fab house's CAM check does: in the board's checks as FAB.HOLE_RING
 * (fabdiag.ts). See docs/design/fab-check.md ("The ring round each plated hole").
 *
 * A hole in a round flash (a via's pad, a round through-hole pad) that nothing cleared after it is
 * measured exactly: the flash's radius less the hole's and their offset. Copper joined to the flash
 * (a track, a plane) does not count, as in a fab's annular-ring check. Any other copper (a plane, a
 * square or oval pad, a macro, a flash something cleared over) is drawn with netcheck.ts's raster on
 * a grid of RES (5 µm) round the hole, and sampled along rays out of the hole's wall, one per cell of
 * the wall's length: the ring is the shortest run of copper along a ray, to within one cell.
 */
import type { FabLimits } from '@4k7/schema';
import type { Box, DrillHit, FabSet } from './fabread.ts';
import { draw, islandsOf, type Grid, type NetDesign } from './netcheck.ts';

export interface RingFinding {
  /** RING: less copper round the hole than required; NO_PAD: no copper at the hole on that layer; OFFSET: the hole off its round pad's centre. */
  code: 'RING' | 'NO_PAD' | 'OFFSET';
  /** The copper layer, by the files' layer id (F.Cu, In1.Cu, B.Cu). */
  layer: string;
  /** The hole (a slot's start), in the files' coordinates (mm, y up), and its drill. */
  x: number;
  y: number;
  drill: number;
  /** RING: the narrowest copper round the hole (0 where the wall is not all in copper); OFFSET: the hole's distance from the pad's centre; NO_PAD: 0. mm. */
  measured: number;
  /** RING and NO_PAD: the ring the rule asks for; OFFSET: the offset taken as the files' rounding. mm. */
  required: number;
  /** Which limit holds: via (a design via, or a hole at no design pad) or pth (a hole at a design pad). */
  rule: 'via' | 'pth';
  /** Where the design is given: the hole's net, and its pad's name for a component hole. */
  net?: string;
  pad?: string;
}

/** The raster's cell (mm). */
const RES = 0.005;
/** A hole farther than this from its round pad's centre is OFFSET (mm): the drill file's 3 decimals round by 0.0007 at most. */
const OFFSET_TOL = 0.01;
/** A hole is at a design via or pad this close (mm). */
const MATCH = 0.01;

/** The hole's centre line (a round hole: a point) and radius. */
function line(h: DrillHit): [number, number, number, number] {
  const last = h.slot?.segs.at(-1);
  return last ? [h.slot!.x, h.slot!.y, last.x, last.y] : [h.x, h.y, h.x, h.y];
}

/** Points on the hole's wall with their outward normals, about one per cell of the wall reached out by `reach`. */
function wall(ax: number, ay: number, bx: number, by: number, r: number, reach: number): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  const len = Math.hypot(bx - ax, by - ay);
  const t = Math.atan2(by - ay, bx - ax);
  const n = Math.min(1440, Math.max(64, Math.ceil((Math.PI * (r + reach)) / RES)));
  // the two half circles round the ends (a round hole: one circle)
  for (const [cx, cy, from] of [[bx, by, t - Math.PI / 2], [ax, ay, t + Math.PI / 2]] as const)
    for (let i = 0; i < n; i++) {
      const a = from + (Math.PI * i) / n;
      out.push([cx + r * Math.cos(a), cy + r * Math.sin(a), Math.cos(a), Math.sin(a)]);
    }
  // a slot's straight sides
  const [ux, uy] = [Math.cos(t), Math.sin(t)];
  for (let s = RES; s < len; s += RES) for (const k of [1, -1]) out.push([ax + ux * s - k * uy * r, ay + uy * s + k * ux * r, -k * uy, k * ux]);
  return out;
}

const overlaps = (a: Box, b: Box) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

/**
 * Every plated hole of the set's drill files against every copper layer. `design` (in the files'
 * coordinates, as for checkFabSet) tells component holes from vias and names their nets; without
 * it every hole is held to the via ring. Findings by hole, then layer from the top.
 */
export function checkHoleRings(set: FabSet, limits: { viaRing: number; pthRing: number }, design?: NetDesign): RingFinding[] {
  const layers = set.files.filter((f) => f.layer.kind === 'copper').sort((a, b) => (a.layer.order ?? 99) - (b.layer.order ?? 99));
  const holes = set.files.filter((f) => f.layer.kind === 'drill' && f.layer.plated !== false).flatMap((f) => f.holes.filter((h) => h.plated !== false));
  const out: RingFinding[] = [];
  for (const h of holes) {
    const [ax, ay, bx, by] = line(h);
    const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
    const r = h.d / 2;
    const via = design?.vias.find((v) => Math.hypot(v.x - mx, v.y - my) < MATCH);
    const pad = via ? undefined : design?.pads.find((p) => p.drill && Math.hypot(p.x - mx, p.y - my) < MATCH);
    const rule = pad ? 'pth' : 'via';
    const required = pad ? limits.pthRing : limits.viaRing;
    const who = { rule, ...((via?.net ?? pad?.net) ? { net: (via?.net ?? pad?.net)! } : {}), ...(pad ? { pad: pad.name } : {}) } as const;
    const finding = (code: RingFinding['code'], layer: string, measured: number, req = required) => out.push({ code, layer, x: h.x, y: h.y, drill: h.d, measured, required: req, ...who });
    const reach = r + required + 3 * RES;
    const box: Box = [Math.min(ax, bx) - reach, Math.min(ay, by) - reach, Math.max(ax, bx) + reach, Math.max(ay, by) + reach];
    for (const f of layers) {
      const id = f.layer.id;
      const near = f.objects.filter((o) => overlaps(o.box, box));
      // a round flash round a round hole, nothing cleared over it: exact
      let i = h.slot ? -1 : near.length - 1;
      for (; i >= 0; i--) {
        const o = near[i]!;
        const s = o.parts[0]!.shape;
        if (o.dark && o.kind === 'flash' && o.parts.length === 1 && !o.parts[0]!.off && s.k === 'circle' && Math.hypot(s.x - h.x, s.y - h.y) < s.r) break;
      }
      const flash = i >= 0 ? near[i]! : null;
      if (flash && !near.slice(i + 1).some((o) => !o.dark && overlaps(o.box, flash.box))) {
        const s = flash.parts[0]!.shape as { x: number; y: number; r: number };
        const e = Math.hypot(s.x - h.x, s.y - h.y);
        if (e > OFFSET_TOL) finding('OFFSET', id, e, OFFSET_TOL);
        const ring = Math.max(0, s.r - r - e);
        if (ring < required - 1e-9) finding('RING', id, ring);
        continue;
      }
      if (!near.length) {
        finding('NO_PAD', id, 0);
        continue;
      }
      // anything else: the copper round the hole on the raster, ray by ray
      const g: Grid = { x0: box[0], y0: box[1], W: Math.ceil((box[2] - box[0]) / RES), H: Math.ceil((box[3] - box[1]) / RES), res: RES };
      const px = draw(g, near);
      const at = (x: number, y: number) => {
        const [ci, cj] = [Math.floor((x - g.x0) / RES), Math.floor((y - g.y0) / RES)];
        return ci >= 0 && cj >= 0 && ci < g.W && cj < g.H && px[cj * g.W + ci] === 1;
      };
      const steps = Math.ceil(required / RES) + 1;
      let [ring, touched] = [Infinity, false];
      for (const [wx, wy, nx, ny] of wall(ax, ay, bx, by, r, required)) {
        let k = 0;
        while (k < steps && at(wx + nx * (k + 0.5) * RES, wy + ny * (k + 0.5) * RES)) k++;
        if (k > 0) touched = true;
        ring = Math.min(ring, k * RES);
      }
      if (!touched) finding('NO_PAD', id, 0);
      else if (ring < required - 1e-9) finding('RING', id, ring);
    }
  }
  return out;
}

/** As a RingFinding; measured: the wall to the nearest copper not joined to the hole, to within one cell; required: the limit (mm). */
export interface ClearanceFinding extends Omit<RingFinding, 'code'> {
  /** HOLE_COPPER: copper not joined to the hole closer to its wall than the rule asks. */
  code: 'HOLE_COPPER';
}

/** The hole-to-copper limit where the profile gives none (mm): KiCad's default. */
const HOLE_COPPER = 0.25;
/** How far past the measured reach the raster goes (mm), so a hole's own copper (thermal spokes, its plane) is joined to it there. */
const JOIN = 0.5;

/**
 * Every plated hole's wall against copper not joined to it, on every copper layer: an inner plane
 * whose antipad is cut round the pad rather than the drill comes this close to the hole. Inner
 * layers are held to `holeToCopperInner` (a via) or `pthToCopperInner` (a hole at a design pad),
 * outer ones to `viaHoleToTrack` / `pthHoleToTrack`; absent, HOLE_COPPER. Copper is the hole's own
 * where it is joined, within the raster round the hole (JOIN past the limit), to the copper at the
 * wall or to a pad or via of the hole's net in the design; anything else counts as another net's.
 * Findings by hole, then layer from the top, one per layer: its nearest copper.
 */
export function checkHoleClearance(set: FabSet, limits: Pick<FabLimits, 'holeToCopperInner' | 'pthToCopperInner' | 'viaHoleToTrack' | 'pthHoleToTrack'>, design?: NetDesign): ClearanceFinding[] {
  const layers = set.files.filter((f) => f.layer.kind === 'copper').sort((a, b) => (a.layer.order ?? 99) - (b.layer.order ?? 99));
  const holes = set.files.filter((f) => f.layer.kind === 'drill' && f.layer.plated !== false).flatMap((f) => f.holes.filter((h) => h.plated !== false));
  const out: ClearanceFinding[] = [];
  for (const h of holes) {
    const [ax, ay, bx, by] = line(h);
    const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
    const r = h.d / 2;
    const via = design?.vias.find((v) => Math.hypot(v.x - mx, v.y - my) < MATCH);
    const pad = via ? undefined : design?.pads.find((p) => p.drill && Math.hypot(p.x - mx, p.y - my) < MATCH);
    const net = via?.net ?? pad?.net ?? undefined;
    const rule = pad ? 'pth' : 'via';
    const who = { rule, ...(net ? { net } : {}), ...(pad ? { pad: pad.name } : {}) } as const;
    for (const f of layers) {
      const inner = f.layer.side === 'inner';
      const required = (pad ? (inner ? limits.pthToCopperInner : limits.pthHoleToTrack) : inner ? limits.holeToCopperInner : limits.viaHoleToTrack) ?? HOLE_COPPER;
      const reach = r + required + 3 * RES;
      const near: Box = [Math.min(ax, bx) - reach, Math.min(ay, by) - reach, Math.max(ax, bx) + reach, Math.max(ay, by) + reach];
      const box: Box = [near[0] - JOIN, near[1] - JOIN, near[2] + JOIN, near[3] + JOIN];
      const objects = f.objects.filter((o) => overlaps(o.box, box));
      if (!objects.some((o) => o.dark && overlaps(o.box, near))) continue;
      const g: Grid = { x0: box[0], y0: box[1], W: Math.ceil((box[2] - box[0]) / RES), H: Math.ceil((box[3] - box[1]) / RES), res: RES };
      const isl = islandsOf(g, draw(g, objects));
      const rays = wall(ax, ay, bx, by, r, required);
      // the hole's own copper: at its wall, and where the design has a pad or via of its net
      const own = new Set(rays.map(([wx, wy, nx, ny]) => isl.at(wx + nx * 0.5 * RES, wy + ny * 0.5 * RES)));
      if (net) for (const p of [...(design?.vias ?? []), ...(design?.pads ?? []).filter((p) => p.layers.includes(f.layer.id))]) if (p.net === net) own.add(isl.at(p.x, p.y));
      own.add(-1);
      const steps = Math.ceil(required / RES);
      let gap = Infinity;
      for (const [wx, wy, nx, ny] of rays)
        for (let k = 0; k < Math.min(steps, gap / RES); k++)
          if (!own.has(isl.at(wx + nx * (k + 0.5) * RES, wy + ny * (k + 0.5) * RES))) {
            gap = (k + 0.5) * RES;
            break;
          }
      if (gap < required - RES / 2 - 1e-9) out.push({ code: 'HOLE_COPPER', layer: f.layer.id, x: h.x, y: h.y, drill: h.d, measured: gap, required, ...who });
    }
  }
  return out;
}

/** A via in a pad the files do not list as filled: its hole, the layers where a pad's copper or mask opening takes it in, and that pad. */
export interface ViaPadFinding {
  x: number;
  y: number;
  drill: number;
  /** Outer copper and mask layers (F.Cu, F.Mask, …) where the hole is in a pad. */
  layers: string[];
  net?: string;
  /** The design's pad there, by name ("C1.1"). */
  pad?: string;
}

/**
 * Every via hole of the set (a plated hole at no design pad) that lies in a pad's copper on an outer
 * layer or in a mask opening, and is not in `filled` (the filled-vias list, readFilledVias): the fab
 * leaves it open and the joint's solder runs down it. A via's own round pad does not count. See
 * docs/design/fab-rules.md (Via-in-pad).
 */
export function checkViasInPads(set: FabSet, filled: { x: number; y: number }[], design?: NetDesign): ViaPadFinding[] {
  const layers = [...set.files.filter((f) => f.layer.kind === 'copper' && f.layer.side !== 'inner'), ...set.files.filter((f) => f.layer.kind === 'mask' && f.layer.id.endsWith('.Mask'))];
  const holes = set.files.filter((f) => f.layer.kind === 'drill' && f.layer.plated !== false).flatMap((f) => f.holes.filter((h) => h.plated !== false && !h.slot));
  const out: ViaPadFinding[] = [];
  for (const h of holes) {
    if (filled.some((v) => Math.hypot(v.x - h.x, v.y - h.y) < MATCH)) continue;
    if (design?.pads.some((p) => p.drill && Math.hypot(p.x - h.x, p.y - h.y) < MATCH)) continue;
    const via = design?.vias.find((v) => Math.hypot(v.x - h.x, v.y - h.y) < MATCH);
    const r = h.d / 2;
    const box: Box = [h.x - r, h.y - r, h.x + r, h.y + r];
    const res = h.d / 16;
    const g: Grid = { x0: box[0], y0: box[1], W: 16, H: 16, res };
    const where: string[] = [];
    for (const f of layers) {
      // the pads (flashes) over the hole, less the via's own round pad
      const pads = f.objects.filter((o) => {
        if (!o.dark || o.kind !== 'flash' || !overlaps(o.box, box)) return false;
        const s = o.parts[0]!.shape;
        return !(f.layer.kind === 'copper' && o.parts.length === 1 && s.k === 'circle' && Math.hypot(s.x - h.x, s.y - h.y) < MATCH && (!via || Math.abs(2 * s.r - via.pad) < MATCH));
      });
      if (!pads.length) continue;
      const px = draw(g, pads);
      let hit = false;
      for (let j = 0; j < 16 && !hit; j++) for (let i = 0; i < 16 && !hit; i++) hit = px[j * 16 + i] === 1 && Math.hypot((i + 0.5) * res - r, (j + 0.5) * res - r) < r - res / 2;
      if (hit) where.push(f.layer.id);
    }
    if (!where.length) continue;
    const pad = design?.pads
      .filter((p) => where.some((l) => p.layers.includes(l) || p.layers.includes(l.replace('Mask', 'Cu'))) && Math.abs(p.x - h.x) <= p.w / 2 + r && Math.abs(p.y - h.y) <= p.h / 2 + r)
      .sort((a, b) => Math.hypot(a.x - h.x, a.y - h.y) - Math.hypot(b.x - h.x, b.y - h.y))[0];
    out.push({ x: h.x, y: h.y, drill: h.d, layers: where, ...(via?.net ? { net: via.net } : {}), ...(pad ? { pad: pad.name } : {}) });
  }
  return out;
}
