import type { BoardView, Diagnostic, Track, Via } from '@4k7/schema';
import { polyLength } from './geom.ts';
import { natCmp } from './doc.ts';

/**
 * get_changes: what changed on one board between two looks at it, as numbers instead of two
 * pictures to compare: parts moved, turned, flipped, added or removed; tracks and vias added,
 * removed or changed (by id, with net and length); planes set or taken away; board findings
 * introduced and resolved by code. See docs/design/ops-api.md.
 */

/** Each list stops at this many entries; the rest are counted. */
export const CHANGES_CAP = 30;

/** One side of the comparison: the board as laid out, its copper with get_copper's ids, and whether that copper is known. */
export interface Look {
  b: BoardView;
  copper: { tracks: [Track, string][]; vias: [Via, string | undefined][] };
  /** The copper is the board's (drawn, or routed for this placement); false: the router's copper is out of date or not there. */
  routed: boolean;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const pose = (p: BoardView['parts'][number]) => ({ x_mm: r3(p.x), y_mm: r3(p.y), rot: p.rot, side: p.side, ...(p.parked ? { parked: true } : {}) });
/** The geometric keys tracks and vias are matched on before their ids (match). */
export const trackKey = (t: Track) => `${t.netId}|${t.layer}|${r3(t.width)}|${t.pts.map(r3).join(',')}`;
export const viaKey = (v: Via) => `${v.netId}|${r3(v.x)},${r3(v.y)}|${r3(v.drill)}/${r3(v.pad)}`;

/** Pairs equal entries of two lists by key; what is left on each side, with the same id on both: changed. The diff overlay draws from it too (diffoverlay.ts). */
export function match<T>(before: [T, string | undefined][], after: [T, string | undefined][], key: (x: T) => string) {
  const left = new Map<string, [T, string | undefined][]>();
  for (const e of before) left.set(key(e[0]), [...(left.get(key(e[0])) ?? []), e]);
  const added: [T, string | undefined][] = [];
  for (const e of after) {
    const same = left.get(key(e[0]));
    if (same?.length) same.shift();
    else added.push(e);
  }
  const removed = [...left.values()].flat();
  const addedById = new Map(added.flatMap((e) => (e[1] ? [[e[1], e] as const] : [])));
  const changed: { from: T; to: T; id: string }[] = [];
  const gone: typeof removed = [];
  for (const e of removed) {
    const now = e[1] ? addedById.get(e[1]) : undefined;
    if (now) {
      changed.push({ from: e[0], to: now[0], id: e[1]! });
      addedById.delete(e[1]!);
    } else gone.push(e);
  }
  return { added: added.filter((e) => !e[1] || addedById.has(e[1])), removed: gone, changed };
}

function capped<T>(name: string, list: T[], out: Record<string, unknown>) {
  if (!list.length) return;
  out[name] = list.slice(0, CHANGES_CAP);
  if (list.length > CHANGES_CAP) out[`${name}_more`] = `and ${list.length - CHANGES_CAP} more`;
}

/** The board findings that count (waived ones left out), by code. */
function findingCounts(ds: Diagnostic[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of ds) if (!x.waivedBy) m.set(x.code, (m.get(x.code) ?? 0) + 1);
  return m;
}

/** What changed from `before` (null: nothing was there, a board added since) to `after`; empty when nothing did. */
export function boardChanges(before: Look | null, after: Look, name: (netId: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // parts, by refdes
  const was = new Map((before?.b.parts ?? []).map((p) => [p.refdes, p]));
  const now = new Map(after.b.parts.map((p) => [p.refdes, p]));
  const parts: Record<string, unknown>[] = [];
  for (const [ref, p] of now) {
    const o = was.get(ref);
    if (!o) parts.push({ ref, change: 'added', to: pose(p) });
    else {
      const what = [
        ...(r3(o.x) !== r3(p.x) || r3(o.y) !== r3(p.y) ? ['moved'] : []),
        ...(o.rot !== p.rot ? ['turned'] : []),
        ...(o.side !== p.side ? ['flipped'] : []),
        ...(!!o.parked !== !!p.parked ? [p.parked ? 'parked' : 'unparked'] : []),
      ];
      if (what.length) parts.push({ ref, change: what.join(', '), from: pose(o), to: pose(p), ...(what.includes('moved') ? { moved_mm: r2(Math.hypot(p.x - o.x, p.y - o.y)) } : {}) });
    }
  }
  for (const [ref, o] of was) if (!now.has(ref)) parts.push({ ref, change: 'removed', from: pose(o) });
  parts.sort((a, b) => natCmp(a.ref as string, b.ref as string));
  capped('parts', parts, out);
  // copper: only where both sides' copper is known (a board without copper yet has none to compare)
  if (!after.routed && before?.routed && before.copper.tracks.length + before.copper.vias.length > 0) {
    out.copper = "not compared: the router's copper is not routed for this placement (route first)";
  } else {
    const t = match(before?.routed ? before.copper.tracks : [], after.routed ? after.copper.tracks : [], trackKey);
    const track = (x: Track, id: string | undefined) => ({ id, net: name(x.netId), layer: x.layer, width_mm: r3(x.width), length_mm: r2(polyLength(x.pts)) });
    capped('tracks', [
      ...t.added.map(([x, id]) => ({ change: 'added', ...track(x, id) })),
      ...t.removed.map(([x, id]) => ({ change: 'removed', ...track(x, id) })),
      ...t.changed.map(({ from, to, id }) => ({ change: 'changed', ...track(to, id), from_length_mm: r2(polyLength(from.pts)), ...(from.layer !== to.layer ? { from_layer: from.layer } : {}), ...(r3(from.width) !== r3(to.width) ? { from_width_mm: r3(from.width) } : {}) })),
    ], out);
    const v = match(before?.routed ? before.copper.vias : [], after.routed ? after.copper.vias : [], viaKey);
    const via = (x: Via, id: string | undefined) => ({ ...(id ? { id } : {}), net: name(x.netId), at: [r2(x.x), r2(x.y)] });
    capped('vias', [
      ...v.added.map(([x, id]) => ({ change: 'added', ...via(x, id) })),
      ...v.removed.map(([x, id]) => ({ change: 'removed', ...via(x, id) })),
      ...v.changed.map(({ from, to, id }) => ({ change: 'changed', ...via(to, id), from: [r2(from.x), r2(from.y)] })),
    ], out);
  }
  // planes: by net, layer, area and style
  const plane = (p: BoardView['planes'][number]) => `${name(p.netId)} on ${p.layer}${p.area ? ` in (${p.area.map(r2).join(', ')})` : ''}${p.style ? ` ${JSON.stringify(p.style)}` : ''}`;
  const pw = new Set((before?.b.planes ?? []).map(plane));
  const pn = new Set(after.b.planes.map(plane));
  capped('planes', [...[...pn].filter((p) => !pw.has(p)).map((p) => ({ change: 'added', plane: p })), ...[...pw].filter((p) => !pn.has(p)).map((p) => ({ change: 'removed', plane: p }))], out);
  // board findings by code: how many more (introduced) or fewer (resolved)
  const fw = findingCounts(before?.b.diagnostics ?? []);
  const fn = findingCounts(after.b.diagnostics);
  const introduced: Record<string, number> = {};
  const resolved: Record<string, number> = {};
  for (const code of [...new Set([...fw.keys(), ...fn.keys()])].sort()) {
    const d = (fn.get(code) ?? 0) - (fw.get(code) ?? 0);
    if (d > 0) introduced[code] = d;
    if (d < 0) resolved[code] = -d;
  }
  if (Object.keys(introduced).length || Object.keys(resolved).length) out.findings = { ...(Object.keys(introduced).length ? { introduced } : {}), ...(Object.keys(resolved).length ? { resolved } : {}) };
  return out;
}
