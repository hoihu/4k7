/**
 * A part card made from a KiCad symbol and its footprint (kicad_library add_part): the symbol gives the
 * pins (numbers, names, KiCad's pin types), the units and the way the pins are arranged; the footprint
 * (the symbol's `Footprint` property, or one given) the pads. The two are held against each other first:
 * a pin without its pad, or pads for pins the symbol lacks, refuse the part with the pins named. And the
 * cut of one symbol out of a library file, so the server hands the tab one symbol and not the library.
 * See docs/design/kicad-import.md §3 (story 2) and docs/design/part-ingest.md.
 */
import type { IngestIssue, PartCard, PartCategory, PinSide, SymbolLayout, SymbolUnit } from '@4k7/schema';
import { footprintFor } from './footprint.ts';
import { crossCheckKicadMod, parseKicadMod } from './kicad-mod.ts';
import { kicadSymbol, kicadSymPins, parseKicadSym, type KicadSymPin, type ParsedKicadSymbol } from './kicad-sym.ts';
import { isTwoPin } from './symbolgen.ts';

export interface KicadPartInput {
  /** A `.kicad_sym` file: a whole library, or one symbol cut from it (`cutKicadSymbol`). */
  symbolText: string;
  /** The symbol's name in it; may be left out where the file holds only one. */
  name?: string;
  /** Where the symbol came from: its lib id "<Library>:<Symbol>"; default "<Symbol>.kicad_sym" (a file given as text). */
  symbolFrom?: string;
  /** The footprint: a `.kicad_mod` file, and its lib id or file name. */
  footprint?: { text: string; from: string };
}

export type KicadPartResult =
  | {
      ok: true;
      card: PartCard;
      /** What the symbol and footprint check found that does not refuse the part (extra pads of a pin …). */
      issues: IngestIssue[];
      /** What the readers took differently from the files, or left out. */
      notes: string[];
    }
  | { ok: false; reason: string; candidates?: string[] };

/** The 4k7 category of a KiCad reference prefix (the symbol's `Reference` property without "?"). */
function categoryOf(prefix: string, sym: ParsedKicadSymbol): PartCategory {
  const words = `${sym.name} ${sym.keywords.join(' ')} ${sym.description ?? ''}`;
  switch (prefix) {
    case 'R':
      return 'resistor';
    case 'C':
      return 'capacitor';
    case 'L':
      return 'inductor';
    case 'D':
      return /\bLED\b/i.test(words) ? 'led' : 'diode';
    case 'Q':
      return 'transistor';
    case 'Y':
    case 'X':
      return 'crystal';
    case 'J':
    case 'P':
    case 'CN':
      return 'connector';
    case 'U':
    case 'IC':
      return 'ic';
    default:
      return 'other';
  }
}

/** FNV-1a of a file's text, as the kernel hashes it ("fnv1a:<hex>" in KicadSource). */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * The card for a KiCad symbol with its footprint, or why not. Never throws. The card is a library part
 * (`kicad:<Symbol>`, `provenance.source: 'kicad'`), its footprint the KiCad one as use_kicad_footprint
 * would take it, with where both came from in `kicad`.
 */
export function kicadPartCard(input: KicadPartInput): KicadPartResult {
  const file = input.symbolFrom ?? 'file';
  const parsed = parseKicadSym(input.symbolText);
  if (!parsed.ok) return { ok: false, reason: `KiCad symbol ${file}: ${parsed.reason}` };
  const names = parsed.lib.symbols.map((s) => s.name);
  let sym: ParsedKicadSymbol | undefined;
  if (input.name) {
    sym = kicadSymbol(parsed.lib, input.name);
    if (!sym) return { ok: false, reason: `KiCad symbol ${file} has no symbol "${input.name}"`, candidates: names };
  } else {
    const parts = parsed.lib.symbols.filter((s) => !s.power);
    if (parts.length !== 1) return { ok: false, reason: `KiCad symbol ${file} holds ${parts.length} symbols: name the one to add`, candidates: names };
    sym = parts[0]!;
  }
  if (sym.power) return { ok: false, reason: `KiCad symbol ${sym.name} is a power symbol (a net in 4k7, not a part): name the net with connect instead` };
  if (!sym.pins.length) return { ok: false, reason: `KiCad symbol ${sym.name} has no pins${sym.notes.length ? ` (${sym.notes.join(' ')})` : ''}` };
  if (!input.footprint) {
    return { ok: false, reason: `KiCad symbol ${sym.name} names no footprint${sym.fpFilters.length ? ` (its footprint filters: ${sym.fpFilters.join(', ')})` : ''}: give one` };
  }
  const mod = parseKicadMod(input.footprint.text);
  if (!mod.ok) return { ok: false, reason: `KiCad footprint ${input.footprint.from}: ${mod.reason}` };

  const symbolFrom = input.symbolFrom ?? `${sym.name}.kicad_sym`;
  const pins = kicadSymPins(sym);
  // the symbol against its footprint: every pin has a pad and every pad a pin (no datasheet package to hold the pads against)
  const issues = crossCheckKicadMod(mod.mod, { pins });
  const errors = issues.filter((i) => i.severity === 'error');
  if (errors.length) {
    return {
      ok: false,
      reason: `KiCad symbol ${sym.name} and footprint ${mod.mod.name} disagree: ${errors.map((i) => i.message).join(' ')} Pick the footprint made for this symbol's pins, or fix the symbol in KiCad.`,
      candidates: pins.map((p) => `${p.number} ${p.name}`),
    };
  }
  const pkg = mod.mod.packageInfo;
  const fp = footprintFor(pkg, pins.map((p) => p.number));
  if (!fp.ok) return { ok: false, reason: `KiCad footprint ${mod.mod.name} for ${sym.name}: ${fp.reason}` };

  const reference = sym.reference.replace(/[^A-Za-z]/g, '') || 'U';
  const category = categoryOf(reference.toUpperCase(), sym);
  const datasheet = sym.datasheet && /^https?:\/\//i.test(sym.datasheet) ? sym.datasheet : undefined;
  const value = sym.value && sym.value !== reference ? sym.value : sym.name;
  const base: PartCard = {
    id: `kicad:${sym.name}`,
    ...(category === 'ic' || category === 'transistor' || category === 'diode' || category === 'led' || category === 'crystal' ? { mpn: value } : {}),
    title: value,
    ...(sym.properties.Manufacturer || sym.properties.MANUFACTURER ? { manufacturer: sym.properties.Manufacturer ?? sym.properties.MANUFACTURER } : {}),
    description: sym.description ?? `${sym.name} (KiCad symbol)`,
    category,
    refPrefix: reference.toUpperCase(),
    package: mod.mod.name,
    pins,
    params: {},
    ...(datasheet ? { datasheet } : {}),
    provenance: { source: 'kicad', note: `KiCad symbol ${symbolFrom}, footprint ${input.footprint.from}` },
    notes: ["Pins and pin types are the KiCad symbol's, not checked against a datasheet: read the datasheet before relying on a pin's type."],
    packageInfo: pkg,
    kicad: {
      symbol: { from: symbolFrom, hash: `fnv1a:${fnv1a(input.symbolText)}`, issues: sym.notes.map((message) => ({ severity: 'warning' as const, message })) },
      footprint: { from: input.footprint.from, hash: `fnv1a:${fnv1a(input.footprint.text)}`, issues },
    },
  };
  // KiCad's arrangement of the pins for a box symbol; a two-pin part is drawn by its category
  const card = isTwoPin(base) ? base : { ...base, ...arrangement(sym) };
  return { ok: true, card, issues, notes: [...sym.notes, ...mod.mod.notes] };
}

/* ---- the pins' arrangement ---- */

const MAX_GAP = 3;

/**
 * A symbol's pins as 4k7 arranges a box: one layout, or one per unit (KiCad's units A, B …; pins common to
 * every unit as one more unit). Each side in KiCad's order (left and right top down, top and bottom left to
 * right), pins on one spot stacked, and the gaps between them kept (up to three rows).
 */
function arrangement(sym: ParsedKicadSymbol): { symbolLayout: SymbolLayout } | { units: SymbolUnit[] } {
  if (sym.units <= 1) return { symbolLayout: layoutOf(sym.pins) };
  const letter = (i: number) => String.fromCharCode(65 + i);
  const units: SymbolUnit[] = [];
  for (let u = 1; u <= sym.units; u++) {
    const pins = sym.pins.filter((p) => p.unit === u);
    if (pins.length) units.push({ name: letter(units.length), title: sym.unitNames?.[u] ?? `Unit ${letter(u - 1)}`, layout: layoutOf(pins) });
  }
  const common = sym.pins.filter((p) => p.unit === 0);
  if (common.length) units.push({ name: letter(units.length), title: common.every((p) => p.type === 'pwr_in') ? 'Power' : 'Common', layout: layoutOf(common) });
  return { units };
}

function layoutOf(pins: KicadSymPin[]): SymbolLayout {
  const out: SymbolLayout = { left: [], right: [], top: [], bottom: [] };
  // rows (left, right) by y, down from the top; columns (top, bottom) by x, from the left; on one grid per pair so both sides line up
  for (const pair of [['left', 'right'], ['top', 'bottom']] as const) {
    const along = (p: KicadSymPin) => (pair[0] === 'left' ? -p.at.y : p.at.x);
    const on = pins.filter((p) => (pair as readonly PinSide[]).includes(p.side));
    if (!on.length) continue;
    const coords = [...new Set(on.map((p) => round(along(p))))].sort((a, b) => a - b);
    const steps = coords.slice(1).map((c, i) => c - coords[i]!).filter((d) => d > 1e-6);
    const pitch = steps.length ? Math.min(...steps) : 2.54;
    for (const side of pair) {
      const mine = on.filter((p) => p.side === side);
      const spots = new Map<number, string[]>();
      for (const p of mine) {
        const k = round(along(p));
        (spots.get(k) ?? spots.set(k, []).get(k)!).push(p.number);
      }
      let last: number | null = null;
      for (const k of [...spots.keys()].sort((a, b) => a - b)) {
        const slot = Math.round((k - coords[0]!) / pitch);
        const gap = last === null ? slot : slot - last - 1;
        for (let i = 0; i < Math.min(gap, MAX_GAP); i++) out[side].push(null);
        out[side].push(spots.get(k)!);
        last = slot;
      }
    }
  }
  return out;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

/* ---- one symbol out of a library ---- */

/**
 * One symbol of a `.kicad_sym` library as a library file of its own: the library's header (version,
 * generator) and the symbol, with the symbols it derives from (`extends`), cut from the text as it is.
 * Its name exact, else ignoring case; where there is none, the library's symbol names. Never throws.
 */
export function cutKicadSymbol(source: string, name: string): { text: string; name: string } | { error: string; names: string[] } {
  const spans = topLevel(source);
  if (!spans) return { error: 'not a KiCad symbol library', names: [] };
  const symbols = spans.items.filter((s) => s.head === 'symbol' && s.name !== undefined);
  const byName = new Map(symbols.map((s) => [s.name!, s]));
  const found = byName.get(name) ?? symbols.find((s) => s.name!.toUpperCase() === name.toUpperCase());
  if (!found) return { error: `no symbol "${name}"`, names: symbols.map((s) => s.name!) };
  const chain = [found];
  for (let s = found; ; ) {
    const parent = /\(\s*extends\s+"((?:[^"\\]|\\.)*)"/.exec(source.slice(s.start, s.end))?.[1];
    const p = parent !== undefined ? byName.get(parent) : undefined;
    if (!p || chain.includes(p)) break;
    chain.unshift(p);
    s = p;
  }
  const header = spans.items.filter((s) => s.head !== 'symbol').map((s) => source.slice(s.start, s.end));
  const body = chain.map((s) => source.slice(s.start, s.end));
  return { text: `(kicad_symbol_lib ${header.join(' ')}\n  ${body.join('\n  ')}\n)\n`, name: found.name! };
}

interface Span {
  head: string;
  name?: string;
  start: number;
  end: number;
}

/** The lists directly inside a file's `(kicad_symbol_lib …)`, with where each starts and ends; null where there is none. */
function topLevel(src: string): { items: Span[] } | null {
  const open = /\(\s*kicad_symbol_lib\b/.exec(src);
  if (!open) return null;
  const items: Span[] = [];
  let depth = 1;
  let i = open.index + open[0].length;
  let cur: Span | null = null;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '(') {
      depth++;
      if (depth === 2) {
        const m = /^\(\s*([^\s()"]+)\s*(?:"((?:[^"\\]|\\.)*)")?/.exec(src.slice(i, i + 300));
        cur = { head: m?.[1] ?? '', ...(m?.[2] !== undefined ? { name: m[2].replace(/\\(.)/g, '$1') } : {}), start: i, end: i };
      }
    } else if (c === ')') {
      depth--;
      if (depth === 1 && cur) {
        cur.end = i + 1;
        items.push(cur);
        cur = null;
      }
      if (depth === 0) return { items };
    }
    i++;
  }
  return null;
}
