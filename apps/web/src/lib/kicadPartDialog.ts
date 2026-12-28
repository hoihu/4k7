/**
 * The Parts view's "From KiCad" import dialog, without the Svelte: a symbol chosen by lib id (read by the 4k7
 * server) or from a dropped .kicad_sym file, its footprint (the symbol's Footprint property, or one given by lib
 * id or as a .kicad_mod file), symbols suggested as the lib id is typed (the server's symbol search), the preview (the pins, which have no pad, the check's verdict), and Add, which is
 * kicad_library add_part's own path (addKicadPart). See docs/design/kicad-import.md §3 (UI) and docs/design/ui.md.
 */
import type { PartCard } from '@4k7/schema';
import { kicadSymbol, parseKicadMod, parseKicadSym, type ParsedKicadSymbol } from '@4k7/parts';
import { addKicadPart, KICAD_NO_SERVER_PART, prepareKicadPart, type KicadLibraryPort, type KicadPartPrepared, type KicadPartRequest } from './kicadLibrary.ts';

/** What the dialog needs of the app: the server (may be absent) and the part library. */
export type KicadPartPort = Pick<KicadLibraryPort, 'connected' | 'search' | 'symbol' | 'footprint' | 'hasPart' | 'addPart'>;

export const NO_SERVER_PART_LINE = 'Adding a part from KiCad needs the 4k7 server (it reads your KiCad libraries and keeps the part library): start 4k7 on this computer.';

/** The symbol chosen: by lib id from the user's libraries, or one symbol of a file dropped in. */
export type SymbolChoice = { symbol: string } | { file: string; text: string; name: string };
/** The footprint: the one the symbol names (default), one by lib id, or a .kicad_mod file. */
export type FootprintChoice = { kind: 'symbol' } | { kind: 'lib'; id: string } | { kind: 'file'; file: string; text: string };

const LIB_ID = /^[^:\s][^:]*:[^:]*\S$/;

/** Why `id` is not a KiCad lib id `<Library>:<Name>`, or null where it is one. */
export function libIdError(id: string, what = 'symbol'): string | null {
  const t = id.trim();
  if (!t) return null;
  return LIB_ID.test(t) ? null : `A KiCad ${what} is named <Library>:<Name>, e.g. ${what === 'symbol' ? 'Amplifier_Operational:LM358' : 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm'}.`;
}

/** Symbols suggested at most; more words narrow them. */
export const SYMBOL_SUGGESTIONS = 20;

export type SymbolSuggestions = { ids: string[]; note: string } | { error: string };

/**
 * The symbols whose lib id holds every word typed in the symbol field (the server's symbol search). Nothing, and
 * no request, for an empty field or without the server (the dialog says to start it).
 */
export async function suggestSymbols(port: Pick<KicadPartPort, 'connected' | 'search'>, query: string, limit = SYMBOL_SUGGESTIONS): Promise<SymbolSuggestions> {
  const q = query.trim();
  if (!q || !port.connected()) return { ids: [], note: '' };
  try {
    const r = (await port.search(q, limit, 'symbol')) as { symbols?: { id: string }[]; total: number; libraries: number } | { error: string } | null;
    if (r && 'error' in r) return { error: r.error };
    // an older server ignores the kind and answers footprints
    if (!r || !Array.isArray(r.symbols)) return { error: 'This 4k7 server does not search KiCad symbols: update it, or name the symbol as KiCad does.' };
    const ids = r.symbols.map((s) => s.id);
    const note = !ids.length
      ? `No symbol of your ${r.libraries} KiCad symbol librar${r.libraries === 1 ? 'y' : 'ies'} holds every word. Try the part number as KiCad writes it (LM358, Conn_01x04) or the library's name.`
      : r.total > ids.length
        ? `${r.total} match; the first ${ids.length} shown. Add words to narrow them.`
        : '';
    return { ids, note };
  } catch (e) {
    return { error: `The 4k7 server could not search the KiCad symbols: ${(e as Error).message}` };
  }
}

/** The lib id Enter takes in the symbol field: the hit the text names, else the first hit, else the text. */
export function symbolOnEnter(query: string, ids: string[]): string {
  const q = query.trim();
  return ids.find((id) => id.toUpperCase() === q.toUpperCase()) ?? ids[0] ?? q;
}

/** A .kicad_sym file dropped in or picked (read in the tab): the part symbols in it, power symbols left out. */
export function symbolsInFile(file: string, text: string): { file: string; text: string; names: string[] } | { error: string } {
  if (!/\.kicad_sym$/i.test(file)) return { error: `${file} is not a KiCad symbol library (.kicad_sym).` };
  const r = parseKicadSym(text);
  if (!r.ok) return { error: `${file}: ${r.reason}.` };
  const names = r.lib.symbols.filter((s) => !s.power).map((s) => s.name);
  if (!names.length) return { error: `${file} holds no part symbol${r.lib.symbols.length ? ' (only power symbols)' : ''}.` };
  return { file, text, names };
}

/** A .kicad_mod file dropped in or picked, for the footprint. */
export function footprintFile(file: string, text: string): FootprintChoice | { error: string } {
  if (!/\.kicad_mod$/i.test(file)) return { error: `${file} is not a KiCad footprint (.kicad_mod).` };
  return { kind: 'file', file, text };
}

/** The add_part input the choices make. */
export function partRequest(sym: SymbolChoice, fp: FootprintChoice): KicadPartRequest {
  const s = 'symbol' in sym ? { symbol: sym.symbol.trim() } : { text: sym.text, name: sym.name };
  const f = fp.kind === 'lib' ? { footprint: fp.id.trim() } : fp.kind === 'file' ? { footprint_text: fp.text } : {};
  return { ...s, ...f };
}

export interface PinRow {
  number: string;
  name: string;
  /** 4k7's pin type, as the card gets it (from KiCad's electrical type). */
  type: string;
  /** The unit as a letter (A, B …), "all" for a pin common to every unit; empty for a symbol of one unit. */
  unit: string;
  /** The footprint has no pad of this number. */
  noPad: boolean;
}

/** What the dialog shows for a choice, and whether Add can run. */
export interface PartPreview {
  /** add: Add runs; refused: it cannot (the reason in `error`). */
  state: 'add' | 'refused';
  /** The symbol's name, and its Footprint property (the default footprint) where it has one. */
  symbol: string | null;
  footprintProperty: string | null;
  /** The footprint checked: its lib id or file name; null where none was read. */
  footprint: string | null;
  pins: PinRow[];
  /** The card Add saves (state add). */
  card: PartCard | null;
  error: string;
  warnings: string[];
  notes: string[];
}

/** The symbol of a file's text by name, or its only part symbol. */
function symbolOf(text: string, name?: string): ParsedKicadSymbol | undefined {
  const r = parseKicadSym(text);
  if (!r.ok) return undefined;
  if (name) return kicadSymbol(r.lib, name);
  const parts = r.lib.symbols.filter((s) => !s.power);
  return parts.length === 1 ? parts[0] : undefined;
}

function pinRows(sym: ParsedKicadSymbol, footprintText?: string): PinRow[] {
  const mod = footprintText ? parseKicadMod(footprintText) : null;
  const pads = mod?.ok ? new Set(mod.mod.footprint.pads.flatMap((p) => [p.number, ...(p.also ?? [])])) : null;
  return sym.pins.map((p) => ({
    number: p.number,
    name: p.name,
    type: p.type,
    unit: sym.units > 1 ? (p.unit === 0 ? 'all' : String.fromCharCode(64 + p.unit)) : '',
    noPad: !!pads && !pads.has(p.number),
  }));
}

/** The preview from add_part's own check (prepareKicadPart), changing nothing. */
export function previewOf(sym: SymbolChoice, fp: FootprintChoice, r: KicadPartPrepared): PartPreview {
  const text = r.symbolText ?? ('text' in sym ? sym.text : undefined);
  const s = text ? symbolOf(text, 'name' in sym ? sym.name : undefined) : undefined;
  const footprint = r.footprint?.from ?? (fp.kind === 'lib' ? fp.id.trim() : fp.kind === 'file' ? fp.file : null);
  const base = { symbol: s?.name ?? null, footprintProperty: s?.footprint ?? null, footprint, pins: s ? pinRows(s, r.footprint?.text) : [], notes: r.ok ? r.notes : [] };
  if (!r.ok) return { ...base, state: 'refused', card: null, error: r.error, warnings: [] };
  return { ...base, state: 'add', card: r.card, error: '', warnings: r.issues.map((i) => i.message) };
}

/** The preview for the choices: the symbol and footprint read and checked as add_part would. */
export async function previewKicadPart(port: KicadPartPort, sym: SymbolChoice, fp: FootprintChoice): Promise<PartPreview> {
  const r = await prepareKicadPart(partRequest(sym, fp), port);
  return previewOf(sym, fp, r);
}

/** Whether Add can run now. */
export const canAdd = (p: PartPreview | null, online: boolean) => online && p?.state === 'add';

/** Add: kicad_library add_part's path, the card saved to the user's library; the card, or why not. */
export async function addFromDialog(port: KicadPartPort, sym: SymbolChoice, fp: FootprintChoice): Promise<{ card: PartCard } | { error: string }> {
  const r = await addKicadPart(partRequest(sym, fp), port);
  return r.ok ? { card: r.card } : { error: r.error };
}

/** The no-server line where the preview's error is add_part's own. */
export const errorLine = (p: PartPreview) => (p.error === KICAD_NO_SERVER_PART ? NO_SERVER_PART_LINE : p.error);
