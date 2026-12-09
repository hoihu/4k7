/**
 * A net as it stands on a board: the parts it joins, its copper and what is still open. For the
 * Layout view's hover card and the panel of a selected net. Pure functions, unit-tested
 * independently of Svelte. See docs/design/ui.md §4.
 */
import type { BoardView, CopperLayer, PartCategory, SheetView } from '@4k7/schema';

export interface BoardNetPart {
  ref: string;
  value: string;
  /** Its pins on the net, by name where the symbol has one ("VIN"), else by number; each once. */
  pins: string[];
  /** How many of its pads are on the net (a big IC's many GND pads). */
  pads: number;
  /** How many pads the part has in all, and what it is (its card's category). */
  size: number;
  category?: PartCategory;
}

export interface BoardNet {
  id: string;
  name: string;
  /** The parts with a pad on the net: those with the most pads of their own first (ICs and connectors before passives). */
  parts: BoardNetPart[];
  pads: number;
  /** Track on the net, mm, and the layers it runs on. */
  trackMm: number;
  layers: CopperLayer[];
  vias: number;
  /** Connections of the net no copper makes yet. */
  open: number;
  /** Layers with a plane or pour of the net. */
  planes: CopperLayer[];
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
const length = (pts: number[]) => pts.reduce((s, _, i) => (i >= 2 && i % 2 === 0 ? s + Math.hypot(pts[i]! - pts[i - 2]!, pts[i + 1]! - pts[i - 1]!) : s), 0);

/** Pin names by "refdes.number", from the schematic's symbols: the board's pads carry numbers only. */
export function pinNames(sheets: SheetView[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of sheets) for (const sym of s.symbols) for (const p of sym.pins) if (p.name && p.name !== p.number) out.set(`${sym.refdes}.${p.number}`, p.name);
  return out;
}

/** The net on this board, or null when nothing of it is here (a net of another board). */
export function boardNet(board: BoardView, netId: string, names?: Map<string, string>): BoardNet | null {
  const parts: BoardNetPart[] = [];
  for (const p of board.parts) {
    const on = p.pads.filter((q) => q.netId === netId);
    if (!on.length) continue;
    const pins = [...new Set(on.flatMap((q) => [q.number, ...(q.also ?? [])]).map((n) => names?.get(`${p.refdes}.${n}`) ?? n))];
    parts.push({ ref: p.refdes, value: p.value, pins, pads: on.length, size: p.pads.length, ...(p.category ? { category: p.category } : {}) });
  }
  const tracks = board.tracks.filter((t) => t.netId === netId);
  const vias = board.vias.filter((v) => v.netId === netId).length;
  const planes = [...new Set(board.planes.filter((p) => p.netId === netId).map((p) => p.layer))];
  if (!parts.length && !tracks.length && !vias && !planes.length) return null;
  parts.sort((a, b) => b.size - a.size || byName(a.ref, b.ref));
  return {
    id: netId,
    name: board.netNames[netId] ?? netId,
    parts,
    pads: parts.reduce((s, p) => s + p.pads, 0),
    trackMm: Math.round(tracks.reduce((s, t) => s + length(t.pts), 0) * 10) / 10,
    layers: board.layers.filter((l) => tracks.some((t) => t.layer === l)),
    vias,
    open: board.drawn ? board.unrouted.filter((u) => u.netId === netId).length : board.ratsnest.filter((r) => r.netId === netId).length,
    planes,
  };
}

/** How many pins of one part a label names before it ends in "…". */
const PINS = 3;

/** A part's pins on the net as one label: "U1.VIN", "U2.VDD/VDDA", "C3.1"; past three pins "U1.VSS/VSSA/VREF-/…". */
export const pinLabel = (p: BoardNetPart) => `${p.ref}.${p.pins.length > PINS ? `${p.pins.slice(0, PINS).join('/')}/…` : p.pins.join('/')}`;

/** Its pad count where the label does not show it (several pads of one name, or pins left out), else 0. */
export const padCount = (p: BoardNetPart) => (p.pads > Math.min(p.pins.length, PINS) ? p.pads : 0);

export interface PartList {
  shown: BoardNetPart[];
  /** How many parts are left out, and what they are, most first: "22 capacitors, 4 resistors, 2 diodes". */
  rest: number;
  kinds: string;
}

const PLURAL: Record<PartCategory, string> = { resistor: 'resistors', capacitor: 'capacitors', inductor: 'inductors', diode: 'diodes', led: 'LEDs', ic: 'ICs', connector: 'connectors', transistor: 'transistors', crystal: 'crystals', other: 'others' };
/** The parts a big net is read by: its ICs, connectors and transistors (or, of a kind the card does not say, anything of more than two pads). */
const main = (p: BoardNetPart) => (p.category && p.category !== 'other' ? p.category === 'ic' || p.category === 'connector' || p.category === 'transistor' : p.size > 2);

/**
 * The parts of a net to list in `rows` lines. A net that fits is listed whole. A bigger one (a
 * supply, a bus) lists its ICs, connectors and transistors, at most rows−1 of them, and counts the
 * rest by kind: thirty decoupling capacitors by name tell nothing. With none of those on it, its
 * first parts.
 */
export function listParts(parts: BoardNetPart[], rows: number): PartList {
  if (parts.length <= rows) return { shown: parts, rest: 0, kinds: '' };
  const big = parts.filter(main);
  const shown = (big.length ? big : parts).slice(0, rows - 1);
  const count = new Map<PartCategory, number>();
  for (const p of parts) if (!shown.includes(p)) count.set(p.category ?? 'other', (count.get(p.category ?? 'other') ?? 0) + 1);
  const kinds = [...count].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]));
  const word = ([k, n]: [PartCategory, number]) => `${n} ${n === 1 ? (k === 'other' ? 'other' : PLURAL[k].slice(0, -1)) : PLURAL[k]}`;
  return { shown, rest: parts.length - shown.length, kinds: kinds.slice(0, 3).map(word).join(', ') + (kinds.length > 3 ? ', …' : '') };
}

/** The net's copper in one line: "9 pads on 6 parts · 34.2 mm of track on F.Cu, B.Cu · 3 vias · plane on In1.Cu · 2 open". */
export function netSummary(n: BoardNet): string {
  const s = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  return [
    `${s(n.pads, 'pad')} on ${s(n.parts.length, 'part')}`,
    n.trackMm ? `${n.trackMm} mm of track on ${n.layers.join(', ')}` : '',
    n.vias ? s(n.vias, 'via') : '',
    n.planes.length ? `plane on ${n.planes.join(', ')}` : '',
    n.open ? `${n.open} open` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The sheet to show a selected net on: the current one when it draws the net (a wire or a label),
 * else the first that does; null when none does.
 */
export function sheetOfNet(sheets: SheetView[], netId: string, current: number): number | null {
  const has = (s: SheetView | undefined) => !!s && (s.wires.some((w) => w.netId === netId) || s.labels.some((l) => l.netId === netId));
  if (has(sheets[current])) return current;
  const at = sheets.findIndex(has);
  return at >= 0 ? at : null;
}
