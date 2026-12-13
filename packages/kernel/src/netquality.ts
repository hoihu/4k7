import type { BoardView, Diagnostic, Track, Via } from '@4k7/schema';
import { ratsnest } from './board.ts';
import { stairAt } from './copperops.ts';
import { jogLength } from './drc.ts';
import { polyLength, segmentsOf } from './geom.ts';
import { natCmp } from './doc.ts';

/**
 * get_net_quality: per net of a board, how well its copper is drawn, as numbers the agent reads
 * after a copper edit instead of a board image: track length, detour against the pads' shortest
 * tree, vias, bends, pieces shorter than the width (DRAW.JOG), staircases, and the net's open board
 * findings by code. Worst first. See docs/design/ops-api.md.
 */

/** At most this many nets are listed; the rest are counted. */
export const NET_QUALITY_CAP = 40;

/** As DRAW.JOG's tolerance (drc.ts). */
const EPS = 0.005;

export interface NetQuality {
  net: string;
  length_mm: number;
  /** Track length over the pads' shortest tree (the ratsnest), 1 = straight; absent without a tree. */
  detour?: number;
  vias: number;
  bends: number;
  short_pieces: number;
  staircases: number;
  /** The net's open board findings (waived ones left out), by code. */
  findings: Record<string, number>;
}

/** The corners where a track turns (by more than about a degree). */
function bendsOf(pts: number[]): number {
  const segs = segmentsOf(pts).filter(([ax, ay, bx, by]) => Math.hypot(bx - ax, by - ay) > EPS);
  let n = 0;
  for (let i = 1; i < segs.length; i++) {
    const [a, b] = [segs[i - 1]!, segs[i]!];
    const [ux, uy, vx, vy] = [a[2] - a[0], a[3] - a[1], b[2] - b[0], b[3] - b[1]];
    if (Math.abs(ux * vy - uy * vx) / (Math.hypot(ux, uy) * Math.hypot(vx, vy)) > 0.02 || ux * vx + uy * vy < 0) n++;
  }
  return n;
}

/** Pieces shorter than the track's width, as DRAW.JOG counts them (a track of one piece has none). */
function shortPieces(t: Track): number {
  const segs = segmentsOf(t.pts);
  if (segs.length < 2) return 0;
  return segs.filter(([ax, ay, bx, by]) => Math.hypot(bx - ax, by - ay) < jogLength(t.width) - EPS).length;
}

function staircases(pts: number[]): number {
  let n = 0;
  for (let i = stairAt(pts); i >= 0; i = stairAt(pts, i + 1)) n++;
  return n;
}

/**
 * The report for board `b`: its copper with the ids get_copper gives it, `netIds` the nets to
 * report (null: every net with copper that is not a supply or a plane's, `signal`).
 */
export function netQuality(
  b: BoardView,
  copper: { tracks: [Track, string][]; vias: [Via, string | undefined][] },
  netIds: Set<string> | null,
  signal: (netId: string) => boolean,
  name: (netId: string) => string,
): { nets: NetQuality[]; more?: string } {
  const planes = new Set(b.planes.map((pl) => pl.netId));
  const withCopper = new Set([...copper.tracks.map(([t]) => t.netId), ...copper.vias.map(([v]) => v.netId)]);
  const nets = netIds ?? new Set([...withCopper].filter((n) => signal(n) && !planes.has(n)));
  const tree = new Map<string, number>();
  for (const l of ratsnest(b.parts.filter((p) => !p.parked))) if (nets.has(l.netId)) tree.set(l.netId, (tree.get(l.netId) ?? 0) + Math.hypot(l.x2 - l.x1, l.y2 - l.y1));
  // a finding belongs to the nets of the copper it names by id, or the net it names ("net:GND")
  const netOfId = new Map<string, string>([...copper.tracks.map(([t, id]) => [id, t.netId] as [string, string]), ...copper.vias.flatMap(([v, id]) => (id ? [[id, v.netId] as [string, string]] : []))]);
  const byName = new Map([...nets].map((n) => [name(n), n]));
  const found = new Map<string, Record<string, number>>();
  for (const x of b.diagnostics as Diagnostic[]) {
    if (x.waivedBy) continue;
    const of = new Set(x.entities.flatMap((e) => (netOfId.has(e) ? [netOfId.get(e)!] : e.startsWith('net:') && byName.has(e.slice(4)) ? [byName.get(e.slice(4))!] : [])));
    for (const n of of) {
      if (!nets.has(n)) continue;
      const f = found.get(n) ?? {};
      f[x.code] = (f[x.code] ?? 0) + 1;
      found.set(n, f);
    }
  }
  const r = (v: number, k = 1000) => Math.round(v * k) / k;
  const out: NetQuality[] = [...nets].map((n) => {
    const tracks = copper.tracks.map(([t]) => t).filter((t) => t.netId === n);
    const len = tracks.reduce((s, t) => s + polyLength(t.pts), 0);
    const span = tree.get(n) ?? 0;
    return {
      net: name(n),
      length_mm: r(len),
      ...(span > 0 && len > 0 ? { detour: r(len / span, 100) } : {}),
      vias: copper.vias.filter(([v]) => v.netId === n).length,
      bends: tracks.reduce((s, t) => s + bendsOf(t.pts), 0),
      short_pieces: tracks.reduce((s, t) => s + shortPieces(t), 0),
      staircases: tracks.reduce((s, t) => s + staircases(t.pts), 0),
      findings: found.get(n) ?? {},
    };
  });
  // worst first: findings, short pieces and staircases, then vias, then the detour
  const issues = (q: NetQuality) => Object.values(q.findings).reduce((s, v) => s + v, 0) + q.short_pieces + q.staircases;
  out.sort((a, b) => issues(b) - issues(a) || b.vias - a.vias || (b.detour ?? 1) - (a.detour ?? 1) || natCmp(a.net, b.net));
  const more = out.length - NET_QUALITY_CAP;
  return { nets: out.slice(0, NET_QUALITY_CAP), ...(more > 0 ? { more: `and ${more} more: narrow with nets` } : {}) };
}
