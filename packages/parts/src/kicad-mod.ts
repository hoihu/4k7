/**
 * A KiCad footprint (`.kicad_mod`, KiCad 6 to 10's `footprint`, KiCad 5's `module`) read into a 4k7
 * package: its pads as an explicit land pattern (mm, top view, y down, origin at the body centre, as
 * footprint.ts has them), its body from the fabrication outline and its courtyard. And the check of
 * such a footprint against the part's pins and the datasheet's package, so a pad that disagrees with
 * the datasheet is flagged. See docs/ROADMAP.md (X3).
 *
 * KiCad's footprint frame is the board's: mm, y down, seen from the top, so coordinates carry over;
 * only the origin moves (many connectors have it on pin 1). A pad's angle turns it counter-clockwise
 * on screen; a quarter turn swaps its width and height (and its slot's).
 */
import { padPins, r3, type IngestIssue, type LandPad, type PackageInfo } from '@4k7/schema';
import { footprintFor, toTopView, type Footprint, type Pad } from './footprint.ts';
import { child, children, head, num, parseSexpr, text, type SNode } from './kicad-sexpr.ts';

/** A hole without a pin: a non-plated mounting hole, or a plated one without a number. */
export interface KicadHole {
  x: number;
  y: number;
  drill: number;
  slot?: { w: number; h: number };
  plated: boolean;
}

export interface ParsedKicadMod {
  name: string;
  /** Which top-level form the file used: KiCad 6–10 `footprint` or KiCad 5 `module`. */
  format: 'footprint' | 'module';
  description?: string;
  tags: string[];
  /** As the file says (`attr`), else from its pads. */
  attr: 'smd' | 'through_hole';
  /** The KiCad point that is 4k7's origin (the body centre): 4k7 = KiCad − originOffset. */
  originOffset: { x: number; y: number };
  packageInfo: PackageInfo;
  footprint: Footprint;
  mountingHoles: KicadHole[];
  /** What was read differently from the file, or left out of it. */
  notes: string[];
}

export type KicadModResult = { ok: true; mod: ParsedKicadMod } | { ok: false; reason: string };

interface RawPad {
  number: string;
  x: number;
  y: number;
  w: number;
  h: number;
  shape: 'rect' | 'round';
  drill?: number;
  slot?: { w: number; h: number };
  also?: string[];
}

type Box = { x0: number; y0: number; x1: number; y1: number };

const EPS = 1e-3;
const SILK = new Set(['F.SilkS', 'F.Silkscreen']);
const FAB = new Set(['F.Fab']);
const CRTYD = new Set(['F.CrtYd', 'F.Courtyard']);
const ROUND_SHAPES = new Set(['circle', 'oval']);
const RECT_SHAPES = new Set(['rect', 'roundrect']);

const norm360 = (a: number) => ((a % 360) + 360) % 360;
const fmt = (v: number) => String(r3(v)).replace('-', '−');

/** Read a `.kicad_mod` file. Never throws: a file that is not a footprint gives a reason. */
export function parseKicadMod(source: string): KicadModResult {
  let nodes: SNode[];
  try {
    nodes = parseSexpr(source);
  } catch (e) {
    return { ok: false, reason: `not a KiCad footprint file: ${(e as Error).message}` };
  }
  const root = nodes.find((n): n is SNode[] => head(n) === 'footprint' || head(n) === 'module');
  if (!root) {
    const h = nodes.map(head).find(Boolean);
    return { ok: false, reason: h ? `not a KiCad footprint: the file holds a "${h}", not a "footprint" or "module"` : 'not a KiCad footprint: no "(footprint …)" or "(module …)" in the file' };
  }
  try {
    return convert(root);
  } catch (e) {
    return { ok: false, reason: `the footprint could not be read: ${(e as Error).message}` };
  }
}

function convert(root: SNode[]): KicadModResult {
  const format = root[0] as 'footprint' | 'module';
  const name = text(root[1]) ?? '';
  if (!name || Array.isArray(root[1])) return { ok: false, reason: `the ${format} has no name` };
  const notes: string[] = [];
  const description = text(child(root, 'descr')?.[1]);
  const tags = (text(child(root, 'tags')?.[1]) ?? '').split(/\s+/).filter(Boolean);
  const attrNode = child(root, 'attr');
  const layer = text(child(root, 'layer')?.[1]);
  if (layer && layer !== 'F.Cu') notes.push(`The footprint is drawn on ${layer}; read as seen from the top.`);

  /* ---- pads ---- */
  const raw: RawPad[] = [];
  const holes: KicadHole[] = [];
  let pasteOnly = 0;
  for (const p of children(root, 'pad')) {
    const number = text(p[1]) ?? '';
    const type = text(p[2]) ?? '';
    const kshape = text(p[3]) ?? '';
    const at = child(p, 'at');
    const size = child(p, 'size');
    const x = num(at, 1);
    const y = num(at, 2);
    const angle = norm360(num(at, 3) ?? 0);
    let w = num(size, 1);
    let h = num(size, 2) ?? w;
    const label = number ? `pad ${number}` : 'an unnumbered pad';
    if (x === undefined || y === undefined) throw new Error(`${label} has no position (at x y)`);
    const layers = (child(p, 'layers') ?? []).slice(1).map((l) => text(l) ?? '');
    const quarter = angle === 90 || angle === 270;
    if (angle % 90 !== 0) notes.push(`${cap(label)} is turned ${r3(angle)}°; taken unturned.`);

    // the hole: round, or a slot (drill oval w h) in the pad's frame
    const dn = child(p, 'drill');
    let drill: number | undefined;
    let slot: { w: number; h: number } | undefined;
    if (dn) {
      const oval = dn[1] === 'oval';
      const a = num(dn, oval ? 2 : 1);
      const b = num(dn, oval ? 3 : 2);
      if (a !== undefined && a > 0) {
        if (oval && b !== undefined && Math.abs(a - b) > EPS) slot = quarter ? { w: b, h: a } : { w: a, h: b };
        drill = slot ? Math.min(slot.w, slot.h) : a;
      }
      const off = child(dn, 'offset');
      if (off && (Math.abs(num(off, 1) ?? 0) > EPS || Math.abs(num(off, 2) ?? 0) > EPS)) notes.push(`${cap(label)}: its drill is offset in the pad; taken at the pad centre.`);
    }

    if (type === 'np_thru_hole') {
      if (drill === undefined) drill = Math.min(w ?? 0, h ?? 0) || undefined;
      if (drill) holes.push({ x, y, drill, ...(slot ? { slot } : {}), plated: false });
      continue;
    }
    if (type !== 'smd' && type !== 'thru_hole' && type !== 'connect') throw new Error(`${label} has an unknown type "${type}"`);
    if (w === undefined || h === undefined || w <= 0 || h <= 0) throw new Error(`${label} has no size`);
    const copper = type === 'thru_hole' || layers.some((l) => l === 'F.Cu' || l === '*.Cu' || l === 'F&B.Cu');
    if (!copper) {
      if (layers.some((l) => l === 'B.Cu')) notes.push(`${cap(label)} is on the bottom copper only; left out.`);
      else pasteOnly++;
      continue;
    }
    if (type === 'thru_hole' && !drill) throw new Error(`${label} is through-hole but has no drill`);
    if (!number) {
      if (type === 'thru_hole') {
        holes.push({ x, y, drill: drill!, ...(slot ? { slot } : {}), plated: true });
        notes.push(`A plated hole without a number at (${fmt(x)}, ${fmt(y)}) is taken as a mounting hole, not a pin.`);
      } else notes.push(`An unnumbered copper pad at (${fmt(x)}, ${fmt(y)}) (a fiducial or a heat spreader) is left out: it is no pin.`);
      continue;
    }
    if (quarter) [w, h] = [h, w];
    let shape: 'rect' | 'round';
    if (ROUND_SHAPES.has(kshape)) shape = 'round';
    else {
      shape = 'rect';
      if (!RECT_SHAPES.has(kshape)) notes.push(`${cap(label)}: KiCad's ${kshape || 'unnamed'} shape is taken as its ${fmt(w)} × ${fmt(h)} mm rectangle.`);
    }
    raw.push({ number, x, y, w, h, shape, ...(drill ? { drill } : {}), ...(slot ? { slot } : {}) });
  }
  if (pasteOnly) notes.push(`${pasteOnly} pad(s) without copper (paste or mask openings) left out.`);
  if (holes.some((h) => !h.plated)) notes.push(`${holes.filter((h) => !h.plated).length} non-plated hole(s) kept as mounting holes, not pins.`);
  const pads = mergePads(raw, notes);
  if (!pads.length) return { ok: false, reason: `the footprint ${name} has no numbered pads` };

  /* ---- body, origin, courtyard ---- */
  const graphics = readGraphics(root);
  let body = outline(graphics.filter((g) => FAB.has(g.layer)));
  if (!body) {
    body = outline(graphics.filter((g) => SILK.has(g.layer)));
    if (body) notes.push('No fabrication outline (F.Fab); the body is taken from the silkscreen.');
  }
  const padBox = pads.reduce<Box>((b, p) => grow(grow(b, p.x - p.w / 2, p.y - p.h / 2), p.x + p.w / 2, p.y + p.h / 2), empty());
  const centre = body ? body.centre : { x: (padBox.x0 + padBox.x1) / 2, y: (padBox.y0 + padBox.y1) / 2 };
  const ox = r3(centre.x) || 0;
  const oy = r3(centre.y) || 0;
  if (ox || oy) notes.push(`The origin is moved to the ${body ? 'body' : 'pads\''} centre, (${fmt(ox)}, ${fmt(oy)}) in KiCad's frame.`);
  const sx = (v: number) => r3(v - ox) || 0;
  const sy = (v: number) => r3(v - oy) || 0;

  const land: LandPad[] = pads.map((p) => ({
    number: p.number,
    x: sx(p.x),
    y: sy(p.y),
    w: r3(p.w),
    h: r3(p.h),
    shape: p.shape,
    ...(p.slot ? { slot: [r3(p.slot.w), r3(p.slot.h)] as [number, number] } : p.drill ? { drill: r3(p.drill) } : {}),
    ...(p.also?.length ? { also: p.also } : {}),
  }));
  const pins = new Set(land.flatMap((p) => padPins(p)));
  const hasHole = land.some((p) => p.drill || p.slot);
  const packageInfo: PackageInfo = {
    name,
    family: 'other',
    pins: pins.size,
    pads: land,
    pads_view: 'top',
    ...(body ? { body_mm: body.round ? [r3(body.w), r3(body.w)] : [r3(body.w), r3(body.h)] } : {}),
    ...(body?.round ? { body_shape: 'round' as const } : {}),
  };
  const fp = footprintFor(packageInfo);
  if (!fp.ok) return { ok: false, reason: `the footprint ${name} does not make a 4k7 land pattern: ${fp.reason}` };
  const footprint = fp.footprint;

  const crt = bbox(graphics.filter((g) => CRTYD.has(g.layer)));
  if (crt) {
    const hx = Math.max(Math.abs(sx(crt.x0)), Math.abs(sx(crt.x1)));
    const hy = Math.max(Math.abs(sy(crt.y0)), Math.abs(sy(crt.y1)));
    if (Math.abs(sx(crt.x0) + sx(crt.x1)) > 0.1 || Math.abs(sy(crt.y0) + sy(crt.y1)) > 0.1) notes.push('The courtyard is not centred on the body; widened to a centred one that covers it.');
    footprint.courtyard = { w: r3(2 * hx), h: r3(2 * hy) };
  } else notes.push('No courtyard (F.CrtYd); the default one round the body and pads is used.');

  const mountingHoles = holes.map((h) => ({ ...h, x: sx(h.x), y: sy(h.y), drill: r3(h.drill), ...(h.slot ? { slot: { w: r3(h.slot.w), h: r3(h.slot.h) } } : {}) }));
  const attrs = (attrNode ?? []).slice(1).map(text);
  const attr = attrs.includes('through_hole') ? 'through_hole' : attrs.includes('smd') ? 'smd' : hasHole ? 'through_hole' : 'smd';
  footprint.notes = [...footprint.notes, ...notes];
  return {
    ok: true,
    mod: {
      name,
      format,
      ...(description ? { description } : {}),
      tags,
      attr,
      originOffset: { x: ox, y: oy },
      packageInfo,
      footprint,
      mountingHoles,
      notes,
    },
  };
}

/**
 * Pads of one number on one spot are one pad (the largest kept); pads of different numbers on one spot,
 * of one size and hole, are one pad carrying several pins (`also`: how 4k7 writes a shared pad out);
 * pads of one number on different spots stay several pads of that pin.
 */
function mergePads(raw: RawPad[], notes: string[]): RawPad[] {
  const out: RawPad[] = [];
  const same = (a: RawPad, b: RawPad) => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
  for (const p of raw) {
    const twin = out.find((q) => same(q, p) && padPins(q).includes(p.number));
    if (twin) {
      if (p.w * p.h > twin.w * twin.h) Object.assign(twin, { w: p.w, h: p.h, shape: p.shape });
      notes.push(`Pad ${p.number}: several pads on one spot, kept as one (the largest).`);
      continue;
    }
    const shared = out.find((q) => same(q, p) && Math.abs(q.w - p.w) < EPS && Math.abs(q.h - p.h) < EPS && q.drill === p.drill);
    if (shared) {
      shared.also = [...(shared.also ?? []), p.number];
      continue;
    }
    out.push({ ...p });
  }
  const count = new Map<string, number>();
  for (const p of out) count.set(p.number, (count.get(p.number) ?? 0) + 1);
  for (const [n, k] of count) if (k > 1) notes.push(`Pin ${n} has ${k} pads.`);
  return out;
}

/* ---- graphics ---- */

type Graphic = { layer: string; pts: [number, number][]; circle?: { x: number; y: number; r: number } };

function readGraphics(root: SNode[]): Graphic[] {
  const out: Graphic[] = [];
  const xy = (n: SNode[] | undefined): [number, number] | null => {
    const x = num(n, 1);
    const y = num(n, 2);
    return x === undefined || y === undefined ? null : [x, y];
  };
  for (const g of root) {
    const h = head(g);
    if (!h || !Array.isArray(g)) continue;
    const layer = text(child(g, 'layer')?.[1]);
    if (!layer) continue;
    const pts: [number, number][] = [];
    let circle: Graphic['circle'];
    if (h === 'fp_line' || h === 'fp_rect') {
      const a = xy(child(g, 'start'));
      const b = xy(child(g, 'end'));
      if (a && b) pts.push(a, b);
    } else if (h === 'fp_circle') {
      const c = xy(child(g, 'center'));
      const e = xy(child(g, 'end'));
      if (c && e) {
        const r = Math.hypot(e[0] - c[0], e[1] - c[1]);
        circle = { x: c[0], y: c[1], r };
        pts.push([c[0] - r, c[1] - r], [c[0] + r, c[1] + r]);
      }
    } else if (h === 'fp_poly') {
      for (const p of children(child(g, 'pts') ?? [], 'xy')) {
        const q = xy(p);
        if (q) pts.push(q);
      }
    } else if (h === 'fp_arc') {
      pts.push(...arcPoints(g, xy));
    }
    if (pts.length) out.push({ layer, pts, ...(circle ? { circle } : {}) });
  }
  return out;
}

/** Points along an arc: KiCad 6+ gives start, mid and end; KiCad 5 the centre (start), a start point (end) and the sweep (angle). */
function arcPoints(g: SNode[], xy: (n: SNode[] | undefined) => [number, number] | null): [number, number][] {
  const s = xy(child(g, 'start'));
  const e = xy(child(g, 'end'));
  const m = xy(child(g, 'mid'));
  if (!s || !e) return [];
  let cx: number, cy: number, a0: number, sweep: number;
  if (m) {
    const d = 2 * (s[0] * (m[1] - e[1]) + m[0] * (e[1] - s[1]) + e[0] * (s[1] - m[1]));
    if (Math.abs(d) < 1e-12) return [s, m, e];
    const q = (p: [number, number]) => p[0] * p[0] + p[1] * p[1];
    cx = (q(s) * (m[1] - e[1]) + q(m) * (e[1] - s[1]) + q(e) * (s[1] - m[1])) / d;
    cy = (q(s) * (e[0] - m[0]) + q(m) * (s[0] - e[0]) + q(e) * (m[0] - s[0])) / d;
    const ang = (p: [number, number]) => Math.atan2(p[1] - cy, p[0] - cx);
    a0 = ang(s);
    const norm = (a: number) => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const toM = norm(ang(m) - a0);
    const toE = norm(ang(e) - a0);
    sweep = toM <= toE ? toE : toE - 2 * Math.PI;
  } else {
    const deg = num(child(g, 'angle'), 1);
    if (deg === undefined) return [s, e];
    [cx, cy] = s;
    a0 = Math.atan2(e[1] - cy, e[0] - cx);
    sweep = (deg * Math.PI) / 180;
  }
  const r = Math.hypot((m ?? e)[0] - cx, (m ?? e)[1] - cy);
  const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 12)));
  return Array.from({ length: steps + 1 }, (_, i): [number, number] => {
    const a = a0 + (sweep * i) / steps;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

const empty = (): Box => ({ x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
const grow = (b: Box, x: number, y: number): Box => ({ x0: Math.min(b.x0, x), y0: Math.min(b.y0, y), x1: Math.max(b.x1, x), y1: Math.max(b.y1, y) });

function bbox(gs: Graphic[]): Box | null {
  const b = gs.flatMap((g) => g.pts).reduce((acc, [x, y]) => grow(acc, x, y), empty());
  return b.x1 - b.x0 > EPS && b.y1 - b.y0 > EPS ? b : null;
}

/** A body from outline graphics: their extent; round where the largest circle is that extent. */
function outline(gs: Graphic[]): { centre: { x: number; y: number }; w: number; h: number; round: boolean } | null {
  const b = bbox(gs);
  if (!b) return null;
  const big = gs.filter((g) => g.circle).sort((p, q) => q.circle!.r - p.circle!.r)[0]?.circle;
  if (big && Math.abs(2 * big.r - (b.x1 - b.x0)) < 0.05 && Math.abs(2 * big.r - (b.y1 - b.y0)) < 0.05) {
    return { centre: { x: big.x, y: big.y }, w: 2 * big.r, h: 2 * big.r, round: true };
  }
  return { centre: { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }, w: b.x1 - b.x0, h: b.y1 - b.y0, round: false };
}

const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/* ---- the cross-check ---- */

/** How far a KiCad pad may be from the datasheet's before it is flagged (mm). */
export const KICAD_TOLERANCE = { position: 0.25, size: 0.25, drill: 0.15 } as const;
const MAX_PER_KIND = 10;

/**
 * A KiCad footprint against the part: every pin has a pad and no pad is for a pin the part does not
 * have; and, given the datasheet's package, each pad where the datasheet puts it, of its size and drill.
 */
export function crossCheckKicadMod(mod: ParsedKicadMod, against: { pins?: readonly { number: string }[]; package?: PackageInfo }): IngestIssue[] {
  const issues: IngestIssue[] = [];
  const kpads = mod.footprint.pads;
  const kicadPins = new Map<string, string>();
  for (const p of kpads) for (const n of padPins(p)) kicadPins.set(n.toUpperCase(), n);

  if (against.pins?.length) {
    const want = new Map(against.pins.map((p) => [p.number.toUpperCase(), p.number]));
    const missing = [...want].filter(([k]) => !kicadPins.has(k)).map(([, n]) => n);
    const extra = [...kicadPins].filter(([k]) => !want.has(k)).map(([, n]) => n);
    if (missing.length) issues.push({ severity: 'error', message: `KiCad footprint ${mod.name}: no pad for pin(s) ${list(missing)}.` });
    if (extra.length) {
      const counts = kicadPins.size !== want.size ? ` (${kicadPins.size} pads, the part has ${want.size} pins)` : '';
      issues.push({ severity: counts ? 'error' : 'warning', message: `KiCad footprint ${mod.name}: pad(s) ${list(extra)} for pins the part does not have${counts}.` });
    }
  }

  if (against.package) {
    const ref = footprintFor(toTopView(against.package), against.pins?.map((p) => p.number) ?? []);
    if (!ref.ok) {
      issues.push({ severity: 'warning', message: `The datasheet's package ${against.package.name} gives no land pattern to compare the KiCad footprint with: ${ref.reason}.` });
      return issues;
    }
    const found: Record<'position' | 'size' | 'drill', IngestIssue[]> = { position: [], size: [], drill: [] };
    for (const d of ref.footprint.pads) {
      const mine = kpads.filter((k) => padPins(k).some((n) => n.toUpperCase() === d.number.toUpperCase()));
      if (!mine.length) {
        if (!against.pins?.length) issues.push({ severity: 'error', message: `KiCad footprint ${mod.name}: no pad ${d.number}, which the datasheet's ${against.package.name} has.` });
        continue;
      }
      const k = mine.reduce((a, b) => (dist(a, d) <= dist(b, d) ? a : b));
      const off = dist(k, d);
      if (off > KICAD_TOLERANCE.position) {
        found.position.push({ severity: 'error', message: `Pad ${d.number}: KiCad has its centre at (${fmt(k.x)}, ${fmt(k.y)}) mm, the datasheet at (${fmt(d.x)}, ${fmt(d.y)}) mm (${fmt(off)} mm apart).` });
      }
      if (Math.abs(k.w - d.w) > KICAD_TOLERANCE.size || Math.abs(k.h - d.h) > KICAD_TOLERANCE.size) {
        found.size.push({ severity: 'warning', message: `Pad ${d.number}: KiCad's pad is ${fmt(k.w)} × ${fmt(k.h)} mm, the datasheet's ${fmt(d.w)} × ${fmt(d.h)} mm.` });
      }
      const drill = drillDiff(k, d);
      if (drill) found.drill.push({ severity: 'error', message: `Pad ${d.number}: ${drill}.` });
    }
    for (const kind of ['position', 'size', 'drill'] as const) {
      const all = found[kind];
      issues.push(...all.slice(0, MAX_PER_KIND));
      if (all.length > MAX_PER_KIND) issues.push({ severity: all[0]!.severity, message: `… and ${all.length - MAX_PER_KIND} more pads whose ${kind} disagrees with the datasheet.` });
    }
    const listed = new Set(ref.footprint.pads.flatMap((p) => padPins(p)).map((n) => n.toUpperCase()));
    const stray = [...kicadPins].filter(([k]) => !listed.has(k)).map(([, n]) => n);
    if (stray.length && !against.pins?.length) issues.push({ severity: 'warning', message: `KiCad footprint ${mod.name}: pad(s) ${list(stray)} are not in the datasheet's ${against.package.name}.` });
  }
  return issues;
}

const dist = (a: Pad, b: Pad) => Math.hypot(a.x - b.x, a.y - b.y);
const list = (ns: string[]) => (ns.length > 20 ? `${ns.slice(0, 20).join(', ')} … (${ns.length})` : ns.join(', '));
const hole = (p: Pad) => (p.slot ? `a ${fmt(p.slot.w)} × ${fmt(p.slot.h)} mm slot` : p.drill ? `a ${fmt(p.drill)} mm drill` : 'no hole (SMD)');

/** How a KiCad pad's hole differs from the datasheet's, or null. */
function drillDiff(k: Pad, d: Pad): string | null {
  const say = () => `KiCad has ${hole(k)}, the datasheet ${hole(d)}`;
  if (!k.drill !== !d.drill || !k.slot !== !d.slot) return say();
  if (k.slot && d.slot) return Math.abs(k.slot.w - d.slot.w) > KICAD_TOLERANCE.drill || Math.abs(k.slot.h - d.slot.h) > KICAD_TOLERANCE.drill ? say() : null;
  if (k.drill && d.drill && Math.abs(k.drill - d.drill) > KICAD_TOLERANCE.drill) return say();
  return null;
}
