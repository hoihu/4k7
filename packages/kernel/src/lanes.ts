/**
 * The route helper's lanes (route nets together): a group of nets running from one part to another
 * (a bus: I2C, SPI, QSPI, SWD) laid as parallel lanes, in pin order, on one layer, each beside the
 * one before. See docs/design/layout.md §9.
 */
import type { BoardPart, BoardView, CopperLayer, RouteHelperResult, Track } from '@4k7/schema';
import { natCmp } from './doc.ts';
import { route, type RouteInput, type RouteResult } from './router.ts';

export interface LanePlan {
  /** The part at the start (most of the group's nets) and at the end. */
  start: BoardPart;
  end: BoardPart;
  /** The nets between them, in pin order at the start. */
  order: string[];
  /** That order, or reversed: the order they are laid in, from the inside of a turn. */
  lay: string[];
  /** The same nets in pin order at the end. */
  endOrder: string[];
  /** Pairs of nets whose order the two ends swap: each a crossing the lanes cannot avoid. */
  crossings: number;
  layer: CopperLayer;
  /** Nets of the group with no pad on one of the two parts: routed on their own. */
  apart: string[];
}

/** The lanes of a group of nets (ids) on this board, or a reason why there are none. */
export function lanePlan(board: BoardView, nets: string[]): LanePlan | string {
  const parts = board.parts.filter((p) => !p.parked);
  const has = (p: BoardPart, n: string) => p.pads.some((q) => q.netId === n);
  // the start: the part with most of the nets (ties: by refdes); the end: the next one
  const ranked = parts.map((p) => ({ p, n: nets.filter((n) => has(p, n)).length })).filter((x) => x.n >= 2).sort((a, b) => b.n - a.n || natCmp(a.p.refdes, b.p.refdes));
  if (ranked.length < 2) return 'the nets do not run between two parts (two or more of them on each)';
  const start = ranked[0]!.p;
  const end = ranked[1]!.p;
  const order = nets.filter((n) => has(start, n) && has(end, n));
  if (order.length < 2) return `fewer than two of the nets run from ${start.refdes} to ${end.refdes}`;
  // across the way from start to end: the pins' order on that axis (the pad of a net nearest the other part)
  const centre = (p: BoardPart) => ({ x: p.pads.reduce((s, q) => s + q.x, 0) / p.pads.length, y: p.pads.reduce((s, q) => s + q.y, 0) / p.pads.length });
  const a = centre(start);
  const z = centre(end);
  const len = Math.hypot(z.x - a.x, z.y - a.y) || 1;
  const [nx, ny] = [-(z.y - a.y) / len, (z.x - a.x) / len];
  const across = (p: BoardPart, other: { x: number; y: number }) => (n: string) => {
    const q = p.pads.filter((x) => x.netId === n).sort((u, v) => Math.hypot(u.x - other.x, u.y - other.y) - Math.hypot(v.x - other.x, v.y - other.y))[0]!;
    return q.x * nx + q.y * ny;
  };
  const at = (p: BoardPart, other: { x: number; y: number }) => {
    const key = across(p, other);
    return [...order].sort((u, v) => key(u) - key(v) || natCmp(u, v));
  };
  const startOrder = at(start, z);
  const endOrder = at(end, a);
  const rank = new Map(endOrder.map((n, i) => [n, i]));
  let crossings = 0;
  for (let i = 0; i < startOrder.length; i++) for (let j = i + 1; j < startOrder.length; j++) if (rank.get(startOrder[i]!)! > rank.get(startOrder[j]!)!) crossings++;
  // one layer all their pads at both ends are on (the top first), else the board's first
  const pads = [start, end].flatMap((p) => p.pads.filter((q) => order.includes(q.netId ?? '')));
  const layer = (['F.Cu', 'B.Cu'] as CopperLayer[]).find((l) => board.layers.includes(l) && pads.every((q) => !!q.drill || q.layers.includes(l))) ?? board.layers[0]!;
  // laid from the edge whose net runs shortest (the inside of a turn), so the others go round it
  const span = (n: string) => Math.min(...start.pads.filter((q) => q.netId === n).flatMap((q) => end.pads.filter((r) => r.netId === n).map((r) => Math.hypot(q.x - r.x, q.y - r.y))));
  const lay = span(startOrder.at(-1)!) < span(startOrder[0]!) - 1e-6 ? [...startOrder].reverse() : startOrder;
  return { start, end, order: startOrder, lay, endOrder, crossings, layer, apart: nets.filter((n) => !order.includes(n)) };
}

/**
 * Routes the plan's nets one after another, in order, each kept to the layer and following the
 * lane before it (RouteInput.lane), each seeing the lanes laid before as drawn copper. A net that
 * finds no way so is routed with the plan's other nets (apart) on its own afterwards. `input`: the
 * helper's input for the whole group; `of`: a RouteResult as the helper's result.
 */
export function laneRoute(input: RouteInput, plan: LanePlan, of: (r: RouteResult) => RouteHelperResult, onBest?: (r: RouteHelperResult) => void): RouteHelperResult {
  const acc: RouteHelperResult = { tracks: [], vias: [], open: [], passes: 0 };
  const fell: string[] = [];
  const share = (input.budgetMs ?? 30_000) / (plan.lay.length + 1);
  const drawn = input.drawn ?? { tracks: [], vias: [] };
  // (what is laid so far as drawn copper, marked with an id so the result leaves it out)
  const so = (only: { nets: string[] }, extra: Partial<RouteInput> = {}): RouteHelperResult => {
    const r = of(route({ ...input, ...extra, budgetMs: share, drawn: { tracks: [...drawn.tracks, ...acc.tracks.map((t) => ({ ...t, id: 'lane' }))], vias: [...drawn.vias, ...acc.vias.map((v) => ({ ...v, id: 'lane' }))], only } }));
    acc.passes += r.passes;
    if (r.timedOut) acc.timedOut = true;
    return r;
  };
  const width = (n: string) => input.netWidths?.[n] ?? (input.powerNets.has(n) ? input.rules.powerTrack : input.rules.track);
  let prev: Track[] = [];
  for (const n of plan.lay) {
    const r = so({ nets: [n] }, { netLayers: { ...input.netLayers, [n]: plan.layer }, ...(prev.length ? { lane: { netId: n, width: width(n), tracks: prev } } : {}) });
    if (r.open.some((o) => o.netId === n)) {
      fell.push(n);
      continue;
    }
    acc.tracks.push(...r.tracks);
    acc.vias.push(...r.vias);
    prev = r.tracks.filter((t) => t.netId === n && t.layer === plan.layer);
    onBest?.(acc);
  }
  const rest = [...fell, ...plan.apart];
  if (rest.length) {
    const r = so({ nets: rest });
    acc.tracks.push(...r.tracks);
    acc.vias.push(...r.vias);
    acc.open.push(...r.open.filter((o) => rest.includes(o.netId)));
  }
  // the lanes left a connection open (they boxed one in): the whole group routed as usual instead
  if (acc.open.length) {
    const r = of(route({ ...input, budgetMs: share }));
    return { ...r, passes: acc.passes + r.passes, fellBack: [...plan.order] };
  }
  return fell.length ? { ...acc, fellBack: fell } : acc;
}

/** The effect's words for the lanes laid (names: net id → name). */
export function laneText(plan: LanePlan, res: RouteHelperResult, name: (id: string) => string): string {
  const fell = new Set(res.fellBack ?? []);
  const lanes = plan.order.filter((n) => !fell.has(n));
  const vias = lanes.map((n) => res.vias.filter((v) => v.netId === n).length).join('/');
  const out = !lanes.length ? [`${plan.order.map(name).join(', ')} not laid as lanes (as lanes a connection stayed open, or none could follow): routed as usual`] : [`${lanes.length} net${lanes.length === 1 ? '' : 's'} as lanes on ${plan.layer} from ${plan.start.refdes} to ${plan.end.refdes} (${lanes.map(name).join(', ')}), ${plan.crossings} crossing${plan.crossings === 1 ? '' : 's'}, vias ${vias}`];
  if (plan.crossings) out.push(`the pin orders disagree: ${plan.start.refdes} ${plan.order.map(name).join(', ')}, ${plan.end.refdes} ${plan.endOrder.map(name).join(', ')}; laid in ${plan.start.refdes}'s order (swap pins at one end to untangle them)`);
  if (fell.size && lanes.length) out.push(`${[...fell].map(name).join(', ')} could not follow as a lane: routed on ${fell.size === 1 ? 'its' : 'their'} own`);
  if (plan.apart.length) out.push(`${plan.apart.map(name).join(', ')} not between ${plan.start.refdes} and ${plan.end.refdes}: routed on ${plan.apart.length === 1 ? 'its' : 'their'} own`);
  return `; ${out.join('; ')}`;
}
