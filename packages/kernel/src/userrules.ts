/**
 * The user's own layout rules (set_rule, remove_rule) and their check: assertions stored on the
 * design and held on every board with the DRC, each break a RULE.* warning naming the rule and the
 * part. See docs/design/layout.md (User rules).
 */
import { parseAs, type BoardView, type Design, type Diagnostic, type EditOp, type OpResult, type UserRule } from '@4k7/schema';
import { cardOf, findNet, natCmp, nextId, reject } from './doc.ts';
import { padDepth, padDrop } from './drc.ts';
import { padPointDist } from './keep.ts';

type SetRuleOp = Extract<EditOp, { op: 'set_rule' }>;

const EPS = 0.005;
const invalid = (message: string): never => reject({ code: 'INVALID_OP', message });

/** set_rule: a new rule, or one replaced by its id. */
export function setRule(d: Design, op: SetRuleOp, by: 'user' | 'agent'): OpResult {
  if (op.id && !d.rules?.[op.id]) reject({ code: 'REF_UNKNOWN', message: `No rule ${op.id}.`, candidates: Object.keys(d.rules ?? {}) });
  if (op.kind === 'min_vias_per_pad' && op.count === undefined) invalid('min_vias_per_pad needs count: the vias each pad needs.');
  if (op.kind !== 'min_vias_per_pad' && op.count !== undefined) invalid(`${op.kind} takes no count.`);
  if (op.min_capacitance !== undefined && parseAs(op.min_capacitance, 'F') == null) invalid(`min_capacitance "${op.min_capacitance}" is no capacitance (e.g. "10uF").`);
  let net: string | undefined;
  if (op.net !== undefined) {
    const n = findNet(d, op.net);
    if (!n) reject({ code: 'REF_UNKNOWN', message: `No net ${op.net}.`, candidates: Object.values(d.nets).map((x) => x.name).sort(natCmp) });
    net = n!.id;
  }
  const id = op.id ?? nextId(d, 'rule');
  const r: UserRule = {
    id,
    kind: op.kind,
    ...(op.refs ? { refs: [...op.refs] } : {}),
    ...(op.min_capacitance !== undefined ? { minCapacitance: op.min_capacitance } : {}),
    ...(net ? { net } : {}),
    ...(op.count !== undefined ? { count: op.count } : {}),
    source: { type: by, ...(op.quote ? { quote: op.quote } : {}) },
  };
  (d.rules ??= {})[id] = r;
  return { op: op.op, effect: `${op.id ? 'changed' : 'added'} rule ${id}: ${ruleText(d, r)}`, ids: [id] };
}

/** remove_rule. */
export function removeRule(d: Design, id: string): OpResult {
  if (!d.rules?.[id]) reject({ code: 'REF_UNKNOWN', message: `No rule ${id}.`, candidates: Object.keys(d.rules ?? {}) });
  delete d.rules![id];
  if (!Object.keys(d.rules!).length) delete d.rules;
  return { op: 'remove_rule', effect: `removed rule ${id}`, ids: [id] };
}

/** A rule in words: "capacitors ≥ 10uF (C*): ≥ 3 vias per pad". */
export function ruleText(d: Design, r: UserRule): string {
  const who = [r.minCapacitance ? `capacitors ≥ ${r.minCapacitance}` : '', r.refs ? r.refs.join(', ') : '', r.net ? `pads on ${d.nets[r.net]?.name ?? r.net}` : ''].filter(Boolean).join(', ') || 'every part';
  return r.kind === 'min_vias_per_pad' ? `${who}: ≥ ${r.count} vias per pad to its plane` : `${who}: tracks enter pads along the long axis`;
}

/** Whether a rule holds this part (its refs and min_capacitance). */
function holds(d: Design, r: UserRule, part: BoardView['parts'][number]): boolean {
  const ref = part.refdes;
  if (r.refs && !r.refs.some((x) => ref === x || (ref.startsWith(x) && /^\d/.test(ref.slice(x.length))))) return false;
  const c = d.components[part.componentId];
  if (!c || c.dnp) return false;
  if (r.minCapacitance !== undefined) {
    if (cardOf(d, c.part)?.category !== 'capacitor') return false;
    const f = parseAs(c.params.capacitance, 'F');
    if (f == null || f < (parseAs(r.minCapacitance, 'F') ?? 0) - 1e-12) return false;
  }
  return true;
}

/**
 * Whether a track's end (`end`: 0 its start, 1 its end) comes into a rect pad it ends on through
 * one of its long sides: the edge its centre line crosses into the pad. Null: no entry (the whole
 * track lies in the pad) or the pad has no long axis.
 */
function sideEntry(pts: number[], p: BoardView['parts'][number]['pads'][number], end: 0 | 1): { x: number; y: number } | null {
  if (p.shape !== 'rect' || Math.abs(p.w - p.h) < 0.05) return null;
  const n = pts.length / 2;
  const at = (i: number): [number, number] => (end ? [pts[2 * i]!, pts[2 * i + 1]!] : [pts[2 * (n - 1 - i)]!, pts[2 * (n - 1 - i) + 1]!]);
  let k = n - 2;
  while (k >= 0 && padDepth(p, ...at(k)) > 0) k--;
  if (k < 0) return null;
  const [[ax, ay], [bx, by]] = [at(k), at(k + 1)];
  let [lo, hi] = [0, 1];
  for (let i = 0; i < 30; i++) {
    const m = (lo + hi) / 2;
    if (padDepth(p, ax + (bx - ax) * m, ay + (by - ay) * m) > 0) hi = m;
    else lo = m;
  }
  const [cx, cy] = [ax + (bx - ax) * hi, ay + (by - ay) * hi];
  // how far in from the left/right and the top/bottom edges the crossing lies: the nearer is the edge crossed
  const [ex, ey] = [p.w / 2 - Math.abs(cx - p.x), p.h / 2 - Math.abs(cy - p.y)];
  const side = p.w > p.h ? ey < ex - 1e-6 : ex < ey - 1e-6;
  return side ? { x: cx, y: cy } : null;
}

/**
 * Every break of the design's rules on this board (its focus): RULE.MIN_VIAS_PER_PAD,
 * RULE.TRACK_ENTRY_LONG_AXIS. `focus`: only the entries of these drawn tracks (by id), as the check
 * of a draw_track or edit_copper reads them.
 */
export function userRuleDrc(d: Design, b: BoardView, focus?: Set<string>): Diagnostic[] {
  const out: Diagnostic[] = [];
  const name = (id: string) => b.netNames[id] ?? d.nets[id]?.name ?? id;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  for (const r of Object.values(d.rules ?? {})) {
    const text = ruleText(d, r);
    const parts = b.parts.filter((p) => holds(d, r, p));
    const pads = (p: (typeof parts)[number]) => p.pads.filter((q) => q.netId && !q.npth && (!r.net || q.netId === r.net));
    if (r.kind === 'min_vias_per_pad') {
      if (focus) continue;
      const want = r.count ?? 1;
      for (const part of parts)
        for (const pad of pads(part)) {
          const drop = padDrop(b, part, pad, want);
          if (!drop || drop.vias >= want) continue;
          out.push({
            code: 'RULE.MIN_VIAS_PER_PAD',
            severity: 'warning',
            message: `${part.refdes}.${pad.number} (${name(pad.netId!)}) reaches the ${drop.plane} plane through ${drop.vias || 'no'} via${drop.vias === 1 ? '' : 's'} of its own; rule ${r.id} (${text}) asks for ${want}. Place them with add_vias kind drop (ref ${part.refdes}, pad ${pad.number}, count ${want}), or waive it.`,
            at: { x: r2(pad.x), y: r2(pad.y) },
            entities: [part.refdes],
          });
        }
    } else {
      for (const part of parts)
        for (const pad of pads(part))
          for (const t of focus ? (b.drawn?.tracks ?? []) : b.tracks) {
            if ((focus && !focus.has((t as { id?: string }).id ?? '')) || t.netId !== pad.netId || !(pad.drill || pad.layers.includes(t.layer))) continue;
            for (const end of [0, 1] as const) {
              const [x, y] = end ? [t.pts.at(-2)!, t.pts.at(-1)!] : [t.pts[0]!, t.pts[1]!];
              if (padPointDist(pad, x, y) > EPS) continue;
              const at = sideEntry(t.pts, pad, end);
              if (!at) continue;
              const id = (t as { id?: string }).id;
              out.push({
                code: 'RULE.TRACK_ENTRY_LONG_AXIS',
                severity: 'warning',
                message: `${id ? `Track ${id}` : 'A track'} (${name(t.netId)}, ${t.layer}) comes into ${part.refdes}.${pad.number} (${pad.w} × ${pad.h} mm) through its long side at ${r2(at.x)}, ${r2(at.y)}; rule ${r.id} (${text}) wants it in through a short end, along the pad's ${pad.w > pad.h ? 'x' : 'y'} axis. Draw its last piece along that axis (draw_track or edit_copper with a corner in line with the pad), or waive it.`,
                at: { x: r2(at.x), y: r2(at.y) },
                entities: id ? [id, part.refdes] : [part.refdes],
              });
            }
          }
    }
  }
  return out;
}
