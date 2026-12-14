/**
 * Copper design-rule check on exact geometry, independent of the router's grid and of the pours'
 * filler: clearance between tracks, vias, pads and pours of different nets on the same layer.
 */
import { buttCorners, cutoutDistance, insideBoard, padCapsule, PLANE_SPLIT_GAP, planeAreaGap, planeGoesRound, roundPadDist, trackPieces, viaInPadOpen } from '@4k7/schema';
import type { Diagnostic, FabProfile, BoardPad, BoardPart, BoardView, CopperLayer, Track, TrackCap, Zone } from '@4k7/schema';
import { besideOwnPad, BULK_CAP_STUB, idOf, neckReach, reversePts, type Seg, segDist, segmentsOf, segSegDist, triangles, underBody } from './geom.ts';
import { fillTakesDisc, fillTakesPad, fillTakesTrack, padPointDist, padSegDist, trackTakesPad, viaHoleInPad } from './keep.ts';

export type Shape =
  | { kind: 'seg'; ax: number; ay: number; bx: number; by: number; r: number }
  | { kind: 'rect'; x0: number; y0: number; x1: number; y1: number }
  /** A convex polygon x0, y0, x1, y1, …: a track's square end (trackPieces). */
  | { kind: 'poly'; pts: number[] };

export interface CopperItem {
  net: string;
  layer: CopperLayer;
  shape: Shape;
  /** Bounding box for the broad phase. */
  bb: [number, number, number, number];
  what: string;
  /** Pads of one part are not checked against each other (footprint spacing is by design). */
  part?: string;
  /** Drawn copper's id (t3, v1). */
  id?: string;
  track: boolean;
}

const EPS = 0.005;

/** How a track or via is named in a finding: by its id where it is drawn copper. */
export const copperName = (b: Pick<BoardView, 'netNames'>, kind: 'track' | 'via', x: { netId: string }) => {
  const net = b.netNames[x.netId] ?? x.netId;
  const id = idOf(x);
  return id ? `${kind} ${id} (${net})` : `${kind} ${net}`;
};

/** A via's pad is at least its drill + this (mm), or it leaves no copper ring (JLCPCB: 0.1 mm, 0.15 preferred). */
export const VIA_RING_MIN = 0.1;

/** Why a via of this drill and pad is refused, or undefined when its ring is wide enough. */
export function viaRingIssue(drill: number, pad: number, field = 'size_mm'): string | undefined {
  if (pad >= drill + VIA_RING_MIN - 1e-9) return undefined;
  return `A ${pad} mm via pad round a ${drill} mm drill leaves no copper ring; give ${field} at least ${Math.round((drill + VIA_RING_MIN) * 1000) / 1000} mm.`;
}

/** Why a via of this drill and pad is below the fab profile's via ring (FabLimits.viaRing), or undefined. See docs/design/fab-rules.md. */
export function fabViaRingIssue(fab: FabProfile | undefined, drill: number, pad: number, field = 'size_mm'): string | undefined {
  const min = fab?.limits.viaRing;
  if (min === undefined || (pad - drill) / 2 >= min - 1e-9) return undefined;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return `A ${pad} mm via pad round a ${drill} mm drill leaves a ${r(Math.max(0, (pad - drill) / 2))} mm copper ring; ${fab!.house} needs ${min} mm (${fab!.tier}): give ${field} at least ${r(drill + 2 * min)} mm.`;
}

/** The board's via rules (set_board via_drill_mm / via_pad_mm) give every routed via a ring. `several`: the message names the board. */
export function viaRuleDrc(b: BoardView, board: string, several = false): Diagnostic[] {
  const why = viaRingIssue(b.rules.viaDrill, b.rules.viaPad, 'via_pad_mm');
  return why ? [{ code: 'DRC.VIA_RULE_RING', severity: 'error', message: `${several ? `Board "${board}": ` : ''}The board's via rules: ${why} Fix them with set_board${several ? ` board: "${board}"` : ''}.`, entities: [board] }] : [];
}

/**
 * Clearance between the copper of different nets on each layer. `focus`: only findings that
 * involve these drawn tracks and vias (by id), e.g. what an op just drew. `every`: a finding for
 * every two pieces too close, not one per pair of nets at a spot (to know each piece that is in one).
 */
export function copperDrc(b: BoardView, focus?: Set<string>, every = false): Diagnostic[] {
  const items: CopperItem[] = [];
  for (const p of b.parts) {
    for (const pad of p.pads) {
      const layers = pad.drill ? b.layers : pad.layers;
      const shape = padShape(pad);
      for (const layer of layers) {
        // (a pad on no net is its own: copper over it is a short in the files all the same)
        const net = pad.netId ? (b.netNames[pad.netId] ?? pad.netId) : 'not connected';
        items.push({ net: pad.netId ?? `nc:${p.refdes}.${pad.number}`, layer, shape, bb: [pad.x - pad.w / 2, pad.y - pad.h / 2, pad.x + pad.w / 2, pad.y + pad.h / 2], what: `${p.refdes}.${pad.number} (${net})`, part: p.refdes, track: false });
      }
    }
  }
  // a track's copper that lies wholly on a pad of its net is that pad's: judged as the pad (a
  // footprint's pad beside a hole's keep-out is the footprint's, not a track's into it)
  const ownPads = new Map<string, BoardPad[]>();
  for (const p of b.parts) for (const pad of p.pads) if (pad.netId && pad.shape !== 'round') (ownPads.get(pad.netId) ?? ownPads.set(pad.netId, []).get(pad.netId)!).push(pad);
  for (const t of b.tracks) {
    const r = t.width / 2;
    const own = (ownPads.get(t.netId) ?? []).filter((pad) => (pad.drill || pad.layers.includes(t.layer)) && pad.w >= t.width - 1e-6 && pad.h >= t.width - 1e-6);
    const { round, butt, poly } = trackPieces(t);
    for (let i = 0; i + 3 < round.length; i += 2) {
      const [x0, y0, x1, y1] = [round[i]!, round[i + 1]!, round[i + 2]!, round[i + 3]!];
      for (const [ax, ay, bx, by] of offPads(x0, y0, x1, y1, r, own)) {
        items.push({ net: t.netId, layer: t.layer, shape: { kind: 'seg', ax, ay, bx, by, r }, bb: [Math.min(ax, bx) - r, Math.min(ay, by) - r, Math.max(ax, bx) + r, Math.max(ay, by) + r], what: copperName(b, 'track', t), ...(idOf(t) ? { id: idOf(t) } : {}), track: true });
      }
    }
    // a square end (Track.caps) as the four-cornered piece it is, a taper (Track.taper) as its trapezoid, a filled
    // polygon (Track.fill) as the triangles it is cut into (copper of another net inside it is a short too),
    // unless it lies wholly on a pad of its net
    for (const pts of [...butt.map((sq) => buttCorners(sq, t.width)), ...poly, ...(t.fill ? triangles(t.pts) : [])]) {
      const xs = pts.filter((_, i) => i % 2 === 0);
      const ys = pts.filter((_, i) => i % 2 === 1);
      const bb: CopperItem['bb'] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      if (own.some((p) => bb[0] >= p.x - p.w / 2 - 1e-6 && bb[2] <= p.x + p.w / 2 + 1e-6 && bb[1] >= p.y - p.h / 2 - 1e-6 && bb[3] <= p.y + p.h / 2 + 1e-6)) continue;
      items.push({ net: t.netId, layer: t.layer, shape: { kind: 'poly', pts }, bb, what: copperName(b, 'track', t), ...(idOf(t) ? { id: idOf(t) } : {}), track: true });
    }
  }
  for (const v of b.vias) {
    const r = v.pad / 2;
    for (const layer of b.layers) items.push({ net: v.netId, layer, shape: { kind: 'seg', ax: v.x, ay: v.y, bx: v.x, by: v.y, r }, bb: [v.x - r, v.y - r, v.x + r, v.y + r], what: copperName(b, 'via', v), ...(idOf(v) ? { id: idOf(v) } : {}), track: true });
  }
  const c = b.rules.clearance;
  const viaIssues: Diagnostic[] = [];
  if (!b.rules.viaInPad) {
    for (const v of b.vias) {
      if (v.inPad) continue; // thermal vias, placed in their pad on purpose (add_vias)
      if (focus && !focus.has(idOf(v) ?? '')) continue;
      for (const part of b.parts) {
        const inPad = part.pads.some((p) => {
          // (a round pad as the circle or oval it is, not its box)
          if (p.shape === 'round') return roundPadDist(p, v.x, v.y) < v.pad / 2 - 1e-6;
          const dx = Math.max(Math.abs(v.x - p.x) - p.w / 2, 0);
          const dy = Math.max(Math.abs(v.y - p.y) - p.h / 2, 0);
          return Math.hypot(dx, dy) < v.pad / 2 - 1e-6;
        });
        const cy = part.courtyard;
        const r = v.pad / 2 - 1e-6;
        // (a via placed on purpose, e.g. a drop beside a capacitor's pad, may stand in the
        // courtyard's margin: only not under the body, between the pads; so may the route helper's
        // drop right beside a pad of its net, as it lays a bulk cap's)
        const inSmall = part.pads.length <= 3 && (v.group ? underBody(part, v.x, v.y, r) : v.x > cy.x - r && v.x < cy.x + cy.w + r && v.y > cy.y - r && v.y < cy.y + cy.h + r && !besideOwnPad(part, v.x, v.y, r, v.netId, BULK_CAP_STUB));
        if (inPad || inSmall) {
          const id = idOf(v);
          viaIssues.push({ code: 'DRC.VIA_IN_PAD', severity: 'error', message: `Via ${id ? `${id} ` : ''}(${b.netNames[v.netId] ?? v.netId}) inside the land pattern of ${part.refdes}; vias in pads are off for this board.`, at: { x: v.x, y: v.y }, entities: [part.refdes, ...(id ? [id] : [])] });
          break;
        }
      }
    }
  }
  // a via whose hole is in a pad wicks some of the joint's solder unless it is filled and capped: a
  // hint, not an error, since vias stay open unless someone asks (docs/design/fab-rules.md, Via-in-pad)
  for (const v of b.vias) {
    if (v.fill || (focus && !focus.has(idOf(v) ?? ''))) continue;
    for (const part of b.parts) {
      const pad = part.pads.find((p) => viaHoleInPad(p, v));
      if (!pad) continue;
      const id = idOf(v);
      viaIssues.push({ code: 'DRC.VIA_IN_PAD_FILL', severity: 'info', message: viaInPadOpen(`Via ${id ? `${id} ` : ''}(${b.netNames[v.netId] ?? v.netId})`, `pad ${part.refdes}.${pad.number}`), at: { x: v.x, y: v.y }, entities: [part.refdes, ...(id ? [id] : [])] });
      break;
    }
  }
  // one finding per via: while vias in pads are off, one in a land pattern is that error, not also
  // the hint that it is open (the hint must not hide the error)
  const off = new Set(viaIssues.filter((x) => x.code === 'DRC.VIA_IN_PAD').map((x) => `${x.at!.x},${x.at!.y}`));
  const vias = viaIssues.filter((x) => x.code !== 'DRC.VIA_IN_PAD_FILL' || !off.has(`${x.at!.x},${x.at!.y}`));
  // what is close enough to look at: leftmost first, as the findings are listed, then what is too close to a pour
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const [A, B, gap] of [...closePairs(items, c, focus), ...pourPairs(b, items, c, focus)]) {
    const nets = [A.net, B.net].sort().join('|');
    const at = centre(A.shape);
    const key = `${nets}@${Math.round(at.x)},${Math.round(at.y)}`;
    if (!every && seen.has(key)) continue;
    seen.add(key);
    out.push({
      code: gap <= 0 ? 'DRC.SHORT' : 'DRC.CLEARANCE',
      severity: 'error',
      message: (gap <= 0 ? `${A.what} touches ${B.what} on ${A.layer} (short).` : `${A.what} is ${gap.toFixed(2)} mm from ${B.what} on ${A.layer} (min ${c} mm).`) + copperFix(A, B),
      at,
      entities: [A.part, B.part, A.id, B.id].filter((x): x is string => !!x),
    });
  }
  return [...vias, ...out];
}

/**
 * The pieces of a track's segment (half width r) whose copper is not wholly on one of the pads
 * given: the stretches of its centre line inside a pad shrunk by r are taken out. A segment that
 * is all on a pad gives none.
 */
export function offPads(ax: number, ay: number, bx: number, by: number, r: number, pads: BoardPad[]): Seg[] {
  const [dx, dy] = [bx - ax, by - ay];
  const cut: [number, number][] = [];
  for (const p of pads) {
    const e = 1e-6;
    const [x0, y0, x1, y1] = [p.x - p.w / 2 + r - e, p.y - p.h / 2 + r - e, p.x + p.w / 2 - r + e, p.y + p.h / 2 - r + e];
    if (x0 > x1 || y0 > y1) continue;
    // (Liang–Barsky: the part of the segment inside the box)
    let [t0, t1] = [0, 1];
    let inside = true;
    for (const [q, d] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]] as const) {
      if (Math.abs(q) < 1e-12) {
        if (d < -1e-9) inside = false;
        continue;
      }
      const u = d / q;
      if (q < 0) t0 = Math.max(t0, u);
      else t1 = Math.min(t1, u);
    }
    if (inside && t0 <= t1 + 1e-12) cut.push([t0, t1]);
  }
  if (!cut.length) return [[ax, ay, bx, by]];
  cut.sort((p, q) => p[0] - q[0]);
  const out: Seg[] = [];
  let at = 0;
  const len = Math.hypot(dx, dy);
  const piece = (lo: number, hi: number) => {
    if ((hi - lo) * len > 1e-6) out.push([ax + dx * lo, ay + dy * lo, ax + dx * hi, ay + dy * hi]);
  };
  for (const [lo, hi] of cut) {
    if (lo > at) piece(at, lo);
    at = Math.max(at, hi);
  }
  if (at < 1) piece(at, 1);
  return out;
}

/** What to do about two copper items too close: move the drawn copper, else the part or the routing. */
function copperFix(A: CopperItem, B: CopperItem): string {
  const ids = [A.id, B.id].filter((x): x is string => !!x);
  if (ids.length) return ` Move ${ids.join(' or ')} clear (edit_copper move or via), or erase_copper ${ids.join(', ')} and draw it again round it.`;
  const part = A.part ?? B.part;
  return part ? ` Move ${part}, or route again.` : ' Route again.';
}

/**
 * Pads of different nets whose copper touches: a short, whatever drew them there (a part placed
 * over another's pad, two footprints overlapping). The clearance between the pads of two parts is
 * the placement's business (their courtyards), but copper that touches is a short in the files, so
 * it is called one: in 0.6.0 a capacitor's ground pad 25 µm over a regulator's tab showed only as
 * courtyards overlapping. Pads of one part count only where both are connected (a footprint's
 * unconnected pads, a shield's, may overlap by design).
 */
export function padShorts(b: BoardView): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const layer of b.layers) {
    const pads = b.parts.flatMap((part) =>
      part.pads.filter((p) => !p.npth && (p.drill || p.layers.includes(layer))).map((p) => ({ part, p, x0: p.x - p.w / 2, x1: p.x + p.w / 2, y0: p.y - p.h / 2, y1: p.y + p.h / 2 })),
    );
    pads.sort((a, c) => a.x0 - c.x0);
    for (let i = 0; i < pads.length; i++) {
      const A = pads[i]!;
      for (let j = i + 1; j < pads.length && pads[j]!.x0 <= A.x1 + EPS; j++) {
        const B = pads[j]!;
        if (B.y0 > A.y1 + EPS || A.y0 > B.y1 + EPS) continue;
        if (A.p.netId && A.p.netId === B.p.netId) continue;
        if (A.part === B.part && !(A.p.netId && B.p.netId)) continue;
        if (A.part !== B.part && !A.p.netId && !B.p.netId) continue; // two unconnected pads: nothing joined
        if (shapeGap(padShape(A.p), padShape(B.p)) > 0) continue;
        const net = (p: BoardPad) => (p.netId ? (b.netNames[p.netId] ?? p.netId) : 'not connected');
        const [a, c] = [`${A.part.refdes}.${A.p.number}`, `${B.part.refdes}.${B.p.number}`];
        out.push({
          code: 'DRC.SHORT',
          severity: 'error',
          message: `${a} (${net(A.p)}) touches ${c} (${net(B.p)}) on ${layer}: a short. Move ${A.part === B.part ? 'the pads apart' : `${A.part.refdes} or ${B.part.refdes}`} until their copper is clear.`,
          at: { x: (Math.max(A.x0, B.x0) + Math.min(A.x1, B.x1)) / 2, y: (Math.max(A.y0, B.y0) + Math.min(A.y1, B.y1)) / 2 },
          entities: [...new Set([A.part.refdes, B.part.refdes])],
        });
      }
    }
  }
  // a pad of a through-hole part touches on every layer: once is enough
  const seen = new Set<string>();
  return out.filter((d) => {
    const key = `${d.entities.join('|')}|${d.message.split(' on ')[0]}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Rows of the broad phase, mm. */
const ROW_MM = 1;

/**
 * The pairs of items of different nets on one layer that are closer than `c`, with their gap, the
 * leftmost first (each pair as leftmost, other). Per layer the items are listed by row of the
 * board, and each looks for its neighbours in its rows. `focus`: only from these drawn tracks and
 * vias (by id). Pad-to-pad spacing is the footprint's and the placer's business.
 */
export function closePairs(items: CopperItem[], c: number, focus?: Set<string>): [CopperItem, CopperItem, number][] {
  const before = (a: number, b: number) => items[a]!.bb[0] < items[b]!.bb[0] || (items[a]!.bb[0] === items[b]!.bb[0] && a < b);
  const asks = (it: CopperItem) => !focus || (!!it.id && focus.has(it.id));
  const hits: [number, number, number][] = [];
  const byLayer = new Map<CopperLayer, number[]>();
  items.forEach((it, i) => {
    const list = byLayer.get(it.layer);
    if (list) list.push(i);
    else byLayer.set(it.layer, [i]);
  });
  const lastAsker = new Int32Array(items.length).fill(-1);
  for (const list of byLayer.values()) {
    let [y0, y1] = [Infinity, -Infinity];
    for (const i of list) {
      y0 = Math.min(y0, items[i]!.bb[1]);
      y1 = Math.max(y1, items[i]!.bb[3]);
    }
    const rowOf = (y: number) => Math.floor((y - y0) / ROW_MM);
    const rows: number[][] = Array.from({ length: rowOf(y1) + 1 }, () => []);
    for (const i of list) for (let r = rowOf(items[i]!.bb[1]); r <= rowOf(items[i]!.bb[3]); r++) rows[r]!.push(i);
    for (const a of list) {
      const A = items[a]!;
      if (!asks(A)) continue;
      const [from, to] = [Math.max(0, rowOf(A.bb[1] - c)), Math.min(rows.length - 1, rowOf(A.bb[3] + c))];
      for (let r = from; r <= to; r++) {
        for (const b of rows[r]!) {
          if (lastAsker[b] === a || b === a) continue;
          lastAsker[b] = a;
          const B = items[b]!;
          if (A.net === B.net || (!A.track && !B.track)) continue;
          // (two that both ask: the one further left takes it)
          if (asks(B) && before(b, a)) continue;
          const [l, m] = before(a, b) ? [A, B] : [B, A];
          if (m.bb[0] > l.bb[2] + c || m.bb[1] > l.bb[3] + c || l.bb[1] > m.bb[3] + c) continue;
          const gap = shapeGap(l.shape, m.shape);
          if (gap < c - EPS) hits.push(before(a, b) ? [a, b, gap] : [b, a, gap]);
        }
      }
    }
  }
  hits.sort((p, q) => (p[0] === q[0] ? (before(p[1], q[1]) ? -1 : 1) : before(p[0], q[0]) ? -1 : 1));
  return hits.map(([l, m, gap]) => [items[l]!, items[m]!, gap]);
}

/** A pour's edges (ax, ay, bx, by, flat) by the rows of the board they cross, remembered per pour. See docs/design/layout.md §20. */
const pourRows = new WeakMap<object, Map<number, number[]>>();
function rowsOf(z: Pick<Zone, 'polys'>): Map<number, number[]> {
  let rows = pourRows.get(z.polys);
  if (rows) return rows;
  pourRows.set(z.polys, (rows = new Map()));
  for (const p of z.polys) {
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const [ax, ay, bx, by] = [p[j]!, p[j + 1]!, p[i]!, p[i + 1]!];
      for (let r = Math.floor(Math.min(ay, by) / ROW_MM); r <= Math.floor(Math.max(ay, by) / ROW_MM); r++) (rows.get(r) ?? rows.set(r, []).get(r)!).push(ax, ay, bx, by);
    }
  }
  return rows;
}

/** Whether a point lies in a pour's copper (even-odd, as zoneContains), by the edges of its row only. */
export function inPour(z: Pick<Zone, 'polys'>, x: number, y: number): boolean {
  const e = rowsOf(z).get(Math.floor(y / ROW_MM)) ?? [];
  let inside = false;
  for (let k = 0; k < e.length; k += 4) {
    const ay = e[k + 1]!;
    const by = e[k + 3]!;
    if (ay > y !== by > y && x < e[k]! + ((y - ay) * (e[k + 2]! - e[k]!)) / (by - ay)) inside = !inside;
  }
  return inside;
}

/**
 * The gap between a shape and a pour's copper, its polygons as they are: to the nearest edge within
 * `reach` of the shape (Infinity with none), 0 or less where they touch or the shape lies in the copper.
 */
export function pourGap(z: Pick<Zone, 'polys'>, s: Shape, reach: number): number {
  const rows = rowsOf(z);
  const bb = shapeBox(s);
  const [x0, y0, x1, y1] = [bb[0] - reach, bb[1] - reach, bb[2] + reach, bb[3] + reach];
  let gap = Infinity;
  for (let r = Math.floor(y0 / ROW_MM); r <= Math.floor(y1 / ROW_MM); r++) {
    const e = rows.get(r);
    if (!e) continue;
    for (let k = 0; k < e.length; k += 4) {
      const ax = e[k]!;
      const ay = e[k + 1]!;
      const bx = e[k + 2]!;
      const by = e[k + 3]!;
      if ((ax < x0 && bx < x0) || (ax > x1 && bx > x1) || (ay < y0 && by < y0) || (ay > y1 && by > y1)) continue;
      gap = Math.min(gap, shapeGap(s, { kind: 'seg', ax, ay, bx, by, r: 0 }));
    }
  }
  // (no edge on it: all of it lies in the copper, or none)
  const at = centre(s);
  return gap > 0 && inPour(z, at.x, at.y) ? 0 : gap;
}

/**
 * The copper of other nets closer than `c` to a pour on its layer (each pair as that copper, the
 * pour, their gap), and two nets' pours on a layer closer than that (at each edge of one). Measured
 * on the pour's polygons, which hold its thermal spokes; the filler keeps the clearance by
 * construction, and this is the check of it. `focus`: only these drawn tracks and vias (by id).
 * See docs/design/layout.md §20.
 */
function pourPairs(b: BoardView, items: CopperItem[], c: number, focus?: Set<string>): [CopperItem, CopperItem, number][] {
  const out: [CopperItem, CopperItem, number][] = [];
  const name = (z: Zone) => `${b.netNames[z.netId] ?? z.netId} pour`;
  // (a pour as an item: where it is too close)
  const as = (z: Zone, shape: Shape, what = name(z)): CopperItem => ({ net: z.netId, layer: z.layer, shape, bb: shapeBox(shape), what, track: true });
  for (const z of b.zones) {
    for (const A of items) {
      if (A.layer !== z.layer || A.net === z.netId || (focus && !(A.id && focus.has(A.id)))) continue;
      const gap = pourGap(z, A.shape, c - EPS);
      if (gap >= c - EPS) continue;
      // (named as the thermal spoke where that is the pour's copper nearest to it)
      const spoke = z.spokes.find((s) => shapeGap(A.shape, { kind: 'poly', pts: buttCorners(s.pts, s.w) }) <= Math.max(0, gap) + EPS);
      const of = spoke && b.parts.flatMap((p) => p.pads.filter((q) => Math.abs(q.x - spoke.pts[0]!) < 0.002 && Math.abs(q.y - spoke.pts[1]!) < 0.002).map((q) => `${p.refdes}.${q.number}`))[0];
      out.push([A, as(z, A.shape, spoke ? `the ${name(z)}'s thermal spoke${of ? ` at ${of}` : ''}` : undefined), gap]);
    }
  }
  if (focus) return out;
  // two nets' pours on a layer: the edges of the one with fewer against the other; with none too
  // close their outlines do not cross, and a ring of the other may still lie in the first's copper
  const size = (z: Zone) => z.polys.reduce((n, p) => n + p.length, 0);
  for (const [i, z] of b.zones.entries()) {
    for (const o of b.zones.slice(i + 1)) {
      if (o.layer !== z.layer || o.netId === z.netId) continue;
      const [small, big] = size(z) <= size(o) ? [z, o] : [o, z];
      const before = out.length;
      for (const p of small.polys) {
        for (let k = 0, j = p.length - 2; k < p.length; j = k, k += 2) {
          const edge: Shape = { kind: 'seg', ax: p[j]!, ay: p[j + 1]!, bx: p[k]!, by: p[k + 1]!, r: 0 };
          const gap = pourGap(big, edge, c - EPS);
          if (gap < c - EPS) out.push([as(small, edge), as(big, edge), gap]);
        }
      }
      if (out.length > before) continue;
      for (const p of big.polys) {
        const at: Shape = { kind: 'seg', ax: p[0]!, ay: p[1]!, bx: p[0]!, by: p[1]!, r: 0 };
        if (inPour(small, p[0]!, p[1]!)) out.push([as(big, at), as(small, at), 0]);
      }
    }
  }
  return out;
}

export const padShape = (pad: BoardPad): Shape =>
  pad.shape === 'round' ? { kind: 'seg', ...padCapsule(pad) } : { kind: 'rect', x0: pad.x - pad.w / 2, y0: pad.y - pad.h / 2, x1: pad.x + pad.w / 2, y1: pad.y + pad.h / 2 };

/** The gap between the copper of two pads (0 where they touch). */
export const padGap = (a: BoardPad, b: BoardPad) => Math.max(0, shapeGap(padShape(a), padShape(b)));

/** The box round a shape (x0, y0, x1, y1). */
function shapeBox(s: Shape): [number, number, number, number] {
  if (s.kind === 'rect') return [s.x0, s.y0, s.x1, s.y1];
  if (s.kind === 'seg') return [Math.min(s.ax, s.bx) - s.r, Math.min(s.ay, s.by) - s.r, Math.max(s.ax, s.bx) + s.r, Math.max(s.ay, s.by) + s.r];
  const xs = s.pts.filter((_, i) => i % 2 === 0);
  const ys = s.pts.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function centre(s: Shape) {
  if (s.kind === 'poly') return { x: s.pts.filter((_, i) => i % 2 === 0).reduce((u, v) => u + v, 0) / (s.pts.length / 2), y: s.pts.filter((_, i) => i % 2 === 1).reduce((u, v) => u + v, 0) / (s.pts.length / 2) };
  return s.kind === 'seg' ? { x: (s.ax + s.bx) / 2, y: (s.ay + s.by) / 2 } : { x: (s.x0 + s.x1) / 2, y: (s.y0 + s.y1) / 2 };
}

/** A shape as a convex polygon and the radius round it (a segment: its two ends, r). */
function asPoly(s: Shape): { pts: number[]; r: number } {
  if (s.kind === 'poly') return { pts: s.pts, r: 0 };
  if (s.kind === 'rect') return { pts: [s.x0, s.y0, s.x1, s.y0, s.x1, s.y1, s.x0, s.y1], r: 0 };
  return { pts: [s.ax, s.ay, s.bx, s.by], r: s.r };
}

/** Is the point inside the convex polygon (either winding)? */
function inConvex(pts: number[], x: number, y: number): boolean {
  if (pts.length < 6) return false;
  let sign = 0;
  for (let i = 0; i < pts.length; i += 2) {
    const [ax, ay, bx, by] = [pts[i]!, pts[i + 1]!, pts[(i + 2) % pts.length]!, pts[(i + 3) % pts.length]!];
    const c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (Math.abs(c) < 1e-12) continue;
    if (sign && Math.sign(c) !== sign) return false;
    sign = Math.sign(c);
  }
  return true;
}

/** Gap between two convex polygons, each grown by its radius (a segment's: a capsule). */
function polyGap(a: { pts: number[]; r: number }, b: { pts: number[]; r: number }): number {
  for (let i = 0; i < a.pts.length; i += 2) if (inConvex(b.pts, a.pts[i]!, a.pts[i + 1]!)) return -a.r - b.r;
  for (let i = 0; i < b.pts.length; i += 2) if (inConvex(a.pts, b.pts[i]!, b.pts[i + 1]!)) return -a.r - b.r;
  const edges = (p: number[]) => (p.length === 4 ? [p] : Array.from({ length: p.length / 2 }, (_, i) => [p[2 * i]!, p[2 * i + 1]!, p[(2 * i + 2) % p.length]!, p[(2 * i + 3) % p.length]!]));
  let best = Infinity;
  for (const [ax, ay, bx, by] of edges(a.pts)) for (const [cx, cy, dx, dy] of edges(b.pts)) best = Math.min(best, segSegDist(ax!, ay!, bx!, by!, cx!, cy!, dx!, dy!));
  return best - a.r - b.r;
}

/** Gap between two shapes (negative/zero when they touch). */
export function shapeGap(a: Shape, b: Shape): number {
  if (a.kind === 'poly' || b.kind === 'poly') return polyGap(asPoly(a), asPoly(b));
  if (a.kind === 'seg' && b.kind === 'seg') return segSegDist(a.ax, a.ay, a.bx, a.by, b.ax, b.ay, b.bx, b.by) - a.r - b.r;
  if (a.kind === 'rect' && b.kind === 'rect') {
    const dx = Math.max(a.x0 - b.x1, b.x0 - a.x1, 0);
    const dy = Math.max(a.y0 - b.y1, b.y0 - a.y1, 0);
    return Math.hypot(dx, dy);
  }
  const [s, r] = a.kind === 'seg' ? [a, b as Extract<Shape, { kind: 'rect' }>] : [b as Extract<Shape, { kind: 'seg' }>, a];
  return segRect(s.ax, s.ay, s.bx, s.by, r) - s.r;
}

export function segRect(ax: number, ay: number, bx: number, by: number, r: { x0: number; y0: number; x1: number; y1: number }): number {
  const inside = (x: number, y: number) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
  if (inside(ax, ay) || inside(bx, by)) return 0;
  const edges: [number, number, number, number][] = [
    [r.x0, r.y0, r.x1, r.y0],
    [r.x1, r.y0, r.x1, r.y1],
    [r.x1, r.y1, r.x0, r.y1],
    [r.x0, r.y1, r.x0, r.y0],
  ];
  let best = Infinity;
  for (const [cx, cy, dx, dy] of edges) best = Math.min(best, segSegDist(ax, ay, bx, by, cx, cy, dx, dy));
  return best;
}

/**
 * Tracks and vias closer than the edge clearance to a cutout or to the (rounded) board edge.
 * `straight`: the straight edges too (drawn copper; the router keeps off them). `focus`: only these
 * drawn tracks and vias (by id).
 */
export function edgeDrc(b: BoardView, straight = false, focus?: Set<string>): Diagnostic[] {
  const e = b.rules.edgeClearance;
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  // how close a disc of radius r at (x, y) comes to the outline or a cutout (negative: over it)
  const room = (x: number, y: number, r: number) => {
    let best = { d: insideBoard(b, x, y) - r, what: 'the board edge' };
    for (const c of b.cutouts) {
      const d = cutoutDistance(c, x, y) - r;
      if (d < best.d) best = { d, what: `cutout ${c.id}` };
    }
    return best;
  };
  const report = (what: string, x: number, y: number, r: number, id?: string) => {
    const { d, what: near } = room(x, y, r);
    if (d >= e - EPS) return;
    const key = `${what}|${near}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ code: 'DRC.EDGE_CLEARANCE', severity: 'error', message: `${what} is ${Math.max(0, d).toFixed(2)} mm from ${near} (min ${e} mm).`, at: { x, y }, entities: id ? [id] : [] });
  };
  const inFocus = (x: object) => !focus || focus.has(idOf(x) ?? '');
  if (!straight && !b.cutouts.length && !b.cornerRadius && !b.shape) return out; // the router keeps off straight edges
  for (const t of b.tracks) {
    if (!inFocus(t)) continue;
    const what = copperName(b, 'track', t);
    // along a line, every 0.05 mm, a disc of radius r
    const along = (ax: number, ay: number, bx: number, by: number, r: number) => {
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.05));
      for (let k = 0; k <= n; k++) report(what, ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n, r, idOf(t));
    };
    // a square end (Track.caps) as the square it is: its outline, not a round end past the point
    const { round, butt, poly } = trackPieces(t);
    for (let i = 0; i + 3 < round.length; i += 2) along(round[i]!, round[i + 1]!, round[i + 2]!, round[i + 3]!, t.width / 2);
    for (const c of [...butt.map((sq) => buttCorners(sq, t.width)), ...poly]) {
      for (let i = 0; i < c.length; i += 2) along(c[i]!, c[i + 1]!, c[(i + 2) % c.length]!, c[(i + 3) % c.length]!, 0);
    }
  }
  for (const v of b.vias) if (inFocus(v)) report(copperName(b, 'via', v), v.x, v.y, v.pad / 2, idOf(v));
  return out;
}

/**
 * Signal tracks crossing a split plane. A track on an outer layer has its return current in the
 * inner layer next to it (F.Cu over In1.Cu, B.Cu over In2.Cu); where an area plane splits that
 * layer, a track crossing the area's edge makes the return current detour round the gap: noise
 * and emissions on fast signals. One finding per net and area, at the first crossing. `signal`
 * says which nets count (supplies and ground do not).
 */
export function splitDrc(b: BoardView, signal: (netId: string) => boolean): Diagnostic[] {
  if (b.layers.length !== 4) return [];
  const over: Partial<Record<CopperLayer, CopperLayer>> = { 'F.Cu': 'In1.Cu', 'B.Cu': 'In2.Cu' };
  const out: Diagnostic[] = [];
  for (const pl of b.planes) {
    if (!pl.area) continue;
    const [x0, y0, x1, y1] = pl.area;
    const area = `${b.netNames[pl.netId] ?? pl.netId} ${pl.under ? `under ${pl.under.join(', ')}` : 'area'} on ${pl.layer}`;
    const found = new Map<string, { layer: CopperLayer; at: { x: number; y: number }; n: number }>();
    for (const t of b.tracks) {
      if (over[t.layer] !== pl.layer || !signal(t.netId)) continue;
      const hits = edgeCrossings(t.pts, x0, y0, x1, y1);
      if (!hits.length) continue;
      const f = found.get(t.netId);
      if (f) f.n += hits.length;
      else found.set(t.netId, { layer: t.layer, at: hits[0]!, n: hits.length });
    }
    for (const [netId, f] of found) {
      const net = b.netNames[netId] ?? netId;
      const other = f.layer === 'F.Cu' ? 'B.Cu' : 'F.Cu';
      out.push({
        code: 'PLANE.SPLIT_CROSSING',
        severity: 'warning',
        message: `${net} crosses the edge of the ${area}${f.n > 1 ? ` ${f.n} times` : ''} on ${f.layer}, the layer over it: its return current detours round the gap. Cross on ${other} (over ${over[other]}) or move the area's edge; waive it for a slow signal.`,
        at: { x: Math.round(f.at.x * 100) / 100, y: Math.round(f.at.y * 100) / 100 },
        entities: [`net:${net}`],
      });
    }
  }
  return out;
}

/**
 * Splits between two nets' planes on one layer narrower than PLANE_SPLIT_GAP: the gap round an
 * area plane (set_plane_style gap_mm) to the plane it lies in, or to a larger area it touches. The
 * board's clearance suits fine-pitch signals, not two supplies side by side. One finding per area
 * and plane round it. See docs/design/layout.md.
 */
export function planeGapDrc(b: BoardView): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const q of b.planes) {
    if (!q.area) continue;
    const g = planeAreaGap(b.rules.clearance, q.style);
    if (g >= PLANE_SPLIT_GAP - 1e-9) continue;
    const [x0, y0, x1, y1] = q.area;
    for (const pl of b.planes) {
      if (pl.netId === q.netId || !planeGoesRound(b.planes, pl, q)) continue;
      // another area: only where it reaches the gap round this one
      if (pl.area && (pl.area[0] > x1 + g || pl.area[2] < x0 - g || pl.area[1] > y1 + g || pl.area[3] < y0 - g)) continue;
      const [a, c] = [b.netNames[q.netId] ?? q.netId, b.netNames[pl.netId] ?? pl.netId];
      out.push({
        code: 'PLANE.GAP_NARROW',
        severity: 'warning',
        message: `${q.layer}: the ${a} ${q.under ? `area under ${q.under.join(', ')}` : 'area'} is split from the ${c} ${pl.area ? 'area' : 'plane'} round it by ${g} mm, under ${PLANE_SPLIT_GAP} mm: a narrow split between two nets is a risk in production and couples them. Widen it (set_plane_style layer ${q.layer} net ${a} gap_mm 0.3 or more), or waive it.`,
        at: { x: Math.round(((x0 + x1) / 2) * 100) / 100, y: Math.round(y0 * 100) / 100 },
        entities: [`net:${a}`, `net:${c}`],
      });
    }
  }
  return out;
}

export { underBody } from './geom.ts';

type Pad = BoardView['parts'][number]['pads'][number];

/** How far (x, y) lies outside a pad's box (0 on or in it). */
const offPad = (x: number, y: number, pad: Pad) => Math.hypot(Math.max(Math.abs(x - pad.x) - pad.w / 2, 0), Math.max(Math.abs(y - pad.y) - pad.h / 2, 0));

/** The plane of the net a pad drops onto: on a layer the pad is not on, its area (if any) over the pad. */
function padPlane(b: BoardView, pad: Pad, netId: string) {
  return b.planes.find((pl) => pl.netId === netId && !pad.layers.includes(pl.layer) && (!pl.area || (pad.x >= pl.area[0] && pad.x <= pl.area[2] && pad.y >= pl.area[1] && pad.y <= pl.area[3])));
}

/** Whether the pad lies in its own net's pour on its own layer (the pour spreads the current). */
function padPoured(b: BoardView, pad: Pad, netId: string): boolean {
  return b.zones.some((z) => z.netId === netId && pad.layers.includes(z.layer) && pourGap(z, padShape(pad), 0.5) < 0.5);
}

/**
 * A pad's own vias: in it, or at the end of a track of the net that starts in it (`reach` mm long
 * at most), each with how far its centre lies off the pad's edge (the stub).
 */
function padOwnVias(b: BoardView, pad: Pad, netId: string, reach = 3): Map<BoardView['vias'][number], number> {
  const near = (x: number, y: number, grow: number) => Math.max(Math.abs(x - pad.x) - pad.w / 2, Math.abs(y - pad.y) - pad.h / 2) <= grow;
  const own = b.vias.filter((v) => v.netId === netId);
  const reached = new Map(own.filter((v) => near(v.x, v.y, v.pad / 2)).map((v) => [v, offPad(v.x, v.y, pad)] as const));
  for (const t of b.tracks) {
    if (t.netId !== netId || !pad.layers.includes(t.layer) || t.pts.length < 4) continue;
    let len = 0;
    for (let i = 0; i + 3 < t.pts.length; i += 2) len += Math.hypot(t.pts[i + 2]! - t.pts[i]!, t.pts[i + 3]! - t.pts[i + 1]!);
    if (len > reach) continue;
    const ends = [[t.pts[0]!, t.pts[1]!], [t.pts.at(-2)!, t.pts.at(-1)!]] as const;
    for (const [[ax, ay], [bx, by]] of [[ends[0], ends[1]], [ends[1], ends[0]]] as const) {
      if (!near(ax, ay, 0.01)) continue;
      for (const v of own) if (Math.hypot(v.x - bx, v.y - by) <= v.pad / 2 && !reached.has(v)) reached.set(v, offPad(v.x, v.y, pad));
    }
  }
  return reached;
}

/**
 * Pads that asked for several vias down to their plane (add_vias drop) and reach it through
 * fewer: the pad's own vias (in it, or at the end of a track of the net that starts in it, 3 mm
 * at most), counted on the copper as it lies. A pad in its net's
 * pour on its own layer is left alone (the pour spreads the current).
 */
export function planeViaDrc(b: BoardView): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const g of b.viaGroups) {
    if (g.kind !== 'drop' || !g.pad || g.wanted < 2) continue;
    const [ref, num] = [g.pad.slice(0, g.pad.lastIndexOf('.')), g.pad.slice(g.pad.lastIndexOf('.') + 1)];
    const part = b.parts.find((p) => p.refdes === ref);
    const pad = part?.pads.find((p) => p.number === num);
    if (!part || !pad) continue;
    const id = g.netId;
    const plane = padPlane(b, pad, id);
    if (!plane || padPoured(b, pad, id)) continue;
    const want = g.wanted;
    const reached = padOwnVias(b, pad, id);
    if (reached.size >= want) continue;
    const name = b.netNames[id] ?? id;
    out.push({
      code: 'DRC.PLANE_VIAS',
      severity: 'warning',
      message: `${part.refdes}.${pad.number} (${name}) reaches the ${plane.layer} plane through ${reached.size || 'no'} via${reached.size === 1 ? '' : 's'} of its own; ${g.id} asks for ${want}${g.note ? ` (${g.note})` : ''}. Place them where they fit with add_vias drop at (right beside the pad, clear of other nets), or move what crowds the pad.`,
      at: { x: Math.round(pad.x * 100) / 100, y: Math.round(pad.y * 100) / 100 },
      entities: [part.refdes],
    });
  }
  return out;
}

/** A bulk cap (≥ 10 µF, or electrolytic) on a rail with a current, as DRC.BULK_CAP_VIAS reads it. */
export interface BulkCap {
  /** Its capacitance as written (e.g. "220uF"). */
  value: string;
  /** The rail it sits on (its supply net's name) and that net's max_current (A). */
  rail: string;
  amps: number;
  /** The vias that current wants (viasForCurrent at the board's via drill). */
  want: number;
}

export { BULK_CAP_STUB } from './geom.ts';

/** A bulk cap's pad that drops onto a plane: its own vias and the nearest one's stub (mm off the pad's edge). */
export interface BulkCapPad {
  part: BoardView['parts'][number];
  pad: Pad;
  cap: BulkCap;
  plane: CopperLayer;
  vias: number;
  stub: number;
  /** Fewer vias than the current wants, or only on a stub longer than BULK_CAP_STUB. */
  short: boolean;
}

/**
 * Every pad of the bulk caps (`caps` by refdes) that drops onto its net's plane (not in its own
 * pour), with the vias it reaches it through. A pad with an add_vias drop group asking for enough
 * counts as given them (DRC.PLANE_VIAS checks those).
 */
export function bulkCapPads(b: BoardView, caps: ReadonlyMap<string, BulkCap>): BulkCapPad[] {
  const out: BulkCapPad[] = [];
  for (const part of b.parts) {
    const cap = caps.get(part.refdes);
    if (!cap) continue;
    for (const pad of part.pads) {
      const drop = padDrop(b, part, pad, cap.want);
      if (drop) out.push({ part, pad, cap, ...drop });
    }
  }
  return out;
}

/**
 * How a pad drops onto its net's plane (none: no plane under it, or it lies in its own pour): its
 * own vias, the nearest one's stub, and whether that is short of `want` vias or on a stub longer
 * than BULK_CAP_STUB (an add_vias drop group asking for enough counts as given them).
 */
export function padDrop(b: BoardView, part: BoardView['parts'][number], pad: Pad, want: number): { plane: CopperLayer; vias: number; stub: number; short: boolean } | undefined {
  const id = pad.netId;
  const plane = id ? padPlane(b, pad, id) : undefined;
  if (!id || !plane || padPoured(b, pad, id)) return undefined;
  // (a big electrolytic's pad: its stubs start at its centre)
  const stubs = [...padOwnVias(b, pad, id, 3 + Math.max(pad.w, pad.h) / 2).values()];
  const stub = stubs.length ? Math.min(...stubs) : Infinity;
  const asked = b.viaGroups.some((g) => g.kind === 'drop' && g.pad === `${part.refdes}.${pad.number}` && g.wanted >= want);
  return { plane: plane.layer, vias: stubs.length, stub, short: !asked && (stubs.length < want || stub > BULK_CAP_STUB) };
}

/**
 * Bulk caps on a rail with a current whose pads reach their plane through fewer vias than that
 * current wants, or only at the end of a stub longer than BULK_CAP_STUB: the cap's ripple and the
 * loads' surges flow through those vias. Issue #409.
 */
export function bulkCapViaDrc(b: BoardView, caps: ReadonlyMap<string, BulkCap>): Diagnostic[] {
  return bulkCapPads(b, caps)
    .filter((x) => x.short)
    .map(({ part, pad, cap, plane, vias, stub }) => {
      const name = b.netNames[pad.netId!] ?? pad.netId!;
      const how = !vias ? 'no via of its own' : `${vias} via${vias === 1 ? '' : 's'}${stub > BULK_CAP_STUB ? ` on a ${stub.toFixed(1)} mm stub${vias === 1 ? '' : ' at the nearest'}` : ''}`;
      return {
        code: 'DRC.BULK_CAP_VIAS',
        severity: 'warning' as const,
        message: `${part.refdes}.${pad.number} (${name}, ${cap.value} bulk cap on ${cap.rail}) reaches the ${plane} plane through ${how}; ${cap.rail}'s ${cap.amps} A wants ${cap.want} vias right beside the pad. Place them with add_vias kind drop (ref ${part.refdes}, pad ${pad.number}, amps ${cap.amps}), or waive it where little current flows through the cap.`,
        at: { x: Math.round(pad.x * 100) / 100, y: Math.round(pad.y * 100) / 100 },
        entities: [part.refdes],
      };
    });
}

/**
 * Where a polyline (x0, y0, x1, y1, …) crosses the outline of a rectangle: each change from
 * outside to inside or back (a point on the outline belongs to the side it came from), and a
 * segment that runs through the rectangle with both ends outside (twice).
 */
export function edgeCrossings(pts: number[], x0: number, y0: number, x1: number, y1: number): { x: number; y: number }[] {
  const side = (x: number, y: number) => (x > x0 + EPS && x < x1 - EPS && y > y0 + EPS && y < y1 - EPS ? 1 : x < x0 - EPS || x > x1 + EPS || y < y0 - EPS || y > y1 + EPS ? -1 : 0);
  /** Segment a–b clipped to the rectangle (Liang–Barsky): where it enters and leaves, or null. */
  const clip = (ax: number, ay: number, bx: number, by: number) => {
    let t0 = 0;
    let t1 = 1;
    const dx = bx - ax;
    const dy = by - ay;
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]] as const) {
      if (Math.abs(p) < 1e-12) {
        if (q < 0) return null;
        continue;
      }
      const r = q / p;
      if (p < 0) t0 = Math.max(t0, r);
      else t1 = Math.min(t1, r);
    }
    return t0 <= t1 ? { a: { x: ax + dx * t0, y: ay + dy * t0 }, b: { x: ax + dx * t1, y: ay + dy * t1 } } : null;
  };
  const out: { x: number; y: number }[] = [];
  let was = 0;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const [x, y] = [pts[i]!, pts[i + 1]!];
    const now = side(x, y);
    if (i > 0) {
      const [px, py] = [pts[i - 2]!, pts[i - 1]!];
      const c = clip(px, py, x, y);
      if (now !== 0 && was !== 0 && now !== was && c) out.push(was < 0 ? c.a : c.b);
      else if (now < 0 && side(px, py) < 0 && c && side((c.a.x + c.b.x) / 2, (c.a.y + c.b.y) / 2) > 0) out.push(c.a, c.b);
    }
    if (now !== 0) was = now;
  }
  return out;
}

/**
 * How much wider (mm) a track may be than the pad it ends on, across the way it comes in: only the
 * rounding of stored sizes and coordinates, which are kept to the µm (a 0.7 mm pad turned 90° is
 * stored 0.699 mm wide). Anything wider necks to the pad's width just before the pad (draw_track,
 * the route helper, the router: neckToPad) and DRC.PAD_OVERHANG names it, by any amount (issues
 * #497, #498). See docs/design/layout.md (drawn copper).
 */
export const PAD_WIDTH_TOL = 0.001;
/** How far a track wider than the pad it ends on may stick out over the pad (mm) before DRC.PAD_OVERHANG names it: half of PAD_WIDTH_TOL, a side. */
export const PAD_OVERHANG = PAD_WIDTH_TOL / 2;
/**
 * The same for a track no wider than the pad that still sticks out by the way it comes in (a
 * corner inside the pad, a 45° piece last, off the pad's axis): such copper is a sliver beside
 * the pad, named from 0.1 mm (issue #408).
 */
export const PAD_OVERHANG_WAY = 0.1;
/** How deep (mm) past the edge a track wider than the pad comes in through may lie beside the pad and still be the joint, not overhang: a square end on the edge, rounded to the µm. */
const PAD_JOINT = 0.01;

/** How deep a point lies inside a pad's copper (negative outside). */
export function padDepth(p: BoardPad, x: number, y: number): number {
  if (p.shape === 'round') return -roundPadDist(p, x, y);
  return Math.min(p.w / 2 - Math.abs(x - p.x), p.h / 2 - Math.abs(y - p.y));
}

/**
 * Whether another pad of the pad's net lies within `reach` of it (a row of same-net pins, a
 * MOSFET's source pins): a wide track there is meant to join them, its copper over the pad's sides
 * is not overhang.
 */
export function padInRow(pads: BoardPad[], p: BoardPad, reach: number): boolean {
  return pads.some((q) => q !== p && !q.npth && q.netId === p.netId && Math.hypot(Math.max(Math.abs(q.x - p.x) - (q.w + p.w) / 2, 0), Math.max(Math.abs(q.y - p.y) - (q.h + p.h) / 2, 0)) <= reach + EPS);
}

/**
 * How far a track's copper sticks out beyond a pad its end (`end`: 0 its start, 1 its end) lies on:
 * the farthest any of it reaches outside the pad, past the edge its centre line comes in through
 * (by more than `joint`: the copper at that edge is the joint) — over the pad's sides or
 * beyond its far end. The copper is the cross-section at each point of the centre line inside the
 * pad and the discs at its corners and round end there. A wide track to a narrow pad's centre, or
 * a 45° piece last into it, sticks out toward the next pin. A round or oval pad is taken as its
 * box: its size across is its diameter, and a track as wide as that on its centre line is no
 * overhang.
 */
export function padOverhang(t: Pick<Track, 'pts' | 'width' | 'caps'>, pad: BoardPad, end: 0 | 1, joint = PAD_JOINT): number {
  const p: BoardPad = pad.shape === 'round' ? { ...pad, shape: 'rect' } : pad;
  const n = t.pts.length / 2;
  const at = (i: number): [number, number] => (end ? [t.pts[2 * i]!, t.pts[2 * i + 1]!] : [t.pts[2 * (n - 1 - i)]!, t.pts[2 * (n - 1 - i) + 1]!]);
  // where the centre line comes into the pad, walking back from the end
  let k = n - 2;
  while (k >= 0 && padDepth(p, ...at(k)) > 0) k--;
  if (k < 0) return 0;
  const [[ax, ay], [bx, by]] = [at(k), at(k + 1)];
  let [lo, hi] = [0, 1];
  for (let i = 0; i < 30; i++) {
    const m = (lo + hi) / 2;
    if (padDepth(p, ax + (bx - ax) * m, ay + (by - ay) * m) > 0) hi = m;
    else lo = m;
  }
  const r = t.width / 2;
  // the edges it comes in through: the one crossed there, and one whose line it crosses within half
  // its width of that (by a corner: the copper wraps round it); past them, into the pad
  const [cx, cy] = [ax + (bx - ax) * hi, ay + (by - ay) * hi];
  const edges: { x: boolean; s: number }[] = [];
  for (const x of [true, false]) {
    const [dv, half, c, o] = x ? [bx - ax, p.w / 2, p.x, p.y] : [by - ay, p.h / 2, p.y, p.x];
    if (Math.abs(dv) < 1e-9) continue;
    const s = dv > 0 ? -1 : 1;
    // where the segment's line crosses that edge's line
    const m = (c + s * half - (x ? ax : ay)) / dv;
    const [qx, qy] = [ax + (bx - ax) * m, ay + (by - ay) * m];
    if (Math.hypot(qx - cx, qy - cy) <= r + 1e-6 || Math.abs((x ? qy : qx) - o) <= (x ? p.h : p.w) / 2 + 1e-6) edges.push({ x, s });
  }
  if (!edges.length) return 0;
  const past = (x: number, y: number) => Math.min(...edges.map((e) => (e.x ? p.w : p.h) / 2 - e.s * (e.x ? x - p.x : y - p.y)));
  let worst = 0;
  const reach = (x: number, y: number) => {
    if (past(x, y) > joint) worst = Math.max(worst, padPointDist(p, x, y));
  };
  for (const [ax, ay, bx, by] of segmentsOf(t.pts)) {
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 1e-9) continue;
    const [nx, ny] = [-(by - ay) / len, (bx - ax) / len];
    const steps = Math.ceil(len / 0.02);
    for (let i = 0; i <= steps; i++) {
      const [x, y] = [ax + ((bx - ax) * i) / steps, ay + ((by - ay) * i) / steps];
      if (padDepth(p, x, y) <= 1e-6) continue;
      reach(x + nx * r, y + ny * r);
      reach(x - nx * r, y - ny * r);
    }
  }
  // the discs at the corners and the round ends
  for (let i = 0; i < n; i++) {
    if ((i === 0 && t.caps?.[0] === 'square') || (i === n - 1 && t.caps?.[1] === 'square')) continue;
    const [x, y] = [t.pts[2 * i]!, t.pts[2 * i + 1]!];
    if (padDepth(p, x, y) <= 1e-6) continue;
    for (let a = 0; a < 16; a++) reach(x + r * Math.cos((a * Math.PI) / 8), y + r * Math.sin((a * Math.PI) / 8));
  }
  return worst;
}

/** A piece of track as neckToPad gives it: its points, width, and the ends it cuts square. */
export interface NeckPiece {
  pts: number[];
  width: number;
  caps?: [TrackCap, TrackCap];
}

/**
 * A track (`pts`, `width`) whose end (`end`: 0 its start, 1 its end) lies inside pad p, made no
 * wider than the pad where it goes in (issues #497, #498): where it is wider than the pad's size
 * across the way its centre line comes in (by more than PAD_WIDTH_TOL), it stops square where that
 * line crosses the pad's edge and goes on as a neck at the pad's narrow width to its end; where it
 * is no wider than that but a round end would stick out of the pad (a wide track into a pad's long
 * side), its end is cut square. The pieces in order along the track, the pad's end last when `end`
 * is 1; null where nothing changes (it fits, it ends on the pad's edge, or all of it lies in the
 * pad). The new copper lies inside the old, so it keeps every clearance the old kept. A round or oval
 * pad counts as its box. For the router's and the route helper's tracks (routetracks.ts, router.ts);
 * draw_track lays its own way in (padEntry, copperops.ts). See docs/design/layout.md (§5.7).
 */
export function neckToPad(pts: number[], width: number, p: BoardPad, end: 0 | 1): NeckPiece[] | null {
  if (p.npth || pts.length < 4) return null;
  const narrow = Math.min(p.w, p.h);
  if (width <= narrow + PAD_WIDTH_TOL + 1e-9) return null;
  // (worked with the pad's end last)
  const q = end ? pts : reversePts(pts);
  const n = q.length / 2;
  const depth = (x: number, y: number) => Math.min(p.w / 2 - Math.abs(x - p.x), p.h / 2 - Math.abs(y - p.y));
  const [ex, ey] = [q[2 * n - 2]!, q[2 * n - 1]!];
  if (depth(ex, ey) <= 1e-6) return null;
  let k = n - 2;
  while (k >= 0 && depth(q[2 * k]!, q[2 * k + 1]!) > 1e-6) k--;
  if (k < 0) return null;
  const [ax, ay, bx, by] = [q[2 * k]!, q[2 * k + 1]!, q[2 * k + 2]!, q[2 * k + 3]!];
  let [lo, hi] = [0, 1];
  for (let i = 0; i < 40; i++) {
    const m = (lo + hi) / 2;
    if (depth(ax + (bx - ax) * m, ay + (by - ay) * m) > 0) hi = m;
    else lo = m;
  }
  const [cx, cy] = [ax + (bx - ax) * hi, ay + (by - ay) * hi];
  // the way it comes in (at 45°: along the pad's long side), and the pad's size across that way
  const [dx, dy] = [Math.abs(bx - ax), Math.abs(by - ay)];
  const alongX = Math.abs(dx - dy) < 1e-6 ? p.w >= p.h : dx > dy;
  const across = alongX ? p.h : p.w;
  // a round end of width w at the end stays inside the pad
  const fits = (w: number) => depth(ex, ey) >= w / 2 - 1e-6;
  const turned = (pcs: NeckPiece[]): NeckPiece[] => (end ? pcs : pcs.reverse().map((pc) => ({ ...pc, pts: reversePts(pc.pts), ...(pc.caps ? { caps: [pc.caps[1], pc.caps[0]] } : {}) })));
  if (width <= across + PAD_WIDTH_TOL + 1e-9) return fits(width) ? null : turned([{ pts: q, width, caps: ['round', 'square'] }]);
  const neck: NeckPiece = { pts: [cx, cy, ...q.slice(2 * k + 2)], width: narrow, ...(fits(narrow) ? {} : { caps: ['round', 'square'] as [TrackCap, TrackCap] }) };
  if (Math.hypot(cx - q[0]!, cy - q[1]!) < 1e-6 && k === 0) return turned([neck]);
  return turned([{ pts: [...q.slice(0, 2 * k + 2), cx, cy], width, caps: ['round', 'square'] }, neck]);
}

/**
 * The pieces of one path, in order, with its first piece's start on pad `a` and its last piece's
 * end on pad `b` (where given) necked to the pad's width (neckToPad). Left as they are: a pad not on
 * the piece's layer (`layer`), and a pad with a pad of its net beside it (padInRow: a row of pins
 * the wide track is meant to join, as the router lands on a MOSFET's source pins).
 */
export function neckEnds<P extends NeckPiece>(pieces: P[], a: BoardPad | undefined, b: BoardPad | undefined, pads: BoardPad[], layer: (pc: P) => CopperLayer): P[] {
  const out = [...pieces];
  const at = (i: number, p: BoardPad | undefined, end: 0 | 1) => {
    const pc = out[i];
    if (!pc || !p || !(p.drill || p.layers.includes(layer(pc))) || padInRow(pads, p, pc.width / 2)) return;
    const cut = neckToPad(pc.pts, pc.width, p, end);
    if (cut) out.splice(i, 1, ...cut.map((x) => ({ ...pc, pts: x.pts, width: x.width, caps: x.caps })));
  };
  at(out.length - 1, b, 1);
  at(0, a, 0);
  return out;
}

/**
 * How far off a rectangular pad's centre axis a track ending on it (`end`: 0 its start, 1 its end)
 * comes in, where that is more than PAD_OFF_CENTRE or 10 % of the pad across the way it comes in and
 * the track is narrower than the pad that way; undefined otherwise. Only an end piece along x or y
 * is judged (a 45° piece last into a pad is DRC.PAD_OVERHANG's).
 */
export function padOffCentre(t: Pick<Track, 'pts' | 'width'>, p: BoardPad, end: 0 | 1): number | undefined {
  const q = end ? t.pts.slice(-4) : [t.pts[2]!, t.pts[3]!, t.pts[0]!, t.pts[1]!];
  const [dx, dy] = [Math.abs(q[2]! - q[0]!), Math.abs(q[3]! - q[1]!)];
  if (Math.min(dx, dy) > 1e-6 || Math.max(dx, dy) < 1e-6) return undefined;
  const [off, across] = dx > dy ? [Math.abs(q[3]! - p.y), p.h] : [Math.abs(q[2]! - p.x), p.w];
  return t.width < across - EPS && off > Math.max(PAD_OFF_CENTRE, across / 10) + EPS ? off : undefined;
}

/** The least offset (mm) of a power track from a pad's centre axis that DRC.PAD_OFF_CENTRE names (10 % of the pad across where that is more). */
export const PAD_OFF_CENTRE = 0.1;

/**
 * Soft checks of drawn copper (warnings: the agent may mean it, and may waive one by its id). A
 * track end that lands on no copper of its net (a pad on its layer, a via, another of its tracks on
 * its layer) is dangling; an end in its net's pour counts as landed only where the other end lands
 * (a track touching nothing but the pour is a leftover); a piece that is not a multiple of 45° is
 * off the usual directions; a track whose copper sticks out beyond a pad it ends on by more than
 * PAD_OVERHANG overhangs it (padOverhang); a track of a power net (`power`) that comes into a pad
 * it ends on off the pad's centre axis is off centre (padOffCentre).
 * `focus`: only these tracks (by id).
 */
export function drawnDrc(b: BoardView, focus?: Set<string>, power?: (netId: string) => boolean): Diagnostic[] {
  const out: Diagnostic[] = [];
  const name = (id: string) => b.netNames[id] ?? id;
  const pads = b.parts.flatMap((p) => p.pads.map((pad) => ({ p, pad })));
  const allPads = pads.map((x) => x.pad);
  for (const t of b.drawn?.tracks ?? []) {
    const id = t.id;
    if (focus && !focus.has(id)) continue;
    // a filled polygon (draw_polygon) has no ends, corners or width to judge: only whether it touches copper of its net
    if (t.fill) {
      const joins =
        pads.some(({ pad }) => pad.netId === t.netId && (pad.drill || pad.layers.includes(t.layer)) && fillTakesPad(t, pad)) ||
        b.vias.some((v) => v.netId === t.netId && fillTakesDisc(t, v.x, v.y, v.pad / 2)) ||
        b.tracks.some((o) => (o as { id?: string }).id !== id && o.netId === t.netId && o.layer === t.layer && fillTakesTrack(t, o));
      if (!joins) out.push({ code: 'DRAW.DANGLING', severity: 'warning', message: `Polygon ${id} (${name(t.netId)}, ${t.layer}) touches no copper of its net.`, at: { x: t.pts[0]!, y: t.pts[1]! }, entities: [id] });
      continue;
    }
    const meets = (x: number, y: number) =>
      pads.some(({ pad }) => pad.netId === t.netId && (pad.drill || pad.layers.includes(t.layer)) && padPointDist(pad, x, y) <= t.width / 2 + EPS) ||
      b.vias.some((v) => v.netId === t.netId && Math.hypot(v.x - x, v.y - y) <= (v.pad + t.width) / 2 + EPS) ||
      b.tracks.some((o) => (o as { id?: string }).id !== id && o.netId === t.netId && o.layer === t.layer && segmentsOf(o.pts).some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(x, y) <= (o.width + t.width) / 2 + EPS));
    // (a pour: as filled, or where it will fill when only the placement is known, as for the check of an op)
    const poured = (x: number, y: number) =>
      b.zones.length ? b.zones.some((z) => z.netId === t.netId && z.layer === t.layer && inPour(z, x, y)) : b.planes.some((pl) => pl.netId === t.netId && pl.layer === t.layer && (!pl.area || (x >= pl.area[0] && y >= pl.area[1] && x <= pl.area[2] && y <= pl.area[3])));
    const ends = [[t.pts[0]!, t.pts[1]!, 'start'], [t.pts.at(-2)!, t.pts.at(-1)!, 'end']] as const;
    // one straight piece square at both ends is a rectangle (draw_rect): it has no loose end where it
    // overlaps copper of its net anywhere, as a pour would
    const [ax, ay, bx, by] = [t.pts[0]!, t.pts[1]!, t.pts.at(-2)!, t.pts.at(-1)!];
    const rect = t.pts.length === 4 && t.caps?.[0] === 'square' && t.caps[1] === 'square';
    const overlaps = () =>
      pads.some(({ pad }) => pad.netId === t.netId && (pad.drill || pad.layers.includes(t.layer)) && trackTakesPad(t, pad)) ||
      b.vias.some((v) => v.netId === t.netId && segDist(ax, ay, bx, by)(v.x, v.y) <= (v.pad + t.width) / 2 + EPS) ||
      b.tracks.some((o) => (o as { id?: string }).id !== id && o.netId === t.netId && o.layer === t.layer && segmentsOf(o.pts).some(([cx, cy, dx, dy]) => segSegDist(ax, ay, bx, by, cx, cy, dx, dy) <= (o.width + t.width) / 2 + EPS));
    const met = rect && overlaps() ? [true, true] : ends.map(([x, y]) => meets(x, y));
    // an end may stop in its net's pour where the other end meets copper; a track that touches nothing but the pour is a leftover
    for (const [i, [x, y, which]] of ends.entries()) {
      if (met[i] || (met[1 - i] && poured(x, y))) continue;
      const only = poured(x, y) ? ', only its pour' : '';
      out.push({ code: 'DRAW.DANGLING', severity: 'warning', message: `Track ${id} (${name(t.netId)}, ${t.layer}): its ${which} at ${x.toFixed(2)}, ${y.toFixed(2)} meets no copper of its net${only}.`, at: { x, y }, entities: [id] });
    }
    const odd = segmentsOf(t.pts).find(([ax, ay, bx, by]) => {
      const a = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
      const r = Math.abs(a / 45 - Math.round(a / 45)) * 45;
      return Math.hypot(bx - ax, by - ay) > 0.25 && r > 0.5; // (not the short jog onto a pad)
    });
    // copper sticking out beyond a pad it ends on (a row of same-net pads aside; a rectangle is drawn as meant)
    for (const [i, [x, y]] of rect ? [] : ends.entries()) {
      const on = pads.find(({ pad }) => pad.netId === t.netId && !pad.npth && (pad.drill || pad.layers.includes(t.layer)) && padPointDist(pad, x, y) <= EPS);
      if (!on || padInRow(allPads, on.pad, t.width / 2)) continue;
      // (a track wider than the pad: any overhang; one no wider: from 0.1 mm, as before)
      const wider = t.width > Math.min(on.pad.w, on.pad.h) + PAD_WIDTH_TOL + 1e-9;
      const o = padOverhang(t, on.pad, i ? 1 : 0, wider ? PAD_JOINT : PAD_OVERHANG_WAY);
      if (o <= (wider ? PAD_OVERHANG : PAD_OVERHANG_WAY + EPS) + 1e-6) continue;
      const ref = `${on.p.refdes}.${on.pad.number}`;
      const how = t.by === 'helper' ? `route nets ["${name(t.netId)}"] fresh lays it again with the neck` : `draw it again to "${ref}" (draw_track brings a track wider than the pad in straight, stops square at the pad's end and necks in at the pad's width)`;
      out.push({ code: 'DRC.PAD_OVERHANG', severity: 'warning', message: `Track ${id} (${name(t.netId)}, ${t.layer}, ${t.width} mm) ends on ${ref} (${Math.min(on.pad.w, on.pad.h)} mm across) and its copper sticks out ${o < 0.01 ? o.toFixed(3) : o.toFixed(2)} mm beyond the pad, toward the next pin or the part's body. A track is at most as wide as the pad where it goes in: ${how}; or narrow it (edit_copper width).`, at: { x: on.pad.x, y: on.pad.y }, entities: [id] });
    }
    // a power track that comes into a pad it ends on off the pad's centre axis (not where it ends in a via or meets another track there)
    for (const [i, [x, y]] of rect || !power?.(t.netId) ? [] : ends.entries()) {
      const on = pads.find(({ pad }) => pad.netId === t.netId && !pad.npth && pad.shape !== 'round' && (pad.drill || pad.layers.includes(t.layer)) && padPointDist(pad, x, y) <= EPS);
      if (!on || padInRow(allPads, on.pad, t.width / 2)) continue;
      const junction =
        b.vias.some((v) => v.netId === t.netId && Math.hypot(v.x - x, v.y - y) <= v.pad / 2 + EPS) ||
        b.tracks.some((o) => (o as { id?: string }).id !== id && o.netId === t.netId && o.layer === t.layer && segmentsOf(o.pts).some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(x, y) <= (o.width + t.width) / 2 + EPS));
      const off = junction ? undefined : padOffCentre(t, on.pad, i ? 1 : 0);
      if (!off) continue;
      const ref = `${on.p.refdes}.${on.pad.number}`;
      out.push({ code: 'DRC.PAD_OFF_CENTRE', severity: 'warning', message: `Track ${id} (${name(t.netId)}, ${t.layer}, ${t.width} mm) comes into ${ref} (${on.pad.w} × ${on.pad.h} mm) ${off.toFixed(2)} mm off its centre axis: its current crowds to one side of the pad. Draw it again to the pad (draw_track to "${ref}" comes in on its centre), or move its end piece across onto the axis (edit_copper with its corners in via).`, at: { x, y }, entities: [id] });
    }
    if (odd) out.push({ code: 'DRAW.ANGLE', severity: 'warning', message: `Track ${id} (${name(t.netId)}) has a piece off the 45° directions (${odd.map((v) => v.toFixed(2)).join(', ')}); edit_copper with bend (no via) bends just that piece to 45°, keeping the other corners, where it is clear of other copper.`, at: { x: (odd[0] + odd[2]) / 2, y: (odd[1] + odd[3]) / 2 }, entities: [id] });
    const jog = jogOf(t.pts, t.width);
    if (jog) out.push({ code: 'DRAW.JOG', severity: 'warning', message: `Track ${id} (${name(t.netId)}) ${jog.what} at ${jog.x.toFixed(2)}, ${jog.y.toFixed(2)}; edit_copper with its corners in via, without the jog's, takes it out (where the end is a via off the pad's line, move the via onto it first).`, at: { x: jog.x, y: jog.y }, entities: [id] });
  }
  out.push(...redundantViaDrc(b, focus));
  return out;
}

/** How near (mm) the plated hole or via that makes a via redundant, and the copper joining them, must be (DRAW.REDUNDANT_VIA). */
export const REDUNDANT_VIA_MM = 3;

/**
 * DRAW.REDUNDANT_VIA: a drawn via that joins nothing a plated hole of its net nearby does not
 * already join. A through-hole pad (or another via) of the net within REDUNDANT_VIA_MM, and on every
 * layer: each track, pad and via the via touches reaches that hole on the same layer without it
 * (through copper of the net that lies within REDUNDANT_VIA_MM of the via; the via's own tracks
 * count however far they run, so a track leaving the window is never skipped), and a pour or plane it
 * lies in holds the hole too, with pour all along the line between them. Removing it then changes no
 * connectivity. Vias placed with add_vias (stitching, thermal, current) are meant and left alone; of
 * two vias that make each other redundant only the one drawn later is named. Conservative: what it
 * cannot tell is left silent. `focus`: only vias by these ids or touched by these tracks. See docs/design/layout.md.
 */
function redundantViaDrc(b: BoardView, focus?: Set<string>): Diagnostic[] {
  const out: Diagnostic[] = [];
  const R = REDUNDANT_VIA_MM;
  type Node = { k: 'track'; t: Track } | { k: 'pad'; pad: BoardPad; ref: string } | { k: 'via'; v: BoardView['vias'][number] };
  const pads = b.parts.flatMap((p) => p.pads.filter((pad) => pad.netId && !pad.npth).map((pad) => ({ k: 'pad' as const, pad, ref: `${p.refdes}.${pad.number}` })));
  const onLayer = (n: Node, l: CopperLayer) => (n.k === 'track' ? n.t.layer === l : n.k === 'pad' ? !!n.pad.drill || n.pad.layers.includes(l) : true);
  const segs = (t: Track) => segmentsOf(t.pts.length === 2 ? [...t.pts, ...t.pts] : t.pts);
  // whether two nodes' copper touches (tracks: one's end on the other, or crossing)
  const touch = (a: Node, c: Node): boolean => {
    if (a.k === 'track' && c.k !== 'track') return touch(c, a);
    if (a.k === 'via' && c.k === 'pad') return touch(c, a);
    if (a.k === 'track' && c.k === 'track') return segs(a.t).some(([ax, ay, bx, by]) => segs(c.t).some(([cx, cy, dx, dy]) => segSegDist(ax, ay, bx, by, cx, cy, dx, dy) <= (a.t.width + c.t.width) / 2 + EPS));
    if (a.k === 'pad') {
      if (c.k === 'track') return segs(c.t).some(([ax, ay, bx, by]) => padSegDist(a.pad, ax, ay, bx, by) <= c.t.width / 2 + EPS);
      if (c.k === 'via') return padPointDist(a.pad, c.v.x, c.v.y) <= c.v.pad / 2 + EPS;
      return false; // (two pads: joined by copper between them, if at all)
    }
    if (a.k === 'via' && c.k === 'track') return segs(c.t).some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(a.v.x, a.v.y) <= (a.v.pad + c.t.width) / 2 + EPS);
    if (a.k === 'via' && c.k === 'via') return Math.hypot(a.v.x - c.v.x, a.v.y - c.v.y) <= (a.v.pad + c.v.pad) / 2 + EPS;
    return false;
  };
  // whether a point lies in the net's pour or plane on a layer (with a filled pour: a ring round it too)
  const pourAt = (netId: string, l: CopperLayer, x: number, y: number, r: number): object[] =>
    b.zones.length
      ? b.zones.filter((z) => z.netId === netId && z.layer === l && (inPour(z, x, y) || [[-1, 0], [1, 0], [0, -1], [0, 1]].some(([dx, dy]) => inPour(z, x + dx! * (r + 0.3), y + dy! * (r + 0.3)))))
      : b.planes.filter((pl) => pl.netId === netId && pl.layer === l && (!pl.area || (x >= pl.area[0] && y >= pl.area[1] && x <= pl.area[2] && y <= pl.area[3])));
  const gone = new Set<object>();
  // (newest first: of two that make each other redundant, the one drawn later is named)
  const all = [...(b.drawn?.vias ?? [])].reverse();
  for (const dv of all) {
    if (dv.group || dv.inPad) continue;
    const v = b.vias.find((o) => idOf(o) === dv.id) ?? dv;
    const near = (x: number, y: number) => Math.hypot(x - v.x, y - v.y) <= R + EPS;
    const self: Node = { k: 'via', v };
    const nodes: Node[] = [
      // (the via's own tracks count however far they run: one leaving the window must still be
      // reached from the hole, or a layer hop's second via looked as if it joined nothing; #463)
      ...b.tracks.filter((t) => t.netId === v.netId && (segs(t).every(([ax, ay, bx, by]) => near(ax, ay) && near(bx, by)) || touch(self, { k: 'track', t }))).map((t) => ({ k: 'track' as const, t })),
      ...pads.filter((p) => p.pad.netId === v.netId && near(p.pad.x, p.pad.y)),
      ...b.vias.filter((o) => o !== v && o.netId === v.netId && !gone.has(o) && near(o.x, o.y)).map((o) => ({ k: 'via' as const, v: o })),
    ];
    const holes = nodes.filter((n) => n.k === 'via' || (n.k === 'pad' && !!n.pad.drill)).sort((p, q) => dist(p) - dist(q));
    function dist(n: Node) {
      return n.k === 'pad' ? Math.hypot(n.pad.x - v.x, n.pad.y - v.y) : n.k === 'via' ? Math.hypot(n.v.x - v.x, n.v.y - v.y) : 0;
    }
    const touched = b.layers.map((l) => nodes.filter((n) => onLayer(n, l) && touch(self, n)));
    const pours = b.layers.map((l) => pourAt(v.netId, l, v.x, v.y, v.pad / 2));
    // (a via that touches nothing is a loose one, not this check's)
    if (!touched.some((x) => x.length) && !pours.some((x) => x.length)) continue;
    const joins = (h: Node) =>
      b.layers.every((l, i) => {
        if (touched[i]!.length) {
          const reached = new Set<Node>([h]);
          const todo = [h];
          while (todo.length) {
            const n = todo.pop()!;
            for (const m of nodes) if (!reached.has(m) && onLayer(m, l) && touch(n, m)) reached.add(m), todo.push(m);
          }
          if (!touched[i]!.every((n) => reached.has(n))) return false;
        }
        if (!pours[i]!.length) return true;
        const [hx, hy] = h.k === 'pad' ? [h.pad.x, h.pad.y] : h.k === 'via' ? [h.v.x, h.v.y] : [0, 0];
        const hr = h.k === 'pad' ? Math.max(h.pad.w, h.pad.h) / 2 : h.k === 'via' ? h.v.pad / 2 : 0;
        const there = pourAt(v.netId, l, hx, hy, hr);
        if (!b.zones.length) return there.length > 0;
        // the same pour, filled all along the line between them (not two islands of it)
        const len = Math.hypot(hx - v.x, hy - v.y);
        const steps = Math.ceil(len / 0.1);
        return (there as typeof b.zones).some((z) => {
          if (!pours[i]!.includes(z)) return false;
          for (let s = 0; s <= steps; s++) {
            const [x, y] = [v.x + ((hx - v.x) * s) / steps, v.y + ((hy - v.y) * s) / steps];
            const clear = Math.hypot(x - v.x, y - v.y) <= v.pad / 2 + 0.6 || (h.k === 'pad' ? padPointDist(h.pad, x, y) : Math.hypot(x - hx, y - hy) - hr) <= 0.6;
            if (!clear && !inPour(z, x, y)) return false;
          }
          return true;
        });
      });
    const h = holes.find(joins);
    if (!h) continue;
    gone.add(v);
    if (focus && !focus.has(dv.id) && !touched.flat().some((n) => n.k === 'track' && focus.has(idOf(n.t) ?? ''))) continue;
    const what = h.k === 'pad' ? `the plated hole of ${h.ref}` : h.k === 'via' ? `via ${idOf(h.v) ?? `at ${h.v.x.toFixed(2)}, ${h.v.y.toFixed(2)}`}` : '';
    const d = dist(h);
    out.push({
      code: 'DRAW.REDUNDANT_VIA',
      severity: 'warning',
      message: `Via ${dv.id} (${b.netNames[v.netId] ?? v.netId}) joins nothing that ${what}, ${d.toFixed(2)} mm away, does not already join on every layer: erase_copper takes it out without changing what is connected (or keep it on purpose, e.g. for current, and waive this).`,
      at: { x: v.x, y: v.y },
      entities: [dv.id],
    });
  }
  return out;
}

/**
 * A jog in a track's points (DRAW.JOG): a piece shorter than the track's width (at most JOG_MM: the
 * short leg a wide power track leaves its pad by is none) that is not the whole track (a step where
 * an off-grid pad centre meets the grid), or two pieces where the second turns back by more than 90°
 * on the first (an out-and-back zigzag). See docs/design/layout.md.
 */
export const jogLength = (width: number) => Math.min(width, JOG_MM);
const JOG_MM = 0.25;
export function jogOf(pts: number[], width: number): { what: string; x: number; y: number } | null {
  const segs = segmentsOf(pts);
  if (segs.length < 2) return null;
  for (const [i, [ax, ay, bx, by]] of segs.entries()) {
    const len = Math.hypot(bx - ax, by - ay);
    if (len < jogLength(width) - EPS) return { what: `has a ${len.toFixed(3)} mm piece, shorter than its ${width} mm width (${[ax, ay, bx, by].map((v) => +v.toFixed(3)).join(', ')})`, x: (ax + bx) / 2, y: (ay + by) / 2 };
    const prev = segs[i - 1];
    if (!prev) continue;
    const [ux, uy] = [prev[2] - prev[0], prev[3] - prev[1]];
    const ul = Math.hypot(ux, uy);
    // (more than 90°, with a margin for rounding: a 90° corner between two diagonals is fine)
    if (ul > EPS && (ux * (bx - ax) + uy * (by - ay)) / (ul * len) < -0.02) return { what: `turns back on itself: a ${len.toFixed(3)} mm piece back along the ${ul.toFixed(3)} mm one before it`, x: ax, y: ay };
  }
  return null;
}

/** The angle (degrees, 0–180) between two directions. */
const angleBetween = (a: [number, number], b: [number, number]) => (Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / (Math.hypot(...a) * Math.hypot(...b))))) * 180) / Math.PI;

/**
 * Acid traps: two tracks of one net that meet at less than 90° (at a bend, a junction, or where
 * one ends on the side of another) with nothing of the net filling the wedge between them. Etchant
 * pools in a narrow copper-free wedge and goes on eating after the board is rinsed. A wedge that a
 * pad, a via, a pour or another track of the net fills is not one, and neither is a junction inside
 * a pad or a via. `focus`: only junctions of these drawn tracks (by id).
 */
export function acidDrc(b: BoardView, focus?: Set<string>): Diagnostic[] {
  type Arm = { dx: number; dy: number; w: number; id?: string };
  const nodes = new Map<string, { x: number; y: number; netId: string; layer: CopperLayer; arms: Arm[] }>();
  const at = (t: { netId: string; layer: CopperLayer }, x: number, y: number) => {
    const key = `${t.layer}|${t.netId}|${Math.round(x * 100)},${Math.round(y * 100)}`;
    let n = nodes.get(key);
    if (!n) nodes.set(key, (n = { x, y, netId: t.netId, layer: t.layer, arms: [] }));
    return n;
  };
  const all: { t: Track; a: [number, number]; b: [number, number] }[] = [];
  // (a filled polygon, draw_polygon, fills its own corners: no wedge there, and none where a track meets its edge)
  for (const t of b.tracks) {
    if (t.fill) continue;
    for (const [ax, ay, bx, by] of segmentsOf(t.pts)) {
      if (Math.hypot(bx - ax, by - ay) < 1e-6) continue;
      all.push({ t, a: [ax, ay], b: [bx, by] });
      at(t, ax, ay).arms.push({ dx: bx - ax, dy: by - ay, w: t.width, id: idOf(t) });
      at(t, bx, by).arms.push({ dx: ax - bx, dy: ay - by, w: t.width, id: idOf(t) });
    }
  }
  // a track ending on the side of another of its net: that one's two directions leave from there
  for (const t of b.tracks) {
    if (t.pts.length < 4 || t.fill) continue;
    for (const [x, y] of [[t.pts[0]!, t.pts[1]!], [t.pts.at(-2)!, t.pts.at(-1)!]] as const) {
      for (const o of all) {
        if (o.t === t || o.t.netId !== t.netId || o.t.layer !== t.layer) continue;
        if (segDist(o.a[0], o.a[1], o.b[0], o.b[1])(x, y) > 0.01 || Math.hypot(x - o.a[0], y - o.a[1]) < 0.01 || Math.hypot(x - o.b[0], y - o.b[1]) < 0.01) continue;
        at(t, x, y).arms.push({ dx: o.a[0] - x, dy: o.a[1] - y, w: o.t.width, id: idOf(o.t) }, { dx: o.b[0] - x, dy: o.b[1] - y, w: o.t.width, id: idOf(o.t) });
      }
    }
  }
  const out: Diagnostic[] = [];
  const pads = b.parts.flatMap((p) => p.pads);
  for (const n of nodes.values()) {
    if (n.arms.length < 2) continue;
    if (focus && !n.arms.some((a) => a.id && focus.has(a.id))) continue;
    // inside a pad or a via of the net: the copper there is whole
    if (pads.some((p) => p.netId === n.netId && (p.drill || p.layers.includes(n.layer)) && padPointDist(p, n.x, n.y) < EPS) || b.vias.some((v) => v.netId === n.netId && Math.hypot(v.x - n.x, v.y - n.y) < v.pad / 2)) continue;
    let worst: number | undefined;
    for (let i = 0; i < n.arms.length; i++) {
      for (let j = i + 1; j < n.arms.length; j++) {
        const [p, q] = [n.arms[i]!, n.arms[j]!];
        const deg = angleBetween([p.dx, p.dy], [q.dx, q.dy]);
        if (deg < 1 || deg > 90 - 0.5 || (worst !== undefined && deg >= worst)) continue;
        const [lp, lq] = [Math.hypot(p.dx, p.dy), Math.hypot(q.dx, q.dy)];
        const [mx, my] = [p.dx / lp + q.dx / lq, p.dy / lp + q.dy / lq];
        // along the bisector the two tracks' edges meet at (w / 2) / sin(angle / 2); the wedge opens beyond that
        const reach = Math.max(p.w, q.w) / 2 / Math.sin((deg * Math.PI) / 360) + 0.1;
        const [px, py] = [n.x + (mx / Math.hypot(mx, my)) * reach, n.y + (my / Math.hypot(mx, my)) * reach];
        const filled =
          pads.some((pd) => pd.netId === n.netId && (pd.drill || pd.layers.includes(n.layer)) && padPointDist(pd, px, py) < EPS) ||
          b.vias.some((v) => v.netId === n.netId && Math.hypot(v.x - px, v.y - py) < v.pad / 2) ||
          b.zones.some((z) => z.netId === n.netId && z.layer === n.layer && inPour(z, px, py)) ||
          all.some((o) => o.t.netId === n.netId && o.t.layer === n.layer && segDist(o.a[0], o.a[1], o.b[0], o.b[1])(px, py) < o.t.width / 2);
        if (!filled) worst = deg;
      }
    }
    if (worst === undefined) continue;
    const net = b.netNames[n.netId] ?? n.netId;
    const ids = [...new Set(n.arms.flatMap((a) => (a.id ? [a.id] : [])))];
    out.push({
      code: 'DRC.ACID_TRAP',
      severity: 'warning',
      message: `${net} on ${n.layer}: tracks meet at ${Math.round(worst)}° at ${n.x.toFixed(2)}, ${n.y.toFixed(2)} with nothing of the net filling the wedge between them (an acid trap: etchant pools there). Bend them 90° or wider${ids.length ? ` (edit_copper with bend on ${ids.join(', ')})` : ''}, or make the join in a pad or via.`,
      at: { x: Math.round(n.x * 100) / 100, y: Math.round(n.y * 100) / 100 },
      entities: ids.length ? ids : [`net:${net}`],
    });
  }
  return out;
}

/**
 * Necks: a track narrower than the width its net runs at (`widthOf`: set_net, its impedance rule,
 * else the power or signal width). Copper that thin carries less than the net was sized for and
 * heats first. A short neck into a pad too small to take the net's width (an escape from a
 * fine-pitch pad, as the router lays it) is the pad's doing and is let be: a track with an end on
 * or near such a pad, no longer than the neck zone round it (neckReach, twice: the router narrows
 * only that close to the pad). Longer, the net runs narrow where the wide track found no way.
 * One finding per net and width where the copper is routed; `focus`: only these drawn tracks (by
 * id). See docs/design/layout.md §5.7.
 */
export function neckDrc(b: BoardView, widthOf: (netId: string, layer: CopperLayer) => number, focus?: Set<string>): Diagnostic[] {
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  const pads = b.parts.flatMap((p) => p.pads.map((pad) => ({ ref: `${p.refdes}.${pad.number}`, pad })));
  for (const t of b.tracks) {
    const want = widthOf(t.netId, t.layer);
    if (t.width >= want - 0.005 || t.pts.length < 4 || t.fill) continue;
    const id = idOf(t);
    if (focus && !(id && focus.has(id))) continue;
    const len = segmentsOf(t.pts).reduce((s, [ax, ay, bx, by]) => s + Math.hypot(bx - ax, by - ay), 0);
    // the pads too small for the width with an end of the track on them or in their neck zone
    const reach = neckReach(want);
    const ends = [[t.pts[0]!, t.pts[1]!], [t.pts.at(-2)!, t.pts.at(-1)!]] as const;
    const small = ends.flatMap(([x, y]) => pads.filter(({ pad: p }) => p.netId === t.netId && (p.drill || p.layers.includes(t.layer)) && Math.min(p.w, p.h) < want - 0.005 && padPointDist(p, x, y) <= reach + EPS).slice(0, 1));
    if (small.length && len <= 2 * reach + EPS) continue;
    const net = b.netNames[t.netId] ?? t.netId;
    const key = id ?? `${net}|${t.width}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const r2 = (v: number) => Math.round(v * 100) / 100;
    const into = small.length ? ` from ${[...new Set(small.map((x) => x.ref))].join(' to ')}, longer than a neck into ${small.length > 1 ? 'those pads' : 'that pad'}` : '';
    const fix = id
      ? `Widen it (edit_copper width), or set the net's width (set_net) to what it can take.`
      : `The router narrows a track only near a pad too small for the width, or where the wide track finds no way: make room there (move or turn the parts in the way) and route again; do not lower the net's width to make it fit.`;
    out.push({
      code: 'DRC.NECK',
      severity: 'warning',
      message: `${id ? `Track ${id}` : 'A track'} (${net}, ${t.layer}) is ${t.width} mm wide for ${r2(len)} mm${into} where ${net} runs at ${want} mm: a neck in the net's copper. ${fix}`,
      at: { x: t.pts[0]!, y: t.pts[1]! },
      entities: id ? [id] : [`net:${net}`, ...new Set(small.map((x) => x.ref.split('.')[0]!))],
    });
  }
  return out;
}

/**
 * Pads joined to their pour through thermal reliefs (a ring left open round the pad, spokes across
 * it where no other net is in the way, Zone.spokes): with fewer than two spokes the joint is weak, and a pad left
 * with none is cut off from the pour (an error for a surface pad that no track of its net reaches
 * either). A pad of a plane styled `thermal: false`, or with thermal vias, is joined solid and not
 * counted; a pad a track of the net joins on the layer is let be.
 */
export function thermalDrc(b: BoardView): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const z of b.zones) {
    if (b.planes.find((pl) => pl.netId === z.netId && pl.layer === z.layer)?.style?.thermal === false) continue;
    const net = b.netNames[z.netId] ?? z.netId;
    for (const part of b.parts) {
      for (const pad of part.pads) {
        if (pad.netId !== z.netId || pad.npth || !(pad.drill || pad.layers.includes(z.layer))) continue;
        if (b.vias.some((v) => v.inPad && v.netId === z.netId && padPointDist(pad, v.x, v.y) < EPS)) continue;
        // (a pad the pour does not reach has no ring: no pour a little way out from it)
        if (![[-1, 0], [1, 0], [0, -1], [0, 1]].some(([dx, dy]) => inPour(z, pad.x + dx! * (pad.w / 2 + 0.5), pad.y + dy! * (pad.h / 2 + 0.5)))) continue;
        const spokes = z.spokes.filter((a) => Math.abs(a.pts[0]! - pad.x) < 0.002 && Math.abs(a.pts[1]! - pad.y) < 0.002).length;
        if (spokes >= 2 || b.tracks.some((t) => t.netId === z.netId && t.layer === z.layer && segmentsOf(t.pts).some(([ax, ay, bx, by]) => padSegDist(pad, ax, ay, bx, by) < EPS))) continue;
        const cut = spokes === 0 && !pad.drill;
        out.push({
          code: 'DRC.THERMAL_SPOKES',
          severity: cut ? 'error' : 'warning',
          message: `${part.refdes}.${pad.number} (${net}) joins its pour on ${z.layer} through ${spokes || 'no'} thermal spoke${spokes === 1 ? '' : 's'}${cut ? ': the pad is cut off from the pour' : ': a weak joint'}. Open room round it (move what crowds the pad, set_plane_style clearance_mm), or join it solid (set_plane_style thermal: false).`,
          at: { x: Math.round(pad.x * 100) / 100, y: Math.round(pad.y * 100) / 100 },
          entities: [part.refdes],
        });
      }
    }
  }
  return out;
}

/** A note on each pour that lost islands: pieces the fill left out because they touched no copper of the net (dead copper). */
export function deadCopperDrc(b: BoardView): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const z of b.zones) {
    if (z.floating) {
      const net = b.netNames[z.netId] ?? z.netId;
      const plane = b.planes.find((p) => p.netId === z.netId && p.layer === z.layer);
      out.push({
        code: 'DRC.FLOATING_PLANE',
        severity: 'warning',
        message: `The ${net} ${plane?.area ? 'area' : z.layer.startsWith('In') ? 'plane' : 'pour'} on ${z.layer} touches no ${net} copper: no pad, track or via of ${net} reaches it, so its ${z.floating.area} mm² are copper joined to nothing in the files. Put it where ${net}'s pads are, give it a via of ${net}, or remove it (set_plane).`,
        at: z.floating.at,
        entities: [`net:${net}`],
      });
    }
    if (!z.removed) continue;
    const net = b.netNames[z.netId] ?? z.netId;
    const n = z.removed.islands;
    out.push({
      code: 'DRC.DEAD_COPPER',
      severity: 'info',
      message: `${n} island${n === 1 ? '' : 's'} of the ${net} pour on ${z.layer} (${z.removed.area} mm², the biggest near ${z.removed.at.x}, ${z.removed.at.y}) touched no ${net} copper and ${n === 1 ? 'was' : 'were'} left out of the fill: no floating copper reaches the fab. Tracks or pads of other nets split the pour there.`,
      at: z.removed.at,
      entities: [`net:${net}`],
    });
  }
  return out;
}
