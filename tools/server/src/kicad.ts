/**
 * Finding and reading the user's KiCad libraries (KiCad 6 to 10): the config dir of the newest KiCad
 * found, its global `fp-lib-table` and `sym-lib-table` with their `${VAR}`s expanded, or the stock
 * library dirs where there are no tables; and the reading of a footprint by `<Library>:<Name>`, refusing
 * any file that is not in a library found. Everything here is a pure function of (platform, env, home,
 * files): the file system comes in as a `KicadFiles` view, so tests need no KiCad; `diskFiles` and `diskHost`
 * at the end are the real one, for the server's /api/kicad routes. The paths and the table grammar follow
 * KiCad's source at tag 10.0.0. See docs/design/kicad-import.md §3.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { child, children, cutKicadSymbol, parseSexpr, text, type SNode } from '@4k7/parts';

/** The file system as discovery needs it; paths are absolute and in the platform's form. */
export interface KicadFiles {
  /** Whether a file or directory is there. */
  exists(path: string): boolean;
  /** The names in a directory, or null when it is not one. */
  list(dir: string): string[] | null;
  /** A file's text, or null when it cannot be read. */
  read(path: string): string | null;
  /** The path with every symlink resolved, or null when it is not there (the disk's view has it; a test's may not). */
  real?(path: string): string | null;
  /** A file's modification time and size (after symlinks), or null; where there is none, symbol names are not cached. */
  stat?(path: string): { mtimeMs: number; size: number } | null;
}

export interface KicadHost {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  files: KicadFiles;
}

export type KicadKind = 'footprint' | 'symbol';

export interface KicadLibrary {
  /** The library's name in KiCad (its nickname), the `<Library>` of a lib id. */
  name: string;
  kind: KicadKind;
  /** The `.pretty` dir of a footprint library, the `.kicad_sym` file of a symbol library. */
  path: string;
  descr: string;
  /** The table that lists it, or "stock" for a stock dir read without a table. */
  from: string;
}

export interface KicadSkipped {
  name: string;
  kind: KicadKind;
  uri: string;
  reason: string;
  from: string;
}

export interface KicadLibraries {
  /** The platform the paths are written for. */
  platform: NodeJS.Platform;
  /** The KiCad version in use ("10.0" …), or null when only unversioned stock dirs were found. */
  version: string | null;
  configDir: string | null;
  /** The config dirs of the other versions (and installs) found, newest first. */
  others: { version: string; configDir: string }[];
  stock: { footprints: string | null; symbols: string | null };
  libraries: KicadLibrary[];
  skipped: KicadSkipped[];
  /** Tables or kicad_common.json that could not be read. */
  errors: string[];
}

/** Newest first; the first one with a config dir is the one in use. */
export const KICAD_VERSIONS = ['10.0', '9.0', '8.0', '7.0', '6.0'] as const;

const FLATPAK = 'org.kicad.KiCad';
const TABLE: Record<KicadKind, string> = { footprint: 'fp-lib-table', symbol: 'sym-lib-table' };
const HEAD: Record<string, KicadKind> = { fp_lib_table: 'footprint', sym_lib_table: 'symbol' };
const EXT: Record<KicadKind, string> = { footprint: '.kicad_mod', symbol: '.kicad_sym' };
const STOCK_SUB: Record<KicadKind, string> = { footprint: 'footprints', symbol: 'symbols' };

const pathsFor = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);
const set = (v: string | undefined): v is string => v !== undefined && v !== '';

/** A config dir candidate: where, and whether it is the Flatpak's (its documents and stock dirs differ). */
interface ConfigCandidate {
  dir: string;
  flatpak: boolean;
}

/**
 * Where KiCad keeps its settings for one version (PATHS::CalculateUserSettingsPath): KICAD_CONFIG_HOME if
 * set, else the platform's user config dir + "kicad"; on Linux also the Flatpak's.
 */
function configCandidates(h: KicadHost, ver: string): ConfigCandidate[] {
  const p = pathsFor(h.platform);
  if (set(h.env.KICAD_CONFIG_HOME)) return [{ dir: p.join(h.env.KICAD_CONFIG_HOME, ver), flatpak: false }];
  if (h.platform === 'win32') return [{ dir: p.join(h.env.APPDATA || p.join(h.home, 'AppData', 'Roaming'), 'kicad', ver), flatpak: false }];
  if (h.platform === 'darwin') return [{ dir: p.join(h.home, 'Library', 'Preferences', 'kicad', ver), flatpak: false }];
  return [
    { dir: p.join(set(h.env.XDG_CONFIG_HOME) ? h.env.XDG_CONFIG_HOME : p.join(h.home, '.config'), 'kicad', ver), flatpak: false },
    { dir: p.join(h.home, '.var', 'app', FLATPAK, 'config', 'kicad', ver), flatpak: true },
  ];
}

/**
 * The stock data dirs that hold `footprints/`, `symbols/` and `template/` (PATHS::GetStockEDALibraryPath):
 * KICAD_LIBRARY_DATA on Linux (/usr/share/kicad from packages, /usr/local for a source build; the Flatpak's
 * from the host), the bundle's SharedSupport on macOS, <install>\share\kicad on Windows.
 */
function stockCandidates(h: KicadHost, ver: string, flatpak: boolean): string[] {
  const p = pathsFor(h.platform);
  if (h.platform === 'win32') return [p.join(h.env.ProgramFiles || 'C:\\Program Files', 'KiCad', ver, 'share', 'kicad')];
  if (h.platform === 'darwin') return ['/Applications/KiCad/KiCad.app/Contents/SharedSupport'];
  const fp = [
    `/var/lib/flatpak/app/${FLATPAK}/current/active/files/share/kicad`,
    p.join(h.home, '.local', 'share', 'flatpak', 'app', FLATPAK, 'current', 'active', 'files', 'share', 'kicad'),
  ];
  const native = ['/usr/share/kicad', '/usr/local/share/kicad'];
  return flatpak ? [...fp, ...native] : [...native, ...fp];
}

/** KiCad's documents dir for a version (PATHS::getUserDocumentPath), which holds `3rdparty`. */
function documentsDir(h: KicadHost, ver: string, flatpak: boolean): string {
  const p = pathsFor(h.platform);
  const named = h.platform === 'win32' || h.platform === 'darwin' ? 'KiCad' : 'kicad';
  if (set(h.env.KICAD_DOCUMENTS_HOME)) return p.join(h.env.KICAD_DOCUMENTS_HOME, named, ver);
  if (named === 'KiCad') return p.join(h.home, 'Documents', named, ver);
  // On Linux KiCad's "documents" is the XDG data dir; inside the Flatpak that is ~/.var/app/<id>/data.
  const data = flatpak ? p.join(h.home, '.var', 'app', FLATPAK, 'data') : set(h.env.XDG_DATA_HOME) ? h.env.XDG_DATA_HOME : p.join(h.home, '.local', 'share');
  return p.join(data, 'kicad', ver);
}

/** A path without `.`/`..`/doubled separators and without a trailing separator. Never touches the disk. */
function clean(platform: NodeJS.Platform, path: string): string {
  const p = pathsFor(platform);
  const n = p.normalize(path);
  const root = p.parse(n).root;
  return n.length > root.length ? n.replace(/[\\/]+$/, '') : n;
}

/* ------------------------------ library tables ------------------------------ */

export interface LibTableRow {
  name: string;
  type: string;
  uri: string;
  options: string;
  descr: string;
  disabled: boolean;
}

/**
 * A `fp-lib-table` or `sym-lib-table`: `(fp_lib_table (version 7) (lib (name …)(type …)(uri …)(options …)
 * (descr …) (disabled) (hidden)) …)`, as KiCad's LIBRARY_TABLE_PARSER reads it.
 */
export function parseLibTable(source: string): { kind: KicadKind; rows: LibTableRow[] } | { error: string } {
  let top: SNode[];
  try {
    top = parseSexpr(source);
  } catch (e) {
    return { error: (e as Error).message };
  }
  const t = top[0];
  const kind = Array.isArray(t) && typeof t[0] === 'string' ? HEAD[t[0]] : undefined;
  if (!Array.isArray(t) || !kind) return { error: 'not a library table (no fp_lib_table or sym_lib_table)' };
  const field = (lib: SNode[], name: string) => text(child(lib, name)?.[1]) ?? '';
  const rows = children(t, 'lib').map((lib) => ({
    name: field(lib, 'name'),
    type: field(lib, 'type'),
    uri: field(lib, 'uri'),
    options: field(lib, 'options'),
    descr: field(lib, 'descr'),
    disabled: child(lib, 'disabled') !== undefined,
  }));
  return { kind, rows };
}

/** `${VAR}` and `$(VAR)` replaced through `lookup` (KiCad's ExpandEnvVarSubstitutions); the first unknown name stops it. */
export function expandUri(uri: string, lookup: (name: string) => string | undefined): { path: string } | { missing: string } {
  let missing: string | undefined;
  const path = uri.replace(/\$(?:\{([A-Za-z0-9_:]+)\}|\(([A-Za-z0-9_:]+)\))/g, (all, a: string | undefined, b: string | undefined) => {
    const name = (a ?? b)!;
    const v = lookup(name);
    if (v === undefined) missing ??= name;
    return v ?? all;
  });
  return missing !== undefined ? { missing } : { path };
}

/* -------------------------------- discovery -------------------------------- */

/** The user's KiCad libraries: the newest version's tables, or the stock dirs where it has none. */
export function discoverKicad(h: KicadHost): KicadLibraries {
  const p = pathsFor(h.platform);
  const { files } = h;
  const found: { version: string; cfg: ConfigCandidate }[] = [];
  for (const version of KICAD_VERSIONS) for (const cfg of configCandidates(h, version)) if (files.exists(cfg.dir)) found.push({ version, cfg });

  const use = found[0];
  let version = use?.version ?? null;
  const flatpak = use?.cfg.flatpak ?? false;
  // Windows installs are versioned; elsewhere the stock dir has no version in it.
  let stockDir: string | undefined;
  for (const ver of version ? [version] : KICAD_VERSIONS) {
    stockDir = stockCandidates(h, ver, flatpak).find((d) => files.exists(d));
    if (stockDir) {
      if (!version && h.platform === 'win32') version = ver;
      break;
    }
  }
  const stockOf = (kind: KicadKind) => (stockDir && files.exists(p.join(stockDir, STOCK_SUB[kind])) ? p.join(stockDir, STOCK_SUB[kind]) : null);

  const out: KicadLibraries = {
    platform: h.platform,
    version,
    configDir: use?.cfg.dir ?? null,
    others: found.slice(1).map((f) => ({ version: f.version, configDir: f.cfg.dir })),
    stock: { footprints: stockOf('footprint'), symbols: stockOf('symbol') },
    libraries: [],
    skipped: [],
    errors: [],
  };

  for (const kind of ['footprint', 'symbol'] as const) {
    const table = use ? p.join(use.cfg.dir, TABLE[kind]) : undefined;
    if (table && files.exists(table)) readTable(h, out, kind, table, lookupFor(h, out, use!.version, flatpak, stockDir));
    else readStock(h, out, kind);
  }
  return out;
}

/** A variable's value: the process environment, then kicad_common.json, then KiCad's default for the version. */
function lookupFor(h: KicadHost, out: KicadLibraries, version: string, flatpak: boolean, stockDir: string | undefined) {
  const p = pathsFor(h.platform);
  const n = version.split('.')[0];
  const common: Record<string, string> = {};
  const commonPath = p.join(out.configDir!, 'kicad_common.json');
  const raw = h.files.exists(commonPath) ? h.files.read(commonPath) : null;
  if (raw !== null) {
    try {
      const vars = (JSON.parse(raw) as { environment?: { vars?: Record<string, unknown> | null } }).environment?.vars;
      for (const [k, v] of Object.entries(vars ?? {})) if (typeof v === 'string') common[k] = v;
    } catch (e) {
      out.errors.push(`${commonPath}: ${(e as Error).message}`);
    }
  }
  const stock = stockDir ?? stockCandidates(h, version, flatpak)[0]!;
  const defaults: Record<string, string> = {
    [`KICAD${n}_FOOTPRINT_DIR`]: p.join(stock, 'footprints'),
    [`KICAD${n}_SYMBOL_DIR`]: p.join(stock, 'symbols'),
    [`KICAD${n}_TEMPLATE_DIR`]: p.join(stock, 'template'),
    [`KICAD${n}_3RD_PARTY`]: p.join(documentsDir(h, version, flatpak), '3rdparty'),
  };
  const direct = (name: string) => (set(h.env[name]) ? h.env[name] : (common[name] ?? defaults[name]));
  return (name: string): string | undefined => {
    const v = direct(name);
    if (v !== undefined) return v;
    // An older version's variable left in a table stands for this version's (ExpandEnvVarSubstitutions).
    const older = /^KICAD\d+_(FOOTPRINT_DIR|SYMBOL_DIR|3RD_PARTY)$/.exec(name);
    return older ? direct(`KICAD${n}_${older[1]}`) : undefined;
  };
}

function readTable(h: KicadHost, out: KicadLibraries, kind: KicadKind, root: string, lookup: (name: string) => string | undefined): void {
  const p = pathsFor(h.platform);
  const seen = new Set<string>();
  const key = (path: string) => (h.platform === 'win32' ? path.toLowerCase() : path);
  const names = new Set(out.libraries.filter((l) => l.kind === kind).map((l) => l.name));

  const visit = (table: string): void => {
    seen.add(key(table));
    const src = h.files.read(table);
    const parsed = src === null ? { error: 'cannot be read' } : parseLibTable(src);
    if ('error' in parsed) {
      out.errors.push(`${table}: ${parsed.error}`);
      return;
    }
    for (const row of parsed.rows) {
      const skip = (reason: string) => out.skipped.push({ name: row.name, kind, uri: row.uri, reason, from: table });
      const isTable = row.type === 'Table';
      if (row.disabled) {
        skip('disabled in KiCad');
        continue;
      }
      if (!isTable && row.type.toLowerCase() !== 'kicad') {
        skip(`type "${row.type}": only KiCad's own format is read`);
        continue;
      }
      if (/\$[{(]KIPRJMOD[})]/.test(row.uri)) {
        skip('a project library (${KIPRJMOD}): project tables are not read');
        continue;
      }
      const ex = expandUri(row.uri, lookup);
      if ('missing' in ex) {
        skip(`\${${ex.missing}} is not set (environment or KiCad's Configure Paths)`);
        continue;
      }
      if (isTable) {
        // A nested table (KiCad 10's global table names the stock one); a relative uri is relative to its table.
        const nested = clean(h.platform, p.isAbsolute(ex.path) ? ex.path : p.join(p.dirname(table), ex.path));
        if (seen.has(key(nested))) skip('this table is already read');
        else if (!h.files.exists(nested)) skip(`table not found: ${nested}`);
        else visit(nested);
        continue;
      }
      if (!p.isAbsolute(ex.path)) {
        skip(`not an absolute path: ${ex.path}`);
        continue;
      }
      const path = clean(h.platform, ex.path);
      const ok = kind === 'footprint' ? h.files.list(path) !== null : h.files.exists(path) && h.files.list(path) === null;
      if (!ok) {
        skip(`not found: ${path}`);
        continue;
      }
      if (names.has(row.name)) {
        skip('a library of this name is already listed');
        continue;
      }
      names.add(row.name);
      out.libraries.push({ name: row.name, kind, path, descr: row.descr, from: table });
    }
  };
  visit(clean(h.platform, root));
}

/** Without a table: one library per `.pretty` dir or `.kicad_sym` file of the stock dir. */
function readStock(h: KicadHost, out: KicadLibraries, kind: KicadKind): void {
  const dir = kind === 'footprint' ? out.stock.footprints : out.stock.symbols;
  if (!dir) return;
  const p = pathsFor(h.platform);
  const ext = kind === 'footprint' ? '.pretty' : '.kicad_sym';
  for (const e of (h.files.list(dir) ?? []).filter((e) => e.endsWith(ext)).sort()) {
    const path = p.join(dir, e);
    const isDir = h.files.list(path) !== null;
    if (isDir !== (kind === 'footprint')) continue;
    out.libraries.push({ name: e.slice(0, -ext.length), kind, path, descr: '', from: 'stock' });
  }
}

/* --------------------------------- reading --------------------------------- */

/** The names in `hay` closest to `needle`, best first (edit distance; containing it counts as closer). */
function closest(needle: string, hay: string[], max = 5): string[] {
  const n = needle.toUpperCase();
  const dist = (a: string, b: string) => {
    const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0]!;
      dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const t = dp[j]!;
        dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = t;
      }
    }
    return dp[b.length]!;
  };
  return hay
    .map((h) => ({ h, s: dist(n, h.toUpperCase()) - (h.toUpperCase().includes(n) ? 2 : 0) }))
    .sort((a, b) => a.s - b.s || a.h.localeCompare(b.h))
    .slice(0, max)
    .map((x) => x.h);
}

/** The `.kicad_mod` of a footprint named `<Library>:<Name>` (KiCad's lib id), or why there is none. */
export function resolveFootprint(libs: KicadLibraries, id: string, files: KicadFiles): { path: string } | { error: string; candidates: string[] } {
  const colon = id.indexOf(':');
  if (colon < 0) return { error: `"${id}" is not a KiCad footprint id: write <Library>:<Name>`, candidates: [] };
  const lib = id.slice(0, colon);
  const name = id.slice(colon + 1);
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) return { error: `"${name}" is not a footprint name`, candidates: [] };
  const fpLibs = libs.libraries.filter((l) => l.kind === 'footprint');
  const found = fpLibs.find((l) => l.name === lib);
  if (!found) return { error: `no footprint library "${lib}" in the KiCad libraries found`, candidates: closest(lib, fpLibs.map((l) => l.name)) };
  const path = pathsFor(libs.platform).join(found.path, name + EXT.footprint);
  if (files.exists(path)) return { path };
  const names = (files.list(found.path) ?? []).filter((e) => e.endsWith(EXT.footprint)).map((e) => e.slice(0, -EXT.footprint.length));
  return { error: `KiCad library "${lib}" has no footprint "${name}"`, candidates: closest(name, names) };
}

/**
 * A file's text, only if it is a footprint directly in a found `.pretty` library or a found `.kicad_sym`
 * library, with that kind's extension. The path is checked as written (no `..`, absolute) and compared
 * after normalising the string; where the file view resolves symlinks (the disk's does), the file they lead to
 * must be in a found library too, so nothing outside the libraries is ever read.
 */
export function readKicadFile(libs: KicadLibraries, path: string, kind: KicadKind, files: KicadFiles): { text: string } | { error: string } {
  const { platform } = libs;
  const p = pathsFor(platform);
  if (!p.isAbsolute(path)) return { error: `${path}: not an absolute path` };
  if (path.split(/[\\/]/).includes('..') || path.includes('\0')) return { error: `${path}: a path with ".." is refused` };
  if (!path.toLowerCase().endsWith(EXT[kind])) return { error: `${path}: a KiCad ${kind} file ends in ${EXT[kind]}` };
  const n = clean(platform, path);
  const key = (s: string) => (platform === 'win32' ? s.toLowerCase() : s);
  const mine = libs.libraries.filter((l) => l.kind === kind);
  if (kind === 'footprint' && !mine.some((l) => key(l.path) === key(p.dirname(n)))) return { error: `${path}: not in a KiCad footprint library found` };
  if (kind === 'symbol' && !mine.some((l) => key(l.path) === key(n))) return { error: `${path}: not a KiCad symbol library found` };
  // where the disk resolves symlinks, the file it leads to must be in a library found too (a link in a
  // .pretty dir pointing elsewhere is refused), compared with the libraries' own resolved paths
  let at = n;
  if (files.real) {
    const r = files.real(n);
    if (r === null) return { error: `${path}: could not read the file` };
    const reals = mine.map((l) => files.real!(l.path)).filter((x): x is string => x !== null).map(key);
    if (kind === 'footprint' ? !reals.includes(key(p.dirname(r))) : !reals.includes(key(r))) return { error: `${path}: a link to a file outside the KiCad libraries found` };
    at = r;
  }
  const t = files.read(at);
  return t === null ? { error: `${path}: could not read the file` } : { text: t };
}

/** A footprint's text by `<Library>:<Name>`, from the libraries found on this host. */
export function readFootprint(h: KicadHost, id: string): { text: string; path: string } | { error: string; candidates: string[] } {
  const libs = discoverKicad(h);
  const at = resolveFootprint(libs, id, h.files);
  if ('error' in at) return at;
  const r = readKicadFile(libs, at.path, 'footprint', h.files);
  return 'error' in r ? { error: r.error, candidates: [] } : { text: r.text, path: at.path };
}

/**
 * A symbol's text by `<Library>:<Symbol>`: the found `.kicad_sym` library named, read as any file of a library
 * is (readKicadFile: symlinks resolved, nothing outside the libraries), with only that symbol and the ones it
 * derives from cut out of it (a stock library holds hundreds). Or why not, with the closest names.
 */
export function readSymbol(h: KicadHost, id: string): { text: string; path: string; name: string } | { error: string; candidates: string[] } {
  const colon = id.indexOf(':');
  if (colon < 0) return { error: `"${id}" is not a KiCad symbol id: write <Library>:<Symbol>`, candidates: [] };
  const lib = id.slice(0, colon);
  const name = id.slice(colon + 1);
  if (!name) return { error: `"${id}" names no symbol`, candidates: [] };
  const libs = discoverKicad(h);
  const symLibs = libs.libraries.filter((l) => l.kind === 'symbol');
  const found = symLibs.find((l) => l.name === lib);
  if (!found) return { error: `no symbol library "${lib}" in the KiCad libraries found`, candidates: closest(lib, symLibs.map((l) => l.name)) };
  const r = readKicadFile(libs, found.path, 'symbol', h.files);
  if ('error' in r) return { error: r.error, candidates: [] };
  const cut = cutKicadSymbol(r.text, name);
  if ('error' in cut) return { error: `KiCad library "${lib}": ${cut.error}`, candidates: closest(name, cut.names) };
  return { text: cut.text, path: found.path, name: cut.name };
}

/** At most this many footprints or symbols in a search's answer, unless asked for fewer. */
export const KICAD_SEARCH_LIMIT = 50;

export interface KicadSearchHit {
  /** `<Library>:<Name>`, as use_kicad_footprint and kicad_library show (a footprint) or add_part (a symbol) take it. */
  id: string;
  library: string;
  name: string;
}

export interface KicadSearch {
  query: string;
  /** Best first: the name equal to the query, then starting with it, then the rest; then by lib id. */
  footprints: KicadSearchHit[];
  /** How many matched in all (more than `footprints` holds when the cap cut it). */
  total: number;
  /** How many footprint libraries were searched. */
  libraries: number;
}

/** A symbol search's answer: as KicadSearch, with the hits in `symbols` and `libraries` the symbol libraries. */
export interface KicadSymbolSearch {
  query: string;
  symbols: KicadSearchHit[];
  total: number;
  libraries: number;
}

/**
 * The lib ids `<Library>:<Name>` of `names` (per library) that hold every word of the query, case ignored,
 * ranked and cut to the cap; or the hint `empty` for a query of no words.
 */
function searchNames(libs: KicadLibrary[], namesOf: (l: KicadLibrary) => string[], query: string, limit: number, empty: string): { query: string; hits: KicadSearchHit[]; total: number; libraries: number } | { error: string } {
  const q = query.trim();
  const words = q.toUpperCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { error: empty };
  const cap = Math.max(1, Math.min(KICAD_SEARCH_LIMIT * 4, Math.floor(limit) || KICAD_SEARCH_LIMIT));
  const whole = q.toUpperCase();
  const rank = (name: string) => (name.toUpperCase() === whole ? 0 : name.toUpperCase().startsWith(whole) ? 1 : 2);
  const hits: (KicadSearchHit & { rank: number })[] = [];
  for (const l of libs) {
    for (const name of namesOf(l)) {
      const id = `${l.name}:${name}`;
      const key = id.toUpperCase();
      if (words.every((w) => key.includes(w))) hits.push({ id, library: l.name, name, rank: rank(name) });
    }
  }
  // code-point order, not the locale's: the same answer on every computer
  hits.sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { query: q, hits: hits.slice(0, cap).map(({ rank: _, ...x }) => x), total: hits.length, libraries: libs.length };
}

/**
 * Footprints of the libraries found whose lib id `<Library>:<Name>` holds every word of the query, case
 * ignored (e.g. "soic 8 3.9"). Only names: no file is read, so a search over KiCad's stock libraries
 * (some 15,000 footprints) stays quick. An empty query finds nothing; at most `limit` are listed.
 */
export function searchFootprints(h: KicadHost, query: string, limit = KICAD_SEARCH_LIMIT): KicadSearch | { error: string } {
  const libs = discoverKicad(h).libraries.filter((l) => l.kind === 'footprint');
  const namesOf = (l: KicadLibrary) => (h.files.list(l.path) ?? []).filter((e) => e.endsWith(EXT.footprint)).map((e) => e.slice(0, -EXT.footprint.length));
  const r = searchNames(libs, namesOf, query, limit, 'give words of the footprint\'s name, e.g. "SOIC-8" or "Package_SO 3.9x4.9"');
  if ('error' in r) return r;
  return { query: r.query, footprints: r.hits, total: r.total, libraries: r.libraries };
}

/**
 * The symbols a `.kicad_sym` text offers, in file order: the names of its top-level `(symbol "Name"`, by a scan
 * of the text rather than a parse (KiCad's Device library is some 2 MB). Left out: each symbol's units
 * (`Name_0_1`, `Name_1_1`: a symbol inside the one before it) and power symbols (a `(power)` among the
 * symbol's own items, before its first property or unit), which are not parts.
 */
export function kicadSymbolNames(text: string): string[] {
  const out: string[] = [];
  const re = /\(\s*symbol\s+"((?:[^"\\]|\\.)*)"/g;
  let parent: string | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1]!.replace(/\\(.)/g, '$1');
    if (parent !== null && name.startsWith(parent + '_') && /^\d+_\d+$/.test(name.slice(parent.length + 1))) continue;
    parent = name;
    const head = text.slice(re.lastIndex, re.lastIndex + 300);
    const stop = head.search(/\(\s*(?:property|symbol)\b/);
    if (/\(\s*power\b/.test(stop < 0 ? head : head.slice(0, stop))) continue;
    out.push(name);
  }
  return out;
}

/** Symbol names by library path, with the file's mtime and size when they were read (kept for the server's life). */
export type KicadSymbolNameCache = Map<string, { mtimeMs: number; size: number; names: string[] }>;
const symbolNameCache: KicadSymbolNameCache = new Map();

/**
 * Symbols of the symbol libraries found whose lib id `<Library>:<Symbol>` holds every word of the query, as
 * searchFootprints (same ranking and cap). The names come from each `.kicad_sym` (read by readKicadFile, so
 * nothing outside the libraries) by kicadSymbolNames, and are kept in `cache` by path, mtime and size: a second
 * search reads only the libraries changed since. A library that cannot be read adds no names.
 */
export function searchSymbols(h: KicadHost, query: string, limit = KICAD_SEARCH_LIMIT, cache: KicadSymbolNameCache = symbolNameCache): KicadSymbolSearch | { error: string } {
  if (!query.trim()) return { error: 'give words of the symbol\'s name, e.g. "LM358" or "Connector_Generic Conn_01x04"' };
  const found = discoverKicad(h);
  const libs = found.libraries.filter((l) => l.kind === 'symbol');
  const namesOf = (l: KicadLibrary) => {
    const st = h.files.stat?.(l.path) ?? null;
    const had = cache.get(l.path);
    if (st && had && had.mtimeMs === st.mtimeMs && had.size === st.size) return had.names;
    const r = readKicadFile(found, l.path, 'symbol', h.files);
    const names = 'error' in r ? [] : kicadSymbolNames(r.text);
    if (st && !('error' in r)) cache.set(l.path, { ...st, names });
    return names;
  };
  const r = searchNames(libs, namesOf, query, limit, '');
  if ('error' in r) return r;
  return { query: r.query, symbols: r.hits, total: r.total, libraries: r.libraries };
}

/* ------------------------------- the disk ------------------------------- */

/** The real file system as discovery reads it, with symlinks resolved before a file is read. */
export const diskFiles: KicadFiles = {
  exists: (path) => existsSync(path),
  list: (dir) => {
    try {
      return statSync(dir).isDirectory() ? readdirSync(dir) : null;
    } catch {
      return null;
    }
  },
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  real: (path) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
  stat: (path) => {
    try {
      const st = statSync(path);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  },
};

/** This computer, for discoverKicad. */
export function diskHost(): KicadHost {
  return { platform: process.platform, env: process.env, home: homedir(), files: diskFiles };
}
