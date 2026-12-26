/**
 * A KiCad symbol library (`.kicad_sym`, KiCad 6 to 10) read into 4k7 pin data for a part card: each
 * symbol's properties, units and pins (number, name, 4k7 pin type, unit, side). And the check of such a
 * symbol against the part's pins, so a pin the symbol lacks, has extra or names differently is flagged.
 * See docs/ROADMAP.md (X3).
 *
 * A symbol's drawing lives in sub-symbols named `<Name>_<unit>_<body style>`: unit 0 is common to every
 * unit, body style 0 to every style (1 is the normal drawing, 2 KiCad's De Morgan one). A derived symbol
 * (`extends`) has no drawing of its own and takes its parent's units and pins, with its own properties.
 * Coordinates stay in the library's frame (mm, y up). A pin's angle is the way it runs from its connection
 * point into the body: 0 is a pin on the left side, 90 one on the bottom (as packages/fab/src/kicad/symbol.ts
 * writes them).
 */
import type { IngestIssue, PartPin, PinSide, PinType } from '@4k7/schema';
import { child, children, head, num, parseSexpr, text, type SNode } from './kicad-sexpr.ts';

export interface KicadSymPin {
  number: string;
  /** The name in 4k7's form: an overbarred `~{RESET}` is `/RESET`; empty where KiCad has `~`. */
  name: string;
  /** The name as the file has it, overbar markup and all. */
  kicadName: string;
  /** The 4k7 pin type (`KICAD_PIN_TYPES`). */
  type: PinType;
  /** KiCad's electrical type, as the file has it. */
  kicadType: string;
  /** The unit it is drawn in, from 1; 0 for a pin common to every unit. */
  unit: number;
  bodyStyle: number;
  hidden: boolean;
  at: { x: number; y: number };
  angle: number;
  length: number;
  side: PinSide;
  /** Alternate functions (`alternate`), by name. */
  alternates?: string[];
  /** The other pins drawn on this pin's spot (stacked pins, as KiCad's libraries draw several GND pins). */
  stacked?: string[];
}

export interface ParsedKicadSymbol {
  name: string;
  /** The parent of a derived symbol; its units and pins are the parent's. */
  extends?: string;
  /** A power symbol (a global label in symbol form: GND, +3V3). */
  power: boolean;
  /** The reference prefix ("U"), the value, and the other properties as the file has them. */
  reference: string;
  value: string;
  footprint?: string;
  datasheet?: string;
  description?: string;
  keywords: string[];
  /** Footprint filters (`ki_fp_filters`). */
  fpFilters: string[];
  properties: Record<string, string>;
  /** How many units (1 for a symbol that is not split), and body styles. */
  units: number;
  bodyStyles: number;
  /** Unit names where the file gives them (`unit_name`), by unit. */
  unitNames?: Record<number, string>;
  /** One per pin number, in pin number order. */
  pins: KicadSymPin[];
  /** What was read differently from the file, or left out of it. */
  notes: string[];
}

export interface ParsedKicadSymLib {
  version?: number;
  generator?: string;
  symbols: ParsedKicadSymbol[];
  notes: string[];
}

export type KicadSymResult = { ok: true; lib: ParsedKicadSymLib } | { ok: false; reason: string };

/** KiCad's electrical pin types onto 4k7's; the ones marked in KICAD_PIN_LOOSE have no exact match. */
export const KICAD_PIN_TYPES: Record<string, PinType> = {
  input: 'in',
  output: 'out',
  bidirectional: 'bidir',
  tri_state: 'tri',
  passive: 'passive',
  free: 'passive',
  unspecified: 'passive',
  power_in: 'pwr_in',
  power_out: 'pwr_out',
  open_collector: 'oc',
  open_emitter: 'oc',
  no_connect: 'nc',
};
const KICAD_PIN_LOOSE = new Set(['free', 'unspecified', 'open_emitter']);
const SIDES: Record<number, PinSide> = { 0: 'left', 90: 'bottom', 180: 'right', 270: 'top' };
const EPS = 1e-3;

/** Read a `.kicad_sym` file. Never throws: a file that is not a symbol library gives a reason. */
export function parseKicadSym(source: string): KicadSymResult {
  if (/^\s*EESchema-LIBRARY/.test(source)) {
    return { ok: false, reason: 'a KiCad 5 symbol library (.lib), not a .kicad_sym: open it in KiCad 6 or later and save it as .kicad_sym' };
  }
  let nodes: SNode[];
  try {
    nodes = parseSexpr(source);
  } catch (e) {
    return { ok: false, reason: `not a KiCad symbol library: ${(e as Error).message}` };
  }
  const root = nodes.find((n): n is SNode[] => head(n) === 'kicad_symbol_lib');
  if (!root) {
    const h = nodes.map(head).find(Boolean);
    return { ok: false, reason: h ? `not a KiCad symbol library: the file holds a "${h}", not a "kicad_symbol_lib"` : 'not a KiCad symbol library: no "(kicad_symbol_lib …)" in the file' };
  }
  try {
    return { ok: true, lib: convertLib(root) };
  } catch (e) {
    return { ok: false, reason: `the symbol library could not be read: ${(e as Error).message}` };
  }
}

/** One symbol of a library by name (exact, else ignoring case), derived symbols with their parent's pins. */
export function kicadSymbol(lib: ParsedKicadSymLib, name: string): ParsedKicadSymbol | undefined {
  return lib.symbols.find((s) => s.name === name) ?? lib.symbols.find((s) => s.name.toUpperCase() === name.toUpperCase());
}

/**
 * A symbol's pins as a part card's: one per number, typed; a hidden passive pin stacked under a visible
 * one (KiCad's way of drawing several GND pins as one) takes the visible pin's type.
 */
export function kicadSymPins(sym: ParsedKicadSymbol): PartPin[] {
  const byNumber = new Map(sym.pins.map((p) => [p.number, p]));
  return sym.pins.map((p) => {
    const top = p.hidden && p.type === 'passive' ? p.stacked?.map((n) => byNumber.get(n)).find((q) => q && !q.hidden) : undefined;
    return {
      number: p.number,
      name: p.name || p.number,
      type: top ? top.type : p.type,
      side: p.side,
      ...(p.alternates?.length ? { description: `alt: ${p.alternates.join(', ')}` } : {}),
    };
  });
}

/* ---- reading ---- */

interface RawSymbol {
  node: SNode[];
  name: string;
}

function convertLib(root: SNode[]): ParsedKicadSymLib {
  const notes: string[] = [];
  const raws: RawSymbol[] = [];
  for (const s of children(root, 'symbol')) {
    const name = text(s[1]);
    if (!name) {
      notes.push('A symbol without a name is left out.');
      continue;
    }
    if (raws.some((r) => r.name === name)) {
      notes.push(`Symbol ${name} is in the library twice; the first is kept.`);
      continue;
    }
    raws.push({ node: s, name });
  }
  const own = new Map(raws.map((r) => [r.name, readSymbol(r)]));
  const symbols = raws.map((r) => resolve(r.name, own, []));
  const version = num(child(root, 'version'), 1);
  const generator = text(child(root, 'generator')?.[1]);
  return { ...(version !== undefined ? { version } : {}), ...(generator ? { generator } : {}), symbols, notes };
}

/** A derived symbol with its parent's units and pins (and the parent's properties where it has none). */
function resolve(name: string, own: Map<string, ParsedKicadSymbol>, seen: string[]): ParsedKicadSymbol {
  const sym = own.get(name)!;
  if (!sym.extends) return sym;
  const parentName = sym.extends;
  if (seen.includes(parentName) || parentName === name) {
    return { ...sym, notes: [...sym.notes, `Symbol ${name} derives from itself through ${[...seen, name].join(' → ')}; it has no pins.`] };
  }
  if (!own.has(parentName)) return { ...sym, notes: [...sym.notes, `Symbol ${name} derives from ${parentName}, which is not in the library; it has no pins.`] };
  const parent = resolve(parentName, own, [...seen, name]);
  const properties = { ...parent.properties, ...sym.properties };
  return {
    ...sym,
    power: sym.power || parent.power,
    reference: sym.properties.Reference ?? parent.reference,
    value: sym.properties.Value ?? sym.name,
    ...pick(properties),
    properties,
    units: parent.units,
    bodyStyles: parent.bodyStyles,
    ...(parent.unitNames ? { unitNames: parent.unitNames } : {}),
    pins: parent.pins,
    notes: [...parent.notes, ...sym.notes],
  };
}

const pick = (props: Record<string, string>) => {
  const description = props.Description ?? props.ki_description;
  const split = (s: string | undefined) => (s ?? '').split(/\s+/).filter(Boolean);
  return {
    ...(props.Footprint ? { footprint: props.Footprint } : {}),
    ...(props.Datasheet && props.Datasheet !== '~' ? { datasheet: props.Datasheet } : {}),
    ...(description ? { description } : {}),
    keywords: split(props.ki_keywords),
    fpFilters: split(props.ki_fp_filters),
  };
};

/** Yes where a flag is a bare atom (`hide`, KiCad 6 to 8) or `(hide yes)` (KiCad 9 and later). */
function flag(n: SNode[], name: string): boolean {
  if (n.some((c) => c === name)) return true;
  const c = child(n, name);
  return !!c && c[1] !== 'no';
}

function readSymbol(raw: RawSymbol): ParsedKicadSymbol {
  const { node, name } = raw;
  const notes: string[] = [];
  const properties: Record<string, string> = {};
  for (const p of children(node, 'property')) {
    const key = text(p[1]);
    const value = text(p[2]);
    if (key && value !== undefined) properties[key] = value;
  }
  const parent = text(child(node, 'extends')?.[1]);
  const power = !!child(node, 'power') || node.includes('power');

  const pins: KicadSymPin[] = [];
  const unitNames: Record<number, string> = {};
  let units = 1;
  let bodyStyles = 1;
  const subs = children(node, 'symbol');
  // the pins of the symbol itself (a file that skips the sub-symbols) count as unit 0, style 0
  const groups: { unit: number; style: number; n: SNode[] }[] = [{ unit: 0, style: 0, n: node }];
  for (const s of subs) {
    const sub = text(s[1]) ?? '';
    const m = /_(\d+)_(\d+)$/.exec(sub);
    if (!m) {
      notes.push(`Sub-symbol "${sub}" of ${name} does not end in _<unit>_<style>; its pins are taken as common to all units.`);
      groups.push({ unit: 0, style: 0, n: s });
      continue;
    }
    const unit = Number(m[1]);
    const style = Number(m[2]);
    units = Math.max(units, unit);
    bodyStyles = Math.max(bodyStyles, style);
    const un = text(child(s, 'unit_name')?.[1]);
    if (un && unit > 0) unitNames[unit] = un;
    groups.push({ unit, style, n: s });
  }

  // the normal drawing first (style 0 and 1), so a pin drawn again in De Morgan form keeps it
  const style = (s: number) => s || 1;
  groups.sort((a, b) => style(a.style) - style(b.style));
  const loose = new Map<string, string[]>();
  const twice = new Set<string>();
  const inUnits = new Map<string, Set<number>>();
  for (const g of groups) {
    for (const p of children(g.n, 'pin')) {
      const pin = readPin(p, g.unit, g.style, name);
      for (const number of expandNumber(pin.number)) {
        const prev = pins.find((q) => q.number === number);
        if (prev) {
          if (prev.unit !== g.unit) (inUnits.get(number) ?? inUnits.set(number, new Set([prev.unit])).get(number)!).add(g.unit);
          else if (style(prev.bodyStyle) === style(g.style)) twice.add(number);
          continue;
        }
        if (KICAD_PIN_LOOSE.has(pin.kicadType)) (loose.get(pin.kicadType) ?? loose.set(pin.kicadType, []).get(pin.kicadType)!).push(number);
        pins.push({ ...pin, number });
      }
    }
  }
  for (const [kt, ns] of loose) notes.push(`Pin(s) ${list(ns)}: KiCad's type ${kt} has no 4k7 match; taken as ${KICAD_PIN_TYPES[kt]}.`);
  for (const n of twice) notes.push(`Pin ${n} is drawn more than once in one unit; kept once.`);
  for (const [n, us] of inUnits) notes.push(`Pin ${n} is in units ${[...us].sort((a, b) => a - b).join(', ')}; kept in unit ${[...us][0]}.`);

  // stacked pins: several numbers on one spot of one unit and style
  for (const p of pins) {
    const on = pins.filter((q) => q !== p && q.unit === p.unit && q.bodyStyle === p.bodyStyle && Math.abs(q.at.x - p.at.x) < EPS && Math.abs(q.at.y - p.at.y) < EPS);
    if (on.length) p.stacked = on.map((q) => q.number).sort(byNumber);
  }
  pins.sort((a, b) => byNumber(a.number, b.number));
  if (!parent && !pins.length && !power) notes.push(`Symbol ${name} has no pins.`);

  return {
    name,
    ...(parent ? { extends: parent } : {}),
    power,
    reference: properties.Reference ?? '',
    value: properties.Value ?? name,
    ...pick(properties),
    properties,
    units,
    bodyStyles,
    ...(Object.keys(unitNames).length ? { unitNames } : {}),
    pins,
    notes,
  };
}

function readPin(p: SNode[], unit: number, bodyStyle: number, sym: string): KicadSymPin {
  const kicadType = text(p[1]) ?? '';
  const type = KICAD_PIN_TYPES[kicadType];
  const nameNode = child(p, 'name');
  const numberNode = child(p, 'number');
  const number = text(numberNode?.[1]) ?? '';
  if (!number || number === '~') throw new Error(`a pin of ${sym} has no number`);
  if (!type) throw new Error(`pin ${number} of ${sym} has an unknown electrical type "${kicadType}"`);
  const at = child(p, 'at');
  const x = num(at, 1);
  const y = num(at, 2);
  if (x === undefined || y === undefined) throw new Error(`pin ${number} of ${sym} has no position (at x y)`);
  const angle = (((num(at, 3) ?? 0) % 360) + 360) % 360;
  const kicadName = text(nameNode?.[1]) ?? '';
  const alternates = children(p, 'alternate').map((a) => plainName(text(a[1]) ?? '')).filter(Boolean);
  return {
    number,
    name: plainName(kicadName),
    kicadName,
    type,
    kicadType,
    unit,
    bodyStyle,
    hidden: flag(p, 'hide'),
    at: { x, y },
    angle,
    length: num(child(p, 'length'), 1) ?? 0,
    side: SIDES[Math.round(angle / 90) * 90 % 360]!,
    ...(alternates.length ? { alternates } : {}),
  };
}

/** KiCad 10's stacked pin numbers: "[1-3,5]" is pins 1, 2, 3 and 5 on one pin. */
function expandNumber(n: string): string[] {
  const m = /^\[(.+)\]$/.exec(n);
  if (!m) return [n];
  const out: string[] = [];
  for (const part of m[1]!.split(',').map((s) => s.trim()).filter(Boolean)) {
    const r = /^(\D*)(\d+)\s*-\s*\1(\d+)$/.exec(part);
    if (r && Number(r[3]) >= Number(r[2]) && Number(r[3]) - Number(r[2]) < 1000) {
      for (let i = Number(r[2]); i <= Number(r[3]); i++) out.push(`${r[1]}${i}`);
    } else out.push(part);
  }
  return out;
}

/**
 * A KiCad pin name in 4k7's form: `~` is no name; a name overbarred whole (`~{RESET}`, KiCad 5's
 * `~RESET`) is `/RESET`; an overbar inside a name (`R/~{W}`) loses its markup.
 */
export function plainName(n: string): string {
  if (n === '~') return '';
  const whole = /^~\{([^{}]*)\}$/.exec(n);
  if (whole) return `/${whole[1]}`;
  if (/^~[^{~]/.test(n) && !n.includes('{')) return `/${n.slice(1).replace(/~$/, '')}`;
  return n.replace(/[~_^]\{([^{}]*)\}/g, '$1');
}

/** Pin numbers in reading order: 2 before 10, A2 before A10, B1 after A10. */
function byNumber(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
}

const list = (ns: string[]) => (ns.length > 20 ? `${ns.slice(0, 20).join(', ')} … (${ns.length})` : ns.join(', '));

/* ---- the cross-check ---- */

const MAX_RENAMED = 10;

/** A pin name for comparing: no case, no overbar markup (`~{RESET}`, `/RESET`, `RESET#`, `!RESET`), no spaces. */
export function pinNameKey(n: string): string {
  return n
    .replace(/[~_^]\{([^{}]*)\}/g, '$1')
    .replace(/^[~/!]+|[~#*]+$/g, '')
    .replace(/[−–]/g, '-')
    .replace(/\s+/g, '')
    .toUpperCase();
}

/**
 * A KiCad symbol against the part: every pin of the part is in the symbol, the symbol has no pin the
 * part lacks, the counts agree, and a pin of one number has one name (overbar markup aside).
 */
export function crossCheckKicadSym(sym: ParsedKicadSymbol, against: { pins?: readonly { number: string; name?: string }[] }): IngestIssue[] {
  const issues: IngestIssue[] = [];
  if (!against.pins?.length) return issues;
  const mine = new Map(sym.pins.map((p) => [p.number.toUpperCase(), p]));
  const want = new Map(against.pins.map((p) => [p.number.toUpperCase(), p]));
  const label = (n: string, name?: string) => (name ? `${n} (${name})` : n);

  const missing = [...want].filter(([k]) => !mine.has(k)).map(([, p]) => label(p.number, p.name));
  const extra = [...mine].filter(([k]) => !want.has(k)).map(([, p]) => label(p.number, p.name));
  if (missing.length) issues.push({ severity: 'error', message: `KiCad symbol ${sym.name}: no pin ${list(missing)}, which the part has.` });
  if (extra.length) issues.push({ severity: 'warning', message: `KiCad symbol ${sym.name}: pin ${list(extra)} is not one of the part's.` });
  if (mine.size !== want.size) issues.push({ severity: 'warning', message: `KiCad symbol ${sym.name} has ${mine.size} pins, the part ${want.size}.` });

  const renamed: IngestIssue[] = [];
  for (const [k, p] of want) {
    const k2 = mine.get(k);
    if (!k2 || !p.name || !k2.name) continue;
    if (pinNameKey(p.name) !== pinNameKey(k2.kicadName) && pinNameKey(p.name) !== pinNameKey(k2.name)) {
      renamed.push({ severity: 'warning', message: `Pin ${p.number}: the KiCad symbol calls it "${k2.kicadName}", the part "${p.name}".` });
    }
  }
  issues.push(...renamed.slice(0, MAX_RENAMED));
  if (renamed.length > MAX_RENAMED) issues.push({ severity: 'warning', message: `… and ${renamed.length - MAX_RENAMED} more pins whose name differs from the part's.` });
  return issues;
}
