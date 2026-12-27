/**
 * The Parts view's "Use KiCad footprint…" dialog, without the Svelte: a search over the user's KiCad libraries
 * (through the 4k7 server) or a .kicad_mod file dropped in, the chosen footprint held against the part with
 * kicadFootprintVerdict (the op's own check), and the use_kicad_footprint op the Use button runs.
 * See docs/design/kicad-import.md §3 (UI) and docs/design/ui.md.
 */
import type { Design, EditOp, PartCard } from '@4k7/schema';
import { parseKicadMod, type ParsedKicadMod } from '@4k7/parts';
import { kicadFootprintVerdict } from '@4k7/kernel';
import type { KicadLibraryPort, KicadSearchResult } from './kicadLibrary.ts';

/** What the dialog needs of the app: the server (may be absent) and the design to check against. */
export type KicadDialogPort = Pick<KicadLibraryPort, 'connected' | 'search' | 'footprint' | 'design'>;

/** Results listed at most; more words narrow them. */
export const SEARCH_LIMIT = 50;

export const NO_SERVER_LINE = 'Searching your KiCad libraries needs the 4k7 server: start 4k7 on this computer. A .kicad_mod file dropped here works without it.';

export type SearchState = { ids: string[]; note: string } | { error: string };

/** The footprints whose lib id holds every word of `query`; nothing for an empty query or without the server. */
export async function searchKicad(port: KicadDialogPort, query: string, limit = SEARCH_LIMIT): Promise<SearchState> {
  if (!query.trim()) return { ids: [], note: '' };
  if (!port.connected()) return { error: NO_SERVER_LINE };
  try {
    const r = (await port.search(query.trim(), limit)) as KicadSearchResult | { error: string } | null;
    if (!r) return { error: 'This 4k7 server does not read KiCad libraries: update it.' };
    if ('error' in r) return { error: r.error };
    const ids = r.footprints.map((f) => f.id);
    const note = !ids.length
      ? `No footprint of your ${r.libraries} KiCad librar${r.libraries === 1 ? 'y' : 'ies'} holds every word. Try the package name as KiCad writes it (SOIC-8, SOT-23-5, QFN-32 5x5).`
      : r.total > ids.length
        ? `${r.total} match; the first ${ids.length} shown. Add words to narrow them.`
        : `${r.total} match.`;
    return { ids, note };
  } catch (e) {
    return { error: `The 4k7 server could not search the KiCad libraries: ${(e as Error).message}` };
  }
}

/** A footprint chosen: from a library by lib id (`footprint`), or a file's text (`file`). */
export type KicadPick = { footprint: string; text: string } | { file: string; text: string };

export const pickName = (p: KicadPick) => ('footprint' in p ? p.footprint : p.file);

/** A footprint of the libraries, read by the server. */
export async function pickFromLibrary(port: KicadDialogPort, id: string): Promise<KicadPick | { error: string }> {
  if (!port.connected()) return { error: NO_SERVER_LINE };
  try {
    const got = await port.footprint(id);
    if (!got) return { error: 'This 4k7 server does not read KiCad libraries: update it.' };
    if ('error' in got) return { error: `${id}: ${got.error}.${got.candidates?.length ? ` Closest: ${got.candidates.join(', ')}.` : ''}` };
    return { footprint: id, text: got.text };
  } catch (e) {
    return { error: `The 4k7 server could not read ${id}: ${(e as Error).message}` };
  }
}

/** A file dropped in or picked (read in the tab: no server needed). */
export function pickFromFile(name: string, text: string): KicadPick | { error: string } {
  if (!/\.kicad_mod$/i.test(name)) return { error: `${name} is not a KiCad footprint (.kicad_mod).` };
  return { file: name, text };
}

/** The chosen footprint held against the part, as use_kicad_footprint would hold it. */
export interface KicadCheck {
  pick: KicadPick;
  /** The parsed file, for the preview; null where it does not parse. */
  mod: ParsedKicadMod | null;
  /** take: Use runs it as it is; reason: only with the reason given (accept); refused: Use is off. */
  state: 'take' | 'reason' | 'refused';
  errors: string[];
  warnings: string[];
  /** The op's verdict, or why there is none (a file that is not a footprint). */
  verdict: string;
  usedBy: string;
  checkedAgainst: string | null;
}

export function checkPick(design: Design, part: string, pick: KicadPick): KicadCheck {
  const parsed = parseKicadMod(pick.text);
  const base = { pick, mod: parsed.ok ? parsed.mod : null, usedBy: '', checkedAgainst: null, warnings: [] };
  const v = kicadFootprintVerdict(design, part, pick.text);
  if ('error' in v) return { ...base, state: 'refused', errors: [v.error], verdict: 'It cannot be used.' };
  const verdict = v.take === 'yes'
    ? v.warnings.length ? 'It can be used; the warnings are kept with the part.' : 'Every pin has its pad and every pad is where the datasheet puts it.'
    : v.take === 'with_reason'
      ? "It differs from the datasheet's package. Check the datasheet's land pattern: if KiCad is right, say why to use it anyway."
      : /generic part/.test(v.verdict)
        ? `It cannot be used: ${part} is a generic part shared by several components (their footprint follows the package parameter).`
        : 'It cannot be used: its pads do not fit the part\'s pins (another variant, or wrong pin numbers).';
  return { ...base, state: v.take === 'yes' ? 'take' : v.take === 'with_reason' ? 'reason' : 'refused', errors: v.errors, warnings: v.warnings, verdict, usedBy: v.used_by, checkedAgainst: v.checked_against };
}

/** The part with the KiCad footprint, for the footprint drawing (FootprintView) beside the current one. */
export function previewCard(card: PartCard, check: KicadCheck): PartCard | null {
  if (!check.mod) return null;
  return { ...card, package: check.mod.name, packageInfo: check.mod.packageInfo };
}

/** Whether Use can run now: never when refused, and only with a reason where one is needed. */
export const canUse = (check: KicadCheck | null, reason: string) => !!check && (check.state === 'take' || (check.state === 'reason' && reason.trim().length >= 3));

/** The op Use runs (a lib id by name, so the card records it; a file by its text), or null where it cannot. */
export function useOp(part: string, check: KicadCheck | null, reason: string): Extract<EditOp, { op: 'use_kicad_footprint' }> | null {
  if (!check || !canUse(check, reason)) return null;
  const src = 'footprint' in check.pick ? { footprint: check.pick.footprint } : { text: check.pick.text };
  return { op: 'use_kicad_footprint', part, ...src, ...(check.state === 'reason' ? { accept: reason.trim() } : {}) };
}

/** The undo entry's summary. */
export const useSummary = (part: string, check: KicadCheck) => `KiCad footprint ${pickName(check.pick)} for ${part}`;
