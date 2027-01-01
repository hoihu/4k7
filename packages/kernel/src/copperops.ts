/**
 * Drawn copper (docs/design/layout.md §9): the agent lays the board's copper itself. Tracks and
 * vias are design data (BoardSettings.drawn), drawn exactly as given; the ops refuse only what
 * cannot be meant. What an op drew, edited or moved is checked once its transaction is applied
 * (annotateChecks: other copper too close, the edge, the fab's limits as errors; loose ends and
 * pieces off 45° as warnings, in the op's effect), and the DRC judges the whole board. Copper next
 * to a part that moves goes with it (followParts). The router stays as a helper the agent calls on
 * named connections (route nets / from, to): what it finds is added as drawn copper, round what is
 * drawn already. The app runs that search in a worker and hands the transaction its result
 * (RouteHelperResult), so the kernel stays responsive and the user can watch and stop it.
 */
import type { ImportSources } from './importops.ts';
import { DEFAULT_BOARD, padHasPin, trackWidthFor, type Diagnostic, type CopperLayer, type BoardPad, type BoardPart, type BoardSettings, type BoardView, type Design, type DrawnCopper, type DrawnTrack, type DrawnVia, type EditOp, type FabProfile, type LaidTrack, type OpResult, type PadAnchor, type RouteHelperResult, type Track, type Via } from '@4k7/schema';
import { boardRouteInput, choicesWhereTheyStand, copperKey, drawnCopper, placedOf, ratsnest, routerCopperIds, softened, storedPlacement } from './board.ts';
import { ownTrackWidth, powerCarriers } from './boards.ts';
import { rotate } from './placer.ts';
import { natCmp, boardCopy, findNet, isPowerNet, reject, resolveComponent, resolvePins } from './doc.ts';
import { currentRise, layerCopper, routeTrunks } from './current.ts';
import { userRuleDrc } from './userrules.ts';
import { acidDrc, copperDrc, drawnDrc, edgeDrc, jogLength, jogOf, fabViaRingIssue, neckDrc, PAD_WIDTH_TOL, padInRow, segRect, viaRingIssue } from './drc.ts';
import { idOf, polyLength, r3, segDist, segmentsOf, segSegDist, squareSteps, taperSteps } from './geom.ts';
import { padPointDist, padSegDist } from './keep.ts';
import { firstClash, nearBox, type Existing } from './copperclear.ts';
import { trackInKeepout } from './keepgeo.ts';
import { keepoutDrc, rejectTrackInKeepout, rejectViaInKeepout } from './keepout.ts';
import { route, type RouteProgress, type RouteResult } from './router.ts';
import { lanePlan, laneRoute, laneText } from './lanes.ts';
import { impedanceDrc, ruleWidth } from './lines.ts';

/** How long the route helper may search, ms (the user would rather wait than get less). */
const HELPER_BUDGET_MS = 30_000;
/** How far round a moved part's courtyard its copper goes with it (its fanout), mm. */
const FOLLOW_MM = 1;
/** Findings of the check named in an op's effect (the rest: get_board). */
const CHECK_SHOWN = 4;

/** The board settings to change (a copy), with the placement stored so the parts stay where they are. */
function boardOf(d: Design): BoardSettings {
  const b = boardCopy(d);
  if (!b.placement) {
    d.board = b;
    b.placement = storedPlacement(placedOf(d));
  }
  d.board = b;
  return b;
}

export function drawnOf(d: Design): { b: BoardSettings; dc: DrawnCopper } {
  if (!d.board?.drawn) reject({ code: 'BOARD_INVALID', message: 'The copper is the router\'s. Draw it yourself after set_copper_mode mode "drawn".', fixHints: [{ op: 'set_copper_mode', mode: 'drawn' }] });
  const b = boardOf(d);
  return { b, dc: b.drawn! };
}

const nextId = (dc: DrawnCopper, kind: 't' | 'v') => `${kind}${dc.next++}`;

/** A pad on the board by pin reference ("U1.3", "U1.VIN"): the pad, its anchor, its net. */
function padOf(d: Design, board: BoardView, ref: string): { pad: BoardPad; anchor: PadAnchor } {
  const dot = ref.lastIndexOf('.');
  if (dot <= 0) reject({ code: 'PIN_UNKNOWN', message: `"${ref}" is not a pad reference; use "<refdes>.<pad>", e.g. "U1.3" (or a via of yours, "v4").` });
  const comp = resolveComponent(d, ref.slice(0, dot));
  const part = board.parts.find((p) => p.componentId === comp.id);
  if (!part) reject({ code: 'BOARD_INVALID', message: `${comp.refdes} is not on the board.` });
  const key = ref.slice(dot + 1).toUpperCase();
  let pad = part!.pads.find((p) => p.number.toUpperCase() === key) ?? part!.pads.find((p) => padHasPin(p, key));
  if (!pad) {
    const pins = resolvePins(d, ref).map((h) => h.pin.number);
    pad = part!.pads.find((p) => pins.some((n) => padHasPin(p, n)));
  }
  if (!pad) reject({ code: 'PIN_UNKNOWN', message: `${comp.refdes} has no pad "${ref.slice(dot + 1)}".`, candidates: [...new Set(part!.pads.map((p) => `${comp.refdes}.${p.number}`))] });
  return { pad: pad!, anchor: { componentId: comp.id, pad: pad!.number } };
}

/** A track end as given: a pad (anchored), one of the drawn vias, or a point. */
interface End {
  x: number;
  y: number;
  ref?: string;
  pad?: BoardPad;
  anchor?: PadAnchor;
  via?: DrawnVia;
}

function endOf(d: Design, board: BoardView, dc: DrawnCopper, e: string | [number, number]): End {
  if (typeof e !== 'string') return { x: e[0], y: e[1] };
  if (/^v\d+$/i.test(e)) {
    const via = dc.vias.find((v) => v.id === e.toLowerCase());
    if (!via) reject({ code: 'REF_UNKNOWN', message: `No via ${e} is drawn.`, candidates: dc.vias.map((v) => v.id).slice(0, 40) });
    return { x: via!.x, y: via!.y, ref: via!.id, via: via! };
  }
  const { pad, anchor } = padOf(d, board, e);
  return { x: pad.x, y: pad.y, ref: e, pad, anchor };
}

const netName = (d: Design, id: string) => d.nets[id]?.name ?? id;

/**
 * The width a net's track gets unless given: what its impedance rule gives on that layer, else its
 * own on this board, power width for a supply, else the signal width.
 */
function defaultWidth(d: Design, netId: string, board?: BoardView, layer?: string): number {
  const rules = (d.board ?? DEFAULT_BOARD).rules;
  const net = d.nets[netId];
  return ruleWidth(board?.impedance, netId, layer as BoardView['layers'][number]) ?? ownTrackWidth(d, net)?.mm ?? (net && isPowerNet(net) ? rules.powerTrack : rules.track);
}

/** Inner layers with a plane take no tracks (the router closes them, the plane fills them). */
function planeLayer(board: BoardView, layer: string): string | undefined {
  if (layer === 'F.Cu' || layer === 'B.Cu') return undefined;
  const pl = board.planes.find((p) => p.layer === layer);
  return pl ? (board.netNames[pl.netId] ?? pl.netId) : undefined;
}

/** Refuses a layer the board does not have, or one that is a plane. */
function trackLayer(board: BoardView, layer: string) {
  if (!board.layers.includes(layer as BoardView['layers'][number])) reject({ code: 'BOARD_INVALID', message: `${layer} does not exist on a ${board.layers.length}-layer board.`, candidates: board.layers });
  const plane = planeLayer(board, layer);
  if (plane) reject({ code: 'BOARD_INVALID', message: `${layer} is the ${plane} plane: tracks run on the outer layers (a via reaches the plane).` });
}

/* ------------------------------- 45° corners ------------------------------ */

type Bend = 'diagonal_first' | 'straight_first';
const EPS_45 = 0.002;

/** Whether a step runs horizontal, vertical or at 45° (to the 0.001 mm the points are kept at). */
const octilinear = (dx: number, dy: number) => Math.abs(dx) < EPS_45 || Math.abs(dy) < EPS_45 || Math.abs(Math.abs(dx) - Math.abs(dy)) < EPS_45;

/** The corner between two points not on a 45° line: one diagonal and one straight piece. */
function dogleg(ax: number, ay: number, bx: number, by: number, bend: Bend): [number, number] | null {
  const dx = bx - ax;
  const dy = by - ay;
  if (octilinear(dx, dy)) return null;
  const m = Math.min(Math.abs(dx), Math.abs(dy));
  const [ex, ey] = [Math.sign(dx) * m, Math.sign(dy) * m];
  return bend === 'diagonal_first' ? [r3(ax + ex), r3(ay + ey)] : [r3(bx - ex), r3(by - ey)];
}

/** A track's points (flat) through the given ones, without repeats; with `bend`, a 45° corner wherever two in a row need one. */
function polyline(points: { x: number; y: number }[], bend?: Bend): number[] {
  const pts: number[] = [];
  const add = (x: number, y: number) => {
    if (pts.length && Math.abs(pts.at(-2)! - x) < 1e-6 && Math.abs(pts.at(-1)! - y) < 1e-6) return;
    pts.push(r3(x), r3(y));
  };
  for (const { x, y } of points) {
    if (bend && pts.length) {
      const k = dogleg(pts.at(-2)!, pts.at(-1)!, x, y, bend);
      if (k) add(k[0], k[1]);
    }
    add(x, y);
  }
  return pts;
}

const pointsOf = (pts: number[]) => Array.from({ length: pts.length / 2 }, (_, i) => ({ x: pts[2 * i]!, y: pts[2 * i + 1]! }));

/** A track's points without repeats and without corners where it runs straight on (after a move bent it). */
function simplify(pts: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const [x, y] = [pts[i]!, pts[i + 1]!];
    if (out.length >= 2 && Math.abs(out.at(-2)! - x) < 1e-6 && Math.abs(out.at(-1)! - y) < 1e-6) continue;
    if (out.length >= 4) {
      const [ax, ay, bx, by] = [out.at(-4)!, out.at(-3)!, out.at(-2)!, out.at(-1)!];
      const cross = (bx - ax) * (y - by) - (by - ay) * (x - bx);
      const dot = (bx - ax) * (x - bx) + (by - ay) * (y - by);
      if (dot >= 0 && Math.abs(cross) <= 0.0015 * Math.hypot(bx - ax, by - ay)) {
        out[out.length - 2] = x;
        out[out.length - 1] = y;
        continue;
      }
    }
    out.push(x, y);
  }
  return out;
}

/**
 * A track's points without spikes: where it turns back on itself (more than 90°), as a move can
 * leave it, the corner is cut and the pieces either side are joined, at 45° (the way that leaves no
 * new sharp corner) where they are not on a 45° line already. The ends stay.
 */
function unspike(pts: number[]): number[] {
  const p = pointsOf(pts);
  const sharp = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }) => (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) < -1e-9;
  for (let guard = 0; guard < 2 * p.length + 4; guard++) {
    const k = p.findIndex((_, i) => i > 0 && i + 1 < p.length && sharp(p[i - 1]!, p[i]!, p[i + 1]!));
    if (k < 0) break;
    const [a, c] = [p[k - 1]!, p[k + 1]!];
    const ways = (['diagonal_first', 'straight_first'] as const).map((w) => dogleg(a.x, a.y, c.x, c.y, w));
    const badness = (corner: [number, number] | null) => {
      const q = [...p.slice(Math.max(0, k - 2), k), ...(corner ? [{ x: corner[0], y: corner[1] }] : []), ...p.slice(k + 1, k + 3)];
      return q.reduce((n, _, i) => n + (i > 0 && i + 1 < q.length && sharp(q[i - 1]!, q[i]!, q[i + 1]!) ? 1 : 0), 0);
    };
    const corner = ways[0] === null ? null : badness(ways[1]!) < badness(ways[0]!) ? ways[1]! : ways[0]!;
    p.splice(k, 1, ...(corner ? [{ x: corner[0], y: corner[1] }] : []));
  }
  return simplify(p.flatMap((q) => [q.x, q.y]));
}

/** The point of a track's centre line nearest to (x, y), and how far it is. */
function nearestOn(pts: number[], x: number, y: number): { x: number; y: number; d: number } {
  let best = { x: pts[0]!, y: pts[1]!, d: Math.hypot(pts[0]! - x, pts[1]! - y) };
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const [ax, ay, bx, by] = [pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!];
    const [vx, vy] = [bx - ax, by - ay];
    const l2 = vx * vx + vy * vy;
    const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / l2)) : 0;
    const [px, py] = [ax + t * vx, ay + t * vy];
    const d = Math.hypot(px - x, py - y);
    if (d < best.d) best = { x: px, y: py, d };
  }
  return best;
}

const DIRS: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1], ...[[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([x, y]) => [x! / Math.SQRT2, y! / Math.SQRT2] as [number, number])];

/**
 * A piece stretched by a move, from its end that stayed (f) to the end that moved (from o to m):
 * the corner that keeps the piece's old direction at f and reaches m at 45° or 90°, or null where
 * the piece still runs at 45° or was off 45° already.
 */
function rebend(fx: number, fy: number, ox: number, oy: number, mx: number, my: number): [number, number] | null {
  const len = Math.hypot(ox - fx, oy - fy);
  // (still at 45° and the same way round: nothing to do; turned back, it needs a corner too)
  const same = (ox - fx) * (mx - fx) + (oy - fy) * (my - fy) > 0;
  if (len < 0.05 || !octilinear(ox - fx, oy - fy) || (octilinear(mx - fx, my - fy) && same)) return null;
  const [dx, dy] = [(ox - fx) / len, (oy - fy) / len];
  let best: { cost: number; k: [number, number] } | null = null;
  for (const [ex, ey] of DIRS) {
    const det = dx * ey - dy * ex;
    if (Math.abs(det) < 1e-9) continue;
    if (dx * ex + dy * ey < -1e-6) continue; // a turn sharper than 90°
    // f + s·d + u·e = m
    const [rx, ry] = [mx - fx, my - fy];
    const s = (rx * ey - ry * ex) / det;
    const u = (dx * ry - dy * rx) / det;
    if (s < 0 || u < 0) continue;
    const cost = s + u + (Math.abs(dx * ex + dy * ey) < 1e-6 ? 0.01 : 0); // 45° before 90° when equal
    if (!best || cost < best.cost) best = { cost, k: [r3(fx + s * dx), r3(fy + s * dy)] };
  }
  return best?.k ?? dogleg(fx, fy, mx, my, 'diagonal_first');
}

/**
 * After a track's points moved (`group`: per point, which move took it, -1 for none; `old`: the
 * points before): each piece between points of different groups is bent back to 45° where it ran
 * at 45° before. The corner goes by the point that moved least, keeping its piece's direction.
 * Returns the new points and how many pieces were bent.
 */
function rebendSeams(pts: number[], old: number[], group: number[]): { pts: number[]; bent: number } {
  const n = pts.length / 2;
  const out: number[] = [];
  const moved = (i: number) => Math.hypot(pts[2 * i]! - old[2 * i]!, pts[2 * i + 1]! - old[2 * i + 1]!);
  let bent = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && group[i] !== group[i - 1]) {
      const [f, m] = group[i - 1]! < 0 || (group[i]! >= 0 && moved(i - 1) <= moved(i)) ? [i - 1, i] : [i, i - 1];
      // where the moved point would be had it moved with the other one: the piece's old direction
      const [ox, oy] = [pts[2 * f]! + old[2 * m]! - old[2 * f]!, pts[2 * f + 1]! + old[2 * m + 1]! - old[2 * f + 1]!];
      const k = rebend(pts[2 * f]!, pts[2 * f + 1]!, ox, oy, pts[2 * m]!, pts[2 * m + 1]!);
      if (k) {
        out.push(k[0], k[1]);
        bent++;
      }
    }
    out.push(pts[2 * i]!, pts[2 * i + 1]!);
  }
  return { pts: out, bent };
}

/**
 * edit_copper bend on a track as it lies (the fix DRAW.ANGLE suggests): each piece off 45° becomes a
 * dogleg of a 45° and a straight piece, the way asked for first, the other way round where that one
 * comes nearer than the clearance to other nets' copper or the edge; the other corners stay. Refused,
 * naming what is in the way, where neither is clear. See docs/design/layout.md (drawn copper).
 */
function snapOffAngle(board: BoardView, t: DrawnTrack, bend: Bend, shape: { layer: CopperLayer; width: number }): { pts: number[]; snapped: number; turned: number } {
  const ways: Bend[] = bend === 'diagonal_first' ? ['diagonal_first', 'straight_first'] : ['straight_first', 'diagonal_first'];
  const others = board.tracks.filter((o) => idOf(o) !== t.id);
  const { caps: _caps, ...plain } = t;
  const focus = new Set([t.id]);
  const p = pointsOf(t.pts);
  const out: number[] = [p[0]!.x, p[0]!.y];
  let [snapped, turned] = [0, 0];
  for (let i = 1; i < p.length; i++) {
    const [ax, ay, c] = [out.at(-2)!, out.at(-1)!, p[i]!];
    const blocked: string[] = [];
    for (const [j, w] of ways.entries()) {
      const k = dogleg(ax, ay, c.x, c.y, w);
      if (!k) break;
      // (only the two new pieces are judged: what the rest of the track already breaks is not this op's)
      const view = { ...board, tracks: [...others, { ...plain, ...shape, pts: [ax, ay, k[0], k[1], c.x, c.y] }] };
      const hit = [...copperDrc(view, focus), ...edgeDrc(view, true, focus)].find((x) => x.severity === 'error' && RELAY_HARD.has(x.code));
      if (!hit) {
        out.push(k[0], k[1]);
        snapped++;
        if (j) turned++;
        blocked.length = 0;
        break;
      }
      blocked.push(`${w} by ${k[0]}, ${k[1]}: ${hit.message.replace(/ Move .*$/, '')}`);
    }
    if (blocked.length === ways.length) reject({ code: 'BOARD_INVALID', message: `${t.id}: its piece ${r3(ax)}, ${r3(ay)} → ${r3(c.x)}, ${r3(c.y)} is off 45°, and neither 45° corner is clear (${blocked.join('; ')}). Give the corners yourself with via (all of the track's corners, the ends stay), or move what is in the way.` });
    out.push(c.x, c.y);
  }
  return { pts: simplify(out), snapped, turned };
}

/** Per point of a track: 0 where it moved, -1 where it stayed (rebendSeams). */
const movedGroups = (n: number, moved: Set<number>) => Array.from({ length: n }, (_, i) => (moved.has(i) ? 0 : -1));

/* --------------------------------- the ops -------------------------------- */

export function setCopperMode(d: Design, op: Extract<EditOp, { op: 'set_copper_mode' }>): OpResult {
  if (op.mode === 'router') {
    if (!d.board?.drawn) return { op: op.op, effect: 'the copper is the router\'s already', ids: [] };
    const b = boardOf(d);
    const n = b.drawn!.tracks.length + b.drawn!.vias.length;
    delete b.drawn;
    return { op: op.op, effect: `copper back to the router (${n} drawn tracks and vias dropped); route lays it, keeping what still holds of the router's copper from before (route fresh: true routes the whole board again)`, ids: ['board'] };
  }
  if (d.board?.drawn) return { op: op.op, effect: 'the copper is drawn already', ids: [] };
  const before = placedOf(d);
  const copper = d.board?.copper;
  // the router's copper, if it is for the board as it is now (else nothing to start from)
  const current = op.keep !== false && copper && !copper.stopped && before.routing === 'done' && copperKey(d) === copper.key ? copper : null;
  const b = boardOf(d);
  // the parts stay exactly where they are shown now (from here on the placement only changes on purpose)
  b.placement = storedPlacement(before);
  // … and the placement choices with them: a two-pin part the router's placer turned round keeps
  // its choice's turn, which the frozen placer would apply again (issue #370)
  choicesWhereTheyStand(d, before, true);
  const ids = routerCopperIds(d, before, current ?? { tracks: [], vias: [] });
  const dc: DrawnCopper = { tracks: [], vias: [], next: ids.next };
  // (the router's copper counts as the helper's: route fresh may lay it again)
  // (the copper of a connection the agent laid, and copper it locked, is its own; the rest the helper's)
  for (const [{ laid, locked, ...t }, id] of ids.tracks) dc.tracks.push(anchored(before, { ...t, pts: [...t.pts], id, ...(laid || locked ? {} : { by: 'helper' as const }) })); // (its own points: drawn copper is moved in place, and the kept copper is shared with other copies of the design)
  for (const [{ laid, locked, ...v }, id] of ids.vias) dc.vias.push({ ...v, id, ...(laid || locked ? {} : { by: 'helper' as const }) });
  b.drawn = dc;
  // (the connections laid for the router: their copper, if routed, is the drawn copper now)
  // (and the locked copper: what of it was laid is drawn copper now, the agent's own)
  const laidBefore = b.laid?.length ?? 0;
  const lockedBefore = b.locked?.length ?? 0;
  delete b.laid;
  delete b.locked;
  return {
    op: op.op,
    effect: current
      ? `the copper is yours now: the router's ${dc.tracks.length} tracks and ${dc.vias.length} vias taken over as drawn copper (get_copper lists them by id)${laidBefore ? `, the ${laidBefore} connection(s) you laid for the router with them` : ''}${lockedBefore ? `, the locked copper of ${lockedBefore} net(s) with them` : ''}`
      : `the copper is yours now, nothing drawn yet${op.keep !== false && copper ? ' (the router\'s copper was not for this placement)' : ''}: draw_track, draw_via, or route nets for a first path`,
    ids: ['board'],
  };
}

/** A track whose ends lie on pad centres of its net: anchored there (the ends follow the pads). */
function anchored(board: BoardView, t: DrawnTrack): DrawnTrack {
  const at = (x: number, y: number): PadAnchor | undefined => {
    for (const p of board.parts) {
      const pad = p.pads.find((q) => q.netId === t.netId && Math.abs(q.x - x) < 0.005 && Math.abs(q.y - y) < 0.005);
      if (pad) return { componentId: p.componentId, pad: pad.number };
    }
    return undefined;
  };
  const from = at(t.pts[0]!, t.pts[1]!);
  const to = at(t.pts.at(-2)!, t.pts.at(-1)!);
  return { ...t, ...(from ? { from } : {}), ...(to ? { to } : {}) };
}


/**
 * How a track wider than the pad it ends on (by more than PAD_WIDTH_TOL: any amount) comes in, from
 * `toward` (the next point of the track): straight, along the pad's axis that way (`lead`: half the
 * width out from the pad, so the corner before it stays off the pad). Where the pad is as wide as
 * the track across that way, to its centre, cut square there (no round end beyond its far side);
 * else only to the pad's end (`edge`), cut square, and on from there as a neck at the pad's narrow
 * width (`neck`) to its centre. So no copper sticks out beyond the pad toward the next pin
 * (DRC.PAD_OVERHANG, issues #408, #497). Null where the pad takes the width, `toward` lies in the pad
 * (the way into it is given), or a pad of its net lies beside it (a row of pins the wide track is
 * meant to join). See docs/design/layout.md (drawn copper).
 */
function padEntry(board: BoardView, pad: BoardPad, width: number, toward: { x: number; y: number }): { lead: { x: number; y: number }; edge?: { x: number; y: number }; neck?: number } | null {
  const narrow = Math.min(pad.w, pad.h);
  if (pad.npth || width <= narrow + PAD_WIDTH_TOL + 1e-9 || padPointDist(pad, toward.x, toward.y) <= 1e-3) return null;
  if (padInRow(board.parts.flatMap((p) => p.pads), pad, width / 2)) return null;
  const [dx, dy] = [toward.x - pad.x, toward.y - pad.y];
  // (at 45°: along the pad's long side)
  const alongX = Math.abs(Math.abs(dx) - Math.abs(dy)) < 1e-6 ? pad.w >= pad.h : Math.abs(dx) > Math.abs(dy);
  const s = (alongX ? dx : dy) < 0 ? -1 : 1;
  const [half, across] = alongX ? [pad.w / 2, pad.h] : [pad.h / 2, pad.w];
  const at = (k: number) => (alongX ? { x: r3(pad.x + s * k), y: pad.y } : { x: pad.x, y: r3(pad.y + s * k) });
  if (width <= across + PAD_WIDTH_TOL + 1e-9) return { lead: at(half + width / 2) };
  return { lead: at(half + width / 2), edge: at(half), neck: narrow };
}

export function drawTrack(d: Design, op: Extract<EditOp, { op: 'draw_track' }>): OpResult {
  if (!d.board?.drawn) return layTrack(d, op);
  if (op.via?.some((p) => p.length > 2)) reject({ code: 'INVALID_OP', message: 'Drawn copper: a track stays on one layer; a layer change is a draw_via where two tracks meet (a point with a layer is for router copper).' });
  const { b, dc } = drawnOf(d);
  const board = placedOf(d);
  const ends = [op.from, op.to].map((e) => endOf(d, board, dc, e));
  const padNets = ends.flatMap((e) => (e.pad ? [{ ref: e.ref!, net: e.pad.netId }] : []));
  for (const p of padNets) if (!p.net) reject({ code: 'PIN_UNCONNECTED', message: `${p.ref} is not connected in the netlist; a track there would join nothing.` });
  const fixed = [...padNets, ...ends.flatMap((e) => (e.via ? [{ ref: e.ref!, net: e.via.netId }] : []))];
  let netId = op.net ? findNet(d, op.net)?.id : fixed[0]?.net;
  if (op.net && !netId) reject({ code: 'NET_UNKNOWN', message: `No net "${op.net}".`, candidates: Object.values(d.nets).map((n) => n.name) });
  if (!netId) reject({ code: 'INVALID_OP', message: 'A track between two points needs its net (net).' });
  const other = fixed.find((p) => p.net !== netId);
  if (other) reject({ code: 'NET_MISMATCH', message: `${other.ref} is on ${netName(d, other.net!)}, the track on ${netName(d, netId!)}: that would be a short.` });
  const smd = ends.flatMap((e) => (e.pad && !e.pad.drill ? e.pad.layers : []));
  const layer = op.layer ?? smd[0] ?? 'F.Cu';
  trackLayer(board, layer);
  const width = op.width_mm ?? defaultWidth(d, netId!, board, layer);
  const mid = (op.via ?? []).map(([x, y]) => ({ x, y }));
  // a pad narrower than the track: in straight, square at its centre or at its end and necked in (cap round: as asked)
  const entry = ends.map((e, i) => (e.pad && op.cap !== 'round' ? padEntry(board, e.pad, width, (i ? mid.at(-1) : mid[0]) ?? ends[1 - i]!) : null));
  const [e0, e1] = entry;
  const through = [...(e0 ? [e0.edge ?? ends[0]!, e0.lead] : [ends[0]!]), ...mid, ...(e1 ? [e1.lead, e1.edge ?? ends[1]!] : [ends[1]!])];
  const pts = e0 || e1 ? simplify(polyline(through, op.bend)) : polyline(through, op.bend);
  if (pts.length < 4) reject({ code: 'INVALID_OP', message: 'The track starts and ends at the same point.' });
  rejectTrackInKeepout(board, layer as CopperLayer, pts, width);
  const [f, t] = ends.map((e, i) => (entry[i]?.edge ? undefined : e.anchor));
  const caps: DrawnTrack['caps'] = op.cap === 'square' ? ['square', 'square'] : entry.some((x) => x && !x.edge) ? [e0 && !e0.edge ? 'square' : 'round', e1 && !e1.edge ? 'square' : 'round'] : undefined;
  const track: DrawnTrack = { id: nextId(dc, 't'), netId: netId!, layer, width, pts, ...(f ? { from: f } : {}), ...(t ? { to: t } : {}), ...(caps ? { caps } : {}) };
  // the necks, from the pad's end to its centre (anchored there: they follow the pad)
  const necks = entry.flatMap((x, i) => (x?.edge && x.neck ? [{ track: { id: nextId(dc, 't'), netId: netId!, layer, width: x.neck, pts: [x.edge.x, x.edge.y, ends[i]!.x, ends[i]!.y], to: ends[i]!.anchor! } as DrawnTrack, ref: ends[i]!.ref! }] : []));
  dc.tracks.push(...necks.map((n) => n.track));
  const squared = op.cap ? [] : squareSteps(dc.tracks, track);
  dc.tracks.push(track);
  // a taper where it meets a track of another width end to end (Track.taper)
  const tapered = op.taper_mm ? taperSteps(dc.tracks.filter((x) => x !== track), track, op.taper_mm) : [];
  d.board = b;
  const capped = track.caps ? ` (${track.caps[0] === track.caps[1] ? `${track.caps[0]} ends` : `${track.caps[0]} start, ${track.caps[1]} end`})` : '';
  const others = squared.length ? `; the end of ${squared.join(', ')} at it cut square` : '';
  const necked = necks.map((n) => `; into ${n.ref} (${n.track.width} mm across, narrower than the track) it comes in straight, stops square at its end and goes on as ${n.track.id}, ${n.track.width} mm, to the pad's centre`).join('');
  const straight = ends.flatMap((e, i) => (entry[i] && !entry[i].edge ? [`; into ${e.ref} it comes in straight and ends square at the centre (the pad is narrower than the track the other way)`] : [])).join('');
  const tapers = op.taper_mm ? (tapered.length ? tapered.map((x) => `; ${x.id} tapers from ${x.from} to ${x.to} mm over ${x.mm} mm`).join('') : '; no track of another width ends at its ends: nothing to taper') : '';
  return { op: op.op, effect: `track ${track.id}: ${netName(d, netId!)} on ${layer}, ${width} mm${capped}, ${pts.length / 2 - 1} piece(s), ${r3(polyLength(pts))} mm${others}${necked}${straight}${tapers}`, ids: ['board', track.id, ...necks.map((n) => n.track.id)] };
}

/**
 * A filled polygon of copper on a net: stored as a drawn track with `fill` (its outline closed, width
 * 0), so it is erased, moved and routed round as a track is, and the checks, the joins, the Gerbers
 * and KiCad take it as the area it is. Simple polygons only: edges that cross are refused. See
 * docs/design/layout.md (drawn copper, the ops).
 */
export function drawPolygon(d: Design, op: Extract<EditOp, { op: 'draw_polygon' }>): OpResult {
  const { b, dc } = drawnOf(d);
  const board = placedOf(d);
  const netId = findNet(d, op.net)?.id;
  if (!netId) reject({ code: 'NET_UNKNOWN', message: `No net "${op.net}".`, candidates: Object.values(d.nets).map((n) => n.name) });
  const layer = op.layer ?? 'F.Cu';
  trackLayer(board, layer);
  // corners in order, a corner given twice in a row once, the first not repeated at the end
  const pts: number[] = [];
  for (const [x, y] of op.points.map(([x, y]) => [r3(x), r3(y)] as const)) if (!pts.length || x !== pts.at(-2) || y !== pts.at(-1)) pts.push(x, y);
  if (pts.length > 4 && pts[0] === pts.at(-2) && pts[1] === pts.at(-1)) pts.splice(-2);
  const n = pts.length / 2;
  let area = 0;
  for (let i = 0; i < n; i++) area += pts[2 * i]! * pts[(2 * i + 3) % (2 * n)]! - pts[(2 * i + 2) % (2 * n)]! * pts[2 * i + 1]!;
  area = r3(Math.abs(area) / 2);
  if (n < 3 || area <= 0) reject({ code: 'INVALID_OP', message: 'The polygon has no area: give at least 3 corners that are not on one line.' });
  // no corner where the outline turns straight back, and no two edges that are not neighbours meeting
  const at = (i: number) => [pts[(2 * i) % (2 * n)]!, pts[(2 * i + 1) % (2 * n)]!] as const;
  for (let i = 0; i < n; i++) {
    const [[ax, ay], [px, py], [cx, cy]] = [at(i + n - 1), at(i), at(i + 1)];
    if (Math.abs((ax - px) * (cy - py) - (ay - py) * (cx - px)) < 1e-9 && (ax - px) * (cx - px) + (ay - py) * (cy - py) > 0) {
      reject({ code: 'INVALID_OP', message: `The polygon's outline turns back on itself at (${px}, ${py}): give its corners in order round the outline.` });
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const [[ax, ay], [bx, by], [cx, cy], [dx, dy]] = [at(i), at(i + 1), at(j), at(j + 1)];
      if (segSegDist(ax, ay, bx, by, cx, cy, dx, dy) < 1e-9) reject({ code: 'INVALID_OP', message: `The polygon's edges ${i + 1} and ${j + 1} cross or touch: give its corners in order round the outline, a simple polygon (an L, a U), not one that crosses itself.` });
    }
  }
  const outline = [...pts, pts[0]!, pts[1]!];
  rejectTrackInKeepout(board, layer as CopperLayer, outline, 0);
  const track: DrawnTrack = { id: nextId(dc, 't'), netId: netId!, layer, width: 0, pts: outline, fill: true };
  dc.tracks.push(track);
  d.board = b;
  return { op: op.op, effect: `polygon ${track.id}: ${netName(d, netId!)} on ${layer}, ${n} corners, ${area} mm²`, ids: ['board', track.id] };
}

/**
 * A filled rectangle of copper: laid as a track along its long side, as wide as its short side,
 * cut square at both ends (Track.caps), so it is exactly the rectangle and is checked, joined and
 * exported as a track is. A pad given as a corner: the rectangle takes in the whole pad. See
 * docs/design/layout.md (drawn copper, the ops).
 */
export function drawRect(d: Design, op: Extract<EditOp, { op: 'draw_rect' }>): OpResult {
  drawnOf(d);
  const board = placedOf(d);
  const pads = [op.from, op.to].flatMap((e) => (typeof e === 'string' ? [{ ref: e, ...padOf(d, board, e) }] : []));
  for (const p of pads) if (!p.pad.netId) reject({ code: 'PIN_UNCONNECTED', message: `${p.ref} is not connected in the netlist; copper there would join nothing.` });
  const netId = op.net ? findNet(d, op.net)?.id : pads[0]?.pad.netId;
  if (op.net && !netId) reject({ code: 'NET_UNKNOWN', message: `No net "${op.net}".`, candidates: Object.values(d.nets).map((n) => n.name) });
  if (!netId) reject({ code: 'INVALID_OP', message: 'A rectangle between two points needs its net (net).' });
  const other = pads.find((p) => p.pad.netId !== netId);
  if (other) reject({ code: 'NET_MISMATCH', message: `${other.ref} is on ${netName(d, other.pad.netId!)}, the rectangle on ${netName(d, netId!)}: that would be a short.` });
  const box = [op.from, op.to].map((e) => {
    if (typeof e !== 'string') return [e[0], e[1], e[0], e[1]];
    const p = pads.find((x) => x.ref === e)!.pad;
    return [p.x - p.w / 2, p.y - p.h / 2, p.x + p.w / 2, p.y + p.h / 2];
  });
  const [x0, y0, x1, y1] = [Math.min(box[0]![0]!, box[1]![0]!), Math.min(box[0]![1]!, box[1]![1]!), Math.max(box[0]![2]!, box[1]![2]!), Math.max(box[0]![3]!, box[1]![3]!)].map(r3) as [number, number, number, number];
  const [w, h] = [r3(x1 - x0), r3(y1 - y0)];
  if (w <= 0 || h <= 0) reject({ code: 'INVALID_OP', message: `The rectangle (${x0}, ${y0}) – (${x1}, ${y1}) has no area: give two opposite corners.` });
  // along its long side, as wide as the short one
  const [cx, cy] = [r3((x0 + x1) / 2), r3((y0 + y1) / 2)];
  const [from, to, width]: [[number, number], [number, number], number] = w >= h ? [[x0, cy], [x1, cy], h] : [[cx, y0], [cx, y1], w];
  const smd = pads.flatMap((p) => (p.pad.drill ? [] : p.pad.layers));
  const r = drawTrack(d, { op: 'draw_track', from, to, net: netName(d, netId!), layer: op.layer ?? smd[0] ?? 'F.Cu', width_mm: width, cap: 'square' });
  const id = r.ids?.find((x) => x.startsWith('t'));
  const t = d.board!.drawn!.tracks.find((x) => x.id === id)!;
  return { ...r, op: op.op, effect: `rect ${id}: ${netName(d, netId!)} on ${t.layer}, (${x0}, ${y0}) – (${x1}, ${y1}), ${w} × ${h} mm (a track ${width} mm wide, square ends)` };
}

/**
 * draw_track while the copper is the router's: one connection the agent lays (BoardSettings.laid),
 * pad to pad through the points given, each kept relative to the end pad it is nearer so it moves
 * with that part. The route step lays it first, every pass the same way (docs/design/layout.md
 * §5.8). Checked against the board as it stands now; the same two pads again replace it.
 */
function layTrack(d: Design, op: Extract<EditOp, { op: 'draw_track' }>): OpResult {
  const board = placedOf(d);
  if (op.bend) reject({ code: 'INVALID_OP', message: 'Router copper: the router finds the way between your points (bend is for drawn copper); give only the points where the way matters.' });
  if (op.cap) reject({ code: 'INVALID_OP', message: 'Router copper: cap is for drawn copper; the router itself cuts a wide track square where it necks into a pad.' });
  const end = (e: string | [number, number], which: string) => {
    if (typeof e !== 'string' || /^v\d+$/i.test(e)) reject({ code: 'INVALID_OP', message: `Router copper: a track you lay joins two pads ("U1.3"); its ${which} is not a pad. To draw copper anywhere, set_copper_mode mode "drawn" first.` });
    const { pad, anchor } = padOf(d, board, e as string);
    return { pad, anchor, label: `${d.components[anchor.componentId]?.refdes ?? '?'}.${pad.number}` };
  };
  const a = end(op.from, 'start');
  const z = end(op.to, 'end');
  if (a.pad === z.pad) reject({ code: 'INVALID_OP', message: `from and to are the same pad (${a.label}).` });
  const netId = a.pad.netId;
  if (!netId) reject({ code: 'PIN_UNCONNECTED', message: `${a.label} is not connected in the netlist; a track there would join nothing.` });
  if (z.pad.netId !== netId) reject({ code: 'NET_MISMATCH', message: `${a.label} is on ${netName(d, netId!)}, ${z.label} on ${z.pad.netId ? netName(d, z.pad.netId) : 'no net'}: a track joins two pads of one net.` });
  if (op.net && findNet(d, op.net)?.id !== netId) reject({ code: 'NET_MISMATCH', message: `${a.label} and ${z.label} are on ${netName(d, netId!)}, not ${op.net}.` });
  if (op.layer) trackLayer(board, op.layer);
  for (const p of op.via ?? []) if (p[2]) trackLayer(board, p[2]);
  // an SMD pad only on its own layer: the layer the track leaves it on, and the one it reaches the other on
  const onPad = (e: typeof a, l: string | undefined, first: boolean) => {
    if (l && !e.pad.drill && !e.pad.layers.includes(l as CopperLayer)) reject({ code: 'BOARD_INVALID', message: `${e.label} is on ${e.pad.layers.join(', ')}, the track ${first ? 'starts' : 'ends'} on ${l}: ${first ? 'start on its layer' : 'give the last point its layer'} (a point with a layer changes layer there, with a via).` });
  };
  onPad(a, op.layer, true);
  onPad(z, [...(op.via ?? [])].reverse().find((p) => p[2])?.[2] ?? op.layer, false);
  const b = boardCopy(d);
  if (op.width_mm !== undefined) {
    if (op.width_mm < 0.1 || op.width_mm > 10) reject({ code: 'PARAM_INVALID', message: `A track of ${op.width_mm} mm cannot be made; give 0.1–10 mm.` });
    if (b.fab && op.width_mm < b.fab.limits.track - 1e-9) reject({ code: 'FAB_LIMIT', message: `A ${op.width_mm} mm track is below ${b.fab.house}'s limit (${b.fab.limits.track} mm, ${b.fab.tier}).` });
  }
  const { w, h } = board.outline;
  const through: NonNullable<LaidTrack['through']> = (op.via ?? []).map(([px, py, layer]) => {
    const [x, y] = [r3(px), r3(py)];
    if (x < 0 || y < 0 || x > w || y > h) reject({ code: 'BOARD_INVALID', message: `The point (${x}, ${y}) is off the board (${w} × ${h} mm).` });
    // relative to the end pad it is nearer: it moves with that part
    const near = Math.hypot(x - a.pad.x, y - a.pad.y) <= Math.hypot(x - z.pad.x, y - z.pad.y) ? 'from' : 'to';
    const pad = near === 'from' ? a.pad : z.pad;
    return { end: near, dx: r3(x - pad.x), dy: r3(y - pad.y), ...(layer ? { layer } : {}) };
  });
  const list = [...(b.laid ?? [])];
  const key = (p: PadAnchor) => `${p.componentId} ${p.pad}`;
  const [ka, kz] = [key(a.anchor), key(z.anchor)];
  // the same two pads again: replaces it
  const was = list.findIndex((t) => (key(t.from) === ka && key(t.to) === kz) || (key(t.from) === kz && key(t.to) === ka));
  let id = was >= 0 ? list[was]!.id : '';
  for (let i = 1; !id; i++) if (!list.some((t) => t.id === `t${i}`)) id = `t${i}`;
  const track: LaidTrack = {
    id,
    netId: netId!,
    from: a.anchor,
    to: z.anchor,
    ...(op.layer ? { layer: op.layer } : {}),
    ...(op.width_mm !== undefined ? { width: r3(op.width_mm) } : {}),
    ...(op.exact ? { exact: true } : {}),
    ...(through.length ? { through } : {}),
  };
  if (was >= 0) list[was] = track;
  else list.push(track);
  b.laid = list;
  d.board = b;
  const pts = (op.via ?? []).map(([x, y, l]) => `(${r3(x)}, ${r3(y)}${l ? ` → ${l}` : ''})`);
  const what = `${a.label} → ${z.label} (${netName(d, netId!)}), ${op.layer ?? (op.exact ? 'on its pad\'s layer' : 'on the layers the router picks')}, ${op.width_mm !== undefined ? `${r3(op.width_mm)} mm` : "the net's width"}${pts.length ? `, through ${pts.join(', ')}` : ''}${op.exact ? ', exactly as given' : ''}`;
  return { op: op.op, effect: `laid connection ${id}${was >= 0 ? ' (replaced)' : ''}: ${what}; route lays it first, as asked, and never rips it up (get_board laid_tracks)`, ids: ['board'] };
}

/** erase_copper while the copper is the router's: the connections the agent laid (BoardSettings.laid). */
function eraseLaid(d: Design, op: Extract<EditOp, { op: 'erase_copper' }>): OpResult {
  const list = d.board?.laid ?? [];
  if (!op.all && !op.ids?.length && !op.nets?.length && !op.parts?.length && !op.rect) reject({ code: 'INVALID_OP', message: 'erase_copper needs ids, nets, parts, rect or all.' });
  const unknown = (op.ids ?? []).filter((id) => !list.some((t) => t.id === id.toLowerCase()));
  if (unknown.length) reject({ code: 'REF_UNKNOWN', message: `No connection ${unknown.join(', ')} is laid (the copper is the router's: erase_copper takes away the connections you laid with draw_track).`, candidates: list.map((t) => t.id) });
  const nets = new Set((op.nets ?? []).map((n) => {
    const net = findNet(d, n);
    if (!net) reject({ code: 'NET_UNKNOWN', message: `No net "${n}".`, candidates: Object.values(d.nets).map((x) => x.name) });
    return net!.id;
  }));
  const parts = new Set((op.parts ?? []).map((r) => resolveComponent(d, r).id));
  const ids = new Set((op.ids ?? []).map((id) => id.toLowerCase()));
  const view = op.rect ? placedOf(d).laid ?? [] : [];
  const inRect = (x: number, y: number) => !!op.rect && x >= op.rect.x_mm && y >= op.rect.y_mm && x <= op.rect.x_mm + op.rect.width_mm && y <= op.rect.y_mm + op.rect.height_mm;
  const padAt = (label: string) => placedOf(d).parts.find((p) => p.refdes === label.slice(0, label.lastIndexOf('.')))?.pads.find((q) => q.number === label.slice(label.lastIndexOf('.') + 1));
  const inside = (t: LaidTrack) => {
    const v = view.find((x) => x.id === t.id);
    return !!v && (v.through.some((p) => inRect(p.x, p.y)) || [v.from, v.to].some((e) => { const p = padAt(e); return !!p && inRect(p.x, p.y); }));
  };
  const goes = (t: LaidTrack) => op.all || ids.has(t.id) || nets.has(t.netId) || parts.has(t.from.componentId) || parts.has(t.to.componentId) || inside(t);
  const gone = list.filter(goes).map((t) => t.id);
  if (!gone.length) return { op: op.op, effect: 'nothing matched', ids: [] };
  const b = boardCopy(d);
  const keep = list.filter((t) => !goes(t));
  if (keep.length) b.laid = keep;
  else delete b.laid;
  d.board = b;
  return { op: op.op, effect: `erased ${gone.length} laid connection(s): ${gone.join(', ')}; the router routes them its own way`, ids: ['board'] };
}

/**
 * A differential pair: two tracks either side of a centre line (from the midpoint of the two
 * starts, through the corners given, to the midpoint of the two ends), their centres (width + gap)
 * / 2 off it with mitred corners, so the gap holds round every bend. Each track comes in from its
 * pad with a 45° jog, both joining the pair at one point, and goes out to its pad the same way at
 * the far end. The positive track keeps to the side its pad is on.
 */
export function drawPair(d: Design, op: Extract<EditOp, { op: 'draw_pair' }>): OpResult {
  const { b, dc } = drawnOf(d);
  const board = placedOf(d);
  const from = op.from.map((e) => endOf(d, board, dc, e)) as [End, End];
  const to = op.to.map((e) => endOf(d, board, dc, e)) as [End, End];
  for (const e of [...from, ...to]) if (e.pad && !e.pad.netId) reject({ code: 'PIN_UNCONNECTED', message: `${e.ref} is not connected in the netlist; a track there would join nothing.` });
  const netOf = (e: End) => e.pad?.netId ?? e.via?.netId;
  const nets = [0, 1].map((k) => netOf(from[k]!) ?? netOf(to[k]!));
  if (!nets[0] || !nets[1]) reject({ code: 'INVALID_OP', message: 'Each track of a pair needs a pad or a via of its net at one of its ends.' });
  if (nets[0] === nets[1]) reject({ code: 'NET_MISMATCH', message: `Both ends are on ${netName(d, nets[0]!)}: a pair is two nets, positive first at each end.` });
  for (const [k, e] of [[0, from[0]], [1, from[1]], [0, to[0]], [1, to[1]]] as const) {
    const n = netOf(e);
    if (n && n !== nets[k]) reject({ code: 'NET_MISMATCH', message: `${e.ref} is on ${netName(d, n)}, but the ${k === 0 ? 'first' : 'second'} track is ${netName(d, nets[k]!)}: give the two ends in the same order at both ends (positive first).` });
  }
  const smd = [...from, ...to].flatMap((e) => (e.pad && !e.pad.drill ? e.pad.layers : []));
  const layer = op.layer ?? smd[0] ?? 'F.Cu';
  trackLayer(board, layer);
  const rule = board.impedance?.find((v) => v.pair && v.nets.includes(nets[0]!) && v.nets.includes(nets[1]!));
  const lay = rule?.layers.find((l) => l.layer === layer);
  const w = op.width_mm ?? lay?.width ?? defaultWidth(d, nets[0]!, board, layer);
  const gap = op.gap_mm ?? lay?.gap ?? b.rules.clearance;
  const half = (w + gap) / 2;
  // the centre line, with the 45° corners asked for
  const mid = (p: End, q: End) => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 });
  const c = pointsOf(polyline([mid(from[0], from[1]), ...(op.via ?? []).map(([x, y]) => ({ x, y })), mid(to[0], to[1])], op.bend));
  if (c.length < 2) reject({ code: 'INVALID_OP', message: 'The pair starts and ends at the same place.' });
  const dirs = c.slice(1).map((q, i) => {
    const l = Math.hypot(q.x - c[i]!.x, q.y - c[i]!.y);
    return { ux: (q.x - c[i]!.x) / l, uy: (q.y - c[i]!.y) / l, len: l };
  });
  // (the normal: the side a positive offset lies on)
  const nrm = (u: { ux: number; uy: number }) => ({ nx: -u.uy, ny: u.ux });
  for (let i = 1; i < dirs.length; i++) {
    if (dirs[i - 1]!.ux * dirs[i]!.ux + dirs[i - 1]!.uy * dirs[i]!.uy < -1e-6) reject({ code: 'INVALID_OP', message: `The centre line turns back on itself at ${r3(c[i]!.x)}, ${r3(c[i]!.y)}: a pair bends by 90° at most at a corner (45° is better).` });
  }
  const first = { ...dirs[0]!, ...nrm(dirs[0]!) };
  const last = { ...dirs.at(-1)!, ...nrm(dirs.at(-1)!) };
  // which side each track keeps to: the side its start lies on, and its end must agree
  const lat = (e: End, o: { x: number; y: number }, u: { nx: number; ny: number }) => (e.x - o.x) * u.nx + (e.y - o.y) * u.ny;
  const sideStart = Math.sign(lat(from[0], c[0]!, first) - lat(from[1], c[0]!, first));
  const sideEnd = Math.sign(lat(to[0], c.at(-1)!, last) - lat(to[1], c.at(-1)!, last));
  if (!sideStart || !sideEnd) reject({ code: 'INVALID_OP', message: `The two ${!sideStart ? 'starts' : 'ends'} lie one behind the other along the centre line: let the centre line leave them across, between the two.` });
  if (sideStart !== sideEnd) {
    reject({ code: 'INVALID_OP', message: `The positive track starts on the ${sideStart > 0 ? 'one' : 'other'} side of the centre line and would end on the other: the two tracks would cross. Lead the centre line round so each end stays on its side (or check the order of the ends).` });
  }
  const offs = [sideStart * half, -sideStart * half];
  // how far along the first (last) piece the tracks need to come in from their pads at 45°
  const reach = (ends: [End, End], o: { x: number; y: number }, u: { ux: number; uy: number; nx: number; ny: number }, sign: number) =>
    Math.max(...ends.map((e, k) => sign * ((e.x - o.x) * u.ux + (e.y - o.y) * u.uy) + Math.abs(offs[k]! - lat(e, o, u))));
  const inAt = Math.max(0, reach(from, c[0]!, first, 1));
  const outAt = Math.max(0, reach(to, c.at(-1)!, last, -1));
  // each piece of the centre line holds what its ends need: the tracks coming together at the
  // start and going apart at the end, and at a corner the inner track's corner standing back by
  // half the pair's pitch × tan(half the turn) (else it would fold back on itself)
  const setback = (j: number) => {
    if (j <= 0 || j >= c.length - 1) return 0;
    const [p, q] = [dirs[j - 1]!, dirs[j]!];
    return half * Math.tan(Math.acos(Math.max(-1, Math.min(1, p.ux * q.ux + p.uy * q.uy))) / 2);
  };
  dirs.forEach((d, i) => {
    const [a, b] = [i === 0 ? inAt : setback(i), i === dirs.length - 1 ? outAt : setback(i + 1)];
    if (d.len + 1e-6 >= a + b) return;
    const where = `${r3(c[i]!.x)}, ${r3(c[i]!.y)} → ${r3(c[i + 1]!.x)}, ${r3(c[i + 1]!.y)}`;
    reject({
      code: 'INVALID_OP',
      message:
        i === 0 || i === dirs.length - 1
          ? `The tracks need ${r3(a + b)} mm on the centre line's ${dirs.length === 1 ? 'one piece' : i === 0 ? 'first piece' : 'last piece'} (${where}, ${r3(d.len)} mm) to come together from their pads at 45°${(i === 0 ? b : a) > 0 ? ' and turn at its corner' : ''}. Put its ${i === 0 ? 'first' : 'last'} corner further from the pads.`
          : `The centre line's piece ${where} is ${r3(d.len)} mm; the pair needs ${r3(a + b)} mm there to turn at both of its corners (the inner track's corners stand back). Put those corners further apart.`,
    });
  });
  const tracks: DrawnTrack[] = [0, 1].map((k) => {
    const o = offs[k]!;
    const e0 = from[k]!;
    const e1 = to[k]!;
    // in: a 45° jog from the pad onto the pair's side, straight on to where the pair begins
    const d0 = o - lat(e0, c[0]!, first);
    const a0 = { x: e0.x + first.ux * Math.abs(d0) + first.nx * d0, y: e0.y + first.uy * Math.abs(d0) + first.ny * d0 };
    const j0 = { x: c[0]!.x + first.ux * inAt + first.nx * o, y: c[0]!.y + first.uy * inAt + first.ny * o };
    // the corners, mitred: the gap holds round each bend
    const corners = c.slice(1, -1).map((q, i) => {
      const [n1, n2] = [nrm(dirs[i]!), nrm(dirs[i + 1]!)];
      const k2 = 1 + n1.nx * n2.nx + n1.ny * n2.ny;
      return { x: q.x + (o * (n1.nx + n2.nx)) / k2, y: q.y + (o * (n1.ny + n2.ny)) / k2 };
    });
    // out: the same at the far end
    const cl = c.at(-1)!;
    const d1 = o - lat(e1, cl, last);
    const j1 = { x: cl.x - last.ux * outAt + last.nx * o, y: cl.y - last.uy * outAt + last.ny * o };
    const a1 = { x: e1.x - last.ux * Math.abs(d1) + last.nx * d1, y: e1.y - last.uy * Math.abs(d1) + last.ny * d1 };
    const pts = simplify(polyline([e0, a0, j0, ...corners, j1, a1, e1]));
    if (pts.length < 4) reject({ code: 'INVALID_OP', message: 'A track of the pair starts and ends at the same point.' });
    const net = nets[k]!;
    rejectTrackInKeepout(board, layer as CopperLayer, pts, w, `The ${k === 0 ? 'positive' : 'negative'} track of the pair`);
    return { id: nextId(dc, 't'), netId: net, layer, width: w, pts, ...(e0.anchor ? { from: e0.anchor } : {}), ...(e1.anchor ? { to: e1.anchor } : {}) };
  });
  dc.tracks.push(...tracks);
  d.board = b;
  const [lp, ln] = tracks.map((t) => r3(polyLength(t.pts)));
  return {
    op: op.op,
    effect: `pair ${netName(d, nets[0]!)}/${netName(d, nets[1]!)} on ${layer}: ${tracks[0]!.id} ${lp} mm, ${tracks[1]!.id} ${ln} mm (${r3(Math.abs(lp! - ln!))} mm apart in length), ${w} mm wide, ${gap} mm apart${lay ? ` (${rule!.id}: ${lay.ohms} Ω)` : rule ? '' : '; no impedance rule for these nets (set_impedance)'}`,
    ids: ['board', ...tracks.map((t) => t.id)],
  };
}

export function drawVia(d: Design, op: Extract<EditOp, { op: 'draw_via' }>): OpResult {
  const { b, dc } = drawnOf(d);
  const net = findNet(d, op.net);
  if (!net) reject({ code: 'NET_UNKNOWN', message: `No net "${op.net}".`, candidates: Object.values(d.nets).map((n) => n.name) });
  const drill = op.drill_mm ?? b.rules.viaDrill;
  const size = op.size_mm ?? Math.max(b.rules.viaPad, drill + 0.2);
  viaSize(drill, size, b.fab);
  if (b.keepouts?.length) rejectViaInKeepout(placedOf(d), op.at[0], op.at[1], size);
  const via: DrawnVia = { id: nextId(dc, 'v'), netId: net!.id, x: r3(op.at[0]), y: r3(op.at[1]), drill, pad: size, ...(op.fill ? { fill: op.fill } : {}) };
  dc.vias.push(via);
  return { op: op.op, effect: `via ${via.id}: ${net!.name} at ${via.x}, ${via.y} (${drill}/${size} mm${op.fill ? ', filled and capped' : ''})`, ids: ['board', via.id] };
}

function viaSize(drill: number, size: number, fab?: FabProfile) {
  const why = viaRingIssue(drill, size);
  if (why) reject({ code: 'BOARD_INVALID', message: why });
  const fabWhy = fabViaRingIssue(fab, drill, size);
  if (fabWhy) reject({ code: 'FAB_LIMIT', message: fabWhy });
}

/** Whether a track's end (point index 0 or the last) lies on a pad of its net (it stays there when the track is shifted). */
function onPad(board: BoardView, t: DrawnTrack, i: number): boolean {
  if ((i === 0 && t.from) || (i > 0 && t.to)) return true;
  const [x, y] = [t.pts[2 * i]!, t.pts[2 * i + 1]!];
  return board.parts.some((p) => p.pads.some((q) => q.netId === t.netId && (!!q.drill || q.layers.includes(t.layer)) && padPointDist(q, x, y) <= 1e-3));
}

const onVia = (v: Via, x: number, y: number) => Math.hypot(v.x - x, v.y - y) <= v.pad / 2 + 1e-3;

/** The pad of its net a track's end (point index 0 or the last) lies on, with its name ("C5.2"). */
function padUnder(board: BoardView, t: DrawnTrack, i: number): { pad: BoardPad; ref: string } | undefined {
  const anchor = i === 0 ? t.from : t.to;
  const [x, y] = [t.pts[2 * i]!, t.pts[2 * i + 1]!];
  for (const p of board.parts) {
    const pad = anchor ? (p.componentId === anchor.componentId ? p.pads.find((q) => q.number === anchor.pad) : undefined) : p.pads.find((q) => q.netId === t.netId && (!!q.drill || q.layers.includes(t.layer)) && padPointDist(q, x, y) <= 1e-3);
    if (pad) return { pad, ref: `${p.refdes}.${pad.number}` };
  }
  return undefined;
}

/**
 * edit_copper align_to_pad (issue #413): each drop via (a track from a pad of its net ends on it)
 * moves across onto that pad's axis where it lies within its own radius of it; the drop runs
 * straight, the other tracks' ends on it go along. A via whose move would bring copper too near
 * other copper or the edge stays, named with what is in the way. Returns what it said, and the
 * tracks that went along.
 */
function alignToPad(board: BoardView, dc: DrawnCopper, vias: DrawnVia[], diagonal = false): { said: string[]; along: string[] } {
  const own = (t: Track) => dc.tracks.find((x) => x.id === idOf(t));
  let view: BoardView = { ...board, tracks: board.tracks.map((t) => (own(t) ? { ...t, ...own(t)!, pts: own(t)!.pts.slice() } : t)), vias: board.vias.map((v) => dc.vias.find((x) => x.id === idOf(v)) ?? v) };
  const hard = (b: BoardView, focus: Set<string>) => [...copperDrc(b, focus), ...edgeDrc(b, true, focus)].filter((x) => x.severity === 'error' && RELAY_HARD.has(x.code));
  const [said, along] = [[] as string[], [] as string[]];
  for (const v of vias) {
    const ends = dc.tracks.flatMap((t) => [0, t.pts.length / 2 - 1].filter((i) => t.netId === v.netId && onVia(v, t.pts[2 * i]!, t.pts[2 * i + 1]!)).map((i) => ({ t, i })));
    const drops = ends.flatMap(({ t, i }) => {
      const far = i === 0 ? t.pts.length / 2 - 1 : 0;
      const under = padUnder(board, t, far);
      return under ? [{ t, far, ...under }] : [];
    });
    const drop = drops.sort((a, b) => Math.hypot(a.pad.x - v.x, a.pad.y - v.y) - Math.hypot(b.pad.x - v.x, b.pad.y - v.y))[0];
    if (!drop) {
      said.push(`${v.id} has no track to a pad`);
      continue;
    }
    const [ox, oy] = [v.x - drop.pad.x, v.y - drop.pad.y];
    // the moves across onto an axis (with diagonal, onto a 45° line too): the shortest
    const sx = (a: number) => (a < 0 ? -1 : 1);
    const moves: [number, number][] = [[-ox, 0], [0, -oy], ...(diagonal ? ([[sx(ox) * Math.abs(oy) - ox, 0], [0, sx(oy) * Math.abs(ox) - oy]] as [number, number][]) : [])];
    const [dx, dy] = moves.sort((a, b) => Math.hypot(...a) - Math.hypot(...b))[0]!;
    const off = Math.hypot(dx, dy);
    if (off < 1e-3) continue;
    if (off > v.pad / 2) {
      said.push(`${v.id} stays: ${r3(off)} mm off ${drop.ref}'s axes, more than its radius`);
      continue;
    }
    const [nx, ny] = [r3(v.x + dx), r3(v.y + dy)];
    const pts = new Map<string, number[]>();
    for (const { t, i } of ends) {
      if (t === drop.t) continue;
      const q = (pts.get(t.id) ?? t.pts).slice();
      [q[2 * i], q[2 * i + 1]] = [nx, ny];
      pts.set(t.id, q);
    }
    pts.set(drop.t.id, drop.far === 0 ? [drop.pad.x, drop.pad.y, nx, ny] : [nx, ny, drop.pad.x, drop.pad.y]);
    const next: BoardView = { ...view, tracks: view.tracks.map((t) => (pts.has(idOf(t)!) ? { ...t, pts: pts.get(idOf(t)!)! } : t)), vias: view.vias.map((o) => (idOf(o) === v.id ? { ...o, x: nx, y: ny } : o)) };
    const focus = new Set([v.id, ...pts.keys()]);
    const was = hard(view, focus).length;
    const now = hard(next, focus);
    if (now.length > was) {
      said.push(`${v.id} stays off ${drop.ref}'s axis: ${now.at(-1)!.message.replace(/ Move .*$/, '')}`);
      continue;
    }
    [v.x, v.y] = [nx, ny];
    for (const t of dc.tracks) if (pts.has(t.id)) t.pts = pts.get(t.id)!;
    along.push(...[...pts.keys()]);
    said.push(`${v.id} onto ${drop.ref}'s axis (moved ${r3(dx)}, ${r3(dy)} mm)`);
    view = next;
  }
  return { said, along };
}

export function editCopper(d: Design, op: Extract<EditOp, { op: 'edit_copper' }>): OpResult {
  const { b, dc } = drawnOf(d);
  const ids = [...new Set(op.ids.map((x) => x.toLowerCase()))];
  const unknown = ids.filter((id) => !dc.tracks.some((t) => t.id === id) && !dc.vias.some((v) => v.id === id));
  if (unknown.length) reject({ code: 'REF_UNKNOWN', message: `No drawn copper ${unknown.join(', ')}.`, candidates: [...dc.tracks.map((t) => t.id), ...dc.vias.map((v) => v.id)].slice(0, 40) });
  const tracks = dc.tracks.filter((t) => ids.includes(t.id));
  const vias = dc.vias.filter((v) => ids.includes(v.id));
  // (with move, bend bends what the move stretches, the tracks at a moved via too)
  const forTracks = op.via !== undefined || (op.bend !== undefined && !op.move) || op.width_mm !== undefined || op.layer !== undefined || op.cap !== undefined || op.taper_mm !== undefined;
  const forVias = op.drill_mm !== undefined || op.size_mm !== undefined || op.fill !== undefined || !!op.align_to_pad;
  if (!op.move && !forTracks && !forVias && !op.straighten) reject({ code: 'INVALID_OP', message: 'edit_copper needs move, via, bend, width_mm, layer, cap, taper_mm, drill_mm, size_mm, fill, align_to_pad or straighten.' });
  if (forTracks && !tracks.length) reject({ code: 'INVALID_OP', message: 'via, bend, width_mm, layer, cap and taper_mm change tracks; ids names only vias.' });
  if (forVias && !vias.length) reject({ code: 'INVALID_OP', message: 'drill_mm, size_mm, fill and align_to_pad change vias; ids names only tracks.' });
  // (via [] takes many tracks: each straight from end to end; issue #413)
  if (op.via?.length && tracks.length !== 1) reject({ code: 'INVALID_OP', message: 'New corners (via) are for one track at a time; via [] (each straight from end to end) and bend take many.' });
  // (a filled polygon, draw_polygon, has no width, corners to bend or ends: it moves whole and changes layer)
  const poly = tracks.find((t) => t.fill);
  if (poly && (op.via !== undefined || op.bend !== undefined || op.width_mm !== undefined || op.cap !== undefined || op.taper_mm !== undefined || op.straighten)) reject({ code: 'INVALID_OP', message: `${poly.id} is a filled polygon: edit_copper only moves it (move) or puts it on another layer (layer); to change its shape, erase it and draw it again.` });
  const board = placedOf(d);
  if (op.layer) trackLayer(board, op.layer);
  const did: string[] = [];
  const along: string[] = [];
  if (op.move) {
    const [dx, dy] = op.move;
    const shift = (x: number, y: number): [number, number] => [r3(x + dx), r3(y + dy)];
    const moving = new Set(vias);
    // the tracks: every point but an end on a pad or on a via that stays (the piece next to it stretches)
    for (const t of tracks) {
      const old = t.pts.slice();
      const n = t.pts.length / 2;
      const moved = new Set<number>();
      for (let i = 0; i < n; i++) {
        const end = i === 0 || i === n - 1;
        if (end && !t.fill && (onPad(board, t, i) || dc.vias.some((v) => !moving.has(v) && v.netId === t.netId && onVia(v, old[2 * i]!, old[2 * i + 1]!)))) continue;
        [t.pts[2 * i], t.pts[2 * i + 1]] = shift(old[2 * i]!, old[2 * i + 1]!);
        moved.add(i);
      }
      if (op.bend && moved.size < n) t.pts = simplify(rebendSeams(t.pts, old, movedGroups(n, moved)).pts);
    }
    // the vias, and the ends of the other tracks on them
    for (const v of vias) {
      const [ox, oy] = [v.x, v.y];
      [v.x, v.y] = shift(ox, oy);
      for (const t of dc.tracks) {
        if (tracks.includes(t) || t.fill || t.netId !== v.netId) continue;
        const n = t.pts.length / 2;
        for (const i of [0, n - 1]) {
          if (onPad(board, t, i) || Math.hypot(t.pts[2 * i]! - ox, t.pts[2 * i + 1]! - oy) > v.pad / 2 + 1e-3) continue;
          const old = t.pts.slice();
          [t.pts[2 * i], t.pts[2 * i + 1]] = shift(old[2 * i]!, old[2 * i + 1]!);
          if (op.bend) t.pts = simplify(rebendSeams(t.pts, old, movedGroups(n, new Set([i]))).pts);
          along.push(t.id);
        }
      }
    }
    did.push(`moved by ${r3(dx)}, ${r3(dy)} mm`);
  }
  // (via [] with bend is the call DRAW.ANGLE's hint leads to: no new corners, so the track's own stay)
  if (op.via && !(op.bend && !op.via.length)) {
    for (const t of tracks) {
      t.pts = polyline([{ x: t.pts[0]!, y: t.pts[1]! }, ...op.via.map(([x, y]) => ({ x, y })), { x: t.pts.at(-2)!, y: t.pts.at(-1)! }], op.bend);
      if (t.pts.length < 4) reject({ code: 'INVALID_OP', message: `${t.id} would start and end at the same point.` });
    }
    did.push(op.via.length ? `${tracks[0]!.id} redrawn through ${op.via.length} corner(s)` : `${tracks.map((t) => t.id).join(', ')} straight from end to end`);
  } else if (op.bend && !op.move) {
    let [snapped, turned] = [0, 0];
    for (const t of tracks) {
      const r = snapOffAngle(board, t, op.bend, { layer: (op.layer ?? t.layer) as CopperLayer, width: op.width_mm ?? t.width });
      t.pts = r.pts;
      snapped += r.snapped;
      turned += r.turned;
    }
    const other = op.bend === 'diagonal_first' ? 'straight_first' : 'diagonal_first';
    did.push(snapped ? `45° corners set: ${snapped} piece(s) off 45° bent, the other corners kept${turned ? ` (${turned} ${other}, the way asked for was not clear)` : ''}` : 'every piece runs at 45° already');
  }
  if (op.width_mm !== undefined) {
    for (const t of tracks) {
      t.width = op.width_mm;
      // (a taper to a width it no longer narrows to goes)
      if (t.taper) t.taper = t.taper.filter((x) => x.to < t.width - 1e-9);
      if (t.taper && !t.taper.length) delete t.taper;
    }
    did.push(`width ${op.width_mm} mm`);
  }
  if (op.layer) {
    for (const t of tracks) t.layer = op.layer;
    did.push(`on ${op.layer}`);
  }
  // (both ends, as draw_track cap: round is no caps at all, as a track drawn round has)
  if (op.cap) {
    for (const t of tracks) {
      if (op.cap === 'square') t.caps = ['square', 'square'];
      else delete t.caps;
    }
    did.push(`${op.cap} ends`);
  }
  if (op.taper_mm !== undefined) {
    const tapered = tracks.flatMap((t) => taperSteps(dc.tracks.filter((x) => x !== t), t, op.taper_mm!));
    did.push(op.taper_mm === 0 ? 'tapers at their ends taken away' : tapered.length ? tapered.map((x) => `${x.id} tapers from ${x.from} to ${x.to} mm over ${x.mm} mm`).join(', ') : 'no track of another width ends at their ends: nothing to taper');
  }
  if (op.fill) {
    for (const v of vias) {
      if (op.fill === 'open') delete v.fill;
      else v.fill = op.fill;
    }
    did.push(op.fill === 'open' ? 'vias open' : 'vias filled and capped');
  }
  if (op.drill_mm !== undefined || op.size_mm !== undefined) {
    for (const v of vias) {
      const drill = op.drill_mm ?? v.drill;
      const size = op.size_mm ?? Math.max(v.pad, drill + 0.2);
      viaSize(drill, size, b.fab);
      Object.assign(v, { drill, pad: size });
    }
    did.push(`vias ${op.drill_mm ?? '…'}/${op.size_mm ?? '…'} mm`);
  }
  if (op.align_to_pad) {
    const r = alignToPad(board, dc, vias);
    if (r.said.length) did.push(r.said.join('; '));
    else did.push('vias on their pads\' axes already');
    along.push(...r.along.filter((id) => !ids.includes(id)));
  }
  const straightened: string[] = [];
  if (op.straighten) {
    // the tracks named and those with an end on a via named
    const ends = (t: DrawnTrack) => vias.some((v) => v.netId === t.netId && [0, t.pts.length / 2 - 1].some((i) => onVia(v, t.pts[2 * i]!, t.pts[2 * i + 1]!)));
    const these = dc.tracks.filter((t) => tracks.includes(t) || ends(t));
    if (!these.length) reject({ code: 'INVALID_OP', message: 'straighten changes tracks; ids names no track and no via with a track on it.' });
    const all: Existing = { parts: board.parts, tracks: board.tracks.map((t) => dc.tracks.find((x) => x.id === idOf(t)) ?? t), vias: board.vias.map((v) => dc.vias.find((x) => x.id === idOf(v)) ?? v) };
    const [stays, was] = [[] as string[], these.reduce((s, t) => s + t.pts.length / 2 - 1, 0)];
    for (const t of these) {
      const clear = clearOf(board, all, t);
      const r = straighten(board, t, clear);
      const changed = r.pts !== t.pts;
      if (changed) {
        t.pts = r.pts;
        straightened.push(t.id);
      }
      if (r.why) stays.push(`${t.id} ${changed ? 'keeps a jog or staircase' : 'stays'}: ${r.why}`);
    }
    const fewer = was - these.reduce((s, t) => s + t.pts.length / 2 - 1, 0);
    did.push(`straightened ${straightened.length} of ${these.length} track(s)${straightened.length ? ` (${straightened.join(', ')}), ${fewer} piece(s) fewer` : ''}${stays.length ? `; ${stays.join('; ')}` : ''}`);
  }
  const met = dc.tracks.find((t) => simplify(t.pts).length < 4);
  if (met) reject({ code: 'INVALID_OP', message: `${met.id} would start and end at the same point.` });
  // (edited, it is yours: route fresh leaves it alone)
  for (const x of [...tracks, ...vias, ...dc.tracks.filter((t) => straightened.includes(t.id))]) delete x.by;
  d.board = b;
  const extra = [...new Set(along)];
  return { op: op.op, effect: `edited ${ids.join(', ')}: ${did.join(', ')}${extra.length ? `; ${extra.join(', ')} went along at the moved via${vias.length > 1 ? 's' : ''}` : ''}`, ids: [...new Set(['board', ...ids, ...extra, ...straightened])] };
}

/**
 * lock_copper: the router's copper of these nets, from routing done for the board as it stands,
 * kept as it lies (BoardSettings.locked; docs/design/layout.md §5.9). Not the connections the agent
 * laid nor the vias and stubs of add_vias groups: those are laid as asked anyway.
 */
export function lockCopper(d: Design, op: Extract<EditOp, { op: 'lock_copper' }>): OpResult {
  if (d.board?.drawn) reject({ code: 'INVALID_OP', message: 'The copper is drawn: it is all yours already and stays as you drew it (lock_copper keeps the router\'s copper).' });
  const now = placedOf(d);
  const copper = d.board?.copper;
  if (!copper || copper.stopped || now.routing !== 'done' || copper.key !== copperKey(d)) reject({ code: 'BOARD_INVALID', message: 'The board is not routed as it stands: route first (and let it finish), look at it, then lock what came out right.' });
  const stubs = new Set(now.tracks.map((t) => JSON.stringify(t)));
  const bare = <T extends { laid?: string; locked?: boolean }>({ laid: _l, locked: _k, ...x }: T) => x;
  const b = boardCopy(d);
  const locked = [...(b.locked ?? [])];
  const said: string[] = [];
  for (const name of op.nets) {
    const net = findNet(d, name);
    if (!net) reject({ code: 'NET_UNKNOWN', message: `No net "${name}".`, candidates: Object.values(d.nets).map((n) => n.name) });
    const tracks = copper!.tracks.filter((t) => t.netId === net!.id && !t.laid && !stubs.has(JSON.stringify(t))).map(bare);
    const vias = copper!.vias.filter((v) => v.netId === net!.id && !v.laid && !v.group).map(bare);
    if (!tracks.length) reject({ code: 'BOARD_INVALID', message: `${net!.name} has no routed tracks to lock.` });
    const was = locked.findIndex((l) => l.netId === net!.id);
    if (was >= 0) locked.splice(was, 1);
    locked.push({ netId: net!.id, tracks, vias });
    said.push(`${net!.name} (${tracks.length} tracks, ${vias.length} vias${was >= 0 ? ', locked again as it lies now' : ''})`);
  }
  b.locked = locked;
  d.board = b;
  return { op: op.op, effect: `locked the copper of ${said.join(', ')}: route lays it as it is, before anything else, and never rips it up (get_board locked_copper)`, ids: ['board'] };
}

/** unlock_copper: let go of locked copper (BoardSettings.locked); the router routes those nets its own way again. */
export function unlockCopper(d: Design, op: Extract<EditOp, { op: 'unlock_copper' }>): OpResult {
  const before = d.board?.locked ?? [];
  if (!before.length) reject({ code: 'REF_UNKNOWN', message: 'No copper is locked.' });
  const all = op.nets.some((n) => n.toLowerCase() === 'all');
  const ids = all
    ? before.map((l) => l.netId)
    : op.nets.map((n) => {
        const net = findNet(d, n);
        if (!net || !before.some((l) => l.netId === net.id)) reject({ code: 'REF_UNKNOWN', message: `${n} has no locked copper.`, candidates: before.map((l) => netName(d, l.netId)) });
        return net!.id;
      });
  const b = boardCopy(d);
  const keep = before.filter((l) => !ids.includes(l.netId));
  if (keep.length) b.locked = keep;
  else delete b.locked;
  d.board = b;
  return { op: op.op, effect: `let go of the locked copper of ${before.filter((l) => ids.includes(l.netId)).map((l) => netName(d, l.netId)).join(', ')}; the router may route it its own way again`, ids: ['board'] };
}

export function eraseCopper(d: Design, op: Extract<EditOp, { op: 'erase_copper' }>): OpResult {
  if (!d.board?.drawn) return eraseLaid(d, op);
  const { dc } = drawnOf(d);
  if (!op.all && !op.ids?.length && !op.nets?.length && !op.parts?.length && !op.rect) reject({ code: 'INVALID_OP', message: 'erase_copper needs ids, nets, parts, rect or all.' });
  const known = new Set([...dc.tracks.map((t) => t.id), ...dc.vias.map((v) => v.id)]);
  const unknown = (op.ids ?? []).filter((id) => !known.has(id.toLowerCase()));
  if (unknown.length) reject({ code: 'REF_UNKNOWN', message: `No drawn copper ${unknown.join(', ')}.`, candidates: [...known].slice(0, 40) });
  const nets = new Set((op.nets ?? []).map((n) => {
    const net = findNet(d, n);
    if (!net) reject({ code: 'NET_UNKNOWN', message: `No net "${n}".`, candidates: Object.values(d.nets).map((x) => x.name) });
    return net!.id;
  }));
  const parts = new Set((op.parts ?? []).map((r) => resolveComponent(d, r).id));
  const ids = new Set((op.ids ?? []).map((id) => id.toLowerCase()));
  const inRect = (x: number, y: number) => !!op.rect && x >= op.rect.x_mm && y >= op.rect.y_mm && x <= op.rect.x_mm + op.rect.width_mm && y <= op.rect.y_mm + op.rect.height_mm;
  const goes = (it: Track & { id: string; from?: PadAnchor; to?: PadAnchor }) =>
    op.all || ids.has(it.id) || nets.has(it.netId) || (!!it.from && parts.has(it.from.componentId)) || (!!it.to && parts.has(it.to.componentId)) || it.pts.some((v, i) => i % 2 === 0 && inRect(v, it.pts[i + 1]!));
  const viaGoes = (v: Via & { id: string }) => op.all || ids.has(v.id) || nets.has(v.netId) || inRect(v.x, v.y);
  const gone = [...dc.tracks.filter(goes).map((t) => t.id), ...dc.vias.filter(viaGoes).map((v) => v.id)];
  dc.tracks = dc.tracks.filter((t) => !goes(t));
  dc.vias = dc.vias.filter((v) => !viaGoes(v));
  return { op: op.op, effect: gone.length ? `erased ${gone.length}: ${gone.join(', ')}` : 'nothing matched', ids: gone.length ? ['board'] : [] };
}

/* ------------------------------ the route helper --------------------------- */

/**
 * The route helper of a transaction, run elsewhere or followed while it runs (Kernel.transact):
 * the app routes in a worker (onProgress shows the copper laid so far, onBest is what a stop
 * keeps, onDone the result), then applies the transaction in the kernel with the `results`.
 */
export interface HelperHooks {
  /** Results computed elsewhere, by the route op's index in the transaction: used instead of routing. */
  results?: Record<number, RouteHelperResult>;
  /** The working copy's revision the results were computed for (Kernel.draftSnapshot): refused as STALE if it changed since. */
  rev?: number;
  /**
   * Do not search here: a transaction that needs the helper and has no result for it is refused
   * (HELPER_NEEDED, nothing applied), so the app can search in its worker and apply it with the
   * results. For the transactions that do not say they route: a move whose broken copper is laid again.
   */
  defer?: boolean;
  onProgress?: (opIndex: number, p: RouteProgress) => void;
  onBest?: (opIndex: number, r: RouteHelperResult) => void;
  onDone?: (opIndex: number, r: RouteHelperResult) => void;
}

/** Where an op sits in its transaction, for the route helper. */
export interface OpContext {
  index: number;
  helper?: HelperHooks;
  /** When the transaction's route ops must be done by (Date.now() ms). */
  deadline?: number;
  /** What the app read for the transaction: the stored projects of its import_block and import_board ops, the KiCad footprints of its use_kicad_footprint ops. */
  sources?: ImportSources;
}

/** All route ops of one transaction together (ms), well inside the server's minute for a tool call. */
export const HELPER_TX_MS = 40_000;

/** The widest track the helper lays for a net's current, mm: beyond it the copper is a pour's or a plane's job. */
const CURRENT_WIDTH_MAX = 3;
/** A net of at most this many pads carries its whole current between them (a switch node, the way through an inductor or a fuse). */
const CURRENT_WIDTH_PADS = 4;

/**
 * The width the helper lays a net with max_current at when nothing else sets one: what that
 * current needs at the board's allowed heating, on the thinnest copper its tracks may run on (so
 * the current check passes on every layer). Only a net of a few pads: a rail branches, what its
 * branches carry is not known, and laid at full width to every pull-up it needs more vias, each a
 * finding of its own (on the 56-part bench +3V3 at 0.8 mm: 24 more tracks, 4 more DRC.VIA_CURRENT).
 * See docs/design/layout.md §9 and §14.
 */
function currentWidth(d: Design, netId: string, board: BoardView): number | undefined {
  const amps = d.nets[netId]?.attrs.maxCurrent;
  if (!amps) return undefined;
  if (board.parts.reduce((n, p) => n + p.pads.filter((q) => q.netId === netId).length, 0) > CURRENT_WIDTH_PADS) return undefined;
  const copper = layerCopper(board);
  // (not a dedicated plane's layer: it takes no tracks)
  const layers = board.layers.filter((l) => l === 'F.Cu' || l === 'B.Cu' || !board.planes.some((pl) => pl.layer === l));
  const need = Math.max(...layers.map((l) => trackWidthFor(amps, currentRise(board.rules), copper[l])));
  return Math.min(CURRENT_WIDTH_MAX, need);
}

const HANG_EPS = 0.005;

/**
 * The helper's copper left hanging, until nothing more is (on `nets`, or every net): a track with an
 * end that meets no copper of its net (a pad on its layer, a via, another track on its layer; a pour
 * on its layer only where its other end meets one of those), a via that joins fewer than two things (one where its net has a plane or pour to drop
 * onto). Your own copper is never among them: it only counts as copper to land on. Taking a piece up
 * can leave the next one hanging, so a broken connection goes back to its next pad or junction.
 * `gone`: copper to count as taken up already. Returns the ids, `gone` included.
 */
function hangingHelper(board: BoardView, dc: DrawnCopper, nets: Set<string> | null, gone: Set<string> = new Set()): Set<string> {
  const out = new Set(gone);
  const { tracks, vias } = drawnCopper(dc, board.parts);
  // (the stubs and vias of add_vias groups: copper to land on)
  const given = { tracks: board.tracks.filter((t) => !idOf(t)), vias: board.vias.filter((v) => !idOf(v)) };
  const pads = new Map<string, BoardPad[]>();
  for (const p of board.parts) for (const q of p.pads) if (q.netId) pads.set(q.netId, [...(pads.get(q.netId) ?? []), q]);
  const mine = (x: { netId: string; by?: 'helper' }) => x.by === 'helper' && (!nets || nets.has(x.netId));
  const touched = [...new Set([...tracks.filter(mine), ...vias.filter(mine)].map((x) => x.netId))];
  const onLayer = (q: BoardPad, layer: string) => !!q.drill || q.layers.includes(layer as CopperLayer);
  const pour = (netId: string, layer: string | null, x: number, y: number) =>
    board.planes.some((pl) => pl.netId === netId && (layer === null || pl.layer === layer) && (!pl.area || (x >= pl.area[0] && y >= pl.area[1] && x <= pl.area[2] && y <= pl.area[3])));
  for (const netId of touched) {
    const ts = [...tracks.filter((t) => t.netId === netId), ...given.tracks.filter((t) => t.netId === netId)];
    const vs = [...vias.filter((v) => v.netId === netId), ...given.vias.filter((v) => v.netId === netId)];
    const ps = pads.get(netId) ?? [];
    const segs = new Map(ts.map((t) => [t, segmentsOf(t.pts)]));
    const there = (x: object) => !out.has(idOf(x) ?? '');
    const lands = (t: Track, x: number, y: number) =>
      ps.some((q) => onLayer(q, t.layer) && padPointDist(q, x, y) <= t.width / 2 + HANG_EPS) ||
      vs.some((v) => there(v) && Math.hypot(v.x - x, v.y - y) <= (v.pad + t.width) / 2 + HANG_EPS) ||
      ts.some((o) => o !== t && there(o) && o.layer === t.layer && segs.get(o)!.some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(x, y) <= (o.width + t.width) / 2 + HANG_EPS));
    for (let more = true; more; ) {
      more = false;
      for (const t of ts) {
        if (!mine(t as DrawnTrack) || !there(t)) continue;
        const [x0, y0, x1, y1] = [t.pts[0]!, t.pts[1]!, t.pts.at(-2)!, t.pts.at(-1)!];
        const [a, z] = [lands(t, x0, y0), lands(t, x1, y1)];
        // (an end may stop in the pour only where the other meets copper: a piece that touches nothing but the pour is a leftover)
        if ((a || z) && (a || pour(netId, t.layer, x0, y0)) && (z || pour(netId, t.layer, x1, y1))) continue;
        out.add(idOf(t)!);
        more = true;
      }
      for (const v of vs) {
        if (!mine(v as DrawnVia) || !there(v)) continue;
        const joined =
          ts.filter((t) => there(t) && segs.get(t)!.some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(v.x, v.y) <= (v.pad + t.width) / 2 + HANG_EPS)).length +
          ps.filter((q) => padPointDist(q, v.x, v.y) <= v.pad / 2 + HANG_EPS).length;
        if (joined >= (pour(netId, null, v.x, v.y) ? 1 : 2)) continue;
        out.add(idOf(v)!);
        more = true;
      }
    }
  }
  return out;
}

/** Takes these tracks and vias out of the drawn copper; returns the nets they were on. */
function takeUp(dc: DrawnCopper, ids: Set<string>): Set<string> {
  const nets = new Set([...dc.tracks, ...dc.vias].filter((x) => ids.has(x.id)).map((x) => x.netId));
  dc.tracks = dc.tracks.filter((t) => !ids.has(t.id));
  dc.vias = dc.vias.filter((v) => !ids.has(v.id));
  return nets;
}

/** Ids in the order they were given out, shortened for an effect. */
function idList(ids: Iterable<string>, shown = 12): string {
  const all = [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)) || a.localeCompare(b));
  return all.length > shown ? `${all.slice(0, shown).join(', ')}, … (${all.length})` : all.join(', ');
}

/** The route helper on drawn copper: paths for the named open connections, added as drawn copper. */
export function routeDrawn(d: Design, op: Extract<EditOp, { op: 'route' }>, ctx: OpContext = { index: 0 }): OpResult {
  return routeHelper(d, op, ctx).result;
}

/** routeDrawn, with how many connections of its scope it left open. */
function routeHelper(d: Design, op: Extract<EditOp, { op: 'route' }>, ctx: OpContext): { result: OpResult; open: number } {
  const done = (result: OpResult, open = 0) => ({ result, open });
  const { b, dc } = drawnOf(d);
  let board = placedOf(d);
  if (!board.parts.length) reject({ code: 'BOARD_INVALID', message: 'Nothing to route: the board has no parts.' });
  if (!!op.from !== !!op.to) reject({ code: 'INVALID_OP', message: 'route from needs to, and to needs from.' });
  const area = !!op.rect || !!op.parts?.length;
  if (area && !op.fresh) reject({ code: 'INVALID_OP', message: 'rect and parts say which of the helper\'s copper is taken up and laid again: give fresh: true with them (without fresh the helper routes only what is open, and takes nothing up).' });
  if (area && op.from) reject({ code: 'INVALID_OP', message: 'route from, to is one connection: leave rect and parts out (fresh then lays its whole net again), or give nets with them.' });
  const only: { nets?: string[]; pairs?: [BoardPad, BoardPad][]; drops?: BoardPad[] } = {};
  let what: string;
  let blockNets: string[] | undefined;
  if (op.block) {
    // one functional block on its own: the connections between its parts and its pads' drops (docs/design/layout-blocks.md)
    if (op.from || area || op.fresh) reject({ code: 'INVALID_OP', message: 'route block routes what is open inside one block: leave from, to, fresh, rect and parts out (erase_copper parts takes its copper up first).' });
    const titles = (d.description?.blocks ?? []).map((x) => x.title);
    const blk = d.description?.blocks.find((x) => x.title === op.block) ?? d.description?.blocks.find((x) => x.title.toLowerCase() === op.block!.toLowerCase());
    if (!blk) reject({ code: 'REF_UNKNOWN', message: `No block "${op.block}".`, candidates: titles });
    const mine = new Set(blk!.components);
    const wanted = op.nets?.map((n) => {
      const net = findNet(d, n);
      if (!net) reject({ code: 'NET_UNKNOWN', message: `No net "${n}".`, candidates: Object.values(d.nets).map((x) => x.name) });
      return net!.id;
    });
    const onPlane = new Set(board.planes.map((pl) => pl.netId));
    const byNet = new Map<string, BoardPad[]>();
    for (const part of board.parts) {
      if (!mine.has(part.componentId) || part.parked) continue; // (a part not placed yet has nothing to route to)
      for (const pad of part.pads) {
        if (!pad.netId || (wanted && !wanted.includes(pad.netId))) continue;
        if (!byNet.has(pad.netId)) byNet.set(pad.netId, []);
        byNet.get(pad.netId)!.push(pad);
      }
    }
    only.pairs = [];
    only.drops = [];
    for (const [netId, pads] of byNet) {
      if (onPlane.has(netId)) {
        only.drops.push(...pads);
        continue;
      }
      // the shortest tree through the block's pads of the net (pads joined already are skipped by the router)
      const inTree = [pads[0]!];
      const rest = pads.slice(1);
      while (rest.length) {
        let best: [number, number, number] = [Infinity, 0, 0];
        inTree.forEach((a, i) => rest.forEach((z, j) => {
          const v = Math.hypot(a.x - z.x, a.y - z.y);
          if (v < best[0]) best = [v, i, j];
        }));
        only.pairs.push([inTree[best[1]]!, rest[best[2]]!]);
        inTree.push(rest.splice(best[2], 1)[0]!);
      }
    }
    blockNets = [...byNet.keys()];
    what = `block ${blk!.title}${op.nets ? `: ${blockNets.map((n) => netName(d, n)).join(', ')}` : ''}`;
  } else if (op.from) {
    const a = padOf(d, board, op.from!).pad;
    const z = padOf(d, board, op.to!).pad;
    for (const [pin, pad] of [[op.from!, a], [op.to!, z]] as const) if (board.parts.find((q) => q.pads.includes(pad))?.parked) reject({ code: 'BOARD_INVALID', message: `${pin}'s part is not placed yet (parked beside the board): place it first.` });
    if (!a.netId || a.netId !== z.netId) reject({ code: 'NET_MISMATCH', message: `${op.from} and ${op.to} are not on one net.` });
    only.pairs = [[a, z]];
    what = `${op.from} → ${op.to}`;
  } else {
    only.nets = op.nets
      ? op.nets.map((n) => {
          const net = findNet(d, n);
          if (!net) reject({ code: 'NET_UNKNOWN', message: `No net "${n}".`, candidates: Object.values(d.nets).map((x) => x.name) });
          return net!.id;
        })
      : [...new Set(board.parts.flatMap((p) => p.pads.flatMap((q) => (q.netId ? [q.netId] : []))))];
    what = op.nets ? only.nets.map((n) => netName(d, n)).join(', ') : 'every open connection';
  }
  let scoped = blockNets ?? only.nets ?? [only.pairs![0]![0].netId!];
  // together: the nets as parallel lanes (lanes.ts; docs/design/layout.md §9)
  let lanes: ReturnType<typeof lanePlan> | null = null;
  if (op.together) {
    if (!op.nets || op.nets.length < 2 || op.from || op.block || area) reject({ code: 'INVALID_OP', message: 'together routes a group of nets as lanes: give nets (two or more), without from, to, block, rect or parts.' });
    lanes = lanePlan(board, scoped);
    if (typeof lanes === 'string') reject({ code: 'INVALID_OP', message: `route together: ${lanes}; route them without together.` });
  }
  const hooks = ctx.helper;
  let res = hooks?.results?.[ctx.index];
  // a fresh run the user stopped changes nothing (its best pass so far is no better than the copper it would take up)
  if (op.fresh && res?.stopped) return done({ op: op.op, effect: `route helper (${what}, fresh): stopped by the user, nothing changed`, ids: [] });
  // fresh: the helper's own copper of these nets goes first (yours stays), so it is laid again round
  // yours; for one connection (from, to) its whole net, which then is routed again. With rect or
  // parts only its copper there, and what that leaves hanging
  let takenUp = 0;
  let where = '';
  if (op.fresh && area) {
    const parts = (op.parts ?? []).map((r) => {
      const id = resolveComponent(d, r).id;
      const part = board.parts.find((p) => p.componentId === id);
      if (!part) reject({ code: 'BOARD_INVALID', message: `${r} is not on the board.` });
      return part!;
    });
    const r = op.rect ? { x0: op.rect.x_mm, y0: op.rect.y_mm, x1: op.rect.x_mm + op.rect.width_mm, y1: op.rect.y_mm + op.rect.height_mm } : null;
    const byPart = (x: number, y: number, reach: number) => parts.some((p) => x >= p.courtyard.x - reach && y >= p.courtyard.y - reach && x <= p.courtyard.x + p.courtyard.w + reach && y <= p.courtyard.y + p.courtyard.h + reach);
    const onPadOf = (t: DrawnTrack, x: number, y: number) => parts.some((p) => p.pads.some((q) => q.netId === t.netId && (!!q.drill || q.layers.includes(t.layer)) && padPointDist(q, x, y) <= t.width / 2 + HANG_EPS));
    const inNets = (x: { netId: string; by?: 'helper' }) => x.by === 'helper' && (!op.nets || scoped.includes(x.netId));
    const drawn = drawnCopper(dc, board.parts);
    const there = new Set<string>();
    for (const t of drawn.tracks) {
      if (!inNets(t)) continue;
      const inRect = !!r && segmentsOf(t.pts).some(([ax, ay, bx, by]) => segRect(ax, ay, bx, by, r) <= t.width / 2);
      if (inRect || onPadOf(t, t.pts[0]!, t.pts[1]!) || onPadOf(t, t.pts.at(-2)!, t.pts.at(-1)!)) there.add(t.id);
    }
    for (const v of drawn.vias) {
      if (!inNets(v)) continue;
      if ((r && v.x + v.pad / 2 >= r.x0 && v.x - v.pad / 2 <= r.x1 && v.y + v.pad / 2 >= r.y0 && v.y - v.pad / 2 <= r.y1) || byPart(v.x, v.y, FOLLOW_MM)) there.add(v.id);
    }
    const nets = new Set([...drawn.tracks, ...drawn.vias].filter((x) => there.has(x.id)).map((x) => x.netId));
    const all = hangingHelper(board, dc, nets, there);
    takenUp = all.size;
    takeUp(dc, all);
    where = [op.rect ? `in ${op.rect.x_mm}, ${op.rect.y_mm} + ${op.rect.width_mm} × ${op.rect.height_mm} mm` : '', op.parts?.length ? `at ${parts.map((p) => p.refdes).join(', ')}` : ''].filter(Boolean).join(' and ');
    if (!op.nets) {
      scoped = [...nets];
      only.nets = scoped;
      what = scoped.length ? scoped.map((n) => netName(d, n)).join(', ') : 'nothing';
    }
    if (!takenUp && !op.nets) return done({ op: op.op, effect: `route helper (fresh, ${where}): none of the helper's copper is there, nothing changed (yours stays as you drew it: edit_copper or erase_copper it)`, ids: [] });
    board = placedOf(d);
  } else if (op.fresh) {
    const mine = (x: { netId: string; by?: 'helper' }) => x.by === 'helper' && (!op.nets && !op.from ? true : scoped.includes(x.netId));
    takenUp = dc.tracks.filter(mine).length + dc.vias.filter(mine).length;
    dc.tracks = dc.tracks.filter((t) => !mine(t));
    dc.vias = dc.vias.filter((v) => !mine(v));
    board = placedOf(d);
    if (op.from) {
      delete only.pairs;
      only.nets = scoped;
      what = `${op.from} → ${op.to}: ${netName(d, scoped[0]!)}`;
    }
  }
  // the helper's own loose pieces on the nets it routes go first (a stub an erase left): the
  // connection they were part of is laid whole, and nothing is left hanging off the net
  let loose: string[] = [];
  if (only.nets) {
    const all = hangingHelper(board, dc, new Set(scoped));
    if (all.size) {
      loose = [...all];
      takeUp(dc, all);
      board = placedOf(d);
    }
  }
  // a net with a current and no width of its own (set_net track_mm, an impedance rule, width_mm here):
  // as wide as that current needs, where that is more than its class's width (necked at small pads)
  const forCurrent: Record<string, number> = op.width_mm
    ? {}
    : Object.fromEntries(
        scoped.flatMap((n) => {
          const net = d.nets[n];
          if (!net || ownTrackWidth(d, net) || board.impedance?.some((v) => v.nets.includes(n))) return [];
          const w = currentWidth(d, n, board);
          return w && w > (isPowerNet(net) ? board.rules.powerTrack : board.rules.track) ? [[n, w]] : [];
        }),
      );
  if (!res) {
    if (hooks?.defer) reject({ code: 'HELPER_NEEDED', message: 'This needs the route helper: search first, then apply the transaction with what it found.' });
    // (the route ops of one transaction share the time: an agent's call must come back)
    const budgetMs = Math.max(1000, Math.min(HELPER_BUDGET_MS, (ctx.deadline ?? Infinity) - Date.now()));
    const input = boardRouteInput(d, board, { budgetMs });
    // (parts not placed yet stand beside the board: nothing is routed to them, and they are in no one's way)
    input.parts = input.parts.filter((p) => !p.parked);
    input.drawn = { ...input.drawn!, only };
    if (Object.keys(forCurrent).length) input.netWidths = { ...input.netWidths, ...forCurrent };
    if (op.width_mm) input.netWidths = { ...input.netWidths, ...Object.fromEntries(scoped.map((n) => [n, op.width_mm!])) };
    // what the router laid: not the drawn copper (it has ids), nor the stubs and vias of add_vias groups
    const given = new Set<object>([...(input.vias?.stubs ?? []), ...(input.vias?.fixed ?? [])]);
    const inScope = new Set(scoped);
    // a block on its own: only what is open between its own pads
    const blockPads = blockNets ? new Set([...(only.pairs ?? []).flat(), ...(only.drops ?? [])]) : null;
    const label = (p: BoardPad) => `${board.parts.find((q) => q.pads.includes(p))?.refdes ?? '?'}.${p.number}`;
    const helperResult = (r: RouteResult): RouteHelperResult => ({
      tracks: r.tracks.filter((t) => !(t as { id?: string }).id && !given.has(t)).map((t) => ({ ...t, pts: t.pts.map(r3) })),
      vias: r.vias.filter((v) => !(v as { id?: string }).id && !v.group && !given.has(v)).map((v) => ({ ...v, x: r3(v.x), y: r3(v.y) })),
      open: r.failed.filter((f) => inScope.has(f.netId) && (!blockPads || (blockPads.has(f.a) && blockPads.has(f.b)))).map((f) => ({ netId: f.netId, from: label(f.a), to: label(f.b), ...(f.blockedBy?.length ? { blockedBy: f.blockedBy } : {}), ...(f.enclosed ? { enclosed: true } : {}) })),
      passes: r.passes,
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(r.lines?.length ? { lines: r.lines } : {}),
    });
    if (hooks?.onProgress) input.onProgress = (p) => hooks.onProgress!(ctx.index, p);
    if (hooks?.onBest) input.onBest = (r) => hooks.onBest!(ctx.index, helperResult(r));
    res = lanes && typeof lanes !== 'string' ? laneRoute(input, lanes, helperResult, hooks?.onBest ? (r) => hooks.onBest!(ctx.index, r) : undefined) : helperResult(route(input));
    hooks?.onDone?.(ctx.index, res);
  }
  const ids: string[] = [];
  // a piece that lies there already exactly so (the rest of a drop an erase left, laid again with
  // it) is kept as it is, not stacked a second time
  const same = (t: { netId: string; layer: string; width: number; pts: number[] }) => (u: { netId: string; layer: string; width: number; pts: number[] }) => u.netId === t.netId && u.layer === t.layer && u.width === t.width && u.pts.length === t.pts.length && u.pts.every((v, i) => v === t.pts[i]);
  const there = { tracks: [...dc.tracks], vias: [...dc.vias] };
  for (const t of withoutJogs(board, res)) {
    if (there.tracks.some(same(t))) continue;
    const track = anchored(board, { ...t, id: nextId(dc, 't'), by: 'helper' });
    dc.tracks.push(track);
    ids.push(track.id);
  }
  for (const v of res.vias) {
    if (there.vias.some((u) => u.netId === v.netId && u.x === v.x && u.y === v.y)) continue;
    const via: DrawnVia = { ...v, id: nextId(dc, 'v'), by: 'helper' };
    dc.vias.push(via);
    ids.push(via.id);
  }
  d.board = b;
  tidyDrops(d, dc, new Set(ids));
  const hops = dropHops(d, dc, new Set(ids));
  if (hops.ids.length) ids.splice(0, ids.length, ...ids.filter((i) => !hops.ids.includes(i)));
  const hopText = hops.layers.length ? `; ${hops.layers.length} layer hop${hops.layers.length === 1 ? '' : 's'} laid on ${[...new Set(hops.layers)].join('/')} instead (${hops.ids.length} vias fewer)` : '';
  const open = res.open;
  // what waits for a part not placed yet (park) is no failure of the helper's
  const inScopeNets = new Set(scoped);
  const blockParts = op.block ? new Set((d.description?.blocks.find((x) => x.title === op.block) ?? d.description?.blocks.find((x) => x.title.toLowerCase() === op.block!.toLowerCase()))?.components ?? []) : null;
  const waiting = board.parts.filter((p) => p.parked && (blockParts ? blockParts.has(p.componentId) : p.pads.some((q) => q.netId && inScopeNets.has(q.netId)))).map((p) => p.refdes).sort(natCmp);
  const waitText = waiting.length ? `; not routed to ${waiting.length} part${waiting.length === 1 ? '' : 's'} not placed yet (${waiting.slice(0, 8).join(', ')}${waiting.length > 8 ? ', …' : ''})` : '';
  const openText = open.length
    ? `; ${open.length} still open: ${open.slice(0, 8).map((f) => `${netName(d, f.netId)} ${f.from} → ${f.to}${f.blockedBy?.length ? ` (in the way: ${f.blockedBy.map((n) => netName(d, n)).join(', ')})` : f.enclosed ? ' (closed off)' : ''}`).join('; ')}${open.length > 8 ? '; …' : ''}`
    : '';
  // the lines at a set impedance routed first: a pair kept together, or routed apart (open pair) and why
  const lineText = (res.lines ?? []).filter((l) => l.coupled || l.why).map((l) => {
    const nets = l.nets.map((n) => netName(d, n)).join('/');
    return l.nets.length === 2 ? (l.coupled ? `${nets} routed as a coupled pair${l.why ? ` (${l.why})` : ''}` : `${nets} routed apart, open pair: ${l.why}`) : `${nets} ${l.coupled ? 'routed first' : `not routed first: ${l.why}`}`;
  });
  const how = res.stopped ? (res.passes ? `, stopped by the user after ${res.passes} pass${res.passes === 1 ? '' : 'es'}: the best found by then` : ', stopped by the user before its first pass ended') : res.timedOut ? ', stopped at its time budget' : '';
  // the widths the helper chose for a current (so a wide track is no surprise)
  const wide = [...new Set(res.tracks.map((t) => t.netId))].flatMap((n) => (forCurrent[n] ? [`${netName(d, n)} ${forCurrent[n]} mm wide for its ${d.nets[n]!.attrs.maxCurrent} A`] : []));
  const netText = laidReport(d, board, dc, new Set(ids));
  const laneWords = lanes && typeof lanes !== 'string' ? laneText(lanes, res, (n) => netName(d, n)) : '';
  return done({
    op: op.op,
    effect:
      `route helper (${what}${op.fresh ? `, fresh${where ? ` ${where}` : ''}: ${takenUp} of its own tracks and vias taken up first` : ''}): ` +
      (loose.length ? `${loose.length} loose piece(s) of its own taken up first (${idList(loose)}); ` : '') +
      `${ids.filter((i) => i.startsWith('t')).length} track(s) and ${ids.filter((i) => i.startsWith('v')).length} via(s) laid as drawn copper${ids.length ? ` (${ids[0]}–${ids.at(-1)})` : ''}${wide.length ? `, ${wide.join(', ')} (narrower only in a neck into a small pad, or where that width found no way)` : ''}${how}${openText}${waitText}${hopText}${lineText.length ? `; ${lineText.join('; ')}` : ''}${laneWords}${netText}`,
    ids: ['board', ...ids],
  }, open.length);
}

/** Nets named in a route's effect at most (the rest as "and N more"). */
const NETS_SHOWN = 8;

/** One net the helper laid, as its effect names it: its layer changes and its detour. */
export interface LaidNet {
  name: string;
  /** Vias the helper laid on it now (a net with a plane is left out: its vias are drops). */
  vias: number;
  /** All its drawn track length over its pads' shortest tree (the ratsnest), 1 = straight. */
  detour: number;
  /** That track length less the tree's, mm. */
  extraMm: number;
}

/**
 * The nets the helper laid that look bad (docs/design/layout.md §9): 2 or more layer changes, or a
 * detour of 1.5× and at least 2 mm, worst first, the first NETS_SHOWN named. Empty when none.
 */
export function laidNetsText(nets: LaidNet[]): string {
  const bad = nets.filter((n) => n.vias >= 2 || (n.detour >= 1.5 && n.extraMm >= 2)).sort((a, b) => b.vias - a.vias || b.detour - a.detour || natCmp(a.name, b.name));
  if (!bad.length) return '';
  const one = (n: LaidNet) => `${n.name} (${[n.vias ? `${n.vias} layer change${n.vias === 1 ? '' : 's'}` : '', `detour ${n.detour.toFixed(1)}×`].filter(Boolean).join(', ')})`;
  const more = bad.length - NETS_SHOWN;
  return `; laid with layer changes or a detour, worth a look (get_copper): ${bad.slice(0, NETS_SHOWN).map(one).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** laidNetsText of the nets the helper laid now (`laid`: the ids of its new tracks and vias). */
function laidReport(d: Design, board: BoardView, dc: DrawnCopper, laid: Set<string>): string {
  const planes = new Set(board.planes.map((pl) => pl.netId));
  const nets = new Set([...dc.tracks, ...dc.vias].filter((x) => laid.has(x.id) && !planes.has(x.netId)).map((x) => x.netId));
  if (!nets.size) return '';
  const span = new Map<string, number>();
  for (const l of ratsnest(board.parts.filter((p) => !p.parked))) if (nets.has(l.netId)) span.set(l.netId, (span.get(l.netId) ?? 0) + Math.hypot(l.x2 - l.x1, l.y2 - l.y1));
  return laidNetsText(
    [...nets].map((n) => {
      const len = dc.tracks.filter((t) => t.netId === n).reduce((s, t) => s + polyLength(t.pts), 0);
      const tree = span.get(n) ?? 0;
      return { name: netName(d, n), vias: dc.vias.filter((v) => v.netId === n && laid.has(v.id)).length, detour: tree > 0 ? len / tree : 1, extraMm: len - tree };
    }),
  );
}

/**
 * Whether a track drawn through `pts` instead of `t`'s points stays as clear as the rules ask
 * (DRAW.JOG merges, edit_copper straighten; docs/design/layout.md): of other nets' copper, the edge
 * and the keep-outs, still meeting every piece of its net the old one met. What is in the way, or
 * null where it is clear. `all`: the board's copper, `t` among it.
 */
function clearOf(board: BoardView, all: Existing, t: Track): (pts: number[]) => string | null {
  const geo = { outline: board.outline, cornerRadius: board.cornerRadius, shape: board.shape, cutouts: board.cutouts, layers: board.layers, rules: board.rules };
  const near = nearBox(all, [Math.min(...t.pts.filter((_, i) => i % 2 === 0)), Math.min(...t.pts.filter((_, i) => i % 2)), Math.max(...t.pts.filter((_, i) => i % 2 === 0)), Math.max(...t.pts.filter((_, i) => i % 2))], t.width + board.rules.clearance + 2);
  // what of its net it meets: other tracks' ends, vias, pads (each must still be met)
  const touches = (pts: number[]) => {
    const segs = segmentsOf(pts);
    const d = (x: number, y: number) => Math.min(...segs.map(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(x, y)));
    return [
      ...near.tracks.filter((o) => o !== t && o.netId === t.netId && o.layer === t.layer).flatMap((o) => [[o.pts[0]!, o.pts[1]!, o.width], [o.pts.at(-2)!, o.pts.at(-1)!, o.width]] as const).map(([x, y, w]) => d(x, y) <= (w + t.width) / 2 + HANG_EPS),
      ...near.vias.filter((v) => v.netId === t.netId).map((v) => d(v.x, v.y) <= (v.pad + t.width) / 2 + HANG_EPS),
      ...near.parts.flatMap((p) => p.pads).filter((q) => q.netId === t.netId && (q.drill || q.layers.includes(t.layer))).map((q) => segs.some(([ax, ay, bx, by]) => padSegDist(q, ax, ay, bx, by) <= t.width / 2 + HANG_EPS)),
    ];
  };
  const met = touches(t.pts);
  return (pts) => {
    const clash = firstClash(geo, near, t.netId, { tracks: [{ layer: t.layer, width: t.width, pts }] }, { skip: (x) => x === t });
    if (clash) return `too near ${clash.what}`;
    const k = trackInKeepout(board.keepouts, board.parts, t.layer, pts, t.width);
    if (k) return `in a keep-out at ${r3(k.x)}, ${r3(k.y)}`;
    return touches(pts).every((m, i) => m || !met[i]) ? null : 'it would no longer meet the copper of its net it meets now';
  };
}

/**
 * A track's jogs merged: where a run of pieces with one shorter than the width (as jogLength) lies
 * along a single straight or 45° piece, every corner of it within half the width of that piece, the
 * run becomes that piece where `clear` lets it. Its two ends never move.
 */
function mergeJogs(pts: number[], width: number, clear: (pts: number[]) => string | null): number[] {
  const at = (i: number) => [pts[2 * i]!, pts[2 * i + 1]!] as const;
  for (let merged = true; merged; ) {
    merged = false;
    const n = pts.length / 2;
    search: for (let a = 0; a < n - 2; a++) {
      for (let b = n - 1; b >= a + 2; b--) {
        const [[ax, ay], [bx, by]] = [at(a), at(b)];
        const len = Math.hypot(bx - ax, by - ay);
        const deg = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
        if (Math.abs(deg / 45 - Math.round(deg / 45)) * 45 > 0.5 || (len < jogLength(width) && (a > 0 || b < n - 1))) continue;
        let short = false;
        let off = false;
        for (let i = a; i < b; i++) if (Math.hypot(at(i + 1)[0] - at(i)[0], at(i + 1)[1] - at(i)[1]) < jogLength(width) - HANG_EPS) short = true;
        for (let i = a + 1; i < b; i++) if (segDist(ax, ay, bx, by)(...at(i)) > width / 2) off = true;
        if (!short || off) continue;
        const next = [...pts.slice(0, 2 * a + 2), ...pts.slice(2 * b)];
        if (clear(next)) continue;
        pts = next;
        merged = true;
        break search;
      }
    }
  }
  return pts;
}

/**
 * The helper's own new copper tidied as edit_copper align_to_pad and straighten would (issue #462):
 * a via it laid at a grid point just off the axis (or a 45° line) of the pad its drop starts from (an
 * off-grid pad) moves across onto it where that keeps clearance, and its new tracks with a piece shorter
 * than their width are straightened where clear. Only the copper in `laid` is touched.
 */
function tidyDrops(d: Design, dc: DrawnCopper, laid: Set<string>): void {
  // (a via whose tracks all end at its centre and are all laid now: no other copper goes along)
  const near = (v: DrawnVia) => dc.tracks.flatMap((t) => (t.netId === v.netId ? [0, t.pts.length / 2 - 1].filter((i) => onVia(v, t.pts[2 * i]!, t.pts[2 * i + 1]!)).map((i) => ({ t, i })) : []));
  const vias = dc.vias.filter((v) => laid.has(v.id) && near(v).every(({ t, i }) => laid.has(t.id) && Math.hypot(t.pts[2 * i]! - v.x, t.pts[2 * i + 1]! - v.y) < 1e-3));
  if (vias.length) alignToPad(placedOf(d), dc, vias, true);
  const board = placedOf(d);
  const all: Existing = { parts: board.parts, tracks: board.tracks.map((t) => dc.tracks.find((x) => x.id === idOf(t)) ?? t), vias: board.vias.map((v) => dc.vias.find((x) => x.id === idOf(v)) ?? v) };
  for (const t of dc.tracks) {
    if (!laid.has(t.id) || t.fill || !jogOf(t.pts, t.width)) continue;
    const r = straighten(board, t, clearOf(board, all, t));
    // (not a jog traded for a long piece off 45°, as DRAW.ANGLE counts them; an end anchored on a
    // pad stays at its centre, so it does not slide)
    const slid = (i: number) => r.pts.at(i) !== t.pts.at(i);
    if (r.pts === t.pts || simplify(r.pts).length < 4 || offAngle(r.pts) || (t.from && (slid(0) || slid(1))) || (t.to && (slid(-1) || slid(-2)))) continue;
    t.pts = r.pts;
  }
}

/** The longest piece between two vias the helper lays on the layer of the tracks either side instead (dropHops), mm. */
const HOP_MAX_MM = 10;

/**
 * The helper's needless layer hops taken out (issue #456, docs/design/layout.md §9): where a
 * track of its own on one layer ends on a via of its own, a piece up to HOP_MAX_MM on another layer
 * runs to a second such via and a track goes on from there on the first layer, the piece is laid on
 * that layer instead and both vias go, where it keeps clear there (as clearOf). Only copper in
 * `laid`; never a placed, thermal or plane net's via, nor a net with an impedance rule. The ids of
 * the vias dropped, and the layer of each hop's piece now (a pair at a time).
 */
function dropHops(d: Design, dc: DrawnCopper, laid: Set<string>): { ids: string[]; layers: string[] } {
  const board = placedOf(d);
  const skip = new Set([...board.planes.map((pl) => pl.netId), ...(board.impedance ?? []).flatMap((v) => v.nets)]);
  const ends = (t: DrawnTrack, v: DrawnVia) => [0, t.pts.length - 2].filter((i) => Math.hypot(t.pts[i]! - v.x, t.pts[i + 1]! - v.y) < 1e-3);
  // the tracks of its net that reach a via: two, each laid now and ending at its centre; no pad there
  const at = (v: DrawnVia) => {
    const ts = dc.tracks.filter((t) => t.netId === v.netId && segmentsOf(t.pts).some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(v.x, v.y) <= (v.pad + t.width) / 2));
    const onPad = board.parts.some((p) => p.pads.some((q) => q.netId === v.netId && padPointDist(q, v.x, v.y) <= v.pad / 2));
    return !onPad && ts.length === 2 && ts.every((t) => laid.has(t.id) && !t.fill && ends(t, v).length === 1) ? ts : null;
  };
  const mine = dc.vias.filter((v) => laid.has(v.id) && v.by === 'helper' && !v.group && !v.inPad && !v.laid && !v.locked && !skip.has(v.netId));
  const dropped: string[] = [];
  const layers: string[] = [];
  for (const v of mine) {
    if (dropped.includes(v.id)) continue;
    const ts = at(v);
    for (const piece of ts ?? []) {
      const side = ts!.find((t) => t !== piece)!;
      const w = mine.find((u) => u !== v && !dropped.includes(u.id) && u.netId === v.netId && ends(piece, u).length === 1);
      const other = w && at(w)?.find((t) => t !== piece);
      if (!w || !other || !at(w)!.includes(piece) || side.layer === piece.layer || other.layer !== side.layer || polyLength(piece.pts) > HOP_MAX_MM) continue;
      const moved = { ...piece, layer: side.layer };
      const all: Existing = { parts: board.parts, tracks: dc.tracks.map((t) => (t === piece ? moved : t)), vias: dc.vias.filter((u) => u !== v && u !== w) };
      if (clearOf(board, all, moved)(moved.pts)) continue;
      piece.layer = side.layer;
      dc.vias = dc.vias.filter((u) => u !== v && u !== w);
      dropped.push(v.id, w.id);
      layers.push(side.layer);
      break;
    }
  }
  return { ids: dropped, layers };
}

const offAngle = (pts: number[]) =>
  segmentsOf(pts).some(([ax, ay, bx, by]) => {
    const a = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
    return Math.hypot(bx - ax, by - ay) > 0.25 && Math.abs(a / 45 - Math.round(a / 45)) * 45 > 0.5;
  });

/** The helper's tracks with their jogs merged (mergeJogs; DRAW.JOG, docs/design/layout.md). */
function withoutJogs(board: BoardView, res: RouteHelperResult): RouteHelperResult['tracks'] {
  const all: Existing = { parts: board.parts, tracks: [...board.tracks, ...res.tracks], vias: [...board.vias, ...res.vias] };
  return res.tracks.map((t) => {
    if (!jogOf(t.pts, t.width)) return t;
    const clear = clearOf(board, all, t);
    if (clear(t.pts)) return t; // (not as the helper keeps the rules: left as it is)
    const pts = mergeJogs(t.pts, t.width, clear);
    return pts === t.pts ? t : { ...t, pts };
  });
}

const diagonal = (dx: number, dy: number) => Math.abs(dx) > 1e-6 && Math.abs(Math.abs(dx) - Math.abs(dy)) < 1e-3;
const axial = (dx: number, dy: number) => (Math.abs(dx) < 1e-3) !== (Math.abs(dy) < 1e-3);

/** Whether a track's points have a diagonal, straight, diagonal run (a staircase): the index of its first point, or -1. */
export function stairAt(pts: number[], from = 0): number {
  const d = (i: number) => [pts[2 * i + 2]! - pts[2 * i]!, pts[2 * i + 3]! - pts[2 * i + 1]!] as const;
  for (let i = from; i + 3 < pts.length / 2; i++) if (diagonal(...d(i)) && axial(...d(i + 1)) && diagonal(...d(i + 2))) return i;
  return -1;
}

/**
 * edit_copper straighten (issue #406): a track's sub-width jogs taken out (mergeJogs; an end on a
 * pad may slide within the pad onto the line of the piece after a short first piece) and each
 * diagonal/straight/diagonal staircase drawn as one straight and one diagonal piece, where `clear`
 * lets it. An end on a via never moves. The new points and, where it still has a jog or a
 * staircase, why.
 */
function straighten(board: BoardView, t: DrawnTrack, clear: (pts: number[]) => string | null): { pts: number[]; why?: string } {
  let pts = t.pts;
  let why: string | undefined;
  const take = (next: number[]) => {
    const no = clear(next);
    if (no) why = no;
    else pts = next;
    return !no;
  };
  // an end on a pad with a short piece to the next corner: onto that piece's line, still on the pad
  for (const end of [0, 1]) {
    const n = pts.length / 2;
    if (n < 3) break;
    const [e, a, b] = end ? [n - 1, n - 2, n - 3] : [0, 1, 2];
    const p = (i: number) => [pts[2 * i]!, pts[2 * i + 1]!] as const;
    const [[ex, ey], [ax, ay], [bx, by]] = [p(e), p(a), p(b)];
    if (Math.hypot(ax - ex, ay - ey) >= jogLength(t.width) - HANG_EPS) continue;
    const pad = padUnder(board, t, e)?.pad;
    if (!pad) continue;
    const [ux, uy] = [bx - ax, by - ay];
    const k = ((ex - ax) * ux + (ey - ay) * uy) / (ux * ux + uy * uy);
    const [sx, sy] = [r3(ax + k * ux), r3(ay + k * uy)];
    if (k >= 1 || padPointDist(pad, sx, sy) > 1e-3) continue;
    take(end ? [...pts.slice(0, 2 * a), sx, sy] : [sx, sy, ...pts.slice(4)]);
  }
  if (jogOf(pts, t.width)) {
    const merged = mergeJogs(pts, t.width, (q) => {
      const no = clear(q);
      if (no) why = no;
      return no;
    });
    pts = merged;
  }
  // (each replacement has fewer points, so this ends; a staircase left as it was is passed over)
  for (let from = 0, i = stairAt(pts); i >= 0; i = stairAt(pts, from)) {
    const [a, d] = [{ x: pts[2 * i]!, y: pts[2 * i + 1]! }, { x: pts[2 * i + 6]!, y: pts[2 * i + 7]! }];
    const ok = (['straight_first', 'diagonal_first'] as const).some((bend) => take(simplify([...pts.slice(0, 2 * i), ...polyline([a, d], bend), ...pts.slice(2 * i + 8)])));
    from = ok ? Math.max(0, i - 2) : i + 1;
  }
  return { pts, ...(jogOf(pts, t.width) || stairAt(pts) >= 0 ? { why: why ?? 'no straighter path keeps its ends' } : {}) };
}

/* --------------------------- copper that follows -------------------------- */

/**
 * What drawn copper needs after each op, an entry per op so a new one has to say. `follow`: the op
 * may move parts, and the copper by them goes along (followParts). `check`: it drew or changed
 * copper, checked once its transaction is applied (annotateChecks; the helper's copper keeps the
 * rules by construction). null: nothing.
 */
const COPPER_AFTER: Record<EditOp['op'], 'follow' | 'check' | null> = {
  add_part: 'follow',
  remove: 'follow',
  set_param: 'follow',
  set_dnp: null,
  rename: null,
  connect: 'follow',
  disconnect: 'follow',
  swap_pins: 'follow',
  import_block: 'follow',
  // its copper (a later step of D29) is checked once the transaction is applied
  import_board: 'check',
  no_connect: 'follow',
  set_net: null,
  // (the netlist changes, as with connect; the merged net's copper stays where it lies)
  merge_nets: 'follow',
  add_sheet: 'follow',
  move_to_sheet: 'follow',
  add_board: 'follow',
  remove_board: 'follow',
  assign_board: 'follow',
  mate: null,
  remove_mate: null,
  remove_sheet: 'follow',
  clear_sheet: 'follow',
  constrain: 'follow',
  remove_constraint: 'follow',
  add_waiver: null,
  remove_waiver: null,
  specify: null,
  remove_spec: null,
  set_rule: null,
  remove_rule: null,
  record_review: null,
  set_symbol: 'follow',
  set_footprint: 'follow',
  edit_pads: 'follow',
  use_kicad_footprint: 'follow',
  set_mating: null,
  set_polarity: null,
  set_pin_descriptions: null,
  set_regulation: null,
  set_model: null,
  remove_model: null,
  set_enclosure_brief: null,
  set_enclosure_script: null,
  set_enclosure_graphic: null,
  rename_part: 'follow',
  describe: null,
  set_package_defaults: 'follow',
  set_value_series: null,
  set_paper: null,
  set_board: 'follow',
  set_fab_profile: 'follow',
  place: 'follow',
  place_at: 'follow',
  // (the tracks on a parked part's pads are erased, nothing follows it off the board)
  park: null,
  arrange: 'follow',
  attach: 'follow',
  add_test_points: 'follow',
  place_symbol: null,
  place_text: null,
  auto_draw: null,
  snap_to_grid: null,
  place_block: 'follow',
  wire: null,
  label: null,
  erase: null,
  move_supply: null,
  propose_placement: 'follow',
  refine_placement: 'follow',
  route: null,
  set_copper_mode: null,
  set_stackup: null,
  set_impedance: null,
  remove_impedance: null,
  draw_pair: 'check',
  draw_track: 'check',
  draw_rect: 'check',
  draw_polygon: 'check',
  draw_via: 'check',
  edit_copper: 'check',
  tune_length: 'check',
  erase_copper: null,
  lock_copper: null,
  unlock_copper: null,
  set_plane: null,
  set_plane_style: null,
  add_hole: 'follow',
  add_vias: null,
  remove_vias: null,
  add_cutout: 'follow',
  remove_cutout: 'follow',
  add_keepout: 'follow',
  edit_keepout: 'follow',
  remove_keepout: 'follow',
  set_outline: 'follow',
  set_panel: null,
  add_graphic: null,
  edit_graphic: null,
  remove_graphic: null,
  remove_hole: 'follow',
};

/** Whether an op may move parts (then drawn copper follows them, see followParts). */
export const movesParts = (op: EditOp) => COPPER_AFTER[op.op] === 'follow';

/** Whether an op's copper is checked when its transaction is applied. */
export const drawsCopper = (op: EditOp) => COPPER_AFTER[op.op] === 'check';

interface Move {
  part: BoardPart;
  map: (x: number, y: number) => [number, number];
  /** The old courtyard, FOLLOW_MM larger: copper in it goes with the part. */
  region: [number, number, number, number];
  /** A part not on the board when the transaction began: only the track ends anchored to its pads go with it. */
  fresh?: boolean;
}

/** Where a point by a part goes when the part moves from `a` to `b` (moved and turned, rigidly). */
function poseMap(a: BoardPart, b: BoardPart): (x: number, y: number) => [number, number] {
  return (x, y) => {
    const [lx, ly] = rotate(x - a.x, y - a.y, -a.rot);
    const [rx, ry] = rotate(lx, ly, b.rot);
    return [r3(b.x + rx), r3(b.y + ry)];
  };
}

/** Two parts moved alike (a part and the small parts that follow it): their copper moves as one. */
const alike = (m: Move, n: Move) => m === n || [[0, 0], [10, 7]].every(([x, y]) => {
  const [p, q] = [m.map(x!, y!), n.map(x!, y!)];
  return Math.abs(p[0] - q[0]) < 1e-3 && Math.abs(p[1] - q[1]) < 1e-3;
});

const inBox = (r: [number, number, number, number], x: number, y: number) => x >= r[0] && y >= r[1] && x <= r[2] && y <= r[3];

/**
 * Where drawn copper of one net touches, so a move does not part it: a track end on another
 * track (a T, as the router joins copper), a via on a track (a layer change mid-track), a track
 * end on a via.
 */
type Contact =
  | { kind: 'end-track'; u: DrawnTrack; last: boolean; o: DrawnTrack }
  | { kind: 'via-track'; v: DrawnVia; o: DrawnTrack }
  | { kind: 'end-via'; u: DrawnTrack; last: boolean; v: DrawnVia };

const onTrack = (o: DrawnTrack, x: number, y: number) => nearestOn(o.pts, x, y).d <= o.width / 2 + 1e-3;
const endPoint = (t: DrawnTrack, last: boolean): [number, number] => (last ? [t.pts.at(-2)!, t.pts.at(-1)!] : [t.pts[0]!, t.pts[1]!]);

function contactsOf(dc: DrawnCopper): Contact[] {
  const out: Contact[] = [];
  const byNet = new Map<string, { tracks: DrawnTrack[]; vias: DrawnVia[] }>();
  const of = (net: string) => byNet.get(net) ?? (byNet.set(net, { tracks: [], vias: [] }), byNet.get(net)!);
  // (a filled polygon has no ends to stretch)
  for (const t of dc.tracks) if (!t.fill) of(t.netId).tracks.push(t);
  for (const v of dc.vias) of(v.netId).vias.push(v);
  for (const { tracks, vias } of byNet.values()) {
    for (const u of tracks) {
      for (const last of [false, true]) {
        if ((last ? u.to : u.from) !== undefined) continue; // on a pad: it goes with the pad
        const [x, y] = endPoint(u, last);
        const v = vias.find((w) => onVia(w, x, y));
        if (v) {
          out.push({ kind: 'end-via', u, last, v });
          continue;
        }
        const o = tracks.find((w) => w !== u && w.layer === u.layer && onTrack(w, x, y));
        if (o) out.push({ kind: 'end-track', u, last, o });
      }
    }
    for (const v of vias) {
      // (a via at a track's end is that end's contact, above)
      const o = tracks.find((w) => onTrack(w, v.x, v.y) && !onVia(v, ...endPoint(w, false)) && !onVia(v, ...endPoint(w, true)));
      if (o) out.push({ kind: 'via-track', v, o });
    }
  }
  return out;
}

/**
 * After a move: what lost its contact goes back onto what it touched, a via onto the nearest
 * point of its track, then a track end onto its via or the nearest point of its track (the piece
 * to it keeps its direction at its other end and is bent back to 45° where it can be). `touch`
 * is told about each track changed; `moved` gets the vias moved. Returns how many were rejoined.
 */
function keepContacts(contacts: Contact[], touch: (t: DrawnTrack) => void, moved: Set<DrawnVia>): number {
  let n = 0;
  const setEnd = (u: DrawnTrack, last: boolean, mx: number, my: number) => {
    touch(u);
    const k = u.pts.length / 2;
    const i = last ? k - 1 : 0;
    const j = last ? k - 2 : 1;
    const [x, y] = [u.pts[2 * i]!, u.pts[2 * i + 1]!];
    const c = rebend(u.pts[2 * j]!, u.pts[2 * j + 1]!, x, y, mx, my);
    const pts = u.pts.slice();
    pts.splice(2 * i, 2, mx, my);
    if (c) pts.splice(last ? 2 * i : 2, 0, c[0], c[1]);
    u.pts = simplify(pts);
    n++;
  };
  for (const c of contacts) {
    if (c.kind !== 'via-track' || onTrack(c.o, c.v.x, c.v.y)) continue;
    const at = nearestOn(c.o.pts, c.v.x, c.v.y);
    [c.v.x, c.v.y] = [r3(at.x), r3(at.y)];
    moved.add(c.v);
    n++;
  }
  for (const c of contacts) {
    if (c.kind === 'end-via' && !onVia(c.v, ...endPoint(c.u, c.last))) setEnd(c.u, c.last, c.v.x, c.v.y);
    if (c.kind === 'end-track') {
      const [x, y] = endPoint(c.u, c.last);
      if (onTrack(c.o, x, y)) continue;
      const at = nearestOn(c.o.pts, x, y);
      setEnd(c.u, c.last, r3(at.x), r3(at.y));
    }
  }
  return n;
}

/**
 * Drawn copper follows the parts an op moved or turned (Kernel.transact; `before`: the placement
 * before the op). What lies next to a moved part goes with it: each track ending on one of its pads,
 * as far as it stays within FOLLOW_MM of the part's courtyard, and a via such a track ends on, with
 * the tracks ending on that via in turn (a pad's drop, a fanout). The piece beyond stretches, bent
 * back to 45° where it ran at 45°. A track whose two ends go with parts moved alike (a part and the
 * small parts that follow it) moves whole. A part turned over to the other side takes nothing (its
 * tracks would be on the wrong layer): the note says so. `fresh`: the parts not on the board when the
 * transaction began (added, or parked, then placed in it): where the placer first put such a part
 * is no position of the user's, so copper that merely lies on its pads there stays; only track ends
 * anchored to its pads go with it. Returns a note for the op's effect and the ids moved (to check
 * them), or null when no drawn copper had to follow.
 */
export function followParts(d: Design, before: BoardView, after: BoardView = placedOf(d), fresh?: ReadonlySet<string>): { note: string; ids: string[]; stretched: string[] } | null {
  // (ids: what followed, and the copper where a moved, turned or new part now stands: checked after the transaction)
  const dc = d.board?.drawn;
  if (!dc || (!dc.tracks.length && !dc.vias.length)) return null;
  const now = new Map(after.parts.map((p) => [p.componentId, p]));
  const moves = new Map<string, Move>();
  const flipped: BoardPart[] = [];
  for (const p of before.parts) {
    const q = now.get(p.componentId);
    if (!q || (p.x === q.x && p.y === q.y && p.rot === q.rot && p.side === q.side)) continue;
    if (p.side !== q.side) {
      flipped.push(q);
      continue;
    }
    const c = p.courtyard;
    moves.set(p.componentId, { part: p, map: poseMap(p, q), region: [c.x - FOLLOW_MM, c.y - FOLLOW_MM, c.x + c.w + FOLLOW_MM, c.y + c.h + FOLLOW_MM], ...(fresh?.has(p.componentId) ? { fresh: true } : {}) });
  }
  const was = new Set(before.parts.map((p) => p.componentId));
  const added = after.parts.filter((p) => !was.has(p.componentId));
  if (!moves.size && !flipped.length && !added.length) return null;
  const contacts = contactsOf(dc);
  // the points of the tracks touched, as they were, and which of them moved
  const olds = new Map<DrawnTrack, { pts: number[]; moved: Map<number, Move> }>();
  const old = (t: DrawnTrack) => olds.get(t)?.pts ?? t.pts;
  const wasMoved = (t: DrawnTrack, i: number) => !!olds.get(t)?.moved.has(i);
  const onPadOf = (parts: BoardPart[], t: DrawnTrack, x: number, y: number) => parts.some((p) => p.pads.some((q) => q.netId === t.netId && (!!q.drill || q.layers.includes(t.layer)) && padPointDist(q, x, y) <= 1e-3));
  /** The moved part a track's end (point index i) lies on: by its anchor, or on one of its pads. */
  const endMove = (t: DrawnTrack, i: number): Move | undefined => {
    const a = i === 0 ? t.from : t.to;
    if (a) return moves.get(a.componentId);
    const [x, y] = [t.pts[2 * i]!, t.pts[2 * i + 1]!];
    for (const m of moves.values()) if (!m.fresh && inBox(m.region, x, y) && onPadOf([m.part], t, x, y)) return m;
    return undefined;
  };
  /** An end that stays where it is: on a part that does not move this way. */
  const pinned = (t: DrawnTrack, i: number, m: Move): boolean => {
    const n = t.pts.length / 2;
    if (i !== 0 && i !== n - 1) return false;
    const a = i === 0 ? t.from : t.to;
    if (a) {
      const am = moves.get(a.componentId);
      return !am || !alike(am, m);
    }
    // (on a pad of a part that stays, or that moves otherwise: that part's walk takes it)
    return onPadOf(before.parts.filter((p) => !moves.has(p.componentId) || !alike(moves.get(p.componentId)!, m)), t, old(t)[2 * i]!, old(t)[2 * i + 1]!);
  };
  const used = new Set<Move>();
  const movedVias = new Set<DrawnVia>();
  const queue: { v: DrawnVia; m: Move }[] = [];
  const move = (t: DrawnTrack, i: number, m: Move) => {
    let s = olds.get(t);
    if (!s) olds.set(t, (s = { pts: t.pts.slice(), moved: new Map() }));
    // (an end anchored on a pad lands on the pad's centre, wherever it was kept before)
    const a = i === 0 ? t.from : i === t.pts.length / 2 - 1 ? t.to : undefined;
    const pad = a && now.get(a.componentId)?.pads.find((q) => q.number === a.pad);
    [t.pts[2 * i], t.pts[2 * i + 1]] = pad ? [pad.x, pad.y] : m.map(s.pts[2 * i]!, s.pts[2 * i + 1]!);
    s.moved.set(i, m);
    used.add(m);
    // a via this end lay on goes along
    if (i !== 0 && i !== t.pts.length / 2 - 1) return;
    for (const v of dc.vias) if (!movedVias.has(v) && v.netId === t.netId && onVia(v, s.pts[2 * i]!, s.pts[2 * i + 1]!)) queue.push({ v, m });
  };
  /** From an end inwards, while the points stay by the part (the end itself always goes, unless pinned). */
  const walk = (t: DrawnTrack, from: 0 | 1, m: Move) => {
    const n = t.pts.length / 2;
    for (let k = 0; k < n; k++) {
      const i = from === 0 ? k : n - 1 - k;
      if (wasMoved(t, i) || pinned(t, i, m)) break;
      const pts = old(t);
      if (k > 0 && !inBox(m.region, pts[2 * i]!, pts[2 * i + 1]!)) break;
      move(t, i, m);
    }
  };
  for (const t of dc.tracks) {
    if (t.fill) continue; // (a filled polygon stays where it is drawn)
    const n = t.pts.length / 2;
    const [e0, e1] = [endMove(t, 0), endMove(t, n - 1)];
    if (e0 && e1 && alike(e0, e1)) {
      for (let i = 0; i < n; i++) move(t, i, e0);
    } else {
      if (e0) walk(t, 0, e0);
      if (e1) walk(t, 1, e1);
    }
  }
  // the vias that went along, and the tracks ending on them in turn
  while (queue.length) {
    const { v, m } = queue.shift()!;
    if (movedVias.has(v)) continue;
    movedVias.add(v);
    const [ox, oy] = [v.x, v.y];
    [v.x, v.y] = m.map(ox, oy);
    used.add(m);
    for (const t of dc.tracks) {
      if (t.netId !== v.netId || t.fill) continue;
      const n = t.pts.length / 2;
      if (!wasMoved(t, 0) && Math.hypot(old(t)[0]! - ox, old(t)[1]! - oy) <= v.pad / 2 + 1e-3) walk(t, 0, m);
      if (!wasMoved(t, n - 1) && Math.hypot(old(t)[2 * n - 2]! - ox, old(t)[2 * n - 1]! - oy) <= v.pad / 2 + 1e-3) walk(t, 1, m);
    }
  }
  const offAngle = (pts: number[]) => {
    let n = 0;
    for (let i = 0; i + 3 < pts.length; i += 2) if (!octilinear(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!) && Math.hypot(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!) > 0.25) n++;
    return n;
  };
  // moves alike are one group (their copper keeps its shape between them)
  const reps: Move[] = [];
  const groupOf = (m: Move | undefined) => {
    if (!m) return -1;
    let g = reps.findIndex((r) => alike(r, m));
    if (g < 0) g = reps.push(m) - 1;
    return g;
  };
  let bent = 0;
  let stretched = 0;
  // the tracks whose shape the move changed (not those that went along whole)
  const reshaped = new Set<DrawnTrack>();
  for (const [t, s] of olds) {
    const group = Array.from({ length: t.pts.length / 2 }, (_, i) => groupOf(s.moved.get(i)));
    if (group.every((g) => g === group[0])) continue;
    reshaped.add(t);
    const r = rebendSeams(t.pts, s.pts, group);
    t.pts = simplify(r.pts);
    bent += r.bent;
    stretched += Math.max(0, offAngle(t.pts) - offAngle(s.pts));
  }
  const rejoined = keepContacts(contacts, (t) => {
    if (!olds.has(t)) olds.set(t, { pts: t.pts.slice(), moved: new Map() });
    reshaped.add(t);
  }, movedVias);
  // (no track the move bent turns back on itself; one whose ends now meet, e.g. a via that landed
  // on the pad it was joined to, is gone)
  for (const t of olds.keys()) t.pts = unspike(t.pts);
  const collapsed = [...olds.keys()].filter((t) => t.pts.length < 4);
  if (collapsed.length) {
    dc.tracks = dc.tracks.filter((t) => !collapsed.includes(t));
    for (const t of collapsed) olds.delete(t);
  }
  const flippedTracks = flipped.map((p) => ({ p, n: dc.tracks.filter((t) => t.from?.componentId === p.componentId || t.to?.componentId === p.componentId).length })).filter((x) => x.n);
  // the copper where a part now stands (moved, turned over or new): checked with what followed
  const c = (d.board ?? DEFAULT_BOARD).rules.clearance;
  const under = new Set<string>();
  for (const p of [...[...moves.keys()].map((id) => now.get(id)!), ...flipped, ...added]) {
    const [x0, y0, x1, y1] = [p.courtyard.x - c, p.courtyard.y - c, p.courtyard.x + p.courtyard.w + c, p.courtyard.y + p.courtyard.h + c];
    for (const t of dc.tracks) {
      for (let i = 0; i + 3 < t.pts.length; i += 2) {
        const r = t.width / 2;
        if (Math.max(t.pts[i]!, t.pts[i + 2]!) + r >= x0 && Math.min(t.pts[i]!, t.pts[i + 2]!) - r <= x1 && Math.max(t.pts[i + 1]!, t.pts[i + 3]!) + r >= y0 && Math.min(t.pts[i + 1]!, t.pts[i + 3]!) - r <= y1) {
          under.add(t.id);
          break;
        }
      }
    }
    for (const v of dc.vias) if (v.x + v.pad / 2 >= x0 && v.x - v.pad / 2 <= x1 && v.y + v.pad / 2 >= y0 && v.y - v.pad / 2 <= y1) under.add(v.id);
  }
  if (!olds.size && !movedVias.size && !flippedTracks.length) return under.size ? { note: '', ids: [...under], stretched: [] } : null;
  const notes: string[] = [];
  if (olds.size || movedVias.size) {
    const refs = [...used].map((m) => m.part.refdes);
    notes.push(
      `drawn copper followed ${refs.slice(0, 6).join(', ')}${refs.length > 6 ? ', …' : ''}: ${olds.size} track(s)${movedVias.size ? ` and ${movedVias.size} via(s)` : ''} moved with ${refs.length === 1 ? 'it' : 'them'}` +
        (bent ? `, ${bent} stretched piece(s) bent back to 45°` : '') +
        (rejoined ? `, ${rejoined} joint(s) kept (a track end or via on other copper of its net)` : '') +
        (collapsed.length ? `, ${idList(collapsed.map((t) => t.id))} gone (its ends met)` : '') +
        (stretched ? `, ${stretched} piece(s) now off 45°` : ''),
    );
  }
  for (const { p, n } of flippedTracks) notes.push(`${p.refdes} turned over to the ${p.side} side: its ${n} track(s) did not go with it, only their ends on its pads follow the pads (mirrored now), so redraw them on its side`);
  return { note: notes.join('; '), ids: [...new Set([...[...olds.keys()].map((t) => t.id), ...[...movedVias].map((v) => v.id), ...under])], stretched: [...reshaped].filter((t) => olds.has(t)).map((t) => t.id) };
}

/* ------------------------ laid again after a move -------------------------- */

/** Findings that make the helper's copper wrong wherever it lies: it is taken up and laid again. */
const RELAY_HARD = new Set(['DRC.SHORT', 'DRC.CLEARANCE', 'DRC.EDGE_CLEARANCE', 'DRC.KEEPOUT']);
/** Findings a move leaves on a track it stretched: the helper would not have laid it so. */
const RELAY_SHAPE = new Set(['DRC.NECK', 'DRAW.ANGLE', 'DRAW.DANGLING', 'DRC.ACID_TRAP']);

/**
 * After the moves of a transaction (docs/design/layout.md §9, Parts and copper): what the route
 * helper laid and the moves broke is taken up and laid again, round everything else. `touched`: the
 * copper that followed the moved parts or lies where one now stands (`ids`), and the tracks whose
 * shape changed (`stretched`), as followParts gives them. Broken is the helper's copper in a short,
 * too close to other copper, the edge or in a keep-out: of two pieces the one the moves touched (a
 * track that stayed and one that came to it: the one that came), both where both were touched;
 * out of shape is a via of its that moved into a land pattern and a track the move stretched into a
 * neck, off 45°, an acid trap or a loose end. With it goes what it leaves hanging, back to the next
 * pad or junction, and the helper routes those nets' open connections. Where that leaves a connection
 * open, the copper that was only out of shape goes back as it followed (it connects) and only the
 * broken copper is laid again. Your own copper is never taken up: it stays as it followed, and the
 * op's check names what is wrong with it. The helper is asked as route op `ctx.index`, and as
 * `ctx.index + 1` for the second try. Returns the note for the effect, or null when nothing is laid again.
 */
export function relayBroken(d: Design, touched: { ids: Set<string>; stretched: Set<string> }, ctx: OpContext): { note: string } | null {
  if (!d.board?.drawn || !touched.ids.size) return null;
  const helper = new Set([...d.board.drawn.tracks, ...d.board.drawn.vias].filter((x) => x.by === 'helper').map((x) => x.id));
  if (!helper.size) return null;
  const hard = new Set<string>();
  const soft = new Set<string>();
  const saved = d.board;
  // (the check names one finding per pair of nets at a spot, so two tracks stretched along the
  // same way show as one: every piece too close to other copper is asked for besides)
  for (const x of [...checkCopper(d, touched.ids), ...copperDrc(placedOf(d), touched.ids, true)]) {
    const mine = x.entities.filter((e) => helper.has(e));
    if (RELAY_HARD.has(x.code)) {
      // the helper's copper the moves touched goes; what it now meets stays where it lay, unless
      // what came to it is not the helper's to take up (your own copper, a part's pad)
      const came = mine.filter((e) => touched.ids.has(e));
      for (const e of came.length ? came : mine) hard.add(e);
    } else {
      for (const e of mine) if ((x.code === 'DRC.VIA_IN_PAD' && touched.ids.has(e)) || (RELAY_SHAPE.has(x.code) && touched.stretched.has(e))) soft.add(e);
    }
  }
  for (const e of hard) soft.delete(e);
  if (!hard.size && !soft.size) return null;
  /** Takes these up with what they leave hanging and has the helper route their nets, as route op `index`. */
  const lay = (broken: Set<string>, index: number) => {
    // stopped by the user while it searched: nothing is taken up (what it found is no better than what lies there)
    if (ctx.helper?.results?.[index]?.stopped) return null;
    const { b, dc } = drawnOf(d);
    const nets = new Set([...dc.tracks, ...dc.vias].filter((x) => broken.has(x.id)).map((x) => x.netId));
    const all = hangingHelper(placedOf(d), dc, nets, broken);
    takeUp(dc, all);
    d.board = b;
    return { all, ...routeHelper(d, { op: 'route', nets: [...nets] }, { ...ctx, index }) };
  };
  const stays = (ids: Set<string>) => ({ note: `laying the helper's copper again was stopped by the user: what the move broke (${idList(ids)}) stays as it lies` });
  let out = lay(new Set([...hard, ...soft]), ctx.index);
  if (!out) return stays(new Set([...hard, ...soft]));
  let kept = '';
  if (out.open && soft.size) {
    // (the pieces only out of shape connect as they lie: not worth an open connection)
    d.board = saved;
    if (!hard.size) return null;
    out = lay(hard, ctx.index + 1);
    if (!out) return stays(hard);
    kept = `; ${idList(soft)} only followed out of shape and stay${soft.size === 1 ? 's' : ''} (laid again with the rest, a connection stayed open)`;
  }
  return { note: `the helper's copper the move left ${hard.size ? `shorted or too close${soft.size && !kept ? ', or out of shape,' : ''}` : 'out of shape'} is laid again: ${out.all.size} of its tracks and vias taken up (${idList(out.all)}), then ${out.result.effect}${kept}` };
}

/* ----------------------------- checked at once ----------------------------- */

/**
 * The rules on the drawn copper with these ids, on the board as it is now (placement only: pours
 * fill round the copper later, so they never clash): other nets' copper too close or touching, the
 * edge, the fab's limits (errors), loose ends, pieces off 45°, acid traps, necks, a via in a small part's land
 * pattern, a user rule's track entry (warnings).
 */
export function checkCopper(d: Design, ids: Set<string>): Diagnostic[] {
  if (!d.board?.drawn || !ids.size) return [];
  const b = placedOf(d);
  const supplies = new Set(Object.values(d.nets).filter((n) => isPowerNet(n)).map((n) => n.id));
  const carriers = powerCarriers(d, b.rules.track);
  // (a net with a trunk runs at the class width off it: no neck below its own width; layout.md §14)
  const trunks = routeTrunks(d, b);
  const out = [...copperDrc(b, ids), ...edgeDrc(b, true, ids), ...keepoutDrc(b, ids), ...drawnDrc(b, ids, (id) => carriers.has(id)), ...acidDrc(b, ids), ...neckDrc(b, (id, layer) => (trunks[id] && !ruleWidth(b.impedance, id, layer) ? (isPowerNet(d.nets[id]!) ? b.rules.powerTrack : b.rules.track) : defaultWidth(d, id, b, layer)), ids), ...impedanceDrc(b, ids, supplies), ...userRuleDrc(d, b, ids)];
  const fab = b.fab?.limits;
  if (fab) {
    // (a filled polygon, draw_polygon, has no width: it is stored 0 wide; fabdrc.ts skips it too)
    for (const t of b.drawn?.tracks ?? []) if (ids.has(t.id) && !t.fill && t.width < fab.track - 0.005) out.push({ code: 'DRC.FAB_TRACK', severity: 'error', message: `Track ${t.id} is ${t.width} mm wide; ${b.fab!.house} makes ${fab.track} mm at the narrowest.`, at: { x: t.pts[0]!, y: t.pts[1]! }, entities: [t.id] });
    for (const v of b.drawn?.vias ?? []) {
      if (ids.has(v.id) && ((fab.viaDrill !== undefined && v.drill < fab.viaDrill - 0.005) || (fab.viaPad !== undefined && v.pad < fab.viaPad - 0.005))) out.push({ code: 'DRC.FAB_VIA', severity: 'error', message: `Via ${v.id} (${v.drill}/${v.pad} mm) is below ${b.fab!.house}'s smallest (${fab.viaDrill ?? '–'}/${fab.viaPad ?? '–'} mm).`, at: { x: v.x, y: v.y }, entities: [v.id] });
    }
  }
  return out.map(softened);
}

/**
 * Adds to the effect of each op that drew, edited or moved drawn copper (`byOp`: op index → ids)
 * what the check found on that copper, once the transaction is applied (a track drawn now and the
 * via it ends on later in the same transaction are judged together).
 */
export function annotateChecks(d: Design, results: OpResult[], byOp: Map<number, string[]>) {
  const dc = d.board?.drawn;
  const there = new Set([...(dc?.tracks ?? []), ...(dc?.vias ?? [])].map((x) => x.id));
  const all = new Set([...byOp.values()].flat().filter((id) => there.has(id)));
  if (!all.size) return;
  const found = checkCopper(d, all);
  for (const [i, ids] of byOp) {
    const r = results[i];
    const mine = new Set(ids.filter((id) => all.has(id)));
    if (!r || !mine.size) continue;
    const hits = found.filter((x) => x.entities.some((e) => mine.has(e)));
    if (!hits.length) {
      r.effect += '; check: clear';
      continue;
    }
    const errors = hits.filter((x) => x.severity === 'error').length;
    const shown = hits.slice(0, CHECK_SHOWN).map((x) => `${x.severity} ${x.code}: ${x.message}`);
    r.effect += `; check: ${errors ? `${errors} error(s)` : 'no errors'}${hits.length - errors ? `, ${hits.length - errors} warning(s)` : ''}: ${shown.join(' ')}${hits.length > CHECK_SHOWN ? ` (+${hits.length - CHECK_SHOWN} more: get_board)` : ''}`;
  }
}
