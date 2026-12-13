/**
 * Checks of the board against the manufacturer's limits (the fab profile): what the design rules
 * cannot guarantee by themselves because it comes from parts, holes, per-net widths or the board
 * size. Placement checks need no routing; copper checks (tracks, vias) run with the route.
 */
import { buttCorners, fabRuleIssues, holeToCopper, insidePolygon, MASK_MARGIN, trackPieces } from '@4k7/schema';
import type { Diagnostic, BoardPad, BoardView, CopperLayer, Via, ZoneShape } from '@4k7/schema';
import { copperName, padGap, padShape, shapeGap, type Shape } from './drc.ts';
import { natCmp } from './doc.ts';
import { idOf, r3, segDist, segSegDist } from './geom.ts';

interface Hole {
  x: number;
  y: number;
  d: number;
  /** A slot: half its centre line's length along x and y (it runs from x − hx, y − hy to x + hx, y + hy). */
  hx: number;
  hy: number;
  what: string;
  via: boolean;
  part?: string;
  /** What the finding names besides the parts: the via's id, or its group's and the part of the pad the group is at. */
  ids?: string[];
  /** Its net's id (a pad on no net has none), and the pad it is the hole of. */
  net?: string;
  pad?: BoardPad;
  npth?: boolean;
}

const EPS = 0.001;
const mm = (v: number) => `${Math.round(v * 1000) / 1000} mm`;

/**
 * A via as the findings name it, with where it stands: "via v3 (GND) at 82, 119.9", "via GND of
 * group g2 (in U1.EP) at …". `ids`: the router's vias by the ids get_copper lists them with (drawn ones carry theirs).
 */
function viaHole(b: BoardView, v: Via, ids?: Map<Via, string>): Hole {
  const id = idOf(v) ?? ids?.get(v);
  const net = b.netNames[v.netId] ?? v.netId;
  // (a group's via at a pad: its thermal vias in the pad, or a drop beside it)
  const inPad = v.inPad ? b.parts.flatMap((p) => p.pads.filter((q) => Math.abs(q.x - v.x) <= q.w / 2 && Math.abs(q.y - v.y) <= q.h / 2).map((q) => `${p.refdes}.${q.number}`))[0] : undefined;
  const pad = inPad ?? (v.group ? b.viaGroups.find((g) => g.id === v.group)?.pad : undefined);
  const group = v.group ? ` of group ${v.group}${pad ? ` (${inPad ? 'in' : 'beside'} ${pad})` : ''}` : '';
  const what = `${id ? `via ${id} (${net})` : `via ${net}`}${group} at ${r3(v.x)}, ${r3(v.y)}`;
  const named = [id ?? v.group, pad?.slice(0, pad.lastIndexOf('.'))].filter((x): x is string => !!x);
  return { x: v.x, y: v.y, d: v.drill, hx: 0, hy: 0, what, via: true, net: v.netId, ...(named.length ? { ids: named } : {}) };
}

function holes(b: BoardView, vias: boolean, ids?: Map<Via, string>): Hole[] {
  const out: Hole[] = [];
  for (const p of b.parts) {
    for (const q of p.pads) {
      if (!q.drill) continue;
      const [hx, hy] = q.slot ? [(q.slot.w - q.drill) / 2, (q.slot.h - q.drill) / 2] : [0, 0];
      out.push({ x: q.x, y: q.y, d: q.drill, hx, hy, what: `${p.refdes}.${q.number}`, via: false, part: p.refdes, pad: q, ...(q.netId ? { net: q.netId } : {}), ...(q.npth ? { npth: true } : {}) });
    }
  }
  if (vias) for (const v of b.vias) out.push(viaHole(b, v, ids));
  return out;
}

/** Hole walls thinner than the fab's limit; `viaPairs` = only pairs where a via is involved (the rest was checked at placement). */
function spacing(b: BoardView, viaPairs: boolean, ids?: Map<Via, string>): Diagnostic[] {
  const l = b.fab!.limits;
  const out: Diagnostic[] = [];
  const hs = holes(b, viaPairs, ids).sort((p, q) => p.x - q.x);
  const seen = new Set<string>();
  const widest = Math.max(l.holeToHole ?? 0, l.padHoleToHole ?? 0);
  if (!widest) return out;
  const biggest = Math.max(0, ...hs.map((x) => x.d + 2 * x.hx));
  for (let i = 0; i < hs.length; i++) {
    const A = hs[i]!;
    for (let j = i + 1; j < hs.length; j++) {
      const B = hs[j]!;
      if (B.x - A.x - (A.d + 2 * A.hx + biggest) / 2 >= widest) break;
      if (viaPairs && !A.via && !B.via) continue;
      const min = A.via && B.via ? l.holeToHole : (l.padHoleToHole ?? l.holeToHole);
      if (min === undefined) continue;
      const wall = segSegDist(A.x - A.hx, A.y - A.hy, A.x + A.hx, A.y + A.hy, B.x - B.hx, B.y - B.hy, B.x + B.hx, B.y + B.hy) - (A.d + B.d) / 2;
      if (wall >= min - EPS) continue;
      const key = A.part && A.part === B.part ? `${A.part}` : `${A.what}|${B.what}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const same = !!A.part && A.part === B.part;
      out.push({
        code: 'DRC.FAB_HOLE_SPACING',
        // between pads of one part the footprint decides: worth knowing, not the layout's to fix
        severity: same ? 'warning' : 'error',
        message: `${A.what} and ${B.what}: ${mm(Math.max(0, wall))} of material between the holes (${b.fab!.house} needs ${mm(min)}).`,
        at: { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 },
        entities: [...new Set([A.part, B.part, ...(A.ids ?? []), ...(B.ids ?? [])].filter((x): x is string => !!x))],
      });
    }
  }
  return out;
}

/**
 * Solder-mask webs thinner than the fab's minimum. The mask opens 0.05 mm past each pad; what is
 * left between two openings is the web, and a house cannot hold one thinner than its limit (it
 * drops the web, and the two pads share one opening: solder bridges). Pads of one net are let be
 * (they join anyway). Between pads of one part the footprint decides (a warning); between parts
 * the layout does (an error). One finding per pair of parts, at its narrowest web (of equal ones the
 * lowest pin numbers, so a turned part names the same pair). The message gives what was measured and,
 * inside a footprint, how many other pairs are too thin and the part's typical neighbour gap, so a
 * one-off stands out from a footprint whose every pair is too close (docs/design/fab-rules.md).
 */
function maskWebs(b: BoardView): Diagnostic[] {
  const min = b.fab!.limits.maskBridge;
  if (min === undefined) return [];
  type Pad = { p: string; q: BoardPad };
  const pads: Pad[] = b.parts.flatMap((p) => p.pads.filter((q) => !q.npth).map((q) => ({ p: p.refdes, q })));
  pads.sort((a, c) => a.q.x - c.q.x);
  const reach = Math.max(0, ...pads.map((a) => a.q.w)) + min + 2 * MASK_MARGIN;
  // (a through-hole pad is open on both sides; the inner layers have no mask)
  const faces = (q: BoardPad): CopperLayer[] => (q.drill ? ['F.Cu', 'B.Cu'] : q.layers.filter((l) => l === 'F.Cu' || l === 'B.Cu'));
  const name = (a: Pad) => `${a.p}.${a.q.number}`;
  const worst = new Map<string, { gap: number; a: Pad; c: Pad; n: number }>();
  for (let i = 0; i < pads.length; i++) {
    const A = pads[i]!;
    for (let j = i + 1; j < pads.length; j++) {
      const C = pads[j]!;
      if (C.q.x - A.q.x > reach) break; // sweep on x
      if (A.q.netId && A.q.netId === C.q.netId) continue;
      if (!faces(A.q).some((l) => faces(C.q).includes(l))) continue;
      const gap = padGap(A.q, C.q);
      if (gap - 2 * MASK_MARGIN >= min - EPS) continue;
      const [a, c] = natCmp(name(A), name(C)) <= 0 ? [A, C] : [C, A];
      const key = [A.p, C.p].sort().join('|');
      const w = worst.get(key);
      const n = (w?.n ?? 0) + 1;
      if (!w || gap < w.gap - EPS || (gap <= w.gap + EPS && natCmp(`${name(a)} ${name(c)}`, `${name(w.a)} ${name(w.c)}`) < 0)) worst.set(key, { gap, a, c, n });
      else w.n = n;
    }
  }
  const out: Diagnostic[] = [];
  for (const { gap, a, c, n } of worst.values()) {
    const same = a.p === c.p;
    const pad = (x: Pad) => `${x.q.w} × ${x.q.h} mm at ${r3(x.q.x)}, ${r3(x.q.y)}`;
    let why = ' Move the parts apart.';
    if (same) {
      const typical = rowGap(b.parts.find((p) => p.refdes === a.p)!.pads, a.q, c.q);
      const odd = typical !== undefined && typical > gap + EPS;
      const rest = typical === undefined ? '' : ` ${a.p}'s other neighbouring pads in a row are typically ${mm(typical)} apart${odd ? ': this pair is closer than the rest.' : '.'}`;
      const more = n > 1 ? ` ${n - 1} more pair${n > 2 ? 's' : ''} of ${a.p} ${n > 2 ? 'are' : 'is'} below ${mm(min)} of web too.` : '';
      why = `${rest}${more} ${odd ? 'Check these two pads in the footprint.' : 'The footprint sets that spacing: narrower pads fix it (set_footprint).'}`;
    }
    out.push({
      code: 'DRC.FAB_MASK_WEB',
      severity: same ? 'warning' : 'error',
      message: `${name(a)} and ${name(c)}: ${mm(Math.max(0, gap - 2 * MASK_MARGIN))} of solder mask between the pad openings (${b.fab!.house} holds ${mm(min)}). The pads (${pad(a)}; ${pad(c)}) are ${mm(gap)} of copper apart and the mask opens ${mm(MASK_MARGIN)} past each pad, so the web is dropped and the two pads share one opening, which bridges in reflow.${why}`,
      at: { x: (a.q.x + c.q.x) / 2, y: (a.q.y + c.q.y) / 2 },
      entities: [...new Set([a.p, c.p])],
    });
  }
  return out;
}

/**
 * The median copper gap between neighbouring pads in a row of a part: each pad and the nearest pad of
 * the same size with its centre in line, leaving out the pair `x`–`y`; undefined when there is no other.
 * (A pair of mutual neighbours counts twice, which leaves the median as it is.)
 */
function rowGap(pads: BoardPad[], x: BoardPad, y: BoardPad): number | undefined {
  const gaps: number[] = [];
  for (const A of pads) {
    let best: { d: number; C: BoardPad } | undefined;
    for (const C of pads) {
      if (C === A || C.w !== A.w || C.h !== A.h || (Math.abs(A.x - C.x) > EPS && Math.abs(A.y - C.y) > EPS)) continue;
      const d = Math.hypot(A.x - C.x, A.y - C.y);
      if (!best || d < best.d) best = { d, C };
    }
    if (!best || (A === x && best.C === y) || (A === y && best.C === x)) continue;
    gaps.push(padGap(A, best.C));
  }
  if (!gaps.length) return undefined;
  gaps.sort((u, v) => u - v);
  return gaps[Math.floor(gaps.length / 2)];
}

/**
 * Layers, board size, rules, component holes and rings, mask webs, silkscreen lines and text: everything known at placement.
 * `board`: the board's name, the entity of the findings about the whole board; `several`: the design has other boards (the message names it).
 */
export function fabPlacementDrc(b: BoardView, board: string, several = false): Diagnostic[] {
  const fab = b.fab;
  if (!fab) return [];
  const l = fab.limits;
  const who = `${fab.house} ${fab.tier}`;
  const out: Diagnostic[] = [];

  const layerCount = b.layers.length as 2 | 4;
  if (!fab.layers.includes(layerCount)) {
    // the board is the entity: a board made so on purpose is waived (add_waiver), on that board only (docs/design/fab-rules.md)
    const how = several
      ? `Choose a tier made with ${layerCount} layers for this board: set_fab_profile board: "${board}" (a tier of the same house; the other boards keep theirs).`
      : 'Choose another tier with set_fab_profile.';
    out.push({ code: 'DRC.FAB_LAYERS', severity: 'error', message: `${several ? `Board "${board}": ` : ''}${who} is not made with ${layerCount} layers (${fab.layers.join(' or ')}). ${how}`, entities: [board] });
  }
  for (const i of fabRuleIssues(b.rules, fab, layerCount)) {
    out.push({ code: 'DRC.FAB_RULES', severity: 'error', message: `The ${i.rule} rule (${mm(i.value)}) is below ${fab.house}'s limit (${mm(i.min)}); raise it with set_board.`, entities: [] });
  }

  const [w, h] = [b.outline.w, b.outline.h];
  const [lo, hi] = [Math.min(w, h), Math.max(w, h)];
  const small = l.minBoard && (lo < Math.min(...l.minBoard) - EPS || hi < Math.max(...l.minBoard) - EPS);
  const big = l.maxBoard && (lo > Math.min(...l.maxBoard) + EPS || hi > Math.max(...l.maxBoard) + EPS);
  if (small || big) {
    const lim = small ? l.minBoard! : l.maxBoard!;
    out.push({ code: 'DRC.FAB_BOARD_SIZE', severity: 'error', message: `The board (${w} × ${h} mm) is ${small ? 'smaller' : 'larger'} than ${who} makes (${small ? 'min' : 'max'} ${lim[0]} × ${lim[1]} mm).`, entities: [] });
  }
  // the panel is what goes through the machines: its size and its holes
  if (b.panel) {
    const [pw, ph] = [b.panel.w, b.panel.h];
    if (l.maxBoard && (Math.min(pw, ph) > Math.min(...l.maxBoard) + EPS || Math.max(pw, ph) > Math.max(...l.maxBoard) + EPS)) {
      out.push({ code: 'PANEL.SIZE', severity: 'error', message: `The panel (${pw} × ${ph} mm) is larger than ${who} makes (max ${l.maxBoard[0]} × ${l.maxBoard[1]} mm); use fewer copies (set_panel).`, entities: ['panel'] });
    }
    const hole = b.panel.settings.tab.hole;
    if (l.npthDrill !== undefined && hole < l.npthDrill - EPS) {
      out.push({ code: 'PANEL.HOLE', severity: 'error', message: `The mouse-bite holes (Ø${mm(hole)}) are smaller than ${who}'s smallest non-plated hole (${mm(l.npthDrill)}); set_panel hole_mm.`, entities: ['panel'] });
    }
  }

  const flagged = new Set<string>();
  for (const p of b.parts) {
    for (const q of p.pads) {
      if (!q.drill) continue;
      const at = { x: q.x, y: q.y };
      const hole = q.npth ? l.npthDrill : l.pthDrill;
      const kind = q.npth ? 'non-plated' : 'plated';
      if (hole !== undefined && q.drill < hole - EPS && !flagged.has(`${p.refdes}|drill`)) {
        flagged.add(`${p.refdes}|drill`);
        out.push({ code: 'DRC.FAB_HOLE', severity: 'error', message: `${p.refdes}.${q.number}: the ${kind} hole ${mm(q.drill)} is below ${fab.house}'s smallest (${mm(hole)}).`, at, entities: [p.refdes] });
      }
      if (!q.npth && l.annularRing !== undefined) {
        const ring = q.slot ? Math.min(q.w - q.slot.w, q.h - q.slot.h) / 2 : (Math.min(q.w, q.h) - q.drill) / 2;
        if (ring < l.annularRing - EPS && !flagged.has(`${p.refdes}|ring`)) {
          flagged.add(`${p.refdes}|ring`);
          out.push({ code: 'DRC.FAB_RING', severity: 'error', message: `${p.refdes}.${q.number}: annular ring ${mm(Math.max(0, ring))} is below ${fab.house}'s minimum (${mm(l.annularRing)}); a bigger pad (set_footprint) or a smaller drill fixes it.`, at, entities: [p.refdes] });
        }
      }
    }
  }
  out.push(...spacing(b, false));
  out.push(...maskWebs(b));

  if (l.silkHeight !== undefined) {
    // text graphics: the shorter side of the text's box is its height (a line of text, turned 0 or 90°)
    for (const g of b.graphics) {
      const th = Math.min(g.bounds[2] - g.bounds[0], g.bounds[3] - g.bounds[1]);
      if (g.text && g.text.trim().length > 1 && th < l.silkHeight - EPS) {
        out.push({ code: 'DRC.FAB_SILK_TEXT', severity: 'warning', message: `Silkscreen text ${g.id} ("${g.text}") is ${mm(th)} high; ${fab.house} prints ${mm(l.silkHeight)} at the smallest; use edit_graphic to enlarge it.`, entities: [g.id] });
      }
    }
  }

  if (l.silkWidth !== undefined) {
    for (const g of b.graphics) {
      if (g.mode === 'outline' && g.line < l.silkWidth - EPS) {
        out.push({ code: 'DRC.FAB_SILK', severity: 'warning', message: `Silkscreen graphic ${g.id}: the ${mm(g.line)} line is thinner than ${fab.house} prints (${mm(l.silkWidth)}); use edit_graphic to thicken it.`, entities: [g.id] });
      }
    }
  }
  return out;
}

/** Track widths, via sizes and hole spacing around vias, once the board is routed. `ids`: the router's vias by the ids get_copper lists them with. */
export function fabCopperDrc(b: BoardView, ids?: Map<Via, string>): Diagnostic[] {
  const fab = b.fab;
  if (!fab) return [];
  const l = fab.limits;
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const t of b.tracks) {
    // (a filled polygon, draw_polygon, has no width: its outline is drawn 0 wide)
    if (t.width >= l.track - EPS || t.fill) continue;
    const name = b.netNames[t.netId] ?? t.netId;
    const key = `${name}|${t.width}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ code: 'DRC.FAB_TRACK', severity: 'error', message: `Track ${name} is ${mm(t.width)} wide; ${fab.house} makes ${mm(l.track)} at the narrowest.`, at: { x: t.pts[0]!, y: t.pts[1]! }, entities: [] });
  }
  for (const v of b.vias) {
    const key = `via|${v.drill}|${v.pad}`;
    if (seen.has(key)) continue;
    if ((l.viaDrill !== undefined && v.drill < l.viaDrill - EPS) || (l.viaPad !== undefined && v.pad < l.viaPad - EPS)) {
      seen.add(key);
      out.push({ code: 'DRC.FAB_VIA', severity: 'error', message: `Vias ${mm(v.drill)} drill / ${mm(v.pad)} pad are below ${fab.house}'s smallest (${l.viaDrill !== undefined ? mm(l.viaDrill) : '–'} / ${l.viaPad !== undefined ? mm(l.viaPad) : '–'}).`, at: { x: v.x, y: v.y }, entities: [] });
    }
  }
  // the ring of every via, (pad − drill) / 2, on every layer
  const ring = l.viaRing;
  if (ring !== undefined) {
    for (const v of b.vias) {
      const has = (v.pad - v.drill) / 2;
      if (has >= ring - 1e-9) continue;
      const id = idOf(v);
      out.push({ code: 'DRC.FAB_VIA_RING', severity: 'error', message: `${copperName(b, 'via', v)} at ${mm(v.x)}, ${mm(v.y)}: ${mm(v.drill)} drill / ${mm(v.pad)} pad leave a ${mm(Math.max(0, has))} copper ring; ${fab.house} needs ${mm(ring)} (pad at least ${mm(v.drill + 2 * ring)}).`, at: { x: v.x, y: v.y }, entities: id ? [id] : [] });
    }
  }
  // thermal-relief spokes are copper too
  for (const z of b.zones) {
    const w = Math.min(Infinity, ...(z.shape?.adds ?? []).map((a) => a.w));
    if (w < l.track - EPS) out.push({ code: 'DRC.FAB_SPOKE', severity: 'error', message: `The thermal spokes of ${b.netNames[z.netId] ?? z.netId} on ${z.layer} are ${mm(w)} wide; ${fab.house} makes ${mm(l.track)} at the narrowest (set_plane_style spoke_mm).`, entities: [] });
  }
  out.push(...spacing(b, true, ids));
  out.push(...filledVias(b));
  return out;
}

/** Filled and capped vias (via-in-pad) against the house's limits for them: hole range, ring, wall to other holes. */
function filledVias(b: BoardView): Diagnostic[] {
  const f = b.fab!.limits.filledVia;
  if (!f) return [];
  const out: Diagnostic[] = [];
  const hs = holes(b, true);
  const base = hs.length - b.vias.length;
  b.vias.forEach((v, i) => {
    if (!v.fill) return;
    const id = idOf(v);
    const name = copperName(b, 'via', v);
    const why: string[] = [];
    if (v.drill < f.minDrill - EPS || v.drill > f.maxDrill + EPS) why.push(`its ${mm(v.drill)} hole is outside ${mm(f.minDrill)}–${mm(f.maxDrill)}`);
    if ((v.pad - v.drill) / 2 < f.ring - EPS) why.push(`its ring ${mm(Math.max(0, (v.pad - v.drill) / 2))} is below ${mm(f.ring)}`);
    // (holes() lists the pads' holes, then the vias in order: a pair of filled vias is reported by the later one)
    const self = base + i;
    const wall = (h: Hole) => segSegDist(h.x - h.hx, h.y - h.hy, h.x + h.hx, h.y + h.hy, v.x, v.y, v.x, v.y) - (h.d + v.drill) / 2;
    const near = hs.find((h, j) => j !== self && !(j > self && b.vias[j - base]!.fill) && wall(h) < f.holeToHole - EPS);
    if (near) why.push(`${mm(Math.max(0, wall(near)))} from the hole of ${near.what} (needs ${mm(f.holeToHole)})`);
    if (why.length) out.push({ code: 'DRC.FAB_VIA_FILL', severity: 'error', message: `${name} is filled and capped, but ${why.join('; ')} (${b.fab!.house}'s limits for filled vias).`, at: { x: v.x, y: v.y }, entities: id ? [id] : [] });
  });
  return out;
}

/** A hole as a capsule: its centre line and radius. */
type Capsule = { ax: number; ay: number; bx: number; by: number; r: number };

/** Whether a point is in a cut of a plane's shape (where its copper is taken out). */
function inCut(c: ZoneShape['cuts'][number], x: number, y: number): boolean {
  if (c.k === 'circle') return Math.hypot(x - c.x, y - c.y) <= c.d / 2;
  if (c.k === 'rect') return x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h;
  if (c.k === 'poly') return insidePolygon(c.pts, x, y) >= 0;
  return strokeDist(c.pts, x, y) <= c.w / 2;
}

function strokeDist(pts: number[], x: number, y: number): number {
  if (pts.length === 2) return Math.hypot(x - pts[0]!, y - pts[1]!);
  let d = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) d = Math.min(d, segDist(pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!)(x, y));
  return d;
}

const cutBox = (c: ZoneShape['cuts'][number]): [number, number, number, number] => {
  if (c.k === 'circle') return [c.x - c.d / 2, c.y - c.d / 2, c.x + c.d / 2, c.y + c.d / 2];
  if (c.k === 'rect') return [c.x, c.y, c.x + c.w, c.y + c.h];
  const xs = c.pts.filter((_, i) => i % 2 === 0);
  const ys = c.pts.filter((_, i) => i % 2 === 1);
  const g = c.k === 'stroke' ? c.w / 2 : 0;
  return [Math.min(...xs) - g, Math.min(...ys) - g, Math.max(...xs) + g, Math.max(...ys) + g];
};

/**
 * How near a plane's copper (its exact shape: the outline, less the cuts, with the spokes drawn
 * back, as the Gerber writes it) comes to a hole's wall, looked for out to `reach` from it along
 * rays from the wall every 4°, 5 µm apart; Infinity when nothing is that near.
 */
function planeGap(sh: ZoneShape, h: Capsule, reach: number): number {
  const box: [number, number, number, number] = [Math.min(h.ax, h.bx) - h.r - reach, Math.min(h.ay, h.by) - h.r - reach, Math.max(h.ax, h.bx) + h.r + reach, Math.max(h.ay, h.by) + h.r + reach];
  const hits = (b: [number, number, number, number]) => b[0] <= box[2] && b[2] >= box[0] && b[1] <= box[3] && b[3] >= box[1];
  const [x0, y0, x1, y1] = sh.outline;
  const adds = sh.adds.filter((a) => hits(cutBox({ k: 'stroke', pts: a.pts, w: a.w })));
  if (!hits([x0, y0, x1, y1]) && !adds.length) return Infinity;
  const cuts = sh.cuts.filter((c) => hits(cutBox(c)));
  // (most often one round cut takes the whole reach out)
  const far = h.r + reach;
  if (!adds.length && cuts.some((c) => c.k === 'circle' && Math.hypot(h.ax - c.x, h.ay - c.y) + Math.hypot(h.bx - h.ax, h.by - h.ay) + far <= c.d / 2)) return Infinity;
  const copper = (x: number, y: number) =>
    adds.some((a) => strokeDist(a.pts, x, y) <= a.w / 2) || (x >= x0 && x <= x1 && y >= y0 && y <= y1 && (!sh.clip || insidePolygon(sh.clip, x, y) > 0) && !cuts.some((c) => inCut(c, x, y)));
  const wall = segDist(h.ax, h.ay, h.bx, h.by);
  const len = Math.hypot(h.bx - h.ax, h.by - h.ay);
  const along = Math.max(1, Math.ceil(len / 0.1));
  let gap = Infinity;
  for (let k = 0; k <= (len ? along : 0); k++) {
    const [cx, cy] = [h.ax + ((h.bx - h.ax) * k) / along, h.ay + ((h.by - h.ay) * k) / along];
    for (let a = 0; a < 90; a++) {
      const [nx, ny] = [Math.cos((a * Math.PI) / 45), Math.sin((a * Math.PI) / 45)];
      for (let s = 0; s <= reach + 1e-9; s += 0.005) {
        const [x, y] = [cx + nx * (h.r + s), cy + ny * (h.r + s)];
        if (!copper(x, y)) continue;
        gap = Math.min(gap, Math.max(0, wall(x, y) - h.r));
        break;
      }
    }
  }
  return gap;
}

/**
 * Plated holes (vias and component pins) whose wall comes nearer to copper not joined to them than
 * the fab allows (holeToCopper): tracks, vias and pads of other nets on every layer, and the planes
 * and pours as they are filled. The fab drills after it etches; a hole that near drifts into the
 * other copper. The same distances as the production-file check (FAB.HOLE_COPPER), on the design's
 * own geometry, so the finding shows before the files are made; with no fab profile, 0.25 mm as
 * there. One finding per hole, at its nearest copper (the layers listed). `ids`: the router's vias
 * by the ids get_copper lists them with. See docs/design/fab-rules.md.
 */
export function holeCopperDrc(b: BoardView, ids?: Map<Via, string>): Diagnostic[] {
  const l = b.fab?.limits;
  const house = b.fab?.house ?? 'the fab';
  type Cu = { net: string; shape: Shape; bb: [number, number, number, number]; what: string; pad?: BoardPad; part?: string; id?: string };
  // other copper by layer, in 2 mm cells
  const CELL = 2;
  const cells = new Map<string, Cu[]>();
  const put = (layer: string, c: Cu) => {
    for (let i = Math.floor(c.bb[0] / CELL); i <= Math.floor(c.bb[2] / CELL); i++)
      for (let j = Math.floor(c.bb[1] / CELL); j <= Math.floor(c.bb[3] / CELL); j++) {
        const k = `${layer}|${i}|${j}`;
        (cells.get(k) ?? cells.set(k, []).get(k)!).push(c);
      }
  };
  for (const p of b.parts) {
    for (const q of p.pads) {
      const net = q.netId ? (b.netNames[q.netId] ?? q.netId) : 'not connected';
      const c: Cu = { net: q.netId ?? `nc:${p.refdes}.${q.number}`, shape: padShape(q), bb: [q.x - q.w / 2, q.y - q.h / 2, q.x + q.w / 2, q.y + q.h / 2], what: `pad ${p.refdes}.${q.number} (${net})`, pad: q, part: p.refdes };
      for (const layer of q.drill ? b.layers : q.layers) put(layer, c);
    }
  }
  for (const t of b.tracks) {
    const r = t.width / 2;
    const id = idOf(t) ? { id: idOf(t) } : {};
    // a square end (Track.caps) as the four-cornered piece it is (trackPieces), as copperDrc has it
    const { round, butt, poly } = trackPieces(t);
    for (let i = 0; i + 3 < round.length; i += 2) {
      const [ax, ay, bx, by] = [round[i]!, round[i + 1]!, round[i + 2]!, round[i + 3]!];
      put(t.layer, { net: t.netId, shape: { kind: 'seg', ax, ay, bx, by, r }, bb: [Math.min(ax, bx) - r, Math.min(ay, by) - r, Math.max(ax, bx) + r, Math.max(ay, by) + r], what: copperName(b, 'track', t), ...id });
    }
    for (const pts of [...butt.map((sq) => buttCorners(sq, t.width)), ...poly]) {
      const xs = pts.filter((_, i) => i % 2 === 0);
      const ys = pts.filter((_, i) => i % 2 === 1);
      put(t.layer, { net: t.netId, shape: { kind: 'poly', pts }, bb: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], what: copperName(b, 'track', t), ...id });
    }
  }
  for (const v of b.vias) {
    const r = v.pad / 2;
    const c: Cu = { net: v.netId, shape: { kind: 'seg', ax: v.x, ay: v.y, bx: v.x, by: v.y, r }, bb: [v.x - r, v.y - r, v.x + r, v.y + r], what: copperName(b, 'via', v), ...((idOf(v) ?? ids?.get(v)) ? { id: idOf(v) ?? ids?.get(v) } : {}) };
    for (const layer of b.layers) put(layer, c);
  }
  const out: Diagnostic[] = [];
  for (const h of holes(b, true, ids)) {
    if (h.npth) continue;
    const hole: Capsule = { ax: h.x - h.hx, ay: h.y - h.hy, bx: h.x + h.hx, by: h.y + h.hy, r: h.d / 2 };
    const holeShape: Shape = { kind: 'seg', ...hole };
    const found: { layer: CopperLayer; gap: number; need: number; what: string; part?: string; id?: string }[] = [];
    for (const layer of b.layers) {
      const need = holeToCopper(l, !h.via, layer.startsWith('In'));
      const reach = hole.r + need;
      const [x0, y0, x1, y1] = [Math.min(hole.ax, hole.bx) - reach, Math.min(hole.ay, hole.by) - reach, Math.max(hole.ax, hole.bx) + reach, Math.max(hole.ay, hole.by) + reach];
      let near: (typeof found)[number] | undefined;
      const seen = new Set<Cu>();
      for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++)
        for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++)
          for (const c of cells.get(`${layer}|${i}|${j}`) ?? []) {
            if (seen.has(c) || (h.pad && c.pad === h.pad) || (h.net && c.net === h.net)) continue;
            seen.add(c);
            if (c.bb[0] > x1 || c.bb[2] < x0 || c.bb[1] > y1 || c.bb[3] < y0) continue;
            const gap = Math.max(0, shapeGap(holeShape, c.shape));
            if (gap < need - EPS && (!near || gap < near.gap)) near = { layer, gap, need, what: c.what, ...(c.part ? { part: c.part } : {}), ...(c.id ? { id: c.id } : {}) };
          }
      for (const z of b.zones) {
        if (z.layer !== layer || z.netId === h.net) continue;
        const name = b.netNames[z.netId] ?? z.netId;
        const what = `the ${name} ${b.planes.some((p) => p.netId === z.netId && p.layer === layer) ? 'plane' : 'pour'}`;
        let gap = Infinity;
        if (z.shape) gap = planeGap(z.shape, hole, need);
        else
          for (let i = 0; i + 3 < z.rects.length; i += 4) {
            const [x, y, w, hh] = [z.rects[i]!, z.rects[i + 1]!, z.rects[i + 2]!, z.rects[i + 3]!];
            if (x > x1 || x + w < x0 || y > y1 || y + hh < y0) continue;
            gap = Math.min(gap, Math.max(0, shapeGap(holeShape, { kind: 'rect', x0: x, y0: y, x1: x + w, y1: y + hh })));
          }
        if (gap < need - EPS && (!near || gap < near.gap)) near = { layer, gap, need, what };
      }
      if (near) found.push(near);
    }
    if (!found.length) continue;
    const worst = found.reduce((a, x) => (x.gap - x.need < a.gap - a.need ? x : a));
    const on = [...new Set(found.map((x) => x.layer))];
    const fix = h.via ? ' Move the via, or erase it and let route lay it again (the router keeps that distance).' : ' Move that copper away from the pin.';
    out.push({
      code: 'DRC.HOLE_COPPER',
      severity: 'error',
      message: `${h.what}: its ${mm(h.d)} hole is ${mm(worst.gap)} from ${worst.what} on ${worst.layer}${on.length > 1 ? ` (too near on ${on.join(', ')})` : ''}; ${house} needs ${mm(worst.need)} from a hole's wall to copper not joined to it.${fix}`,
      at: { x: r3(h.x), y: r3(h.y) },
      entities: [...new Set([h.part, ...(h.ids ?? []), worst.part, worst.id].filter((x): x is string => !!x))],
    });
  }
  return out;
}
