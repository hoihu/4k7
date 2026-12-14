/**
 * Two nets made one (merge_nets, and connect or set_net rename onto an automatic N$ net): the pins
 * of one net go onto the other, and so does everything that names the net by its id or name, so
 * nothing is left on a net that no longer exists. See docs/design/ops-api.md (merge_nets).
 */
import type { BoardSettings, Design, EditOp, Net, NetAttrs, OpResult } from '@4k7/schema';
import { boardList, boardOf, multiBoard, settingsOf } from './boards.ts';
import { closest, findNet, natCmp, reject } from './doc.ts';

/** What came over to the joined net, counted for the effect. */
interface Moved {
  pins: number;
  tracks: number;
  vias: number;
  groups: number;
  laid: number;
  locked: number;
  holes: number;
  planes: string[];
  impedance: string[];
  /** Via groups that no longer make sense (a fence along its own net). */
  dropped: string[];
  labels: number;
  refs: string[];
  /** Boards (ids) whose router copper was routed with the net that went. */
  reroute: string[];
}

/**
 * Put every pin of `from` on `to` and everything else that names `from` too (the boards' copper,
 * planes and rules, the drawing, waivers, the spec, layout rules), then delete `from`. Attributes
 * are left to the caller. Board settings are changed in place: they are the transaction's working
 * copy, and the router's stored copper (a shared cache) is never touched: it no longer matches.
 */
export function joinNet(d: Design, from: Net, to: Net): Moved {
  const m: Moved = { pins: 0, tracks: 0, vias: 0, groups: 0, laid: 0, locked: 0, holes: 0, planes: [], impedance: [], dropped: [], labels: 0, refs: [], reroute: [] };
  const map = (id: string) => (id === from.id ? to.id : id);
  // (the boards it has pins on: their router copper was routed with it)
  const pinned = new Set(Object.values(d.components).filter((c) => Object.values(c.pins).includes(from.id)).map((c) => boardOf(d, c)));
  for (const c of Object.values(d.components)) {
    for (const [pin, net] of Object.entries(c.pins)) {
      if (net !== from.id) continue;
      c.pins[pin] = to.id;
      m.pins++;
    }
  }

  const several = multiBoard(d);
  for (const { id, name } of boardList(d)) {
    const s = settingsOf(d, id);
    if (!s) continue;
    const on = several ? ` (board "${name}")` : '';
    const had = joinOnBoard(s, from, to, map, m, on);
    if ((had || pinned.has(id)) && s.routed && !s.drawn) m.reroute.push(id);
  }

  // the drawing: the sync gives wires and labels their pins' nets too; done here so a label on no wire keeps its spot
  for (const sd of Object.values(d.drawing ?? {})) {
    for (const w of sd.wires) if (w.netId === from.id) w.netId = to.id;
    for (const l of sd.labels) {
      if (l.netId !== from.id) continue;
      l.netId = to.id;
      m.labels++;
    }
  }

  // waivers name nets by name; the spec's verifiers and the layout rules by id
  const fromEntity = `net:${from.name}`;
  let waivers = 0;
  for (const w of Object.values(d.waivers)) {
    if (!w.entities.includes(fromEntity)) continue;
    w.entities = [...new Set(w.entities.map((e) => (e === fromEntity ? `net:${to.name}` : e)))];
    waivers++;
  }
  if (waivers) m.refs.push(`${waivers} waiver${waivers === 1 ? '' : 's'}`);
  let spec = 0;
  for (const q of Object.values(d.spec ?? {})) {
    let hit = false;
    q.verify = q.verify.map((v) => {
      if (v.kind === 'measure' && v.net === from.id) return (hit = true), { ...v, net: to.id };
      if (v.kind === 'check' && v.entities?.includes(`net:${from.id}`)) return (hit = true), { ...v, entities: [...new Set(v.entities.map((e) => (e === `net:${from.id}` ? `net:${to.id}` : e)))] };
      return v;
    });
    if (hit) spec++;
  }
  if (spec) m.refs.push(`${spec} spec item${spec === 1 ? '' : 's'}`);
  let rules = 0;
  for (const r of Object.values(d.rules ?? {})) {
    if (r.net !== from.id) continue;
    r.net = to.id;
    rules++;
  }
  if (rules) m.refs.push(`${rules} layout rule${rules === 1 ? '' : 's'}`);

  delete d.nets[from.id];
  return m;
}

/** One board's share of joinNet. True when the net that went had copper or planes there. */
function joinOnBoard(s: BoardSettings, from: Net, to: Net, map: (id: string) => string, m: Moved, on: string): boolean {
  let had = false;
  if (s.drawn) {
    for (const t of s.drawn.tracks) if (t.netId === from.id) (t.netId = to.id), m.tracks++, (had = true);
    for (const v of s.drawn.vias) if (v.netId === from.id) (v.netId = to.id), m.vias++, (had = true);
  }
  for (const t of s.laid ?? []) if (t.netId === from.id) (t.netId = to.id), m.laid++, (had = true);
  if (s.locked?.some((l) => l.netId === from.id)) {
    // one entry per net: the locked copper of both together
    const mine = s.locked.filter((l) => l.netId === from.id);
    const theirs = s.locked.find((l) => l.netId === to.id);
    const tracks = mine.flatMap((l) => l.tracks.map((t) => ({ ...t, netId: to.id })));
    const vias = mine.flatMap((l) => l.vias.map((v) => ({ ...v, netId: to.id })));
    m.locked += tracks.length + vias.length;
    if (theirs) {
      theirs.tracks.push(...tracks);
      theirs.vias.push(...vias);
      s.locked = s.locked.filter((l) => l.netId !== from.id);
    } else s.locked = s.locked.map((l) => (l.netId === from.id ? { netId: to.id, tracks, vias } : l));
    had = true;
  }
  if (s.vias) {
    const before = s.vias.length;
    s.vias = s.vias.flatMap((g) => {
      if (g.netId !== from.id && g.along !== from.id) return [g];
      had = true;
      const n = { ...g, netId: map(g.netId), ...(g.along ? { along: map(g.along) } : {}) };
      // a fence along its own net's tracks stitches nothing
      if (n.along && n.along === n.netId) return [];
      m.groups++;
      return [n];
    });
    const dropped = before - s.vias.length;
    if (dropped) m.dropped.push(`${dropped} fence${dropped === 1 ? '' : 's'} along ${from.name} dropped${on} (a fence of ${to.name} along its own tracks)`);
  }
  for (const h of s.holes ?? []) if (h.netId === from.id) (h.netId = to.id), m.holes++;
  if (s.planes?.some((p) => p.netId === from.id)) {
    had = true;
    s.planes = joinPlanes(s.planes, from, to, m, on);
  }
  if (s.impedance?.some((r) => r.nets.includes(from.id))) {
    had = true;
    const kept: NonNullable<BoardSettings['impedance']> = [];
    for (const r of s.impedance) {
      if (!r.nets.includes(from.id)) {
        kept.push(r);
        continue;
      }
      const nets = r.nets.map(map);
      if (new Set(nets).size < nets.length) {
        m.impedance.push(`${r.id} (the pair ${from.name} / ${to.name}) dropped${on}: a pair of one net`);
        continue;
      }
      const same = s.impedance.find((x) => x !== r && !x.nets.includes(from.id) && JSON.stringify(x.nets) === JSON.stringify(nets));
      if (same) {
        m.impedance.push(`${r.id} of ${from.name} dropped${on}: ${to.name} keeps its own ${same.id}`);
        continue;
      }
      kept.push({ ...r, nets });
      m.impedance.push(`${r.id} now ${to.name}'s${on}`);
    }
    s.impedance = kept;
    if (!s.impedance.length) delete s.impedance;
  }
  return had;
}

/**
 * An automatic N$ net taken into a named one (connect, set_net rename): as joinNet, its attributes
 * filling what the named net has not set.
 */
export function absorbNet(d: Design, from: Net, to: Net): void {
  to.attrs = { ...from.attrs, ...to.attrs };
  joinNet(d, from, to);
}

type Plane = NonNullable<BoardSettings['planes']>[number];

/**
 * The planes of the net that went become the joined net's. A net keeps one plane per layer, so on a
 * layer where both had one, the full plane is kept over an area plane (the joined net fills the
 * layer, its area would lie inside its own plane), and of two area planes the target's.
 */
function joinPlanes(planes: Plane[], from: Net, to: Net, m: Moved, on: string): Plane[] {
  const out: Plane[] = [];
  const kind = (p: Plane) => (p.area ? 'area plane' : 'full plane');
  for (const p of planes) {
    if (p.netId !== from.id) {
      out.push(p);
      continue;
    }
    const theirs = planes.find((x) => x.netId === to.id && x.layer === p.layer);
    if (!theirs) {
      out.push({ ...p, netId: to.id });
      m.planes.push(`${p.layer} ${kind(p)} now ${to.name}'s${on}`);
      continue;
    }
    if (theirs.area && !p.area) {
      // the full plane stays (with its style), the target's area goes
      const at = out.indexOf(theirs);
      if (at >= 0) out.splice(at, 1);
      out.push({ ...p, netId: to.id });
      m.planes.push(`${p.layer}: ${from.name}'s full plane kept as ${to.name}'s, ${to.name}'s area plane there dropped${on}`);
    } else m.planes.push(`${p.layer}: ${to.name}'s ${kind(theirs)} kept, ${from.name}'s ${kind(p)} there dropped${on}`);
  }
  // (a target's area plane listed after the full plane that replaced it)
  const full = new Set(out.filter((p) => p.netId === to.id && !p.area).map((p) => p.layer));
  return out.filter((p) => !(p.netId === to.id && p.area && full.has(p.layer)));
}

/** NetAttrs by the names set_net takes, with how to print a value. */
const ATTRS: [keyof NetAttrs, string, (v: never) => string][] = [
  ['voltage', 'voltage', (v: number) => `${v} V`],
  ['external', 'external', String],
  ['power', 'power', String],
  ['maxCurrent', 'max_current', (v: number) => `${v} A`],
  ['trackWidth', 'track_mm', (v: number) => `${v} mm`],
  ['boardTrackWidths', 'track_mm per board', (v: Record<string, number>) => Object.entries(v).map(([b, w]) => `${b} ${w} mm`).join(', ')],
  ['drawAs', 'draw_as', String],
  ['routeFirst', 'route_first', String],
  ['layer', 'layer', String],
  ['needs', 'needs', (v: string[]) => v.join(', ')],
];

/**
 * merge_nets: `from` joins `into` with everything on it (joinNet); into's attributes win, the loads
 * of both are kept (they name pins, which are into's now), and the effect lists every attribute that
 * differed. See docs/design/ops-api.md.
 */
export function mergeNets(d: Design, op: Extract<EditOp, { op: 'merge_nets' }>): OpResult {
  const names = Object.values(d.nets).map((n) => n.name).sort(natCmp);
  const net = (name: string, what: string) => {
    const n = findNet(d, name);
    if (!n) reject({ code: 'NET_UNKNOWN', message: `No net "${name}" (${what}).`, candidates: closest(name, names) });
    return n;
  };
  const from = net(op.from, 'from');
  const into = net(op.into, 'into');
  if (from.id === into.id) reject({ code: 'INVALID_OP', message: `"${op.from}" and "${op.into}" are the same net, ${into.name}: name two nets to merge.` });

  const boardsOf = (id: string) => new Set(Object.values(d.components).filter((c) => Object.values(c.pins).includes(id)).map((c) => boardOf(d, c)));
  const wasOn = boardsOf(into.id);

  // attributes: into's win; each that differs is said, with what from had
  const differ: string[] = [];
  const show = (k: keyof NetAttrs, v: unknown) => (v === undefined ? 'unset' : (ATTRS.find((a) => a[0] === k)![2] as (x: unknown) => string)(v));
  for (const [k, name] of ATTRS) {
    const [a, b] = [into.attrs[k], from.attrs[k]];
    if (b === undefined || JSON.stringify(a) === JSON.stringify(b)) continue;
    differ.push(`${name} ${show(k, a)} (${from.name}: ${show(k, b)})`);
  }
  const loads = from.attrs.loads ?? [];
  if (loads.length) into.attrs.loads = [...(into.attrs.loads ?? []), ...loads.map((l) => ({ ...l, pins: [...l.pins] }))];

  const m = joinNet(d, from, into);

  const said: string[] = [`${m.pins} pin${m.pins === 1 ? '' : 's'}`];
  const count = (n: number, what: string) => n && said.push(`${n} ${what}${n === 1 ? '' : 's'}`);
  count(m.tracks, 'track');
  count(m.vias, 'via');
  count(m.groups, 'via group');
  count(m.laid, 'laid connection');
  count(m.locked, 'piece of locked copper');
  count(m.holes, 'mounting hole');
  count(m.labels, 'schematic label');
  said.push(...m.refs);
  const parts = [`merged ${from.name} into ${into.name}: ${said.join(', ')}`];
  if (m.planes.length) parts.push(`planes: ${m.planes.join('; ')}`);
  if (m.impedance.length) parts.push(`impedance rules: ${m.impedance.join('; ')}`);
  parts.push(...m.dropped);
  if (loads.length) parts.push(`${loads.length} load${loads.length === 1 ? '' : 's'} of ${from.name} now ${into.name}'s`);
  if (differ.length) parts.push(`${into.name}'s attributes kept where they differed: ${differ.join(', ')}; set_net ${into.name} where the joined net needs another (it now carries both nets' current)`);
  if (m.reroute.length) {
    const named = multiBoard(d) ? ` (${m.reroute.map((id) => `"${boardList(d).find((b) => b.id === id)?.name ?? id}"`).join(', ')})` : '';
    parts.push(`the router's copper${named} was routed for the nets before: route again`);
  }
  if (multiBoard(d)) {
    const now = boardsOf(into.id);
    if (now.size > 1 && now.size > wasOn.size) {
      const list = boardList(d).filter((b) => now.has(b.id)).map((b) => `"${b.name}"`);
      parts.push(`${into.name} is now on boards ${list.join(' and ')}: it crosses through a mated pin, or ERC.BOARD_CROSSING says it has none`);
    }
  }
  return { op: 'merge_nets', effect: parts.join('; '), ids: [into.id, from.id] };
}
