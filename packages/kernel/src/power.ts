/**
 * The power walk: how supply flows from net to net through series parts (seriesPaths: resistors,
 * inductors, diodes, fuses, ferrite beads, a choke's windings), and where a net's current comes in.
 * powerChecks (checks.ts) uses it to tell a driven net, the current check (current.ts) to find a
 * net's source. See docs/design/layout.md §14.
 */
import { seriesPaths } from '@4k7/parts';
import type { Design } from '@4k7/schema';
import { cardOf, isGroundNet } from './doc.ts';

/** One series part's path between two nets: from `net` (its pin there) to `to`. */
export interface SeriesEdge {
  to: string;
  componentId: string;
  /** Its pin on the net the edge starts from. */
  pin: string;
  category: string;
}

/** The series parts between the nets, both ways: net id → the edges leaving it. */
export function seriesEdges(d: Design): Map<string, SeriesEdge[]> {
  const edges = new Map<string, SeriesEdge[]>();
  const add = (from: string, e: SeriesEdge) => (edges.get(from) ?? edges.set(from, []).get(from)!).push(e);
  for (const c of Object.values(d.components)) {
    const card = cardOf(d, c.part);
    for (const [x, y] of card ? seriesPaths(card) : []) {
      const [a, b] = [c.pins[x], c.pins[y]];
      if (!a || !b || a === b) continue;
      add(a, { to: b, componentId: c.id, pin: x, category: card!.category });
      add(b, { to: a, componentId: c.id, pin: y, category: card!.category });
    }
  }
  return edges;
}

/** The nets reached from `driven` through series parts (breadth first); `depth` how many parts away. */
export function powerWalk(d: Design, driven: Iterable<string>, edges = seriesEdges(d), pass: (e: SeriesEdge) => boolean = () => true): Map<string, number> {
  const depth = new Map<string, number>();
  const queue: string[] = [];
  for (const n of driven) if (!depth.has(n)) (depth.set(n, 0), queue.push(n));
  while (queue.length) {
    const n = queue.shift()!;
    for (const e of edges.get(n) ?? []) {
      if (depth.has(e.to) || !pass(e)) continue;
      depth.set(e.to, depth.get(n)! + 1);
      queue.push(e.to);
    }
  }
  return depth;
}

/** A pin where a net's current comes in. */
export interface PowerSource {
  componentId: string;
  pins: string[];
  why: 'pwr_out' | 'connector' | 'series';
}

/**
 * The switch nodes of switching regulators: nets on an IC's pin named SW, LX or PH (SW1, LX2 …),
 * whatever type the card gives that pin (often a plain output): net id → the regulator's component id.
 */
export function switchNodes(d: Design, withDnp = false): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of Object.values(d.components)) {
    const card = cardOf(d, c.part);
    if (!card || card.category !== 'ic' || (c.dnp && !withDnp)) continue;
    for (const p of card.pins) {
      const net = c.pins[p.number];
      if (net && p.type !== 'pwr_in' && /^(SW|LX|PH)\d*$/i.test(p.name) && !out.has(net)) out.set(net, c.id);
    }
  }
  return out;
}

/**
 * Where each net's current comes in, inferred: its `pwr_out` pins, a connector's pins on an
 * external net, and the far pin of a series part (inductor, ferrite bead, fuse, diode: not a
 * resistor, which feeds a divider or a pull-up more often than a rail) from a net nearer the
 * supply. A rail the walk does not reach that an inductor feeds from a regulator's switch node
 * (SW → L → +5V) has that inductor as its source, also when the regulator's input is not traced
 * (its SW pin a plain output, the switch node without a voltage), also when the walk reaches it
 * another way too (two sources then); the walk goes on from that rail, never back into the switch
 * node, and never into a ground net (a TVS to ground does not feed it). One entry per part.
 *
 * A part marked DNP (set_dnp) is left out of the BOM and the pick-and-place, not out of the board:
 * a hand-soldered input connector still feeds its net, and the copper must carry that current
 * whenever the part is fitted (hoihu/4k7#494). So a net none of the fitted parts feeds gets its
 * sources from the walk with the DNP parts in; a net a fitted part feeds keeps that one (a DNP part
 * beside it is an assembly option, not a second source).
 */
export function powerSources(d: Design): Map<string, PowerSource[]> {
  const out = walkSources(d, false);
  for (const [net, list] of walkSources(d, true)) if (!out.get(net)?.length) out.set(net, list);
  return out;
}

/** powerSources from the fitted parts, or (`withDnp`) from every part. */
function walkSources(d: Design, withDnp: boolean): Map<string, PowerSource[]> {
  const out = new Map<string, PowerSource[]>();
  const fitted = (componentId: string) => withDnp || !d.components[componentId]?.dnp;
  const add = (net: string, s: Omit<PowerSource, 'pins'>, pin: string) => {
    const list = out.get(net) ?? out.set(net, []).get(net)!;
    const had = list.find((x) => x.componentId === s.componentId);
    if (had) {
      if (!had.pins.includes(pin)) had.pins.push(pin);
    } else list.push({ ...s, pins: [pin] });
  };
  const seeds = new Set<string>();
  for (const c of Object.values(d.components)) {
    const card = cardOf(d, c.part);
    if (!card || !fitted(c.id)) continue;
    for (const p of card.pins) {
      const net = c.pins[p.number];
      if (!net) continue;
      if (p.type === 'pwr_out') (add(net, { componentId: c.id, why: 'pwr_out' }, p.number), seeds.add(net));
      else if (card.category === 'connector' && d.nets[net]?.attrs.external) (add(net, { componentId: c.id, why: 'connector' }, p.number), seeds.add(net));
    }
  }
  const edges = seriesEdges(d);
  const sw = switchNodes(d, withDnp);
  const ground = (net: string) => !!d.nets[net] && isGroundNet(d.nets[net]);
  // a TVS or Zener to ground does not feed ground (nor the rails beyond it), an inductor from a
  // rail does not feed its switch node
  const series = (e: SeriesEdge) => e.category !== 'resistor' && fitted(e.componentId) && !ground(e.to) && !(e.category === 'inductor' && sw.has(e.to));
  const depth = powerWalk(d, seeds, edges, series);
  // the far pin of a series part whose other end is nearer the supply
  for (const [net, list] of edges) {
    const here = depth.get(net);
    if (here === undefined || here === 0) continue;
    for (const e of list) {
      const there = depth.get(e.to);
      if (series(e) && there !== undefined && there < here) add(net, { componentId: e.componentId, why: 'series' }, e.pin);
    }
  }
  // the rails fed by an inductor from a switch node, also those the walk reached another way (a
  // second source then); the walk goes on from those it did not reach
  const fed = new Set<string>();
  const fromSw = (e: SeriesEdge) => e.category === 'inductor' && sw.has(e.to) && fitted(e.componentId);
  for (const [net, list] of edges) {
    if (sw.has(net) || !d.nets[net] || ground(net)) continue;
    for (const e of list) if (fromSw(e)) (add(net, { componentId: e.componentId, why: 'series' }, e.pin), depth.has(net) || fed.add(net));
  }
  if (fed.size) {
    const below = powerWalk(d, fed, edges, (e) => series(e) && !sw.has(e.to) && !depth.has(e.to));
    for (const [net, list] of edges) {
      const here = below.get(net);
      if (!here) continue;
      for (const e of list) {
        const there = below.get(e.to);
        if (series(e) && there !== undefined && there < here) add(net, { componentId: e.componentId, why: 'series' }, e.pin);
      }
    }
  }
  return out;
}
