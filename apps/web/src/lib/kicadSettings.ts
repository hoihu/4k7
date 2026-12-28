/**
 * Settings → KiCad libraries without the Svelte: what the 4k7 server found of the user's KiCad installation
 * (/api/kicad/libraries, discoverKicad in tools/server/src/kicad.ts) made into the lines, counts and rows the
 * section shows. It reads no design, so it is the same whatever the open design and its boards.
 * See docs/design/kicad-import.md §3 (UI).
 */
import type { KicadLibraryPort } from './kicadLibrary.ts';

/** The server's answer, as far as the section reads it. */
interface Libraries {
  version: string | null;
  configDir: string | null;
  others?: { version: string; configDir: string }[];
  stock?: { footprints: string | null; symbols: string | null };
  libraries: { name: string; kind: string; path: string; descr: string; from: string }[];
  skipped: { name: string; kind: string; uri: string; reason: string; from: string }[];
  errors: string[];
}

export interface KicadLibraryRow {
  name: string;
  kind: string;
  path: string;
  descr: string;
  /** The table that lists it, or "stock". */
  from: string;
}

export interface KicadSkippedRow {
  name: string;
  kind: string;
  uri: string;
  reason: string;
}

export type KicadLibrariesView =
  | { state: 'error'; line: string }
  | { state: 'none'; line: string }
  | {
      state: 'found';
      /** The version and settings dir in use, or the stock dirs read without settings. */
      where: string;
      /** Other versions' settings found and not used. */
      others: string[];
      counts: { footprint: number; symbol: number; skipped: number };
      summary: string;
      footprints: KicadLibraryRow[];
      symbols: KicadLibraryRow[];
      skipped: KicadSkippedRow[];
      /** Tables or kicad_common.json the server could not read. */
      errors: string[];
    };

export const KICAD_SETTINGS_NO_SERVER = 'Finding your KiCad libraries needs the 4k7 server: start 4k7 on this computer.';
const OLD_SERVER = 'This 4k7 server does not read KiCad libraries: update it.';

const libs = (n: number, kind: string) => `${n} ${kind} librar${n === 1 ? 'y' : 'ies'}`;

/** The server's answer as the section shows it. */
export function kicadLibrariesView(l: Libraries): KicadLibrariesView {
  const stock = [l.stock?.footprints, l.stock?.symbols].filter((d): d is string => !!d);
  if (!l.version && !l.configDir && !stock.length && !l.libraries.length && !l.skipped.length) {
    return { state: 'none', line: 'KiCad was not found on this computer: no settings of KiCad 6 to 10 and no stock libraries. Install KiCad (or start it once) and open this page again.' };
  }
  const where = l.configDir
    ? `KiCad ${l.version}, settings in ${l.configDir}.`
    : `${l.version ? `KiCad ${l.version}, no` : 'No'} KiCad settings found (KiCad not started yet?): KiCad's stock libraries${stock.length ? ` in ${stock.join(' and ')}` : ''}.`;
  const row = (x: Libraries['libraries'][number]): KicadLibraryRow => ({ name: x.name, kind: x.kind, path: x.path, descr: x.descr, from: x.from });
  const footprints = l.libraries.filter((x) => x.kind === 'footprint').map(row);
  const symbols = l.libraries.filter((x) => x.kind === 'symbol').map(row);
  const skipped = l.skipped.map((x) => ({ name: x.name, kind: x.kind, uri: x.uri, reason: x.reason }));
  const counts = { footprint: footprints.length, symbol: symbols.length, skipped: skipped.length };
  const parts = [
    ...(counts.footprint ? [libs(counts.footprint, 'footprint')] : []),
    ...(counts.symbol ? [libs(counts.symbol, 'symbol')] : []),
    ...(counts.skipped ? [`${counts.skipped} skipped`] : []),
  ];
  return {
    state: 'found',
    where,
    others: (l.others ?? []).map((o) => `KiCad ${o.version} (${o.configDir}), not used: 4k7 reads the newest.`),
    counts,
    summary: [...(counts.footprint || counts.symbol ? [] : ['No libraries found']), ...parts].join(' · '),
    footprints,
    symbols,
    skipped,
    errors: [...l.errors],
  };
}

/** Asks the server (not at all without it) and makes its answer into the section's view. */
export async function loadKicadLibraries(port: Pick<KicadLibraryPort, 'connected' | 'libraries'>): Promise<KicadLibrariesView> {
  if (!port.connected()) return { state: 'error', line: KICAD_SETTINGS_NO_SERVER };
  try {
    const l = (await port.libraries()) as Libraries | null;
    if (!l || !Array.isArray(l.libraries)) return { state: 'error', line: OLD_SERVER };
    return kicadLibrariesView(l);
  } catch (e) {
    return { state: 'error', line: `The 4k7 server could not read the KiCad libraries: ${(e as Error).message}` };
  }
}
