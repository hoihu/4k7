/**
 * Autorouter: a maze router (A*) on a fine grid across all copper layers, 8 directions (45°
 * tracks) plus vias. Clearance is built into the grid: for every track-width class a map says,
 * per cell and layer, which net may put a track centre there (computed from exact distances
 * to pads, tracks, vias and the board edge). Connections follow each net's minimum spanning
 * tree, shortest first; a connection may end on any copper already joined to its net.
 * Routing aims at every connection: a pass that leaves some open is followed by another
 * (negotiated congestion, as in PathFinder). Each open connection is probed with the other nets'
 * tracks passable at a price; where its way would run, the copper of other nets gets dearer for
 * every later pass (a history cost that only grows), so the nets in its way learn to go round,
 * and it is routed first. The probe also says what blocks it. When those passes stop gaining,
 * grid passes follow (horizontal on F.Cu, vertical on B.Cu, vias cheap; see Style): a board
 * routed to the last connection matters more than tidy tracks or few vias. The best pass wins.
 */
import { type BoardCutout, type BoardKeepout, type BoardPad, type BoardPart, type BoardRules, type CopperLayer, cutoutDistance, type FabLimits, keepoutDistance, type LaidStatus, type LockedStatus, roundPadDist, type RouteBlockage, type RoutedLine, type Track, type TrackCap, type Via, type Zone } from '@4k7/schema';
import type { Trunk } from './current.ts';
import { neckEnds, offPads } from './drc.ts';
import { neckReach, polyLength, r3, reversePts, segDist, segmentsOf, segSegDist, trimOverlaps } from './geom.ts';
import { Heap } from './heap.ts';
import { keptCopper, type KeptCopper } from './keep.ts';
import { routeLines } from './pairroute.ts';
import { passDrops } from './routedrops.ts';
import { type Conn, CORRIDOR, cutPts, EDGE, G, HISTORY_STEP, inArea, markThin, MULTI, now, OUTER, passGrid, type Plane, PROBE_PENALTY, PROGRESS_MS, type Style } from './routegrid.ts';
import { passPours } from './routepours.ts';
import { fillPours, type Pours } from './pours.ts';
import { passSearch } from './routesearch.ts';
import { passTracks } from './routetracks.ts';

const FREE: Style = { via: 25, offAxis: 0.15 };

const GRID: Style = { via: 3, offAxis: 1 };

/** Free passes without a gain (or this share of the budget) before the grid passes take over. */
const FREE_STALE = 2;

const FREE_SHARE = 0.4;

const STALE_PASSES = 8; // passes in a row without an improvement before the router gives up

const PROBE_BUDGET_MS = 1500; // probes of one pass, in total
// the probe weighs the way left this much (a greedy search): its way need not be the cheapest to say what
// is in the way, and it looks at far fewer states (a quarter less routing time on hard boards)
const PROBE_GREED = 2;
const LAID_PROBE_MS = 100; // the probe saying where a connection the agent laid is blocked, per stretch that found no way

const KEEP_ROUNDS = 1; // incremental routing: passes that let go of kept nets in the way, before routing from scratch

export interface RouteInput {
  outline: { w: number; h: number };
  layers: CopperLayer[];
  rules: BoardRules;
  parts: BoardPart[];
  /** Nets drawn with power width when their pads allow it. */
  powerNets: Set<string>;
  /**
   * Bulk caps on a rail with a current (refdes, as DRC.BULK_CAP_VIAS reads them): a via of a pad's
   * net may stand right beside that pad in the courtyard's margin (not under the body), so its drop
   * is short. See docs/design/layout.md.
   */
  bulkCaps?: string[];
  /** Track width per net (the user's choice, mm), where its pads allow it; else the class width. */
  netWidths?: Record<string, number>;
  /**
   * Nets whose current has a known way (routeTrunks, current.ts): the pads of the source and the
   * loads. Only the connections between them take the net's width (netWidths); the others, and the
   * drops of other pads, the class width. They are routed after the rest, so the trunk's copper is
   * there first and a branch joins it, not the other way round.
   */
  trunks?: Record<string, Trunk>;
  /**
   * Per net of 1 A or more, the pads (componentId:pad) that draw little (branchPads, current.ts):
   * the net's tree joins its other pads first and hangs each of these off it as a leaf, routed after
   * the rest, so it is a branch off the trunk and never a stop on it. See docs/design/layout.md §14.
   */
  branches?: Record<string, string[]>;
  /**
   * How far the pours keep from a net's copper, where it is more than their own clearance: a line
   * at a set impedance (a coplanar line's gap to the ground beside it, or a microstrip's distance
   * so the ground does not change it).
   */
  pourGaps?: Record<string, number>;
  /**
   * The fab's distance from a plated hole's wall to copper not joined to it (FabLimits; absent, 0.25 mm):
   * the planes and pours are cut round another net's via or plated pad at least this far from its drill.
   */
  holeCopper?: Pick<FabLimits, 'holeToCopperInner' | 'pthToCopperInner' | 'viaHoleToTrack' | 'pthHoleToTrack'>;
  /** The narrowest copper a pour keeps, where that is more than POUR_MIN_WIDTH (the fab's narrowest track). See pours.ts. */
  pourMinWidth?: number;
  /**
   * Lines at a set impedance: on a layer, the plane under them (`over`, its net `plane`, `h` below).
   * Under their tracks that are there before the routing (drawn, or kept from the routing before),
   * a band on the plane's layer, half the track's width plus `h` either side of it, takes only the
   * plane's net, so other tracks and vias do not cut the plane under a line (its return path).
   */
  lines?: { netId: string; layer: CopperLayer; over: CopperLayer; plane: string; h: number }[];
  /**
   * Lines at a set impedance (pairroute.ts): routed first, and frozen as drawn copper for the rest of
   * the nets. A pair with a gap goes as one coupled track along a centre line, at the rule's width
   * and gap, its via transitions together; a single line before the others, so they keep off the
   * plane under it. A pair that cannot be coupled is routed as two nets, with the reason in
   * RouteResult.lines.
   */
  controlled?: { id: string; nets: string[]; layers: { layer: CopperLayer; width: number; gap?: number }[] }[];
  /** Net names by id, for what the router says about lines at a set impedance and about the connections the agent laid. */
  netNames?: Record<string, string>;
  /**
   * Planes: an inner layer dedicated to one net (no tracks there), or a pour on an outer layer
   * filling what the tracks leave. Pads of the net drop onto their plane with a via. An inner
   * plane with an area (x0, y0, x1, y1) covers only that part of its layer, and the layer's full
   * plane goes round it: the net's pads inside the area drop onto it, the others get tracks.
   */
  planes?: Plane[];
  /**
   * Vias placed on purpose (add_vias): `fixed` are copper from the start (thermal vias in a pad,
   * vias at given spots), `fill` are spots for stitching vias and ties, laid after the routing in
   * order where a via fits and joins its net's copper on two layers or more (planes; for a tie also
   * a track or pad of the net the via lies on), at most `limits` of a group. `drops`: pads that
   * drop onto their plane through vias the agent placed (add_vias drop; among `fixed`), each
   * joined to its pad by one of `stubs` (every other pad gets one via of the router's).
   */
  vias?: {
    fixed: Via[];
    fill: Via[];
    limits?: Record<string, number>;
    drops?: { group: string; componentId: string; number: string; vias: { x: number; y: number }[] }[];
    stubs?: Track[];
    /** Fences along a line: spots on both sides of the `line` net's tracks once routed, every `pitch`, `gap` (its gap to the ground; default the clearance) plus half a via off each track's edge. */
    along?: { group: string; netId: string; line: string; pitch: number; drill: number; pad: number; gap?: number }[];
  };
  /**
   * Copper of the routing before (incremental routing): what still holds for this board (see
   * keep.ts) is kept as it lies, and only the connections it leaves open are routed. Where it is
   * in the way of one of those, the nets in the way are routed again, and failing that the whole
   * board.
   */
  keep?: { tracks: Track[]; vias: Via[] };
  /**
   * Copper the agent locked (lock_copper, BoardSettings.locked): what still holds for this board
   * (checked as `keep` is, see keep.ts) is laid as it lies before anything else in every pass, and
   * never let go; `keep` keeps clear of it. It comes out marked `locked`. Not with drawn copper.
   */
  locked?: { tracks: Track[]; vias: Via[] };
  /**
   * Drawn copper (the agent's own, BoardSettings.drawn): there from the start exactly as it lies,
   * never ripped up nor checked here (the DRC judges it). With it the router lays copper only for
   * `only`: the open connections of those nets (their pads' drops to a plane too), or those pairs
   * of pads, and with `drops` the way down to their planes of those pads alone (a block routed on
   * its own, docs/design/layout-blocks.md); without `only`, nothing (it just fills the pours and says what is connected). Open
   * connections are then counted between the pieces of copper each net is in, whatever the
   * connections the drawn copper made.
   */
  drawn?: { tracks: Track[]; vias: Via[]; only?: { nets?: string[]; pairs?: [BoardPad, BoardPad][]; drops?: BoardPad[] } };
  /**
   * Connections the agent laid with draw_track (BoardSettings.laid), laid before anything else in
   * every pass: pad `from` to pad `to` (indices into all parts' pads in order) through `points`, at
   * `width` (else the net's), on `layer` from the start and on a point's layer from that point (a
   * via there); no layer: the router's choice. Copper no rip-up clears. One that finds no way is
   * not laid (RouteResult.laid says why) and its connection is routed as any other. `exact`: the
   * polyline through the points as given, not a way found between them. With drawn copper, only
   * those of the nets asked for (`only`).
   */
  laid?: { id: string; netId: string; from: number; to: number; width?: number; layer?: CopperLayer; exact?: boolean; points: { x: number; y: number; layer?: CopperLayer }[] }[];
  /** Stop routing after this many milliseconds; what is left is reported unrouted. Default 90 s. */
  budgetMs?: number;
  /** Called while routing: the copper laid so far in the current pass, a few times a second. */
  onProgress?: (p: RouteProgress) => void;
  /**
   * Called with the best result so far: nothing routed before the first pass, then after every
   * pass that improves on it. What a user who stops the routing keeps.
   */
  onBest?: (r: RouteResult) => void;
  /** Rounded board corners (radius) and milled cutouts: no copper within the edge clearance. */
  cornerRadius?: number;
  cutouts?: BoardCutout[];
  /**
   * Keep-outs: no tracks of the layers named where they forbid tracks (but near the pads of the
   * part one is attached to), no vias where they forbid vias, the pours cleared where they forbid pours.
   */
  keepouts?: BoardKeepout[];
  /** Nets routed before the others (set_net route_first): their connections first, in every pass. */
  routeFirst?: Set<string>;
  /**
   * Per net, the layer its tracks keep to (set_net layer): a step on another layer costs more
   * (LAYER_COST in routegrid.ts). Not for the connections the agent laid.
   */
  netLayers?: Record<string, CopperLayer>;
  /**
   * A lane to follow (route together, copperops.ts): steps of net `netId` (laid `width` wide) at the
   * lane pitch beside these tracks, on their layer, cost less (LANE_GAIN in routegrid.ts), so it
   * runs beside the lane laid before it. See docs/design/layout.md §9.
   */
  lane?: { netId: string; width: number; tracks: Track[] };
  /** A free-form outline (closed polygon): no copper outside it or within the edge clearance. */
  shape?: number[];
}

export interface RouteResult {
  tracks: Track[];
  vias: Via[];
  zones: Zone[];
  /** Pairs of pads (by index into the flat pad list) that ended up connected. */
  connected: (netId: string, a: BoardPad, b: BoardPad) => boolean;
  failed: ({ netId: string; a: BoardPad; b: BoardPad } & Blockage)[];
  netsTotal: number;
  netsDone: number;
  /** Routing stopped at the time budget. */
  timedOut: boolean;
  /** Passes run (each routes the whole board again). */
  passes: number;
  /** Per pad (all parts' pads in order): the group of pads its copper joins (equal: connected). */
  groups: number[];
  /** Copper taken over from RouteInput.keep, as it lies in the result. */
  reused?: { tracks: number; vias: number };
  /** What was done with the lines at a set impedance routed first (RouteInput.controlled). */
  lines?: RoutedLine[];
  /** Per RouteInput.laid (those routed): laid as asked, or why not. */
  laid?: LaidStatus[];
  /** Per net with RouteInput.locked copper: how much of it there is, and how much still holds (and is laid). */
  locked?: LockedStatus[];
}

/** Why a connection stayed open: what its way would have to cross (see probe in routeOnce). */
type Blockage = RouteBlockage;

export interface RouteProgress {
  /** 1-based. */
  pass: number;
  /** Copper of the pass so far. */
  tracks: Track[];
  vias: Via[];
  /** Connections to route (minimum spanning tree edges of all nets) and how many this pass has done. */
  connections: number;
  done: number;
  /** Fewest connections left open by a finished pass so far (null in the first pass). */
  bestOpen: number | null;
  elapsedMs: number;
  /** The pass routes on the grid (see Style): each outer layer one direction, vias cheap. */
  grid: boolean;
}

export function route(input: RouteInput, passes = 40): RouteResult {
  return input.controlled?.length ? routeLines(input, passes, routeNets) : routeNets(input, passes);
}

function routeNets(input: RouteInput, passes = 40): RouteResult {
  const pads: BoardPad[] = input.parts.flatMap((p) => p.pads);
  const owner = input.parts.flatMap((p) => p.pads.map(() => p));
  const conns = connections(pads, branchSet(input));
  markThin(conns, input);
  let best: ReturnType<typeof routeOnce> | null = null;
  // nets with a dedicated (inner) plane are connected through it, not with tracks; so are two
  // pads of a net inside the same area plane of it (its other pads get tracks)
  const dedicated = new Set((input.planes ?? []).filter((pl) => !OUTER.has(pl.layer) && !pl.area).map((pl) => pl.netId));
  const areas = (input.planes ?? []).filter((pl) => !OUTER.has(pl.layer) && pl.area);
  const viaArea = (c: Conn) => areas.some((pl) => pl.netId === c.netId && inArea(pl, pads[c.a]!) && inArea(pl, pads[c.b]!));
  // drawn copper: only the connections asked for are routed (see RouteInput.drawn)
  const scope = input.drawn ? new Set(input.drawn.only?.nets ?? []) : null;
  const inScope = (c: Conn) => !scope || scope.has(c.netId);
  // the connections the agent laid, of the nets routed here, their points that (nearly) meet one
  // of a connection of the net laid before made one (a junction laid once, layout.md §5.8)
  const laid = snapLaid(
    (input.laid ?? []).filter((t) => !scope || scope.has(t.netId)),
    (t) => t.width ?? input.netWidths?.[t.netId] ?? (input.powerNets.has(t.netId) ? input.rules.powerTrack : input.rules.track),
  );
  const planeOnly = conns.filter((c) => (dedicated.has(c.netId) || viaArea(c)) && inScope(c));
  const throughPlane = new Set(planeOnly);
  const pairs: Conn[] = (input.drawn?.only?.pairs ?? []).map(([a, b]) => ({ netId: a.netId!, a: pads.indexOf(a), b: pads.indexOf(b), len: Math.hypot(a.x - b.x, a.y - b.y) }));
  // shortest first; the nets asked to go first (route_first) before all others, in every pass
  const first = (c: Conn) => (input.routeFirst?.has(c.netId) ? 0 : 1);
  // (and a branch to a pad that draws little after the rest: the trunk's copper is there to join)
  const firstOrder = [...pairs, ...conns.filter((c) => !throughPlane.has(c) && inScope(c) && !dedicated.has(c.netId) && !viaArea(c))].sort((x, y) => first(x) - first(y) || +!!x.leaf - +!!y.leaf || +!!x.thin - +!!y.thin || x.len - y.len || x.netId.localeCompare(y.netId) || x.a - y.a);
  let order = firstOrder;
  const t0 = now();
  const deadline = t0 + (input.budgetMs ?? 90_000);
  // the history cost (see routeOnce), kept from pass to pass
  const history = new Float32Array(input.layers.length * (Math.ceil(input.outline.w / G) + 1) * (Math.ceil(input.outline.h / G) + 1));
  let stale = 0;
  let ran = 0;
  let style = FREE;
  // nets poured on an outer layer and without an inner plane (see routeOnce): on a tie, the pass
  // that leaves fewer of their connections open wins (one open pad of a pour is the worse defect)
  const pourNets = new Set((input.planes ?? []).filter((pl) => OUTER.has(pl.layer) && !pl.area && !dedicated.has(pl.netId)).map((pl) => pl.netId));
  const pourOpen = (x: { failed: Conn[] }) => x.failed.filter((c) => pourNets.has(c.netId)).length;
  // the connections that failed in the pass before (a pour's net routes them with the signals)
  let early = new Set<Conn>();
  /*
   * Incremental routing: the copper of the routing before that still holds is kept, except that
   * of the nets let go. A pass that leaves connections open lets go of the kept nets in their way
   * (the probe names them), once; after that, or when none is named, the board is routed
   * from scratch (letting go net by net can go on for many passes, each naming the next).
   */
  // the copper the agent locked, as far as it still holds (never let go), and the kept copper clear of it
  const lockedIn = input.locked && !input.drawn ? input.locked : null;
  const held = lockedIn ? keptCopper(input, lockedIn) : null;
  const locked: KeptCopper | null = held?.pieces.length ? { ...held, tracks: held.tracks.map((t) => ({ ...t, locked: true })), vias: held.vias.map((v) => ({ ...v, locked: true })) } : null;
  const heldCopper = locked ? { tracks: locked.pieces.flatMap((pc) => pc.tracks.map((i) => locked.tracks[i]!)), vias: locked.pieces.flatMap((pc) => pc.vias.map((i) => locked.vias[i]!)) } : undefined;
  const keep = input.keep ? keptCopper(input, input.keep, false, heldCopper) : null;
  const keptNets = new Set(keep?.pieces.map((pc) => pc.netId));
  const letGo = new Set<string>();
  let keeping = keptNets.size > 0;
  let rounds = 0;
  // fewest open since routing from scratch began (the kept passes' best does not count against it)
  let phaseBest: number | null = null;
  const drawn = input.drawn ? keptCopper(input, input.drawn, true) : null;
  const keptNow = (): KeptCopper | null => joinKept(joinKept(locked, keep && keeping ? { ...keep, pieces: keep.pieces.filter((pc) => !letGo.has(pc.netId)) } : null), drawn);
  /*
   * The way each connection took in the pass before (grid states and width class). A pass routes
   * the whole board again in its order, but a connection whose way is still free takes it again
   * without a search: only what the connections before it displaced is searched anew. Forgotten
   * when the passes change style or start afresh. See docs/design/layout.md §21.
   */
  const ways = new Map<Conn, Way>();
  // the pours made for a pass (see result)
  const poured = new WeakMap<object, Pours>();
  // before the first pass the best there is: nothing routed
  input.onBest?.(result({ tracks: [], vias: [], failed: [...order, ...planeOnly], roots: Int32Array.from(pads, (_, i) => i), timedOut: false, blockage: new Map(), reused: undefined, laid: [], laidWants: new Set() }, 0, true));
  for (let pass = 0; pass < passes; pass++) {
    const bestOpen = best ? best.failed.length : null;
    const progress = input.onProgress ? (tracks: Track[], vias: Via[], done: number) => input.onProgress!({ pass: pass + 1, tracks, vias, connections: conns.length, done, bestOpen, elapsedMs: now() - t0, grid: style === GRID }) : undefined;
    const r = routeOnce(input, pads, owner, order, deadline, planeOnly, early, history, style, keptNow(), progress, laid, ways);
    ran++;
    // each pass's copper, so even a quick pass shows (the next one starts from nothing)
    progress?.(r.tracks, r.vias, conns.length - r.failed.length);
    // fewer connections open is better; on a tie, laying more of the agent's connections as asked
    // (a connection laid is not worth others it leaves open: one laid round copper the passes
    // before kept, routed from scratch, could cost several, layout.md §5.8)
    const missing = (x: { laid: LaidStatus[] }) => x.laid.filter((t) => !t.laid).length;
    // (and then, fewer of their straight lines bent round kept copper, see laidWants)
    const bent = (x: { laidWants: Set<string> }) => x.laidWants.size;
    // (and last, fewer open connections of the pours' nets)
    const score = (x: typeof r) => [x.failed.length, missing(x), bent(x), pourOpen(x)];
    const improved = !best || lower(score(r), score(best));
    if (improved) {
      best = r;
      if (r.failed.length) input.onBest?.(result(r, ran));
    }
    // the kept nets in the way of an open connection or of a connection the agent laid that found no way
    const inWay = keeping ? new Set([...r.failed.flatMap((c) => r.blockage.get(c)?.blockedBy ?? []), ...r.laid.flatMap((t) => (!t.laid && t.blockedBy ? [t.blockedBy] : []))].filter((n) => keptNets.has(n) && !letGo.has(n))) : new Set<string>();
    // kept copper on the straight line between two of the agent's points: those nets are routed
    // again round the line, rather than the line bent round them (the agent's way wins over copper
    // the router laid before)
    const wanted = keeping && !r.timedOut ? [...r.laidWants].filter((n) => keptNets.has(n) && !letGo.has(n)) : [];
    if (wanted.length) {
      for (const n of wanted) letGo.add(n);
      stale = 0;
      continue;
    }
    /*
     * The kept nets in the way are routed again, once; after that, or when none is named, the whole
     * board, as if nothing had been routed before (what the kept passes taught about congestion was
     * learnt round copper that is gone now). Returns whether it is the whole board.
     */
    const letGoOrAfresh = () => {
      stale = 0;
      if (inWay.size && rounds < KEEP_ROUNDS) {
        for (const n of inWay) letGo.add(n);
        rounds++;
        return false;
      }
      keeping = false;
      phaseBest = null;
      history.fill(0);
      ways.clear();
      order = firstOrder;
      early = new Set();
      return true;
    };
    // a connection the agent laid that found no way round the kept copper
    if (keeping && missing(r) && !r.timedOut) {
      letGoOrAfresh();
      continue;
    }
    if (!r.failed.length || r.timedOut) break;
    // every open connection closed off by pads, keep-outs or the edge alone: no pass can help
    if (r.failed.every((c) => r.blockage.get(c)?.enclosed)) break;
    // passes without an improvement: the history costs grow with each, so the nets in the way
    // are pushed harder every time; after a few, more will not help
    const gained = phaseBest === null || r.failed.length < phaseBest;
    if (gained) phaseBest = r.failed.length;
    stale = improved || gained ? 0 : stale + 1;
    let afresh = false;
    // (the kept nets in the way of an open connection are routed again with it)
    if (keeping) afresh = letGoOrAfresh();
    else if (style === FREE && (stale >= FREE_STALE || now() - t0 > FREE_SHARE * (deadline - t0)) && input.layers.length > 1) {
      // the tidy way is stuck: route on the grid, from a clean slate (what the free passes taught
      // about congestion does not hold for tracks that run another way)
      style = GRID;
      stale = 0;
      history.fill(0);
      ways.clear();
    } else if (stale >= STALE_PASSES) break;
    // another pass only if one fits in the budget
    if (now() + (now() - t0) / (pass + 1) > deadline) break;
    if (afresh) continue;
    // failures first, the rest in the order they had (the history costs, not a shuffled order,
    // make the room: a new order every pass undoes what the costs taught)
    const failed = new Set(r.failed);
    early = failed;
    order = [...order.filter((c) => failed.has(c)), ...order.filter((c) => !failed.has(c))];
    order = [...order.filter((c) => !c.leaf), ...order.filter((c) => c.leaf)];
    if (input.routeFirst?.size) order = [...order.filter((c) => !first(c)), ...order.filter((c) => first(c))];
  }
  return result(best ?? routeOnce(input, pads, owner, order, deadline, planeOnly, new Set(), history, style, keptNow(), undefined, laid), ran);

  /**
   * A pass's result as the caller sees it, with the pours as they are made for its copper
   * (pours.ts). A net with a plane is joined as the polygons of its copper say: the pass only
   * estimated that on its grid. `bare`: no pours (nothing is routed yet).
   */
  function result(pass: ReturnType<typeof routeOnce>, ran: number, bare = false): RouteResult {
    const nets = new Set(conns.map((c) => c.netId));
    const pours = bare ? { zones: [], groups: [] } : (poured.get(pass) ?? fillPours(input, pass.tracks, pass.vias));
    poured.set(pass, pours);
    const roots = pass.roots.slice();
    for (const g of pours.groups) for (const p of g.pads) roots[p] = g.pads[0]!;
    const planeNets = new Set(pours.groups.map((g) => g.netId));
    const failed = input.drawn ? openBetween(roots, pass.failed) : [...pass.failed.filter((c) => !planeNets.has(c.netId)), ...openBetween(roots, pass.failed, planeNets)];
    const failedNets = new Set(failed.map((c) => c.netId));
    return {
      tracks: pass.tracks,
      vias: pass.vias,
      zones: pours.zones,
      connected: (netId, a, b) => {
        const ia = pads.indexOf(a);
        const ib = pads.indexOf(b);
        return ia >= 0 && ib >= 0 && roots[ia] === roots[ib] && pads[ia]!.netId === netId;
      },
      failed: failed.map((c) => ({ netId: c.netId, a: pads[c.a]!, b: pads[c.b]!, ...pass.blockage.get(c) })),
      netsTotal: nets.size,
      netsDone: [...nets].filter((n) => !failedNets.has(n)).length,
      timedOut: pass.timedOut,
      passes: ran,
      groups: Array.from(roots),
      ...(pass.reused ? { reused: pass.reused } : {}),
      ...(pass.laid.length ? { laid: pass.laid } : {}),
      ...(lockedIn ? { locked: lockedStatus() } : {}),
    };
  }

  /** Per net with locked copper: how much there is, and how much of it holds. */
  function lockedStatus(): LockedStatus[] {
    const all = lockedIn!;
    const nets = [...new Set([...all.tracks, ...all.vias].map((x) => x.netId))].sort();
    const pieces = locked?.pieces ?? [];
    return nets.map((netId) => ({
      netId,
      tracks: all.tracks.filter((t) => t.netId === netId).length,
      vias: all.vias.filter((v) => v.netId === netId).length,
      heldTracks: pieces.filter((pc) => pc.netId === netId).reduce((n, pc) => n + pc.tracks.length, 0),
      heldVias: pieces.filter((pc) => pc.netId === netId).reduce((n, pc) => n + pc.vias.length, 0),
    }));
  }

  /**
   * The connections still open by what the copper joins (drawn copper; a net with a plane), one per
   * pair of pieces a net's copper is in (the shortest), whatever connections the copper made; one
   * the router tried keeps its blockage. `only`: of these nets.
   */
  function openBetween(roots: Int32Array, tried: Conn[], only?: Set<string>): Conn[] {
    const key = (a: number, b: number) => (roots[a]! < roots[b]! ? `${roots[a]}:${roots[b]}` : `${roots[b]}:${roots[a]}`);
    const triedAt = new Map(tried.map((t) => [key(t.a, t.b), t]));
    const group = new Map<number, number>();
    const find = (g: number): number => {
      const p = group.get(g) ?? g;
      if (p === g) return g;
      const r = find(p);
      group.set(g, r);
      return r;
    };
    const open: Conn[] = [];
    for (const c of [...conns].sort((x, y) => x.len - y.len)) {
      if (only && !only.has(c.netId)) continue;
      const ga = find(roots[c.a]!);
      const gb = find(roots[c.b]!);
      if (ga === gb) continue;
      group.set(gb, ga);
      open.push(triedAt.get(key(c.a, c.b)) ?? c);
    }
    return open;
  }
}

/** The way a connection took: its path over the grid's states, the width class it was laid at, and the history costs along it then. */
interface Way {
  path: number[];
  k: number;
  dear: number;
}

/** Whether list a is lower than list b: the first number that differs decides. */
function lower(a: number[], b: number[]): boolean {
  const q = a.findIndex((v, i) => v !== b[i]);
  return q >= 0 && a[q]! < b[q]!;
}

/** Two sets of kept copper as one (the pad lists stay; track and via indices shift). */
function joinKept(a: KeptCopper | null, b: KeptCopper | null): KeptCopper | null {
  if (!a || !b) return a ?? b;
  const t = a.tracks.length;
  const v = a.vias.length;
  return {
    tracks: [...a.tracks, ...b.tracks],
    vias: [...a.vias, ...b.vias],
    pieces: [...a.pieces, ...b.pieces.map((pc) => ({ ...pc, tracks: pc.tracks.map((i) => i + t), vias: pc.vias.map((i) => i + v) }))],
  };
}

/** The pads (index into the flat pad list) RouteInput.branches names. */
function branchSet(input: RouteInput): Set<number> {
  const out = new Set<number>();
  if (!input.branches) return out;
  let i = 0;
  for (const part of input.parts)
    for (const pad of part.pads) {
      if (pad.netId && input.branches[pad.netId]?.includes(`${part.componentId}:${pad.number}`)) out.add(i);
      i++;
    }
  return out;
}

/**
 * Minimum spanning tree edges per net (by pad centre distance). The pads in `leaves` (that draw
 * little, RouteInput.branches) join after all the others of their net, each to the nearest pad
 * joined before it, marked leaf: no edge of the tree between the other pads runs through one.
 */
function connections(pads: BoardPad[], leaves: Set<number> = new Set()): Conn[] {
  const byNet = new Map<string, number[]>();
  pads.forEach((p, i) => p.netId && byNet.set(p.netId, [...(byNet.get(p.netId) ?? []), i]));
  const out: Conn[] = [];
  for (const [netId, all] of byNet) {
    if (all.length < 2) continue;
    // (a net of leaves alone, or of one other pad and leaves, as any other)
    const main = all.filter((i) => !leaves.has(i));
    const idx = main.length >= 2 && main.length < all.length ? [...main, ...all.filter((i) => leaves.has(i))] : all;
    const isLeaf = (i: number) => idx !== all && leaves.has(i);
    const done = new Set([idx[0]!]);
    const dist = new Map(idx.map((i) => [i, Math.hypot(pads[i]!.x - pads[idx[0]!]!.x, pads[i]!.y - pads[idx[0]!]!.y)]));
    const from = new Map(idx.map((i) => [i, idx[0]!]));
    while (done.size < idx.length) {
      let best = -1;
      const mainLeft = idx.some((i) => !done.has(i) && !isLeaf(i));
      for (const i of idx) if (!done.has(i) && (!mainLeft || !isLeaf(i)) && (best < 0 || dist.get(i)! < dist.get(best)!)) best = i;
      done.add(best);
      out.push({ netId, a: from.get(best)!, b: best, len: dist.get(best)!, ...(isLeaf(best) ? { leaf: true } : {}) });
      for (const i of idx) {
        if (done.has(i)) continue;
        const d = Math.hypot(pads[i]!.x - pads[best]!.x, pads[i]!.y - pads[best]!.y);
        if (d < dist.get(i)!) {
          dist.set(i, d);
          from.set(i, best);
        }
      }
    }
  }
  return out;
}

/**
 * The agent's connections, a point of one that (nearly) meets a point of a connection of its net
 * laid before it (within half the wider track's width) moved onto that point: the two meet at one
 * junction, and the stretch they share is laid once (layLaid ends the later one there).
 */
function snapLaid(list: NonNullable<RouteInput['laid']>, width: (t: NonNullable<RouteInput['laid']>[number]) => number): NonNullable<RouteInput['laid']> {
  const out: NonNullable<RouteInput['laid']> = [];
  for (const t of list) {
    const before = out.filter((o) => o.netId === t.netId && o.points.length);
    if (!before.length) {
      out.push(t);
      continue;
    }
    const w = width(t);
    const points = t.points.map((p) => {
      let best: { x: number; y: number } | null = null;
      let bd = Infinity;
      for (const o of before) {
        const r = Math.max(w, width(o)) / 2;
        for (const q of o.points) {
          const d = Math.hypot(q.x - p.x, q.y - p.y);
          if (d <= r + 1e-9 && d < bd) [best, bd] = [q, d];
        }
      }
      return best && bd > 0 ? { ...p, x: best.x, y: best.y } : p;
    });
    out.push({ ...t, points });
  }
  return out;
}

function routeOnce(
  input: RouteInput,
  pads: BoardPad[],
  owner: BoardPart[],
  order: Conn[],
  deadline: number,
  planeOnly: Conn[],
  early: Set<Conn>,
  /** Cost of entering each state (layer × grid point), grown where open connections wanted to go. */
  history: Float32Array,
  style: Style,
  /** Copper kept from the routing before (see RouteInput.keep), there from the start. */
  kept: KeptCopper | null,
  progress?: (tracks: Track[], vias: Via[], done: number) => void,
  /** The connections the agent laid (RouteInput.laid), laid first. */
  laidAsked: NonNullable<RouteInput['laid']> = [],
  /** The ways the connections took in the pass before, and take in this one (routeNets). */
  ways: Map<Conn, Way> = new Map(),
) {
  const grid = passGrid({ input, pads, owner, order, deadline, planeOnly, history, style, kept });
  const finder = passSearch(grid);
  const lay = passTracks(grid, finder);
  const pouring = passPours(grid);
  const dropper = passDrops(grid, finder, lay, pouring);
  const { rules, layers, layerIdx, W, H, N, L, netNum, numOf, padNet, padCells, widths, trackClass, padDist, stampSeg, copperCells, addVia, maps, viaAt, viaNear, VIA_SPACING, stampVia, fixedMap, keptTracks, keptVias, escapes, ownCopper, escapeOf, offCentre, find, groupCells, union, tracks, vias, failed } = grid;
  const { clock, cost, from, goal, seenAt, DX, DY, STEP, neck, freeNeck, classAt, viaBlocked, viaFreeFor, deepestCells, search, corridor, widen } = finder;
  const { commit, reserved, clearOf, padAt } = lay;
  const { planes, region } = pouring;
  const { reachMain, reserveDrops, dropOnto } = dropper;
  let epoch = 0;
  let timedOut = false;
  /** The probe's flood (see probe): the states it reached, per search, and its queue. */
  let probeSeen: Int32Array | undefined;
  let probeQueue: Int32Array | undefined;
  /** The history costs along a path, summed (see Way). */
  const dearAlong = (path: number[]) => path.reduce((sum, st) => sum + history[st]!, 0);
  /** The box round cells (grid points): what a search's estimate aims at (the whole goal group, not one pad of it). */
  const boxOf = (cells: number[]) => {
    const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (const st of cells) {
      const i = st % N;
      const x = i % W;
      const y = (i - x) / W;
      if (x < box.x0) box.x0 = x;
      if (x > box.x1) box.x1 = x;
      if (y < box.y0) box.y0 = y;
      if (y > box.y1) box.y1 = y;
    }
    return box;
  };
  /** An escape stub is reserved at the signal width: a wider track (class k) may run along it only where it keeps its clearance at that width. */
  const escapeClear = (net: number, k: number) => (st: number) => {
    const idx = escapeOf.get(st);
    const w = widths[classAt(net, k, st)]!;
    if (idx === undefined || w <= rules.track) return true;
    const e = escapes[idx]!;
    const p = pads[idx]!;
    return clearOf(net, e.l, w, [[p.x, p.y, e.p1.x, e.p1.y], [e.p1.x, e.p1.y, e.ex, e.ey]]);
  };
  /** Where among `cells` a way may end: where the track fits, on its pad's centre line; failing that where it fits; failing that deepest inside the pad. */
  const endsOn = (net: number, k: number, cells: number[]) => {
    const free = freeNeck(net, k);
    const fits = (st: number) => free(Math.floor(st / N), st % N);
    const centred = (st: number) => fits(st) && !offCentre(net, classAt(net, k, st), st);
    const deepest = new Set(deepestCells(cells));
    return cells.some(centred) ? centred : cells.some(fits) ? fits : (st: number) => deepest.has(st);
  };
  /**
   * A way from `starts` to the goal cells (marked in goal[] with `stamp`): within the corridor of
   * the coarse way first, then a wider one; failing that, anywhere (a connection that hard is
   * likely impossible: check that first). No coarse way: no way at all. (A search does not start
   * once the time is up.) `steady`: a connection the agent laid (see search).
   */
  const findWay = (net: number, k: number, starts: number[], goals: number[], stamp: number, accept?: (st: number) => boolean, steady?: { style: Style; oneLayer: boolean }) => {
    const way = corridor(net, k, starts, goals, stamp);
    if (!way) return null;
    const isGoal = (st: number) => goal[st] === stamp;
    const target = boxOf(goals);
    let path: number[] | null = null;
    for (const r of [CORRIDOR, 3 * CORRIDOR]) path ??= search(net, k, starts, isGoal, target, accept, widen(way, r), false, Infinity, steady);
    return path ?? search(net, k, starts, isGoal, target, accept, 0, true, Infinity, steady);
  };
  /*
   * The connections the agent laid (RouteInput.laid), before anything else, each the same way in
   * every pass (no history costs, the free style), held to its layer where one is given:
   *   - a stretch between two points on one line at 0, 45 or 90° (or straight out of a pad to a
   *     point) is that straight line where the track fits there; else a search of its own. Kept
   *     copper of other nets on that line is let go (laidWants, routeNets), not gone round;
   *   - the track keeps its width all along and narrows only into an end pad too small for it,
   *     within 1.5 times its width of the pad's edge, as wide as the pad; where it would have to narrow
   *     anywhere else it is not laid;
   *   - a point on copper laid before for its net (as wide as it) that joins one of its pads: the
   *     stretch to that pad is laid already, so it starts or ends there (a T), and its last
   *     stretch may end on such copper rather than on the pad;
   *   - exact: the polyline as given, necked into small pads the same way.
   * The whole is laid by commit turning at the points. One that finds no way is not laid, and its
   * connection is routed as any other. What is laid is there in every pass and no rip-up clears
   * it, but it is not in fixedMap (as the locked copper): the probe names its net where it is in
   * the way, not a pad or the edge. See docs/design/layout.md §5.8.
   */
  const laidStatus: LaidStatus[] = [];
  /** The nets of kept copper on a straight line between two of the agent's points (routeNets lets go of them). */
  const laidWants = new Set<string>();
  /** The copper laid for the agent's connections in this pass: state → a pad it joins (its group, by find) and its width. */
  const laidOn = new Map<number, { pad: number; w: number }>();
  /** The tracks before this pass's own (kept, drawn, drop stubs): the final pass trims only what comes after. */
  const ownFrom = tracks.length;
  /*
   * The pin rows: per pad, the long side of the box round the run of its part's pads of its net
   * next to it (each at most its short side from the next; 0 for a pad on its own). A track that
   * lands on such a row is as wide as the row takes, not only the pad (docs/design/layout.md §5.7).
   */
  let rows: Float64Array | null = null;
  const rowOf = (idx: number) => {
    if (!rows) {
      rows = new Float64Array(pads.length);
      const gap = (p: (typeof pads)[number], q: (typeof pads)[number]) => Math.hypot(Math.max(Math.abs(p.x - q.x) - (p.w + q.w) / 2, 0), Math.max(Math.abs(p.y - q.y) - (p.h + q.h) / 2, 0));
      const seen = new Uint8Array(pads.length);
      const ofPart = new Map<unknown, number[]>();
      owner.forEach((o, i) => ofPart.set(o, [...(ofPart.get(o) ?? []), i]));
      pads.forEach((p, i) => {
        if (seen[i] || !p.netId || p.drill) return;
        const run = [i];
        seen[i] = 1;
        for (let n = 0; n < run.length; n++) {
          const a = pads[run[n]!]!;
          for (const j of ofPart.get(owner[i])!) {
            const q = pads[j]!;
            if (seen[j] || q.netId !== p.netId || q.drill || q.layers.join() !== p.layers.join()) continue;
            if (gap(a, q) <= Math.min(a.w, a.h, q.w, q.h) + 1e-6) (seen[j] = 1), run.push(j);
          }
        }
        if (run.length < 2) return;
        const xs = run.flatMap((j) => [pads[j]!.x - pads[j]!.w / 2, pads[j]!.x + pads[j]!.w / 2]);
        const ys = run.flatMap((j) => [pads[j]!.y - pads[j]!.h / 2, pads[j]!.y + pads[j]!.h / 2]);
        const long = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
        for (const j of run) rows![j] = long;
      });
    }
    return rows[idx]!;
  };
  /** A track of class k fits at pad p's centre on each of its layers (the grid points round it too). */
  const wideAt = (k: number, p: (typeof pads)[number]) => {
    const net = p.netId ? netNum.get(p.netId) : undefined;
    const ci = Math.round(p.x / G);
    const cj = Math.round(p.y / G);
    return (
      net !== undefined &&
      !!maps[k]!.length &&
      p.layers.every((lay) => {
        const l = layerIdx.get(lay);
        if (l === undefined) return true;
        for (let j = cj - 1; j <= cj + 1; j++) {
          for (let i = ci - 1; i <= ci + 1; i++) {
            const v = i >= 0 && i < W && j >= 0 && j < H ? maps[k]![l]![j * W + i]! : -1;
            if (v !== 0 && v !== net) return false;
          }
        }
        return true;
      })
    );
  };
  if (laidAsked.length && fixedMap.length) for (const t of laidAsked) laidStatus.push(layLaid(t));
  /**
   * The neck zone for width class k: round the pads of both ends' copper (of pads ea and eb) that
   * cannot take it, neckReach from their edge. `laid` (a connection the agent laid): round the
   * `pads` given only, `reach` from their edge, and the neck as wide as the pad, not wider.
   */
  function necksFor(k: number, ea: number, eb: number, laid?: { reach: number; pads: number[] }) {
    neck.run = 0;
    const w = widths[k]!;
    if (w <= rules.track) return;
    const reach = laid ? laid.reach : neckReach(w);
    const r = ++neck.no;
    const ra = find(ea);
    const rb = find(eb);
    pads.forEach((p, idx) => {
      const root = find(idx);
      if (laid ? !laid.pads.includes(idx) : root !== ra && root !== rb) return;
      const size = Math.min(p.w, p.h);
      if (size >= w * 0.9) return;
      // the widest width below this one that the pad takes (never below the signal width)
      const takes = (x: number) => (laid ? size >= x - 1e-6 : size >= x * 0.9);
      const nk = widths.reduce((best, x, i) => (i !== 2 && x < w && x > widths[best]! && takes(x) ? i : best), 0);
      const d = padDist(p);
      // a pad in a row of its net that takes the width: the track lands on the row at its width
      // (over the other pads of the row too), narrow only where that does not fit; and on the pad
      // itself where the wide track ending on its centre would not keep clear of other nets
      const row = rowOf(idx) >= (laid ? w - 1e-6 : w * 0.9);
      const onPad = row && !wideAt(k, p);
      for (let j = Math.max(0, Math.floor((p.y - p.h / 2 - reach) / G)); j <= Math.min(H - 1, Math.ceil((p.y + p.h / 2 + reach) / G)); j++) {
        for (let i = Math.max(0, Math.floor((p.x - p.w / 2 - reach) / G)); i <= Math.min(W - 1, Math.ceil((p.x + p.w / 2 + reach) / G)); i++) {
          const dist = d(i * G, j * G);
          if (dist > reach) continue;
          const at = j * W + i;
          const on = (row ? onPad && dist <= 0 : dist < w / 2) ? 1 : 0;
          if (neck.at[at] !== r) {
            neck.at[at] = r;
            neck.k[at] = nk;
            neck.on[at] = on;
          } else {
            if (widths[nk]! < widths[neck.k[at]!]!) neck.k[at] = nk;
            if (on) neck.on[at] = 1;
          }
        }
      }
      neck.run = r;
    });
  }
  function layLaid(t: NonNullable<RouteInput['laid']>[number]): LaidStatus {
    const r2 = (v: number) => Math.round(v * 100) / 100;
    const fail = (why: string, x: number, y: number, blockedBy?: number): LaidStatus => {
      const id = blockedBy !== undefined ? [...netNum].find(([, n]) => n === blockedBy)?.[0] : undefined;
      return { id: t.id, laid: false, why, at: { x: r2(x), y: r2(y) }, ...(id ? { blockedBy: id } : {}) };
    };
    const [a, b] = [t.from, t.to];
    const [pa, pb] = [pads[a], pads[b]];
    const name = (id: string) => input.netNames?.[id] ?? id;
    const label = (idx: number) => `${owner[idx]!.refdes}.${pads[idx]!.number}`;
    if (!pa || !pb) return { id: t.id, laid: false, why: 'its pads are not on the board' };
    const off = [a, b].filter((idx) => pads[idx]!.netId !== t.netId);
    if (off.length) return { id: t.id, laid: false, why: `${off.map((idx) => `${label(idx)} is on ${pads[idx]!.netId ? name(pads[idx]!.netId!) : 'no net'}`).join(' and ')}, not on ${name(t.netId)}`, at: { x: r2(pads[off[0]!]!.x), y: r2(pads[off[0]!]!.y) } };
    if (find(a) === find(b)) return { id: t.id, laid: false, why: 'its pads are joined already (by copper laid before it)', at: { x: r2(pa.x), y: r2(pa.y) } };
    const net = numOf(t.netId);
    /*
     * What keeps copper of this net w wide (a track, or a via with `via`) off the point (x, y) on
     * the layers ls: the pads, copper, edge, cutouts and keep-outs within clearance, nearest first
     * (at most three), each with how far it is and how far it must be. Only copper with
     * `copperOnly`. It only says why: the routing does not read it.
     */
    const inWayAt = (x: number, y: number, w: number, ls: number[], via = false, copperOnly = false): string => {
      const tol = G * 0.1;
      const found: { gap: number; text: string }[] = [];
      const add = (gap: number, need: number, what: string) => {
        // (the grid keeps a little more than the clearance: at the clearance, said so)
        if (gap < need + tol) found.push({ gap, text: `${what} ${gap <= 0 ? 'overlaps it' : `is ${gap < need ? Math.floor(gap * 100) / 100 : r2(gap)} mm from it`}${need > 0 ? ` (${need} mm needed${gap >= need ? `, ${r2(need + tol)} mm on the router's grid` : ''})` : ''}` });
      };
      const on = (layer: CopperLayer) => ls.some((l) => layers[l] === layer);
      if (!copperOnly) {
        pads.forEach((p, idx) => {
          if (!p.drill && !p.layers.some(on)) return;
          const gap = padDist(p)(x, y) - w / 2;
          // (a via keeps off every pad, its own net's too, unless the board allows vias in pads)
          if (p.netId === t.netId) {
            if (via && !rules.viaInPad) add(gap, rules.clearance, `pad ${label(idx)} (its own net)`);
            return;
          }
          // or its escape, the stub kept for its way out (see escapes in routegrid.ts), where that is nearer
          const e = escapes[idx];
          const out = e && ls.includes(e.l) ? Math.min(segDist(p.x, p.y, e.p1.x, e.p1.y)(x, y), segDist(e.p1.x, e.p1.y, e.ex, e.ey)(x, y)) - (rules.track + w) / 2 : Infinity;
          if (out < gap && gap > 0) add(out, rules.clearance, `the way out of pad ${label(idx)} (${name(p.netId!)})`);
          else add(gap, rules.clearance, p.netId ? `pad ${label(idx)} (${name(p.netId)})` : `${p.drill ? 'hole' : 'pad'} ${label(idx)} (no net)`);
        });
        // (nor in a small part's land pattern, see viaBlocked)
        if (via && !rules.viaInPad) {
          for (const part of input.parts) {
            const c = part.courtyard;
            if (part.pads.length <= 3) add(Math.hypot(Math.max(c.x - x, 0, x - c.x - c.w), Math.max(c.y - y, 0, y - c.y - c.h)) - w / 2, 0, `${part.refdes}'s land pattern (no vias between a small part's pads)`);
          }
        }
      }
      for (const tr of [...tracks, ...keptTracks]) {
        if (tr.netId === t.netId || !on(tr.layer)) continue;
        const gap = Math.min(...segmentsOf(tr.pts).map(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(x, y))) - (tr.width + w) / 2;
        add(gap, rules.clearance, `a ${name(tr.netId)} track${tr.laid ? ` (${tr.laid}, laid before this one)` : tr.locked ? ' (locked)' : ''}`);
      }
      for (const v of [...vias, ...keptVias, ...(input.vias?.fixed ?? [])]) {
        // (vias keep apart, of the same net too, unless one is reused as it is)
        if (v.netId === t.netId && (!via || Math.hypot(v.x - x, v.y - y) < G / 2)) continue;
        const gap = Math.hypot(v.x - x, v.y - y) - ((v.pad ?? rules.viaPad) + w) / 2;
        add(gap, rules.clearance, `a ${name(v.netId)} via${'laid' in v && v.laid ? ` (${v.laid}, laid before this one)` : 'locked' in v && v.locked ? ' (locked)' : ''}`);
      }
      if (!copperOnly) {
        const edge = grid.shaped ? grid.inside(x, y) : Math.min(x, y, input.outline.w - x, input.outline.h - y);
        add(edge - w / 2, rules.edgeClearance, 'the board edge');
        for (const c of input.cutouts ?? []) add(cutoutDistance(c, x, y) - w / 2, rules.edgeClearance, `cutout ${c.id}`);
        for (const ko of input.keepouts ?? []) {
          if (ko.forbid.includes(via ? 'vias' : 'tracks') && ko.layers.some(on)) add(keepoutDistance(ko, x, y) - w / 2, 0, `keep-out ${ko.name ?? ko.id}${ko.part ? ` (of ${ko.part})` : ''}`);
        }
        if (!via) for (const pl of input.planes ?? []) if (!OUTER.has(pl.layer) && on(pl.layer)) found.push({ gap: -1, text: `${pl.layer} is the ${name(pl.netId)} plane (no tracks there)` });
      }
      return found
        .sort((p, q) => p.gap - q.gap)
        .slice(0, 3)
        .map((f) => f.text)
        .join('; ');
    };
    const atCell = (st: number) => ({ x: ((st % N) % W) * G, y: Math.floor((st % N) / W) * G, l: Math.floor(st / N) });
    /*
     * Where a stretch that found no way is blocked, and by what: along the probe's way (the other
     * nets' tracks and vias passable at a price, see probeFailed), the first point the track
     * (class k) does not fit; failing that, along the straight line from (x0, y0) on layer l0.
     */
    const wayBlocked = (k: number, starts: number[], goals: number[], oneLayer: boolean, x0: number, y0: number, x1: number, y1: number, l0: number) => {
      const free = freeNeck(net, k);
      const ends = new Set([...starts, ...goals]);
      const path = probe(net, starts, goals, now() + LAID_PROBE_MS, oneLayer);
      for (const st of path ?? []) {
        if (ends.has(st) || free(Math.floor(st / N), st % N)) continue;
        const c = atCell(st);
        const why = inWayAt(c.x, c.y, widths[classAt(net, k, st)]!, [c.l]);
        if (why) return { ...c, why };
      }
      const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (G / 2));
      for (let q = 1; q < n; q++) {
        const [x, y] = [x0 + ((x1 - x0) * q) / n, y0 + ((y1 - y0) * q) / n];
        const c = Math.round(y / G) * W + Math.round(x / G);
        if (free(l0, c) || ends.has(l0 * N + c)) continue;
        const why = inWayAt(x, y, widths[k]!, [l0]);
        if (why) return { x, y, l: l0, why };
      }
      return null;
    };
    // the width: the one asked for, else the net's, else the power or signal width, all along but
    // for a neck into an end pad too small for it (within 1.5 times the width of that pad's edge,
    // as wide as the pad: routegrid.ts adds that width class). Where the track would have to narrow
    // anywhere else it is not laid: it never goes narrower silently.
    const own = t.width ?? input.netWidths?.[t.netId];
    const k = own ? trackClass(own) : input.powerNets.has(t.netId) ? 1 : 0;
    const w = widths[k]!;
    const on = (l: number | null) => (l === null ? '' : ` on ${layers[l]}`);
    const allLayers = layers.map((_, l) => l);
    /** The neck class into pad p for this width: the widest the pad takes (never below the signal width), with what fits narrower after it. */
    const neckClasses = (p: BoardPad) => {
      const size = Math.min(p.w, p.h);
      return widths
        .map((x, i) => [x, i] as const)
        .filter(([x, i]) => i !== 2 && x < w && (size >= x - 1e-6 || i === 0))
        .sort((p1, p2) => p2[0] - p1[0])
        .map(([, i]) => i);
    };
    const small = (p: BoardPad) => w > rules.track && Math.min(p.w, p.h) < w * 0.9;
    /** Copper laid before for this net, at least this wide, joining pad `idx`'s group: its state at (x, y) on one of the layers ls, or -1. */
    const laidAt = (idx: number, x: number, y: number, ls: number[]) => {
      const c = Math.round(y / G) * W + Math.round(x / G);
      const root = find(idx);
      for (const l of ls) {
        const there = laidOn.get(l * N + c);
        if (there && find(there.pad) === root && there.w >= w - 1e-6) return l * N + c;
      }
      return -1;
    };
    /** Lay the copper of tracks t0… and vias v0… as this connection's, joining its pads. */
    const done = (t0: number, v0: number, copper: number[]): LaidStatus => {
      for (let q = t0; q < tracks.length; q++) {
        const tr = tracks[q]!;
        tr.laid = t.id;
        for (const st of copperCells(layerIdx.get(tr.layer)!, tr.pts, tr.width)) {
          const had = laidOn.get(st);
          if (!had || had.w < tr.width) laidOn.set(st, { pad: a, w: tr.width });
        }
      }
      for (let q = v0; q < vias.length; q++) vias[q]!.laid = t.id;
      union(a, b);
      groupCells.get(find(a))!.push(...copper);
      return { id: t.id, laid: true };
    };
    /*
     * Exact: the polyline from pad a's centre through the points to pad b's centre, as given, on
     * the layer asked for (else the SMD pad's, else F.Cu), a point's layer from that point on (a
     * via there). Only a neck into an end pad too small for the width: from the pad on to where
     * the full width keeps its clearance and stays off the pad, within the width of its edge, as
     * wide as clearance lets it. It keeps the clearances from everything laid before (but for the
     * ways out kept for other pads: what it walls off stays open and says so).
     */
    const layExact = (): LaidStatus => {
      const padLayer = (p: BoardPad) => (p.drill ? undefined : layerIdx.get(p.layers[0]!));
      const first = t.layer ? layerIdx.get(t.layer) : (padLayer(pa) ?? layerIdx.get('F.Cu') ?? 0);
      if (first === undefined) return fail(`the board has no ${t.layer}`, pa.x, pa.y);
      let l: number = first;
      if (!pa.drill && !pa.layers.includes(layers[l]!)) return fail(`${label(a)} is not on ${layers[l]}`, pa.x, pa.y);
      const runs: { l: number; pts: number[] }[] = [{ l, pts: [pa.x, pa.y] }];
      const turns: [number, number][] = [];
      for (const p of t.points) {
        runs.at(-1)!.pts.push(p.x, p.y);
        const next: number | undefined = p.layer ? layerIdx.get(p.layer) : l;
        if (next === undefined) return fail(`the board has no ${p.layer}`, p.x, p.y);
        if (next !== l) {
          turns.push([p.x, p.y]);
          runs.push({ l: next, pts: [p.x, p.y] });
          l = next;
        }
      }
      runs.at(-1)!.pts.push(pb.x, pb.y);
      if (!pb.drill && !pb.layers.includes(layers[l]!)) return fail(`${label(b)} is not on ${layers[l]}`, pb.x, pb.y);
      /** The first point along a piece where it does not keep its clearance, and why. */
      const blockedOn = (ll: number, pts: number[], width: number) => {
        for (const [ax, ay, bx, by] of segmentsOf(pts)) {
          const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.05));
          for (let q = 0; q <= n; q++) {
            const [x, y] = [ax + ((bx - ax) * q) / n, ay + ((by - ay) * q) / n];
            const why = inWayAt(x, y, width, [ll]);
            if (why) return { x, y, why };
          }
        }
        return null;
      };
      /**
       * Whether a piece keeps its clearance: exactly from copper, pads and holes (but where it lies
       * wholly on an end pad: that is the pad's copper, as the DRC sees it), and off the edge,
       * cut-outs, keep-outs and plane layers (the grid).
       */
      const ends = [pa, pb].filter((p) => p.shape !== 'round' && (p.drill || p.layers.includes(layers[l]!) || p.layers.includes(layers[first]!)));
      const clear = (ll: number, pts: number[], width: number) => {
        const off = segmentsOf(pts).flatMap(([ax, ay, bx, by]) => offPads(ax, ay, bx, by, width / 2, ends));
        if (off.length && !clearOf(net, ll, width, off, false)) return false;
        const kk = trackClass(width);
        const m = maps[kk < 0 ? 0 : kk]![ll]!;
        for (const [ax, ay, bx, by] of segmentsOf(pts)) {
          const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (G / 2)));
          for (let q = 0; q <= n; q++) {
            const c = Math.round((ay + ((by - ay) * q) / n) / G) * W + Math.round((ax + ((bx - ax) * q) / n) / G);
            if (m[c] === EDGE) return false;
          }
        }
        return true;
      };
      // a neck into a small end pad: the length along the run from the pad, and its width
      const neckInto = (p: BoardPad, ll: number, pts: number[]): { len: number; width: number } | LaidStatus => {
        if (!small(p)) return { len: 0, width: w };
        const total = polyLength(pts);
        const d = padDist(p);
        for (let s = 0; s <= total; s += 0.05) {
          const [x, y] = cutPts(pts, s, s).slice(0, 2) as [number, number];
          if (d(x, y) > 1.5 * w + 1e-6) break;
          if (d(x, y) < w / 2 - 1e-6 || !clear(ll, cutPts(pts, s, Math.min(total, s + w)), w)) continue;
          for (const nk of neckClasses(p)) if (clear(ll, cutPts(pts, 0, s), widths[nk]!)) return { len: s, width: widths[nk]! };
          break;
        }
        const at = blockedOn(ll, cutPts(pts, 0, Math.min(total, w + Math.max(p.w, p.h))), w);
        return fail(`no room for a ${w} mm track out of ${label(pads.indexOf(p))} within ${r2(1.5 * w)} mm of its edge, nor for a neck${at ? `: at (${r2(at.x)}, ${r2(at.y)}) on ${layers[ll]}, ${at.why}` : ''}`, at?.x ?? p.x, at?.y ?? p.y);
      };
      const pieces: { l: number; pts: number[]; width: number; caps?: [TrackCap, TrackCap] }[] = [];
      for (const [ri, run] of runs.entries()) {
        const total = polyLength(run.pts);
        const na = ri === 0 ? neckInto(pa, run.l, run.pts) : { len: 0, width: w };
        if ('id' in na) return na;
        const nb = ri === runs.length - 1 ? neckInto(pb, run.l, reversePts(run.pts)) : { len: 0, width: w };
        if ('id' in nb) return nb;
        if (na.len + nb.len >= total - 1e-6) {
          // necks meet: all of it narrow, the narrower of the two
          pieces.push({ l: run.l, pts: run.pts, width: Math.min(na.width, nb.width) });
          continue;
        }
        if (na.len > 0) pieces.push({ l: run.l, pts: cutPts(run.pts, 0, na.len), width: na.width });
        pieces.push({ l: run.l, pts: cutPts(run.pts, na.len, total - nb.len), width: w });
        if (nb.len > 0) pieces.push({ l: run.l, pts: cutPts(run.pts, total - nb.len, total), width: nb.width });
      }
      // and no wider than an end pad where it goes in: on from its edge at the pad's width (issues #497, #498)
      const necked = neckEnds(pieces, pa, pb, pads, (pc) => layers[pc.l]!);
      pieces.splice(0, pieces.length, ...necked);
      for (const pc of pieces) {
        if (clear(pc.l, pc.pts, pc.width)) continue;
        const at = blockedOn(pc.l, pc.pts, pc.width);
        return fail(`not laid as given: ${at ? `at (${r2(at.x)}, ${r2(at.y)}) on ${layers[pc.l]}, ${at.why}` : `a ${pc.width} mm track${on(pc.l)} does not keep its clearance there`}`, at?.x ?? pa.x, at?.y ?? pa.y);
      }
      for (const [x, y] of turns) {
        const why = inWayAt(x, y, rules.viaPad, allLayers, true);
        if (why) return fail(`no room for a via at (${r2(x)}, ${r2(y)}): ${why}`, x, y);
      }
      const [t0, v0] = [tracks.length, vias.length];
      const copper: number[] = [];
      for (const [i, pc] of pieces.entries()) {
        const pts = pc.pts.map(r3);
        // where it narrows into a neck, the wide piece's end is cut square (no round bubble round the neck)
        const caps = (['round', 'round'] as const).map((c, end) => {
          const next = pieces[i + (end ? 1 : -1)];
          return (next && next.l === pc.l && next.width < pc.width - 1e-9) || pc.caps?.[end] === 'square' ? 'square' : c;
        }) as [TrackCap, TrackCap];
        tracks.push({ netId: t.netId, layer: layers[pc.l]!, width: pc.width, pts, ...(caps.includes('square') ? { caps } : {}) });
        for (const [ax, ay, bx, by] of segmentsOf(pts)) stampSeg(pc.l, net, ax, ay, bx, by, pc.width);
        copper.push(...copperCells(pc.l, pts, pc.width));
      }
      for (const [x, y] of turns) {
        addVia(t.netId, net, x, y);
        const c = Math.round(y / G) * W + Math.round(x / G);
        for (const ll of allLayers) copper.push(ll * N + c);
      }
      return done(t0, v0, copper);
    };
    const layWay = (): LaidStatus => {
      // the neck zone, round the end pads the stretch at hand starts or ends on (none between two
      // points: there it never narrows)
      let free = freeNeck(net, k);
      const zone = (ends: number[]) => {
        necksFor(k, a, b, { reach: 1.5 * w, pads: ends });
        free = freeNeck(net, k);
      };
      zone([a]);
      const escapeOk = escapeClear(net, k);
      let cur: number | null = null;
      if (t.layer) {
        const l = layerIdx.get(t.layer);
        if (l === undefined) return fail(`the board has no ${t.layer}`, pa.x, pa.y);
        cur = l;
      }
      const onCur = (st: number) => cur === null || Math.floor(st / N) === cur;
      /** A pad with no start (or goal) on the layer: not on it, or its way out (escape) blocked. */
      const noWayOut = (idx: number, p: BoardPad) => {
        if (!padCells[idx]!.some(onCur)) return fail(`${label(idx)} is not${on(cur)}`, p.x, p.y);
        const e = escapes[escapeOf.get(padCells[idx]!.find(onCur)!) ?? -1];
        const why = e ? [[p.x, p.y, e.p1.x, e.p1.y], [e.p1.x, e.p1.y, e.ex, e.ey]].map(([ax, ay, bx, by]) => inWayAt((ax! + bx!) / 2, (ay! + by!) / 2, w, [e.l], false, true) || inWayAt(bx!, by!, w, [e.l], false, true)).find((x) => x) : '';
        return fail(`${label(idx)} has no way out${on(cur)} for a ${w} mm track${why ? `: ${why}` : ''}`, p.x, p.y);
      };
      // the layer in effect arriving at each point and leaving it
      const arrive: (number | null)[] = [];
      const leave: (number | null)[] = [];
      {
        let l = cur;
        for (const p of t.points) {
          arrive.push(l);
          if (p.layer) {
            const n = layerIdx.get(p.layer);
            if (n === undefined) return fail(`the board has no ${p.layer}`, p.x, p.y);
            l = n;
          }
          leave.push(l);
        }
      }
      const lsOf = (l: number | null) => (l === null ? allLayers : [l]);
      // the last point on copper laid before that joins pad a: it starts there (the way to it is
      // laid already); the first after it on such copper joining pad b: it ends there (a T)
      let i0 = -1;
      let startAt = -1;
      t.points.forEach((p, i) => {
        const st = laidAt(a, p.x, p.y, lsOf(leave[i]!));
        if (st >= 0) [i0, startAt] = [i, st];
      });
      let j1 = -1;
      for (let j = i0 + 1; j < t.points.length && j1 < 0; j++) if (laidAt(b, t.points[j]!.x, t.points[j]!.y, lsOf(arrive[j]!)) >= 0) j1 = j;
      if (i0 >= 0) cur = leave[i0]!;
      let starts = i0 >= 0 ? [startAt] : padCells[a]!.filter((st) => onCur(st) && escapeOk(st));
      if (!starts.length) return noWayOut(a, pa);
      const full: number[] = [];
      const pins = new Set<number>();
      let from = i0 >= 0 ? `(${r2(t.points[i0]!.x)}, ${r2(t.points[i0]!.y)})` : label(a);
      let fromAt = (i0 >= 0 ? [t.points[i0]!.x, t.points[i0]!.y] : [pa.x, pa.y]) as [number, number];
      /** A pad's centre grid point on the layer the stretch is on (known), if it is one of the pad's own. */
      const centreOf = (idx: number, l: number | null) => {
        const p = pads[idx]!;
        const ll = l ?? (p.drill ? null : (layerIdx.get(p.layers[0]!) ?? null));
        if (ll === null) return -1;
        const st = ll * N + Math.round(p.y / G) * W + Math.round(p.x / G);
        return padCells[idx]!.includes(st) ? st : -1;
      };
      /** The states of the straight line from state s0 to grid point c1 on its layer: null if not at 0, 45 or 90°; blocked if the track does not fit along it. */
      const straight = (s0: number, c1: number) => {
        const l = Math.floor(s0 / N);
        const c0 = s0 % N;
        const [x0, y0, x1, y1] = [c0 % W, Math.floor(c0 / W), c1 % W, Math.floor(c1 / W)];
        const [dx, dy] = [x1 - x0, y1 - y0];
        if (dx !== 0 && dy !== 0 && Math.abs(dx) !== Math.abs(dy)) return null;
        const n = Math.max(Math.abs(dx), Math.abs(dy));
        const cells: number[] = [s0];
        let blocked = false;
        for (let q = 1; q <= n; q++) {
          const c = (y0 + Math.sign(dy) * q) * W + x0 + Math.sign(dx) * q;
          if (!free(l, c)) blocked = true;
          cells.push(l * N + c);
        }
        return { cells, blocked, l, from: [x0 * G, y0 * G] as const, to: [x1 * G, y1 * G] as const };
      };
      /** The nets of kept copper (not locked) on the straight line, within the clearance of a track this wide. */
      const keptOn = (l: number, [ax, ay]: readonly [number, number], [bx, by]: readonly [number, number]) => {
        const out = new Set<string>();
        for (const tr of keptTracks) {
          if (tr.locked || tr.netId === t.netId || tr.layer !== layers[l]) continue;
          for (const [cx, cy, dx, dy] of segmentsOf(tr.pts)) if (segSegDist(ax, ay, bx, by, cx, cy, dx, dy) < rules.clearance + (w + tr.width) / 2 - 1e-3) out.add(tr.netId);
        }
        for (const v of keptVias) if (!v.locked && v.netId !== t.netId && segDist(ax, ay, bx, by)(v.x, v.y) < rules.clearance + (w + v.pad) / 2 - 1e-3) out.add(v.netId);
        return out;
      };
      const stops = [
        ...t.points.slice(i0 + 1, j1 >= 0 ? j1 + 1 : undefined).map((p, q) => ({ ...p, pad: false, join: j1 >= 0 && q === j1 - i0 - 1 })),
        ...(j1 >= 0 ? [] : [{ x: pb.x, y: pb.y, layer: undefined, pad: true, join: false }]),
      ];
      let fromPad = i0 < 0;
      for (const stop of stops) {
        const here = stop.pad ? label(b) : `(${r2(stop.x)}, ${r2(stop.y)})`;
        zone([...(fromPad ? [a] : []), ...(stop.pad ? [b] : [])]);
        epoch++;
        const stamp = epoch;
        let goals: number[];
        let accept: ((st: number) => boolean) | undefined;
        if (stop.pad) {
          const onPad = padCells[b]!.filter((st) => onCur(st) && escapeOk(st));
          // (or copper laid before that joins pad b, as wide as this track: it ends where it meets it)
          const root = find(b);
          const joins = [...laidOn].filter(([st, x]) => x.w >= w - 1e-6 && find(x.pad) === root && onCur(st) && free(Math.floor(st / N), st % N)).map(([st]) => st);
          if (!onPad.length && !joins.length) return noWayOut(b, pb);
          // (as for a routed connection: on the pad's centre line where the track fits there)
          const padOk = endsOn(net, k, onPad);
          const joined = new Set(joins);
          accept = (st: number) => joined.has(st) || padOk(st);
          goals = [...onPad, ...joins];
        } else {
          const i = Math.round(stop.x / G);
          const j = Math.round(stop.y / G);
          if (i < 0 || j < 0 || i >= W || j >= H) return fail(`${here} is off the board`, stop.x, stop.y);
          const c = j * W + i;
          const ls = cur === null ? allLayers : [cur];
          goals = ls.filter((l) => free(l, c)).map((l) => l * N + c);
          if (!goals.length) {
            const v = maps[k]![ls[0]!]![c]!;
            const what = v === EDGE ? 'the board edge (or a plane layer) is' : v === MULTI ? 'copper of other nets is' : 'other copper is';
            const id = v > 0 ? [...netNum].find(([, n]) => n === v)?.[0] : undefined;
            const why = inWayAt(i * G, j * G, w, ls) || `${what} too close${id ? ` (${name(id)} is in the way)` : ''}`;
            return fail(`${here} has no room for a ${w} mm track${on(cur)}: ${why}`, stop.x, stop.y, v > 0 ? v : undefined);
          }
        }
        for (const st of goals) goal[st] = stamp;
        const isGoal = (st: number) => goal[st] === stamp;
        let path: number[] | null = null;
        // the straight line where the stretch lies on one and the track fits all along it
        const s0 = fromPad ? centreOf(a, cur) : starts.length === 1 ? starts[0]! : -1;
        const c1 = stop.pad ? Math.round(pb.y / G) * W + Math.round(pb.x / G) : Math.round(stop.y / G) * W + Math.round(stop.x / G);
        const line = s0 >= 0 ? straight(s0, c1) : null;
        if (line && !line.blocked && isGoal(line.cells.at(-1)!) && (!accept || accept(line.cells.at(-1)!))) path = line.cells;
        else if (line?.blocked) for (const n of keptOn(line.l, line.from, line.to)) laidWants.add(n);
        path ??= findWay(net, k, starts, goals, stamp, accept, { style: FREE, oneLayer: cur !== null });
        if (!path) {
          const [fx, fy] = fromAt;
          const block = wayBlocked(k, starts, goals, cur !== null, fx, fy, stop.x, stop.y, cur ?? Math.floor(starts[0]! / N));
          if (!block) return fail(`no way for a ${w} mm track from ${from} to ${here}${on(cur)}`, stop.x, stop.y);
          return fail(`no way for a ${w} mm track from ${from} to ${here}${on(cur)}: at (${r2(block.x)}, ${r2(block.y)}) on ${layers[block.l]}, ${block.why}`, block.x, block.y);
        }
        full.push(...(full.length && full.at(-1) === path[0] ? path.slice(1) : path));
        if (stop.pad || stop.join) break;
        // a point: the track turns there as it is; a layer given goes on from there (a via)
        const end = path.at(-1)!;
        const c = end % N;
        pins.add(c);
        starts = [end];
        fromPad = false;
        if (stop.layer) {
          const next = layerIdx.get(stop.layer)!;
          if (next !== Math.floor(end / N)) {
            if (!viaFreeFor(net)(c) || !free(next, c)) {
              const [cx, cy] = [(c % W) * G, Math.floor(c / W) * G];
              const why = viaFreeFor(net)(c) ? inWayAt(cx, cy, w, [next]) : inWayAt(cx, cy, rules.viaPad, allLayers, true);
              return fail(`no room for a via at ${here}${why ? `: ${why}` : ''}`, stop.x, stop.y);
            }
            starts = [next * N + c];
            full.push(starts[0]!);
          }
          cur = next;
        }
        from = here;
        fromAt = [stop.x, stop.y];
      }
      // (commit narrows where the stretches did: round the end pads it starts or ends on)
      const [sa, sb] = [padCells[a]!.includes(full[0]!) ? a : -1, padCells[b]!.includes(full.at(-1)!) ? b : -1];
      zone([sa, sb].filter((x) => x >= 0));
      const [t0, v0] = [tracks.length, vias.length];
      const copper = commit(t.netId, net, k, full, sa, sb, false, pins, own);
      return done(t0, v0, copper);
    };
    if (t.exact) return layExact();
    // the neck zone (zone): round the end pads too small for the width, within one and a half times
    // the width of their edge (a fine-pitch connector's neighbours keep their ways out)
    try {
      return layWay();
    } finally {
      neck.run = 0;
    }
  }
  /*
   * Fan-out first: pads on a net with a dedicated inner plane drop onto it before the signals are
   * routed (the signals then go round the drop vias; routed first, a signal can shut a pad off
   * from every via site). Outer pours come last: they fill what the tracks leave; their drop
   * sites are reserved now (see reserveDrops).
   */
  // (drawn copper: only the nets asked for drop onto their planes; the others' drops are drawn)
  const mayDrop = (pl: Plane) => !input.drawn || !!input.drawn.only?.nets?.includes(pl.netId) || !!input.drawn.only?.drops?.some((p) => p.netId === pl.netId);
  dropOnto(planes.filter((pl) => !OUTER.has(pl.layer) && mayDrop(pl)));
  // pours of nets without an inner plane (GND on B.Cu of a 2-layer board); a local pour (an area
  // on an outer layer) only joins what reaches it, as an area plane does
  const pours = planes.filter((pl) => OUTER.has(pl.layer) && !pl.area && !planes.some((q) => q.netId === pl.netId && !OUTER.has(q.layer)));
  reserveDrops(pours.filter(mayDrop));
  /*
   * A pour's net is joined through its pour, so a connection between two pads that can each
   * reach the pour without a track (a reserved drop site, or a through-hole pad) waits until
   * the signals are routed and the drops laid; then it is routed only if the pour will not join
   * it. Except: pads closer than two via spacings (neighbouring pins) are simply joined first
   * (two drops would crowd each other), and so are connections that failed in the pass before.
   */
  const poured = new Set(pours.map((pl) => pl.netId));
  // drawn copper: a pad whose copper lies on its pour's layer already (a drop drawn or laid before,
  // a pad on that layer) reaches the pour as it is. Two such pads wait for the pour however close
  // they are: joined first, a helper asked for the net again would lay a track beside every drop
  const onPour = (idx: number) => !!input.drawn && pours.some((pl) => pl.netId === pads[idx]!.netId && (pads[idx]!.layers.includes(pl.layer) || groupCells.get(find(idx))!.some((st) => Math.floor(st / N) === layerIdx.get(pl.layer))));
  const reachesPour = (idx: number) => reserved.has(idx) || !!pads[idx]!.drill || onPour(idx);
  const later = (c: Conn) => poured.has(c.netId) && !early.has(c) && reachesPour(c.a) && reachesPour(c.b) && (c.len >= 2 * VIA_SPACING || (onPour(c.a) && onPour(c.b)));
  // connections left to the pour: open unless the final areas join them
  const leftToPour: Conn[] = [];
  const routeConn = (c: Conn) => {
    const net = numOf(c.netId);
    if (find(c.a) === find(c.b)) return;
    if (now() > clock.until) {
      timedOut = true;
      failed.push(c);
      return;
    }
    const pa = pads[c.a]!;
    const pb = pads[c.b]!;
    // the net's own width, else on a power net the power width; near a pad too small for it the
    // track narrows to the widest width that pad takes (a neck, see necks), and runs at its width
    // again clear of it
    // (a connection off its net's trunk: the class width, as if the net had none of its own)
    const own = c.thin ? undefined : input.netWidths?.[c.netId];
    const chosen = own ? trackClass(own) : input.powerNets.has(c.netId) ? 1 : 0;
    // a power track that finds no way is necked down to the signal width all along. A width the
    // user set for the net is a requirement: failing that, the widest both end pads take, widened
    // again where it fits once laid (commit), the necks no longer than they must be
    const takes = (w: number) => Math.min(pa.w, pa.h) >= w * 0.9 && Math.min(pb.w, pb.h) >= w * 0.9;
    const fitting = (w: number) => widths.reduce((best, x, i) => (i !== 2 && x <= w && takes(x) && x > widths[best]! ? i : best), 0);
    // the way it took in the pass before, where that still holds: no search
    const had = ways.get(c);
    let k = had ? had.k : chosen;
    let path = had ? again(had) : null;
    if (!path) path = attempt((k = chosen));
    if (!path && chosen === 1 && !own && now() <= deadline) path = attempt((k = 0));
    if (!path && own && own > rules.track && !takes(own) && fitting(own) !== chosen && now() <= deadline) path = attempt((k = fitting(own)));
    if (!path) {
      neck.run = 0;
      ways.delete(c);
      failed.push(c);
      return;
    }
    ways.set(c, { path, k, dear: dearAlong(path) });
    /**
     * The way of the pass before, if it still holds: it starts on pad b's copper and ends on pad
     * a's where a way may end, a track of its class fits on every step of it as the search asks
     * (a diagonal step's two neighbours, a via's spot), it meets no copper of its net on the way
     * (a search would end there; run through, the two would cross at any angle), and no history
     * cost was added along it (a net in the way of an open connection is to look for another way).
     */
    function again(w: Way): number[] | null {
      if (dearAlong(w.path) !== w.dear) return null;
      necksFor(w.k, c.a, c.b);
      const escapeOk = escapeClear(net, w.k);
      const [first, last] = [w.path[0]!, w.path.at(-1)!];
      const goalCells = groupCells.get(find(c.a))!.filter(escapeOk);
      if (!escapeOk(first) || !groupCells.get(find(c.b))!.includes(first) || !goalCells.includes(last) || !endsOn(net, w.k, goalCells)(last)) return null;
      const free = freeNeck(net, w.k);
      const viaFree = viaFreeFor(net);
      // (the copper it runs between, as it lies now: a search ends on the first of it that it meets)
      const stamp = ++epoch;
      for (const st of goalCells) goal[st] = stamp;
      for (const st of groupCells.get(find(c.b))!) goal[st] = stamp;
      for (let q = 1; q < w.path.length; q++) {
        const [s, t] = [w.path[q - 1]!, w.path[q]!];
        const [l, i, i0] = [Math.floor(t / N), t % N, s % N];
        if (q < w.path.length - 1 && (!free(l, i) || goal[t] === stamp)) return null;
        if (l !== Math.floor(s / N)) {
          if (!viaFree(i)) return null;
          continue;
        }
        const [x, y, x0, y0] = [i % W, (i - (i % W)) / W, i0 % W, (i0 - (i0 % W)) / W];
        if (x !== x0 && y !== y0 && (!free(l, y0 * W + x) || !free(l, y * W + x0))) return null;
      }
      return w.path;
    }
    /** A way at width class k, from pad b's copper to pad a's, with the neck zone round both ends (necksFor). */
    function attempt(k: number): number[] | null {
      necksFor(k, c.a, c.b);
      const escapeOk = escapeClear(net, k);
      const stamp = ++epoch;
      const goalCells = groupCells.get(find(c.a))!.filter(escapeOk);
      for (const st of goalCells) goal[st] = stamp;
      return findWay(net, k, groupCells.get(find(c.b))!.filter(escapeOk), goalCells, stamp, endsOn(net, k, goalCells));
    }
    // (a route may also start on copper laid earlier for this net: then it starts right there)
    const copper = commit(c.netId, net, k, path, padAt(find(c.b), path[0]!), padAt(find(c.a), path.at(-1)!), false, undefined, c.thin ? widths[chosen] : undefined);
    neck.run = 0;
    union(c.a, c.b);
    groupCells.get(find(c.a))!.push(...copper);
    routedNow++;
    if (progress && now() - shown > PROGRESS_MS) {
      shown = now();
      progress(tracks.slice(), vias.slice(), routedNow);
    }
  };
  // (connections the kept copper already makes count as done)
  let routedNow = kept ? order.filter((c) => find(c.a) === find(c.b)).length : 0;
  let shown = now();
  // with a pour, the signals leave a tenth of the time left to its drops and tracks (they take
  // far less than the signals, and without them the pour's pads stay apart)
  if (pours.length) clock.until = deadline - (deadline - now()) / 10;
  for (const c of order) if (!later(c)) routeConn(c);
  clock.until = deadline;
  dropOnto(planes.filter((pl) => OUTER.has(pl.layer) && mayDrop(pl)));
  /*
   * The waiting connections of the pours' nets: routed unless both ends already reach the main
   * area of their pour. That is an estimate (tracks routed after it, of another pour's net, may
   * still cut the pour), so nothing is joined here: the final areas decide, and a connection the
   * pour fails to join counts as open.
   */
  if (order.some(later)) {
    const viaPour = new Set<number>();
    for (const pl of pours) {
      const rg = region(pl);
      if (rg.main === undefined || rg.sizes[rg.main]! * G * G < 1) continue;
      for (const r of reachMain(pl, rg)) pads.forEach((_, idx) => find(idx) === r && viaPour.add(idx));
    }
    for (const c of order) {
      if (!later(c)) continue;
      if (viaPour.has(c.a) && viaPour.has(c.b)) leftToPour.push(c);
      else routeConn(c);
    }
  }

  /*
   * Stitching vias (add_vias over an area or round one): each spot that takes a via clear of other
   * nets and of pads, inside the net's planes on two layers or more (else it would join nothing).
   */
  // fences along a line: spots beside its tracks as they are now routed, both sides, every pitch
  const alongSpots: Via[] = [];
  for (const a of input.vias?.along ?? []) {
    for (const t of tracks) {
      if (t.netId !== a.line) continue;
      // (just inside the pour beside the line: its edge, the grid's margin round it, and a little)
      const off = t.width / 2 + Math.max(rules.clearance, a.gap ?? 0) + a.pad / 2 + 0.15;
      // (the distance along the track to the next spot, and to where the piece starts)
      let next = 0;
      let at = 0;
      for (const [ax, ay, bx, by] of segmentsOf(t.pts)) {
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 1e-6) continue;
        const [ux, uy] = [(bx - ax) / len, (by - ay) / len];
        for (; next <= at + len + 1e-9; next += a.pitch) {
          const [x, y] = [ax + ux * (next - at), ay + uy * (next - at)];
          for (const sgn of [1, -1]) alongSpots.push({ netId: a.netId, x: r3(x - sgn * uy * off), y: r3(y + sgn * ux * off), drill: a.drill, pad: a.pad, group: a.group });
        }
        at += len;
      }
    }
  }
  const fillSpots = [...(input.vias?.fill ?? []), ...alongSpots];
  if (fillSpots.length) {
    const regions = new Map<string, ReturnType<typeof region>[]>();
    const laid = new Map<string, number>();
    const limits = input.vias?.limits ?? {};
    for (const v of fillSpots) {
      if (v.group && limits[v.group] !== undefined && (laid.get(v.group) ?? 0) >= limits[v.group]!) continue;
      const net = numOf(v.netId);
      const i = Math.round(v.x / G);
      const j = Math.round(v.y / G);
      if (i < 0 || j < 0 || i >= W || j >= H) continue;
      const c = j * W + i;
      if (viaAt[c] === net || !viaFreeFor(net)(c)) continue;
      // a via wider than the board's: room for the rest of it too
      const extra = Math.ceil(Math.max(0, (v.pad - rules.viaPad) / 2) / G - 1e-6);
      let room = true;
      for (let dj = -extra; dj <= extra && room; dj++) {
        for (let di = -extra; di <= extra && room; di++) {
          if (Math.hypot(di, dj) > extra || i + di < 0 || j + dj < 0 || i + di >= W || j + dj >= H) continue;
          for (let l = 0; l < L && room; l++) {
            const m = maps[2]![l]![c + di + dj * W]!;
            if (m !== 0 && m !== net) room = false;
          }
        }
      }
      if (!room) continue;
      let rgs = regions.get(v.netId);
      if (!rgs) regions.set(v.netId, (rgs = planes.filter((pl) => pl.netId === v.netId).map(region)));
      // the via inside one piece of the net's copper on each layer it joins (a piece cut off
      // from the rest by a track is fine: the via is what connects it), one of them connected
      const r = Math.ceil(v.pad / 2 / G);
      const pieceAt = (rg: ReturnType<typeof region>) => {
        const at = rg.island[c]!;
        return at >= 0 && [[r, 0], [-r, 0], [0, r], [0, -r]].every(([di, dj]) => i + di! >= 0 && i + di! < W && rg.island[c + di! + dj! * W] === at) ? at : -1;
      };
      const pieces = rgs.map((rg) => ({ rg, at: pieceAt(rg) })).filter((x) => x.at >= 0);
      // a tie also joins the net's copper where the via lies wholly on a track or pad of the net
      // (a wide track on top, over the inner plane); that copper is joined to the net
      const tie = !!v.group && limits[v.group] !== undefined;
      const r0 = v.pad / 2 - 0.01;
      const onPad = (p: BoardPad) => (p.shape === 'round' ? roundPadDist(p, v.x, v.y) <= -r0 : Math.abs(v.x - p.x) <= p.w / 2 - r0 && Math.abs(v.y - p.y) <= p.h / 2 - r0);
      const onCopper = tie
        ? layers.filter((layer, l) => !pieces.some(({ rg }) => rg.l === l) && (tracks.some((t) => t.netId === v.netId && t.layer === layer && segmentsOf(t.pts).some(([ax, ay, bx, by]) => segDist(ax, ay, bx, by)(v.x, v.y) <= t.width / 2 - r0)) || pads.some((p, q) => padNet[q] === net && (p.drill || p.layers.includes(layer)) && onPad(p)))).length
        : 0;
      if (pieces.length + onCopper < 2 || !(onCopper || pieces.some(({ rg, at }) => at === rg.main || rg.touched.has(at)))) continue;
      stampVia(net, v.x, v.y, v.pad, v.drill);
      vias.push(v);
      if (v.group) laid.set(v.group, (laid.get(v.group) ?? 0) + 1);
      // the copper it lies on reaches every layer through it (the planes then join that group)
      if (onCopper) {
        for (const [, cells] of groupCells) {
          if (!cells.some((st) => st % N === c)) continue;
          for (let l = 0; l < L; l++) cells.push(l * N + c);
          break;
        }
      }
    }
  }

  // 3. what reaches the main area of a pour is connected through it, as far as the grid tells (the
  // pours as they are made, and what they join, come with the result: pours.ts)
  for (const pl of planes) {
    const rg = region(pl);
    if (rg.main === undefined || rg.sizes[rg.main]! * G * G < 1) continue;
    const joined = reachMain(pl, rg);
    for (let q = 1; q < joined.length; q++) union(joined[0]!, joined[q]!);
  }
  // connections made through a plane count as routed; those left to a pour it did not join, open
  for (let q = failed.length - 1; q >= 0; q--) if (find(failed[q]!.a) === find(failed[q]!.b)) failed.splice(q, 1);
  for (const c of leftToPour) if (find(c.a) !== find(c.b)) failed.push(c);
  // plane nets were not routed as tracks: their connections are open unless the plane joined them
  const planeNets = new Set(planes.filter((pl) => !OUTER.has(pl.layer)).map((pl) => pl.netId));
  for (const c of planeOnly) if (planeNets.has(c.netId) && find(c.a) !== find(c.b)) failed.push(c);
  // plain data only: a closure from here would keep this pass's grid buffers (hundreds of MB on
  // a big board) alive while the next pass allocates its own
  const roots = Int32Array.from(pads, (_, i) => find(i));
  const blockage = probeFailed();
  // (the locked copper is laid as locked, not reused)
  const reusedTracks = keptTracks.filter((t) => !t.locked).length;
  const reusedVias = keptVias.filter((v) => !v.locked).length;
  const reused = kept && (reusedTracks || reusedVias || !input.locked) ? { tracks: reusedTracks, vias: reusedVias } : undefined;
  // copper laid twice (a stretch along another track of the net at least as wide): once
  return { tracks: trimOverlaps(tracks, ownFrom), vias, failed, roots, timedOut, blockage, reused, laid: laidStatus, laidWants };

  /**
   * Each open connection, again with the other nets' tracks and vias passable at a price (pads,
   * keep-outs and the edge still close the way): the cheapest way says what blocks it, and the
   * history cost grows along it, on the cells whose copper would block it, for every later pass.
   */
  function probeFailed(): Map<Conn, Blockage> {
    const out = new Map<Conn, Blockage>();
    if (!failed.length) return out;
    const idOf = new Map([...netNum].map(([id, n]) => [n, id]));
    const stop = now() + PROBE_BUDGET_MS;
    const reach = Math.ceil((rules.track + rules.clearance) / G);
    // a cell on the way gets about HISTORY_STEP in all (the disks of the path cells near it overlap)
    const inc = HISTORY_STEP / (2 * reach + 1);
    const disk: number[] = [];
    for (let dj = -reach; dj <= reach; dj++) for (let di = -reach; di <= reach; di++) if (di * di + dj * dj <= reach * reach) disk.push(di, dj);
    const seen = new Set<string>();
    for (const c of failed) {
      if (now() > stop) break;
      // one probe per pair of copper groups (a net's connections often share their blockage)
      const key = `${find(c.a)}:${find(c.b)}`;
      if (seen.has(key) || find(c.a) === find(c.b)) continue;
      seen.add(key);
      // a net on a dedicated plane has no tracks: its pads found no room for their vias
      const plane = planeOnly.includes(c) ? planes.find((pl) => pl.netId === c.netId && !OUTER.has(pl.layer) && (!pl.area || (inArea(pl, pads[c.a]!) && inArea(pl, pads[c.b]!)))) : undefined;
      if (plane) {
        out.set(c, { plane: plane.layer });
        continue;
      }
      const net = numOf(c.netId);
      const path = probe(net, groupCells.get(find(c.b))!, groupCells.get(find(c.a))!, stop);
      if (path === undefined) continue; // out of time
      if (!path) {
        out.set(c, { enclosed: true });
        continue;
      }
      const b: Blockage = {};
      const by = new Set<string>();
      for (const st of path) {
        const l = Math.floor(st / N);
        const i = st % N;
        const v = maps[0]![l]![i]!;
        if (v === 0 || v === net || ownCopper[st] === net) continue;
        if (v > 0 && idOf.has(v)) by.add(idOf.get(v)!);
        b.at ??= { x: r3((i % W) * G), y: r3(Math.floor(i / W) * G), layer: layers[l]! };
        const x = i % W;
        const y = (i - x) / W;
        for (let q = 0; q < disk.length; q += 2) {
          const xx = x + disk[q]!;
          const yy = y + disk[q + 1]!;
          if (xx >= 0 && yy >= 0 && xx < W && yy < H) history[l * N + yy * W + xx]! += inc;
        }
      }
      if (by.size) b.blockedBy = [...by].sort();
      out.set(c, b);
    }
    return out;
  }

  /** The probe's search (see probeFailed): the path, null if there is none at all, undefined when out of time. On one layer only with `oneLayer`. */
  function probe(net: number, starts: number[], goals: number[], stop: number, oneLayer = false): number[] | null | undefined {
    epoch++;
    const gs = epoch;
    for (const st of goals) goal[st] = gs;
    const { x0: gx0, y0: gy0, x1: gx1, y1: gy1 } = boxOf(goals);
    const h = (st: number) => {
      const i = st % N;
      const dx = Math.max(gx0 - (i % W), 0, (i % W) - gx1);
      const dy = Math.max(gy0 - Math.floor(i / W), 0, Math.floor(i / W) - gy1);
      return PROBE_GREED * (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy));
    };
    const passable = (l: number, i: number) => {
      const v = fixedMap[l]![i]!;
      const st = l * N + i;
      return v === 0 || v === net || goal[st] === gs || ownCopper[st] === net;
    };
    const blocked = (l: number, i: number) => {
      const v = maps[0]![l]![i]!;
      const st = l * N + i;
      return v !== 0 && v !== net && goal[st] !== gs && ownCopper[st] !== net;
    };
    // the via steps of the search below: a via fits at grid point i
    const viaFits = (i: number) => {
      if (L < 2 || oneLayer || viaBlocked[i]) return false;
      for (let l2 = 0; l2 < L; l2++) {
        const v = fixedMap[l2]![i]!;
        if (v !== 0 && v !== net && v !== EDGE) return false;
        if (v === EDGE && OUTER.has(layers[l2]!)) return false;
      }
      return true;
    };
    const run = ++clock.searches;
    /*
     * Can any goal be reached at all? A plain flood over the same steps (it reaches exactly what the
     * search would), far cheaper per state. The search's greedy estimate makes it expand states again
     * when it finds a cheaper way to them: on a connection closed off, all it can reach many times over.
     */
    probeSeen ??= new Int32Array(L * N);
    probeQueue ??= new Int32Array(L * N);
    const seen = probeSeen;
    const queue = probeQueue;
    let head = 0;
    let tail = 0;
    for (const st of starts) {
      if (seen[st] === run) continue;
      seen[st] = run;
      queue[tail++] = st;
    }
    let found = false;
    while (head < tail) {
      const s = queue[head++]!;
      if (goal[s] === gs) {
        found = true;
        break;
      }
      const l = Math.floor(s / N);
      const i = s % N;
      const x = i % W;
      const y = (i - x) / W;
      for (let d = 0; d < 8; d++) {
        const nx = x + DX[d]!;
        const ny = y + DY[d]!;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const ni = ny * W + nx;
        const ns = l * N + ni;
        if (seen[ns] === run || !passable(l, ni)) continue;
        seen[ns] = run;
        queue[tail++] = ns;
      }
      if (!viaFits(i)) continue;
      for (let l2 = 0; l2 < L; l2++) {
        const ns = l2 * N + i;
        if (seen[ns] === run || !passable(l2, i)) continue;
        seen[ns] = run;
        queue[tail++] = ns;
      }
    }
    if (!found) return null;
    const heap = new Heap();
    for (const st of starts) {
      seenAt[st] = run;
      cost[st] = 0;
      from[st] = -1;
      heap.push(st, h(st));
    }
    let n = 0;
    while (heap.size) {
      const s = heap.pop();
      if (heap.lastPrio - h(s) > cost[s]! + 0.01) continue;
      if (goal[s] === gs) {
        const path: number[] = [];
        for (let q = s; q >= 0; q = from[q]!) path.push(q);
        return path.reverse();
      }
      if ((++n & 4095) === 0 && now() > stop) return undefined;
      const l = Math.floor(s / N);
      const i = s % N;
      const x = i % W;
      const y = (i - x) / W;
      for (let d = 0; d < 8; d++) {
        const nx = x + DX[d]!;
        const ny = y + DY[d]!;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const ni = ny * W + nx;
        if (!passable(l, ni)) continue;
        const ns = l * N + ni;
        const nc = cost[s]! + STEP[d]! + (blocked(l, ni) ? PROBE_PENALTY : 0);
        if (seenAt[ns] !== run || nc < cost[ns]!) {
          seenAt[ns] = run;
          cost[ns] = nc;
          from[ns] = s;
          heap.push(ns, nc + h(ns));
        }
      }
      if (viaFits(i)) {
        const dear = viaNear[i] && viaAt[i] !== net ? PROBE_PENALTY : 0;
        for (let l2 = 0; l2 < L; l2++) {
          if (l2 === l || !passable(l2, i)) continue;
          const ns = l2 * N + i;
          const nc = cost[s]! + style.via + dear;
          if (seenAt[ns] !== run || nc < cost[ns]!) {
            seenAt[ns] = run;
            cost[ns] = nc;
            from[ns] = s;
            heap.push(ns, nc + h(ns));
          }
        }
      }
    }
    return null;
  }
}
