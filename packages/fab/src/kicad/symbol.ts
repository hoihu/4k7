/**
 * The schematic's symbols as a KiCad 10 symbol library (`4k7.kicad_sym`), read from the `SchematicView`
 * the app draws. See docs/design/kicad-export.md §4, step 5 of §8.
 *
 * KiCad places a library symbol turned by quarter turns and mirrored; 4k7 draws each symbol with its
 * graphics already turned (by 45° steps for some) and its pins already placed. So the library gets one
 * symbol per distinct drawing: per part card and per way it is drawn (the drawing of each of its units,
 * compared after moving it to its anchor), and each symbol of the view is placed without rotation or
 * mirror at its anchor (`KicadSymbolPlacement.at`). A split symbol (U1A, U1B) is one KiCad symbol with a
 * unit per letter of the card's `units`; graphics every unit has alike go to unit 0.
 *
 * Units and senses (checked against KiCad 10.0's sch_io_kicad_sexpr_lib_cache.cpp, which writes every
 * y of a library symbol negated): the view is in mils, y down; a `.kicad_sym` is in mm, y UP. A point
 * (x, y) of the view is written as ((x − ax) · 0.0254, −(y − ay) · 0.0254), (ax, ay) the symbol's anchor.
 * KiCad's schematic is y down again and negates the library's y when it places a symbol, so a symbol
 * placed at the anchor (in mm) puts every pin back where the view has it. The anchor is the centre of the
 * symbol's box on the 100 mil grid, so its pins (on the grid) stay on KiCad's 50 mil grid.
 *
 * Pins: a pin's `at` is its connection point; its angle is the way the pin runs from there into the body
 * (0 right, 90 up, 180 left, 270 down: a pin on the left side is at 0). Where the view's line of a pin is
 * a straight stroke of PIN_LEN from its connection point (a box's pins), the KiCad pin has that length and
 * the stroke is left out of the graphics; any other pin has length 0. KiCad shows or hides the names (and
 * numbers) of a whole symbol, not of one pin (savePin writes no per-pin flag): a symbol whose every pin has
 * the full length and shows its name lets KiCad draw the names; otherwise they are hidden and the names
 * the app draws are written as text where the app draws them. Numbers alike.
 *
 * The text angle of a library `text` is in tenths of a degree (saveText; the parser reads
 * TENTHS_OF_A_DEGREE_T), a pin's and a property's in degrees.
 */
import type { Design, LabelView, PartCard, PinType, PinView, Point, Prim, SchematicView, SymbolView } from '@4k7/schema';
import { getBuiltinPart, PIN_LEN, RAIL_STEM } from '@4k7/parts';
import type { FabStamp } from '../gerber.ts';
import { footprintName } from './footprint.ts';
import { type SList, type SNode, sym, write, yn } from './sexpr.ts';

/** The symbol library version of KiCad 10.0 (SEXPR_SYMBOL_LIB_FILE_VERSION in eeschema/sch_file_versions.h, tag 10.0.0). */
export const KICAD_SYMBOL_LIB_VERSION = 20251024;

/** The view's mils in KiCad's mm. */
const MM = 0.0254;
const GRID = 100;
/** Line width of the symbol graphics (mm), as KiCad's libraries draw bodies. */
const STROKE = 0.254;
/** KiCad's text size from the app's font size (px = mils): KiCad's size is about the capital height, 5/7 of the em. */
export const textMm = (fontPx: number) => Math.round((fontPx * 5) / 7) * MM;
/** The app's font sizes (SchematicCanvas.svelte): pin name, pin number, a mark on the symbol, the refdes, the value, a supply's name. */
export const FONT = { name: 70, number: 52, mark: 64, ref: 88, value: 80, rail: 78 };
/** Where KiCad writes a pin's name from the end of the pin inside the body (mm): 30 mil, as the app draws it. */
const NAME_OFFSET = 0.762;

/** KiCad's electrical type of a pin (docs/design/kicad-export.md §4). */
export const PIN_TYPES: Record<PinType, string> = {
  in: 'input',
  out: 'output',
  bidir: 'bidirectional',
  tri: 'tri_state',
  pwr_in: 'power_in',
  pwr_out: 'power_out',
  passive: 'passive',
  oc: 'open_collector',
  nc: 'no_connect',
};

/** A pin's angle in the library: the way it runs from its connection point into the body. */
export const PIN_ANGLES: Record<PinView['side'], number> = { left: 0, right: 180, top: 270, bottom: 90 };

/** Where a symbol of the view goes in KiCad: its library symbol, its unit, its anchor. */
export interface KicadSymbolPlacement {
  componentId: string;
  refdes: string;
  /** The view's unit letter of a split symbol ("A"). */
  unitLetter?: string;
  /** The library symbol's name in `4k7.kicad_sym` (its id in the project is `4k7:<lib>`). */
  lib: string;
  /** KiCad's unit, from 1. */
  unit: number;
  /** The anchor in the view (mils, y down): the symbol is placed there, unturned and unmirrored. */
  at: Point;
}

/** One symbol of the library. */
export interface KicadLibSymbol {
  name: string;
  /** Its part card's id. */
  card: string;
  /** Its number of units (1 for a symbol that is not split). */
  units: number;
  /** The symbol's list as in the library (`(symbol "<name>" …)`); a schematic's `lib_symbols` holds it under `4k7:<name>`. */
  node: SList;
}

export interface KicadSymbolLib {
  /** The `.kicad_sym` text. */
  text: string;
  /** The library's symbols, by name. */
  symbols: KicadLibSymbol[];
  /** Each symbol of the view, by `placementKey`. */
  placements: Map<string, KicadSymbolPlacement>;
  /** The power symbol of each supply symbol of the view (a ground or rail label), by `supplyKey`: its library symbol's name. */
  supplies: Map<string, string>;
}

/** The key of a supply symbol of the view in `supplies`: its kind, the way it points and its net's name. */
export const supplyKey = (l: Pick<LabelView, 'kind' | 'dir' | 'text'>) => `${l.kind}/${l.dir === 'up' ? 'up' : 'down'}/${l.text}`;

/** The key of a symbol of the view in `placements`: its component and unit letter. */
export const placementKey = (s: Pick<SymbolView, 'componentId' | 'unit'>) => `${s.componentId}/${s.unit ?? ''}`;

/** A symbol's name in the library: what a KiCad library id cannot hold replaced by `_` (`ti:LM358DR` → `ti_LM358DR`). */
export const symbolName = (cardId: string) => cardId.replace(/[\\/:*?"<>|{}\s]+/g, '_') || 'symbol';

/* ---- one drawing, relative to its anchor ---- */

interface Pt {
  x: number;
  y: number;
}

type Graphic =
  | { t: 'rect'; x1: number; y1: number; x2: number; y2: number; fill: 'background' | 'none' }
  | { t: 'poly'; pts: Pt[]; fill: 'outline' | 'none' }
  | { t: 'circle'; x: number; y: number; r: number; fill: 'background' | 'none' }
  | { t: 'text'; x: number; y: number; text: string; size: number; angle: number; h: 'left' | 'right' | 'center' };

interface LibPin {
  number: string;
  name: string;
  x: number;
  y: number;
  side: PinView['side'];
  length: number;
  type: string;
  showName: boolean;
  showNumber: boolean;
  /** The app writes its name along it (rotated), for the text fallback. */
  along: boolean;
  nameAlong: boolean;
}

/** One unit as drawn, in mils relative to the anchor, y down (as the view). */
interface Drawing {
  graphics: Graphic[];
  pins: LibPin[];
  ref: { x: number; y: number; anchor: 'start' | 'middle' | 'end' };
  value: { x: number; y: number; anchor: 'start' | 'middle' | 'end' };
}

const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;
const snap = (v: number) => Math.round(v / GRID) * GRID;

/** The anchor of a symbol: the middle of its box on the grid. */
function anchorOf(s: SymbolView): Point {
  return { x: snap(s.bbox.x + s.bbox.w / 2), y: snap(s.bbox.y + s.bbox.h / 2) };
}

/** A point turned clockwise (y down) by `deg` about `o`, exactly at quarter turns. */
function turner(deg: number, o: Point): (x: number, y: number) => Pt {
  const a = ((deg % 360) + 360) % 360;
  const [c, s] = a === 0 ? [1, 0] : a === 90 ? [0, 1] : a === 180 ? [-1, 0] : a === 270 ? [0, -1] : [Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
  return (x, y) => ({ x: r6(o.x + (x - o.x) * c - (y - o.y) * s), y: r6(o.y + (x - o.x) * s + (y - o.y) * c) });
}

/** Segments a curve or arc of a path is flattened into, per quarter turn of an arc. */
const ARC_STEPS = 4;
const CURVE_STEPS = 8;

/**
 * An SVG path flattened to polylines (absolute points): the commands the symbol generator writes (M, L,
 * Q, A, Z, and their relative forms; H and V too).
 */
export function flattenPath(d: string): Pt[][] {
  const out: Pt[][] = [];
  let cur: Pt[] = [];
  let p: Pt = { x: 0, y: 0 };
  let start: Pt = { x: 0, y: 0 };
  const flush = () => {
    if (cur.length > 1) out.push(cur);
    cur = [];
  };
  const to = (q: Pt) => {
    if (!cur.length) cur.push(p);
    cur.push(q);
    p = q;
  };
  for (const [, cmd, args] of d.matchAll(/([MmLlHhVvQqAaZz])([^MmLlHhVvQqAaZz]*)/g)) {
    const n = (args!.trim() ? args!.trim().split(/[\s,]+/) : []).map(Number);
    const rel = cmd === cmd!.toLowerCase();
    const at = (x: number, y: number): Pt => (rel ? { x: p.x + x, y: p.y + y } : { x, y });
    switch (cmd!.toUpperCase()) {
      case 'M':
        flush();
        p = at(n[0]!, n[1]!);
        start = p;
        for (let i = 2; i + 1 < n.length; i += 2) to(at(n[i]!, n[i + 1]!));
        break;
      case 'L':
        for (let i = 0; i + 1 < n.length; i += 2) to(at(n[i]!, n[i + 1]!));
        break;
      case 'H':
        for (const v of n) to({ x: rel ? p.x + v : v, y: p.y });
        break;
      case 'V':
        for (const v of n) to({ x: p.x, y: rel ? p.y + v : v });
        break;
      case 'Q':
        for (let i = 0; i + 3 < n.length; i += 4) {
          const [c, e, s] = [at(n[i]!, n[i + 1]!), at(n[i + 2]!, n[i + 3]!), p];
          for (let k = 1; k <= CURVE_STEPS; k++) {
            const t = k / CURVE_STEPS;
            const u = 1 - t;
            to({ x: u * u * s.x + 2 * u * t * c.x + t * t * e.x, y: u * u * s.y + 2 * u * t * c.y + t * t * e.y });
          }
        }
        break;
      case 'A':
        for (let i = 0; i + 6 < n.length; i += 7) arcTo(p, n[i]!, n[i + 1]!, n[i + 2]!, !!n[i + 3], !!n[i + 4], at(n[i + 5]!, n[i + 6]!)).forEach(to);
        break;
      case 'Z':
        if (cur.length) to(start);
        flush();
        p = start;
        break;
    }
  }
  flush();
  return out;
}

/** The points of an SVG arc from p to e (endpoint parameterisation, SVG 1.1 appendix F.6), e last. */
function arcTo(p: Pt, rx0: number, ry0: number, phiDeg: number, large: boolean, sweep: boolean, e: Pt): Pt[] {
  let [rx, ry] = [Math.abs(rx0), Math.abs(ry0)];
  if (!rx || !ry || (p.x === e.x && p.y === e.y)) return [e];
  const phi = (phiDeg * Math.PI) / 180;
  const [cp, sp] = [Math.cos(phi), Math.sin(phi)];
  const [dx, dy] = [(p.x - e.x) / 2, (p.y - e.y) / 2];
  const [x1, y1] = [cp * dx + sp * dy, -sp * dx + cp * dy];
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) [rx, ry] = [rx * Math.sqrt(lam), ry * Math.sqrt(lam)];
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
  const [cx1, cy1] = [(k * rx * y1) / ry, (-k * ry * x1) / rx];
  const [cx, cy] = [cp * cx1 - sp * cy1 + (p.x + e.x) / 2, sp * cx1 + cp * cy1 + (p.y + e.y) / 2];
  const ang = (ux: number, uy: number) => Math.atan2(uy, ux);
  const t1 = ang((x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = ang((-x1 - cx1) / rx, (-y1 - cy1) / ry) - t1;
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const steps = Math.max(1, Math.ceil((Math.abs(dt) / (Math.PI / 2)) * ARC_STEPS - 1e-9));
  const pts: Pt[] = [];
  for (let i = 1; i < steps; i++) {
    const t = t1 + (dt * i) / steps;
    pts.push({ x: cx + rx * Math.cos(t) * cp - ry * Math.sin(t) * sp, y: cy + rx * Math.cos(t) * sp + ry * Math.sin(t) * cp });
  }
  pts.push(e);
  return pts;
}

/** The inward direction of a pin: from its connection point into the body. */
const INWARD: Record<PinView['side'], Pt> = { left: { x: 1, y: 0 }, right: { x: -1, y: 0 }, top: { x: 0, y: 1 }, bottom: { x: 0, y: -1 } };

/** The two ends of a stroke: a line, or a polyline of two points. */
function strokeEnds(g: Graphic): [Pt, Pt] | null {
  return g.t === 'poly' && g.pts.length === 2 && g.fill === 'none' ? [g.pts[0]!, g.pts[1]!] : null;
}

/** A symbol of the view as drawn, in absolute mils (y down), its prims turned as the canvas turns them. */
function graphicsOf(s: SymbolView): Graphic[] {
  const rot = s.rotation && s.origin ? s.rotation : 0;
  const at = turner(rot, s.origin ?? { x: 0, y: 0 });
  const quarter = rot % 90 === 0;
  const out: Graphic[] = [];
  for (const p of s.prims as Prim[]) {
    switch (p.t) {
      case 'rect': {
        const corners = [at(p.x, p.y), at(p.x + p.w, p.y), at(p.x + p.w, p.y + p.h), at(p.x, p.y + p.h)];
        if (quarter) {
          const xs = corners.map((c) => c.x);
          const ys = corners.map((c) => c.y);
          out.push({ t: 'rect', x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys), fill: p.fill ? 'background' : 'none' });
        } else out.push({ t: 'poly', pts: [...corners, corners[0]!], fill: p.fill ? 'outline' : 'none' });
        break;
      }
      case 'line':
        out.push({ t: 'poly', pts: [at(p.x1, p.y1), at(p.x2, p.y2)], fill: 'none' });
        break;
      case 'poly': {
        const pts: Pt[] = [];
        for (let i = 0; i + 1 < p.pts.length; i += 2) pts.push(at(p.pts[i]!, p.pts[i + 1]!));
        if (p.closed && pts.length > 2) pts.push(pts[0]!);
        // the canvas fills only a closed polygon, in the stroke's colour
        out.push({ t: 'poly', pts, fill: p.closed && p.fill ? 'outline' : 'none' });
        break;
      }
      case 'path':
        for (const line of flattenPath(p.d)) out.push({ t: 'poly', pts: line.map((q) => at(q.x, q.y)), fill: 'none' });
        break;
      case 'circle':
        out.push({ t: 'circle', ...at(p.x, p.y), r: p.r, fill: p.fill ? 'background' : 'none' });
        break;
      case 'text':
        // the canvas turns a mark with the drawing; KiCad's angle runs counter-clockwise
        out.push({ t: 'text', ...at(p.x, p.y), text: p.text, size: FONT.mark, angle: (360 - rot) % 360, h: 'center' });
        break;
    }
  }
  return out;
}

/** The pins of a symbol and its graphics without the pins' strokes (absolute mils). */
function pinsOf(s: SymbolView, graphics: Graphic[], typeOf: (pin: string) => PinType): { pins: LibPin[]; graphics: Graphic[] } {
  const used = new Set<number>();
  const pins = s.pins.map((p): LibPin => {
    const v = INWARD[p.side];
    const end = { x: p.x + v.x * PIN_LEN, y: p.y + v.y * PIN_LEN };
    const same = (a: Pt, b: Pt) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6;
    const i = graphics.findIndex((g) => {
      const e = strokeEnds(g);
      return !!e && ((same(e[0], p) && same(e[1], end)) || (same(e[1], p) && same(e[0], end)));
    });
    if (i >= 0) used.add(i);
    const along = (s.rotated === 90 || s.rotated === 270) && (p.side === 'top' || p.side === 'bottom');
    return {
      number: p.number,
      name: p.name,
      x: p.x,
      y: p.y,
      side: p.side,
      length: i >= 0 ? PIN_LEN : 0,
      type: PIN_TYPES[typeOf(p.number)] ?? 'passive',
      showName: p.showName,
      showNumber: p.showNumber,
      along,
      nameAlong: !!p.nameAlong,
    };
  });
  return { pins, graphics: graphics.filter((_, i) => !used.has(i)) };
}

/** A drawing moved to its anchor. */
function relative(d: { graphics: Graphic[]; pins: LibPin[] }, s: SymbolView, a: Point): Drawing {
  const m = (p: Pt): Pt => ({ x: r6(p.x - a.x), y: r6(p.y - a.y) });
  const graphics = d.graphics.map((g): Graphic => {
    if (g.t === 'rect') return { ...g, x1: r6(g.x1 - a.x), y1: r6(g.y1 - a.y), x2: r6(g.x2 - a.x), y2: r6(g.y2 - a.y) };
    if (g.t === 'poly') return { ...g, pts: g.pts.map(m) };
    return { ...g, ...m(g) };
  });
  return {
    graphics,
    pins: d.pins.map((p) => ({ ...p, ...m(p) })),
    ref: { ...m(s.refPos), anchor: s.refPos.anchor },
    value: { ...m(s.valuePos), anchor: s.valuePos.anchor },
  };
}

/** What makes two drawings one library symbol: the graphics and the pins, not where the texts stand. */
const drawingKey = (d: Drawing | null) => (d ? JSON.stringify([d.graphics, d.pins]) : 'null');

/* ---- the library ---- */

/** A symbol of the library before it is written: its card and each unit's drawing (null: a unit the view does not draw). */
interface Entry {
  name: string;
  card: PartCard | undefined;
  cardId: string;
  units: (Drawing | null)[];
}

const H_OF = { start: 'left', middle: 'center', end: 'right' } as const;
const mm = (v: number) => r6(v * MM);
/** A view point (relative mils, y down) in the library (mm, y up). */
const xy = (p: Pt): [number, number] => [mm(p.x), mm(-p.y)];

export function effects(size: number, h: 'left' | 'right' | 'center', v: 'bottom' | 'center', hide = false): SList {
  const out: SList = ['effects', ['font', ['size', size, size]]];
  const just: SNode[] = ['justify'];
  if (h !== 'center') just.push(sym(h));
  if (v !== 'center') just.push(sym(v));
  if (just.length > 1) out.push(just);
  if (hide) out.push(['hide', yn(true)]);
  return out;
}

function property(name: string, value: string, at: [number, number], eff: SList, hide = false): SList {
  return ['property', name, value, ['at', at[0], at[1], 0], ['show_name', yn(false)], ['do_not_autoplace', yn(false)], ...(hide ? [['hide', yn(true)]] : []), eff];
}

function graphicNode(g: Graphic): SList {
  const stroke: SList = ['stroke', ['width', STROKE], ['type', sym('default')]];
  switch (g.t) {
    case 'rect':
      return ['rectangle', ['start', ...xy({ x: g.x1, y: g.y1 })], ['end', ...xy({ x: g.x2, y: g.y2 })], stroke, ['fill', ['type', sym(g.fill)]]];
    case 'poly':
      return ['polyline', ['pts', ...g.pts.map((p): SList => ['xy', ...xy(p)])], stroke, ['fill', ['type', sym(g.fill)]]];
    case 'circle':
      return ['circle', ['center', ...xy(g)], ['radius', mm(g.r)], stroke, ['fill', ['type', sym(g.fill)]]];
    case 'text':
      // a text of the library: its angle in tenths of a degree
      return ['text', g.text, ['at', ...xy(g), g.angle * 10], effects(textMm(g.size), g.h, 'bottom')];
  }
}

function pinNode(p: LibPin): SList {
  return [
    'pin',
    sym(p.type),
    sym('line'),
    ['at', ...xy(p), PIN_ANGLES[p.side]],
    ['length', mm(p.length)],
    ['name', p.name, ['effects', ['font', ['size', textMm(FONT.name), textMm(FONT.name)]]]],
    ['number', p.number, ['effects', ['font', ['size', textMm(FONT.number), textMm(FONT.number)]]]],
  ];
}

/** A pin's name and number as the app draws them (SchematicCanvas.svelte), as texts: for a symbol whose names (or numbers) KiCad does not draw. */
function pinTexts(p: LibPin, names: boolean, numbers: boolean): Graphic[] {
  const out: Graphic[] = [];
  const inward = p.side === 'top' ? 1 : -1;
  const t = (dx: number, dy: number, text: string, size: number, h: 'left' | 'right' | 'center', angle = 0): Graphic => ({ t: 'text', x: p.x + dx, y: p.y + dy, text, size, angle, h });
  if (names && p.showName) {
    if (p.along || (p.nameAlong && (p.side === 'top' || p.side === 'bottom'))) out.push(t(25, inward * 230, p.name, FONT.name, p.side === 'top' ? 'right' : 'left', 90));
    else if (p.side === 'left') out.push(t(230, 25, p.name, FONT.name, 'left'));
    else if (p.side === 'right') out.push(t(-230, 25, p.name, FONT.name, 'right'));
    else if (p.side === 'top') out.push(t(0, 300, p.name, FONT.name, 'center'));
    else out.push(t(0, -250, p.name, FONT.name, 'center'));
  }
  if (numbers && p.showNumber) {
    if (p.along) out.push(t(-22, inward * 100, p.number, FONT.number, 'center', 90));
    else if (p.side === 'left') out.push(t(100, -22, p.number, FONT.number, 'center'));
    else if (p.side === 'right') out.push(t(-100, -22, p.number, FONT.number, 'center'));
    else if (p.side === 'top') out.push(t(22, 110, p.number, FONT.number, 'left'));
    else out.push(t(22, -70, p.number, FONT.number, 'left'));
  }
  return out;
}

/** The graphics every unit has alike (as a multiset), for unit 0 of a split symbol. */
function shared(units: Drawing[]): Graphic[] {
  if (units.length < 2) return [];
  const count = (d: Drawing) => {
    const m = new Map<string, number>();
    for (const g of d.graphics) m.set(JSON.stringify(g), (m.get(JSON.stringify(g)) ?? 0) + 1);
    return m;
  };
  const [first, ...rest] = units.map(count);
  const out: Graphic[] = [];
  for (const [k, n] of first!) {
    const times = Math.min(n, ...rest.map((m) => m.get(k) ?? 0));
    for (let i = 0; i < times; i++) out.push(JSON.parse(k) as Graphic);
  }
  return out;
}

function without(graphics: Graphic[], common: Graphic[]): Graphic[] {
  const left = new Map<string, number>();
  for (const g of common) left.set(JSON.stringify(g), (left.get(JSON.stringify(g)) ?? 0) + 1);
  return graphics.filter((g) => {
    const k = JSON.stringify(g);
    const n = left.get(k) ?? 0;
    if (!n) return true;
    left.set(k, n - 1);
    return false;
  });
}

function symbolNode(e: Entry): SList {
  const drawn = e.units.filter((u): u is Drawing => !!u);
  const pins = drawn.flatMap((u) => u.pins);
  // KiCad shows or hides names and numbers per symbol: it draws them where it can draw every one the app does
  const kicadNames = pins.length > 0 && pins.every((p) => p.length > 0 && p.showName);
  const kicadNumbers = pins.length > 0 && pins.every((p) => p.length > 0 && p.showNumber);
  const card = e.card;
  const first = drawn[0];
  const out: SList = ['symbol', e.name];
  if (!kicadNumbers) out.push(['pin_numbers', ['hide', yn(true)]]);
  out.push(kicadNames ? ['pin_names', ['offset', NAME_OFFSET]] : ['pin_names', ['hide', yn(true)]]);
  out.push(['exclude_from_sim', yn(false)], ['in_bom', yn(true)], ['on_board', yn(true)], ['in_pos_files', yn(true)], ['duplicate_pin_numbers_are_jumpers', yn(false)]);
  const ref = first?.ref ?? { x: 0, y: 0, anchor: 'start' as const };
  const value = first?.value ?? { x: 0, y: 0, anchor: 'start' as const };
  out.push(
    property('Reference', card?.refPrefix ?? 'U', xy(ref), effects(textMm(FONT.ref), H_OF[ref.anchor], 'bottom')),
    property('Value', card?.mpn ?? card?.title ?? e.cardId.replace(/^[^:]*:/, ''), xy(value), effects(textMm(FONT.value), H_OF[value.anchor], 'bottom')),
    property('Footprint', card?.package ? `4k7:${footprintName(card.package)}` : '', [0, 0], effects(1.27, 'center', 'center'), true),
    property('Datasheet', card?.datasheet ?? '', [0, 0], effects(1.27, 'center', 'center'), true),
    property('Description', card?.description ?? '', [0, 0], effects(1.27, 'center', 'center'), true),
  );
  const common = e.units.length > 1 && drawn.length === e.units.length ? shared(drawn) : [];
  if (common.length) out.push(['symbol', `${e.name}_0_1`, ...common.map(graphicNode)]);
  e.units.forEach((u, i) => {
    const unit: SList = ['symbol', `${e.name}_${i + 1}_1`];
    const title = card?.units?.[i]?.title;
    if (e.units.length > 1 && title) unit.push(['unit_name', title]);
    if (u) {
      const texts = u.pins.flatMap((p) => pinTexts(p, !kicadNames, !kicadNumbers));
      unit.push(...without(u.graphics, common).map(graphicNode), ...texts.map(graphicNode), ...u.pins.map(pinNode));
    }
    out.push(unit);
  });
  out.push(['embedded_fonts', yn(false)]);
  return out;
}

/* ---- power symbols ---- */

/**
 * A supply symbol of the view as a KiCad power symbol: global (`power global`), one hidden pin of type
 * power_in at its origin named after the net, its value the net's name (KiCad names the net after the
 * value since version 7, and after the hidden pin before), drawn as the app draws it (SchematicCanvas:
 * a rail's stem and arrow with its name beyond, a ground's stem and three bars). Its connection point is
 * where the stem starts; the stub and the extra rise the app draws before it are wires of the schematic.
 */
function powerNode(name: string, net: string, kind: 'ground' | 'rail', up: boolean): SList {
  const s = up ? -1 : 1;
  const line = (x1: number, y1: number, x2: number, y2: number): Graphic => ({ t: 'poly', pts: [{ x: x1, y: y1 }, { x: x2, y: y2 }], fill: 'none' });
  const graphics: Graphic[] =
    kind === 'ground'
      ? [line(0, 0, 0, s * 80), line(-70, s * 80, 70, s * 80), line(-45, s * 115, 45, s * 115), line(-20, s * 150, 20, s * 150)]
      : [
          line(0, 0, 0, s * RAIL_STEM),
          { t: 'poly', pts: [{ x: 0, y: s * (RAIL_STEM + 70) }, { x: -45, y: s * RAIL_STEM }, { x: 45, y: s * RAIL_STEM }, { x: 0, y: s * (RAIL_STEM + 70) }], fill: 'outline' },
        ];
  const valueAt = kind === 'ground' ? { x: 0, y: s * 250 } : { x: 0, y: up ? -RAIL_STEM - 100 : RAIL_STEM + 160 };
  const size = textMm(FONT.rail);
  const font = (v: number): SList => ['effects', ['font', ['size', v, v]]];
  return [
    'symbol',
    name,
    ['power', sym('global')],
    ['pin_numbers', ['hide', yn(true)]],
    ['pin_names', ['offset', 0], ['hide', yn(true)]],
    ['exclude_from_sim', yn(false)],
    ['in_bom', yn(true)],
    ['on_board', yn(true)],
    ['in_pos_files', yn(true)],
    ['duplicate_pin_numbers_are_jumpers', yn(false)],
    property('Reference', '#PWR', [0, 0], effects(1.27, 'center', 'center'), true),
    property('Value', net, xy(valueAt), effects(size, 'center', 'bottom'), kind === 'ground'),
    property('Footprint', '', [0, 0], effects(1.27, 'center', 'center'), true),
    property('Datasheet', '', [0, 0], effects(1.27, 'center', 'center'), true),
    property('Description', `Power symbol: the net ${net}`, [0, 0], effects(1.27, 'center', 'center'), true),
    ['symbol', `${name}_0_1`, ...graphics.map(graphicNode)],
    ['symbol', `${name}_1_1`, ['pin', sym('power_in'), sym('line'), ['at', 0, 0, up ? 90 : 270], ['length', 0], ['hide', yn(true)], ['name', net, font(1.27)], ['number', '1', font(1.27)]]],
    ['embedded_fonts', yn(false)],
  ];
}

/** Each supply symbol of the view (ground, rail), one power symbol per net and way it points: `PWR_<net>`, `_up` or `_down` where it points the other way than usual. */
function powerSymbols(view: SchematicView, names: Set<string>): { symbols: KicadLibSymbol[]; supplies: Map<string, string> } {
  const supplies = new Map<string, string>();
  const symbols: KicadLibSymbol[] = [];
  for (const sheet of view.sheets) {
    for (const l of sheet.labels) {
      if (l.kind === 'net' || supplies.has(supplyKey(l))) continue;
      const up = l.dir === 'up';
      const usual = l.kind === 'ground' ? !up : up;
      const base = symbolName(`PWR_${l.text}${usual ? '' : up ? '_up' : '_down'}`);
      let name = base;
      for (let i = 2; names.has(name); i++) name = `${base}_${i}`;
      names.add(name);
      supplies.set(supplyKey(l), name);
      symbols.push({ name, card: `power:${l.text}`, units: 1, node: powerNode(name, l.text, l.kind, up) });
    }
  }
  return { symbols, supplies };
}

/**
 * The symbol library of a schematic as drawn (`view`, what the app shows: `kernel.state().view`; for a
 * design of several boards, the view of one board's focus), with where each of the view's symbols goes.
 * `design` gives each symbol's part card (its pins' types, its package, datasheet). The same view gives
 * the same bytes.
 */
export function kicadSymbolLib(design: Pick<Design, 'components' | 'parts'>, view: SchematicView, stamp?: FabStamp): KicadSymbolLib {
  const cardOf = (id: string): PartCard | undefined => design.parts[id] ?? getBuiltinPart(id);
  // each component's units as drawn, in the order the view has them
  const byComponent = new Map<string, { card: PartCard | undefined; cardId: string; syms: SymbolView[] }>();
  for (const sheet of view.sheets) {
    for (const s of sheet.symbols) {
      const c = design.components[s.componentId];
      const cardId = c?.part ?? `refdes:${s.refdes}`;
      const got = byComponent.get(s.componentId) ?? { card: c ? cardOf(c.part) : undefined, cardId, syms: [] };
      got.syms.push(s);
      byComponent.set(s.componentId, got);
    }
  }
  const entries = new Map<string, Entry>();
  const names = new Set<string>();
  const placements = new Map<string, KicadSymbolPlacement>();
  for (const [componentId, { card, cardId, syms }] of byComponent) {
    const types = new Map((card?.pins ?? []).map((p) => [p.number, p.type]));
    const typeOf = (n: string) => types.get(n) ?? 'passive';
    const split = !!card?.units?.length && syms.some((s) => s.unit);
    const count = split ? card!.units!.length : 1;
    const units: (Drawing | null)[] = Array.from({ length: count }, () => null);
    const unitNo = new Map<SymbolView, number>();
    syms.forEach((s, i) => {
      const k = split ? card!.units!.findIndex((u) => u.name === s.unit) : 0;
      const n = k >= 0 ? k : Math.min(i, count - 1);
      const a = anchorOf(s);
      units[n] = relative(pinsOf(s, graphicsOf(s), typeOf), s, a);
      unitNo.set(s, n + 1);
    });
    const key = JSON.stringify([cardId, units.map(drawingKey)]);
    let e = entries.get(key);
    if (!e) {
      const base = symbolName(cardId);
      let name = base;
      for (let i = 2; names.has(name); i++) name = `${base}_${i}`;
      names.add(name);
      e = { name, card, cardId, units };
      entries.set(key, e);
    }
    for (const s of syms) placements.set(placementKey(s), { componentId, refdes: s.refdes, ...(s.unit ? { unitLetter: s.unit } : {}), lib: e.name, unit: unitNo.get(s)!, at: anchorOf(s) });
  }
  const power = powerSymbols(view, names);
  const symbols = [...[...entries.values()].map((e): KicadLibSymbol => ({ name: e.name, card: e.cardId, units: e.units.length, node: symbolNode(e) })), ...power.symbols].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const root: SList = ['kicad_symbol_lib', ['version', KICAD_SYMBOL_LIB_VERSION], ['generator', '4k7'], ['generator_version', stamp?.version ?? 'unknown'], ...symbols.map((s) => s.node)];
  return { text: write(root), symbols, placements, supplies: power.supplies };
}
