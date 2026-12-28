import { describe, expect, it } from 'vitest';
import {
  discoverKicad,
  expandUri,
  kicadSymbolNames,
  KICAD_SEARCH_LIMIT,
  parseLibTable,
  readKicadFile,
  resolveFootprint,
  searchSymbols,
  type KicadFiles,
  type KicadSymbolNameCache,
  type KicadSymbolSearch,
  type KicadLibraries,
} from '../src/kicad.ts';

/**
 * A file system in memory: files by path (their text), directories implied by the paths under them.
 * Paths use the platform's separator as given; nothing here touches the disk.
 */
function memFiles(files: Record<string, string>, sep = '/'): KicadFiles & { reads: string[] } {
  const dirs = new Set<string>();
  for (const p of Object.keys(files)) {
    const parts = p.split(sep);
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join(sep));
  }
  const reads: string[] = [];
  return {
    reads,
    exists: (p) => p in files || dirs.has(p),
    list: (d) => {
      if (!dirs.has(d)) return null;
      const out = new Set<string>();
      for (const p of [...Object.keys(files), ...dirs]) if (p.startsWith(d + sep)) out.add(p.slice(d.length + 1).split(sep)[0]!);
      return [...out].sort();
    },
    read: (p) => {
      reads.push(p);
      return files[p] ?? null;
    },
  };
}

const MOD = '(footprint "X" (layer "F.Cu"))';
const SYM = '(kicad_symbol_lib (version 20241209))';

const fpTable = (rows: string) => `(fp_lib_table\n  (version 7)\n${rows}\n)\n`;
const symTable = (rows: string) => `(sym_lib_table\n  (version 7)\n${rows}\n)\n`;
const row = (name: string, uri: string, extra = '', type = 'KiCad') =>
  `  (lib (name "${name}")(type "${type}")(uri "${uri}")(options "")(descr "${name} parts")${extra})`;

const names = (l: KicadLibraries, kind: 'footprint' | 'symbol') => l.libraries.filter((x) => x.kind === kind).map((x) => x.name);

describe('KiCad: where the libraries are', () => {
  it('Linux: the newest version under XDG_CONFIG_HOME wins and older ones are listed', () => {
    const files = memFiles({
      '/home/u/.cfg/kicad/9.0/fp-lib-table': fpTable(row('Resistor_SMD', '${KICAD9_FOOTPRINT_DIR}/Resistor_SMD.pretty')),
      '/home/u/.cfg/kicad/8.0/fp-lib-table': fpTable(''),
      '/home/u/.config/kicad/10.0/fp-lib-table': fpTable(''), // not used: XDG_CONFIG_HOME is set
      '/usr/share/kicad/footprints/Resistor_SMD.pretty/R_0603_1608Metric.kicad_mod': MOD,
    });
    const l = discoverKicad({ platform: 'linux', env: { XDG_CONFIG_HOME: '/home/u/.cfg' }, home: '/home/u', files });
    expect(l.version).toBe('9.0');
    expect(l.configDir).toBe('/home/u/.cfg/kicad/9.0');
    expect(l.others).toEqual([{ version: '8.0', configDir: '/home/u/.cfg/kicad/8.0' }]);
    expect(l.libraries).toEqual([
      expect.objectContaining({ name: 'Resistor_SMD', kind: 'footprint', path: '/usr/share/kicad/footprints/Resistor_SMD.pretty', descr: 'Resistor_SMD parts' }),
    ]);
  });

  it('Linux: ~/.config without XDG_CONFIG_HOME, and Flatpak', () => {
    const plain = memFiles({ '/home/u/.config/kicad/10.0/fp-lib-table': fpTable('') });
    expect(discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files: plain }).configDir).toBe('/home/u/.config/kicad/10.0');
    const flat = memFiles({
      '/home/u/.var/app/org.kicad.KiCad/config/kicad/9.0/fp-lib-table': fpTable(row('Mine', '${KICAD9_3RD_PARTY}/Mine.pretty')),
      '/home/u/.var/app/org.kicad.KiCad/data/kicad/9.0/3rdparty/Mine.pretty/A.kicad_mod': MOD,
    });
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files: flat });
    expect(l.configDir).toBe('/home/u/.var/app/org.kicad.KiCad/config/kicad/9.0');
    expect(l.libraries.map((x) => x.path)).toEqual(['/home/u/.var/app/org.kicad.KiCad/data/kicad/9.0/3rdparty/Mine.pretty']);
  });

  it('macOS: ~/Library/Preferences and the app bundle', () => {
    const files = memFiles({
      '/Users/u/Library/Preferences/kicad/10.0/sym-lib-table': symTable(row('Device', '${KICAD10_SYMBOL_DIR}/Device.kicad_sym')),
      '/Users/u/Library/Preferences/kicad/7.0/sym-lib-table': symTable(''),
      '/Applications/KiCad/KiCad.app/Contents/SharedSupport/symbols/Device.kicad_sym': SYM,
    });
    const l = discoverKicad({ platform: 'darwin', env: {}, home: '/Users/u', files });
    expect(l.version).toBe('10.0');
    expect(l.others.map((o) => o.version)).toEqual(['7.0']);
    expect(l.libraries).toEqual([
      expect.objectContaining({ name: 'Device', kind: 'symbol', path: '/Applications/KiCad/KiCad.app/Contents/SharedSupport/symbols/Device.kicad_sym' }),
    ]);
  });

  it('Windows: %APPDATA% and C:\\Program Files\\KiCad\\<ver>', () => {
    const files = memFiles(
      {
        'C:\\Users\\u\\AppData\\Roaming\\kicad\\9.0\\fp-lib-table': fpTable(row('Capacitor_SMD', '${KICAD9_FOOTPRINT_DIR}/Capacitor_SMD.pretty')),
        'C:\\Users\\u\\AppData\\Roaming\\kicad\\6.0\\fp-lib-table': fpTable(''),
        'C:\\Program Files\\KiCad\\9.0\\share\\kicad\\footprints\\Capacitor_SMD.pretty\\C_0603_1608Metric.kicad_mod': MOD,
      },
      '\\',
    );
    const l = discoverKicad({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, home: 'C:\\Users\\u', files });
    expect(l.version).toBe('9.0');
    expect(l.others.map((o) => o.version)).toEqual(['6.0']);
    expect(l.stock.footprints).toBe('C:\\Program Files\\KiCad\\9.0\\share\\kicad\\footprints');
    expect(l.libraries.map((x) => x.path)).toEqual(['C:\\Program Files\\KiCad\\9.0\\share\\kicad\\footprints\\Capacitor_SMD.pretty']);
  });

  it('KICAD_CONFIG_HOME replaces the config dir', () => {
    const files = memFiles({ '/opt/kc/8.0/fp-lib-table': fpTable(''), '/home/u/.config/kicad/10.0/fp-lib-table': fpTable('') });
    const l = discoverKicad({ platform: 'linux', env: { KICAD_CONFIG_HOME: '/opt/kc' }, home: '/home/u', files });
    expect(l.configDir).toBe('/opt/kc/8.0');
  });

  it('nothing found: no version, no libraries', () => {
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files: memFiles({}) });
    expect(l).toMatchObject({ version: null, configDir: null, others: [], libraries: [], skipped: [] });
  });
});

describe('KiCad: library tables', () => {
  it('parses rows with options, descr, disabled and hidden', () => {
    const t = parseLibTable(
      fpTable(`${row('A', '/x/A.pretty')}\n  (lib (name "B")(type "Legacy")(uri "/x/b.lib")(options "x=1|y")(descr "")(disabled)(hidden))`),
    );
    expect(t).toEqual({
      kind: 'footprint',
      rows: [
        { name: 'A', type: 'KiCad', uri: '/x/A.pretty', options: '', descr: 'A parts', disabled: false },
        { name: 'B', type: 'Legacy', uri: '/x/b.lib', options: 'x=1|y', descr: '', disabled: true },
      ],
    });
    expect(parseLibTable('(sym_lib_table (version 7))')).toEqual({ kind: 'symbol', rows: [] });
    expect(parseLibTable('(fp_lib_table (lib (name "A")')).toEqual({ error: expect.stringMatching(/never closed/) });
    expect(parseLibTable('(something_else)')).toEqual({ error: expect.stringMatching(/not a library table/) });
  });

  it('expands ${VAR} and $(VAR); reports the first unknown one', () => {
    const vars: Record<string, string> = { A: '/a', B_2: '/b' };
    expect(expandUri('${A}/x/$(B_2)/y', (n) => vars[n])).toEqual({ path: '/a/x//b/y' });
    expect(expandUri('${A}/${NOPE}/z', (n) => vars[n])).toEqual({ missing: 'NOPE' });
    expect(expandUri('/plain/path', () => undefined)).toEqual({ path: '/plain/path' });
  });

  it('takes a variable from the environment, then kicad_common.json, then the version default', () => {
    const cfg = '/home/u/.config/kicad/9.0';
    const files = memFiles({
      [`${cfg}/fp-lib-table`]: fpTable(
        [
          row('FromEnv', '${MYLIB}/FromEnv.pretty'),
          row('FromCommon', '${KICAD9_3RD_PARTY}/FromCommon.pretty'),
          row('FromDefault', '${KICAD9_FOOTPRINT_DIR}/FromDefault.pretty'),
          row('OlderVar', '${KICAD8_FOOTPRINT_DIR}/FromDefault2.pretty'),
        ].join('\n'),
      ),
      [`${cfg}/kicad_common.json`]: JSON.stringify({ environment: { vars: { MYLIB: '/common/mylib', KICAD9_3RD_PARTY: '/common/3rd' } } }),
      '/env/mylib/FromEnv.pretty/a.kicad_mod': MOD,
      '/common/3rd/FromCommon.pretty/a.kicad_mod': MOD,
      '/usr/share/kicad/footprints/FromDefault.pretty/a.kicad_mod': MOD,
      '/usr/share/kicad/footprints/FromDefault2.pretty/a.kicad_mod': MOD,
    });
    const l = discoverKicad({ platform: 'linux', env: { MYLIB: '/env/mylib' }, home: '/home/u', files });
    expect(l.skipped).toEqual([]);
    expect(Object.fromEntries(l.libraries.map((x) => [x.name, x.path]))).toEqual({
      FromEnv: '/env/mylib/FromEnv.pretty',
      FromCommon: '/common/3rd/FromCommon.pretty',
      FromDefault: '/usr/share/kicad/footprints/FromDefault.pretty',
      OlderVar: '/usr/share/kicad/footprints/FromDefault2.pretty',
    });
  });

  it('the default 3rd-party dir is under the documents dir of the platform', () => {
    const files = memFiles({
      '/Users/u/Library/Preferences/kicad/9.0/fp-lib-table': fpTable(row('P', '${KICAD9_3RD_PARTY}/P.pretty')),
      '/Users/u/Documents/KiCad/9.0/3rdparty/P.pretty/a.kicad_mod': MOD,
    });
    const mac = discoverKicad({ platform: 'darwin', env: {}, home: '/Users/u', files });
    expect(mac.libraries.map((x) => x.path)).toEqual(['/Users/u/Documents/KiCad/9.0/3rdparty/P.pretty']);
    const lin = memFiles({
      '/home/u/.config/kicad/9.0/fp-lib-table': fpTable(row('P', '${KICAD9_3RD_PARTY}/P.pretty')),
      '/home/u/.local/share/kicad/9.0/3rdparty/P.pretty/a.kicad_mod': MOD,
    });
    expect(discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files: lin }).libraries.map((x) => x.path)).toEqual([
      '/home/u/.local/share/kicad/9.0/3rdparty/P.pretty',
    ]);
  });

  it('lists skipped entries with the reason', () => {
    const cfg = '/home/u/.config/kicad/9.0';
    const files = memFiles({
      [`${cfg}/fp-lib-table`]: fpTable(
        [
          row('Old', '/x/old.mod', '', 'Legacy'),
          row('Eagle', '/x/e.lbr', '', 'Eagle'),
          row('Off', '/x/Off.pretty', '(disabled)'),
          row('Proj', '${KIPRJMOD}/Proj.pretty'),
          row('Unset', '${NOT_SET}/U.pretty'),
          row('Gone', '/x/Gone.pretty'),
          row('Rel', 'rel/R.pretty'),
          row('Ok', '/x/Ok.pretty'),
          row('Ok', '/x/Ok2.pretty'),
        ].join('\n'),
      ),
      [`${cfg}/sym-lib-table`]: symTable(row('OldSym', '/x/old.lib', '', 'Legacy')),
      '/x/Off.pretty/a.kicad_mod': MOD,
      '/x/Ok.pretty/a.kicad_mod': MOD,
      '/x/Ok2.pretty/a.kicad_mod': MOD,
    });
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files });
    expect(names(l, 'footprint')).toEqual(['Ok']);
    expect(names(l, 'symbol')).toEqual([]);
    expect(l.skipped.map((s) => [s.kind, s.name, s.reason])).toEqual([
      ['footprint', 'Old', expect.stringMatching(/type "Legacy"/)],
      ['footprint', 'Eagle', expect.stringMatching(/type "Eagle"/)],
      ['footprint', 'Off', expect.stringMatching(/disabled/)],
      ['footprint', 'Proj', expect.stringMatching(/KIPRJMOD/)],
      ['footprint', 'Unset', expect.stringMatching(/\$\{NOT_SET\}/)],
      ['footprint', 'Gone', expect.stringMatching(/not found/)],
      ['footprint', 'Rel', expect.stringMatching(/absolute/)],
      ['footprint', 'Ok', expect.stringMatching(/already/)],
      ['symbol', 'OldSym', expect.stringMatching(/type "Legacy"/)],
    ]);
  });

  it('follows a "Table" row (KiCad 10) to the stock table, relative to the table that names it', () => {
    const cfg = '/home/u/.config/kicad/10.0';
    const files = memFiles({
      [`${cfg}/fp-lib-table`]: fpTable(
        [row('KiCad', '/usr/share/kicad/template/fp-lib-table', '', 'Table'), row('Loop', 'fp-lib-table', '', 'Table'), row('Mine', '/m/Mine.pretty')].join('\n'),
      ),
      '/usr/share/kicad/template/fp-lib-table': fpTable(row('Diode_SMD', '${KICAD10_FOOTPRINT_DIR}/Diode_SMD.pretty')),
      '/usr/share/kicad/footprints/Diode_SMD.pretty/D_SOD-123.kicad_mod': MOD,
      '/m/Mine.pretty/a.kicad_mod': MOD,
    });
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files });
    expect(names(l, 'footprint')).toEqual(['Diode_SMD', 'Mine']);
    expect(l.skipped.map((s) => [s.name, s.reason])).toEqual([['Loop', expect.stringMatching(/already read/)]]);
  });

  it('a table that does not parse is reported and its libraries are not guessed', () => {
    const cfg = '/home/u/.config/kicad/9.0';
    const files = memFiles({ [`${cfg}/fp-lib-table`]: '(fp_lib_table (lib', '/usr/share/kicad/footprints/A.pretty/a.kicad_mod': MOD });
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files });
    expect(l.libraries).toEqual([]);
    expect(l.errors).toEqual([expect.stringContaining(`${cfg}/fp-lib-table`)]);
  });
});

describe('KiCad: no tables (installed, never started)', () => {
  it('reads the stock dirs: one library per .pretty dir and per .kicad_sym file', () => {
    const files = memFiles({
      '/usr/share/kicad/footprints/Resistor_SMD.pretty/R_0603_1608Metric.kicad_mod': MOD,
      '/usr/share/kicad/footprints/Capacitor_SMD.pretty/C_0603_1608Metric.kicad_mod': MOD,
      '/usr/share/kicad/footprints/README.md': 'x',
      '/usr/share/kicad/symbols/Device.kicad_sym': SYM,
      '/usr/share/kicad/symbols/power.kicad_sym': SYM,
      '/usr/share/kicad/symbols/notes.txt': 'x',
    });
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files });
    expect(l.version).toBeNull();
    expect(l.stock).toEqual({ footprints: '/usr/share/kicad/footprints', symbols: '/usr/share/kicad/symbols' });
    expect(names(l, 'footprint')).toEqual(['Capacitor_SMD', 'Resistor_SMD']);
    expect(names(l, 'symbol')).toEqual(['Device', 'power']);
    expect(l.libraries.every((x) => x.from === 'stock')).toBe(true);
  });

  it('a config dir with one table missing reads the stock dir for that kind only', () => {
    const files = memFiles({
      '/home/u/.config/kicad/9.0/fp-lib-table': fpTable(''),
      '/usr/share/kicad/footprints/Resistor_SMD.pretty/R.kicad_mod': MOD,
      '/usr/share/kicad/symbols/Device.kicad_sym': SYM,
    });
    const l = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files });
    expect(names(l, 'footprint')).toEqual([]);
    expect(names(l, 'symbol')).toEqual(['Device']);
  });
});

describe('KiCad: reading a footprint', () => {
  const files = memFiles({
    '/home/u/.config/kicad/9.0/fp-lib-table': fpTable([row('Package_SO', '/lib/Package_SO.pretty'), row('Mine', '/m/Mine.pretty')].join('\n')),
    '/home/u/.config/kicad/9.0/sym-lib-table': symTable(row('Device', '/lib/Device.kicad_sym')),
    '/lib/Package_SO.pretty/SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod': MOD,
    '/lib/Package_SO.pretty/SOIC-14_3.9x8.7mm_P1.27mm.kicad_mod': MOD,
    '/lib/Package_SO.pretty/notes.txt': 'secret',
    '/lib/Device.kicad_sym': SYM,
    '/m/Mine.pretty/A.kicad_mod': MOD,
    '/etc/passwd': 'root',
    '/lib/Package_SO.pretty.kicad_mod': MOD,
  });
  const libs = discoverKicad({ platform: 'linux', env: {}, home: '/home/u', files });

  it('resolves <Library>:<Name> to the .kicad_mod and reads it', () => {
    expect(resolveFootprint(libs, 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm', files)).toEqual({
      path: '/lib/Package_SO.pretty/SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod',
    });
    expect(readKicadFile(libs, '/lib/Package_SO.pretty/SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod', 'footprint', files)).toEqual({ text: MOD });
    expect(readKicadFile(libs, '/lib/Device.kicad_sym', 'symbol', files)).toEqual({ text: SYM });
  });

  it('an unknown library or name is a clear error with the closest names', () => {
    expect(resolveFootprint(libs, 'Package_SOIC:SOIC-8', files)).toEqual({
      error: expect.stringMatching(/no footprint library "Package_SOIC"/),
      candidates: expect.arrayContaining(['Package_SO']),
    });
    const r = resolveFootprint(libs, 'Package_SO:SOIC-8', files);
    expect(r).toEqual({ error: expect.stringMatching(/"Package_SO" has no footprint "SOIC-8"/), candidates: expect.any(Array) });
    expect('candidates' in r && r.candidates[0]).toBe('SOIC-8_3.9x4.9mm_P1.27mm');
    expect(resolveFootprint(libs, 'SOIC-8', files)).toEqual({ error: expect.stringMatching(/<Library>:<Name>/), candidates: [] });
    expect(resolveFootprint(libs, 'Package_SO:../Mine.pretty/A', files)).toEqual({ error: expect.stringMatching(/not a footprint name/), candidates: [] });
    expect(resolveFootprint(libs, 'Package_SO:', files)).toEqual({ error: expect.stringMatching(/not a footprint name/), candidates: [] });
  });

  it('refuses a path outside the libraries, a .. path and a wrong extension', () => {
    const refused = (p: string, kind: 'footprint' | 'symbol' = 'footprint') => {
      const r = readKicadFile(libs, p, kind, files);
      expect(r, p).toEqual({ error: expect.any(String) });
      return (r as { error: string }).error;
    };
    files.reads.length = 0;
    expect(refused('/etc/passwd')).toMatch(/\.kicad_mod/);
    expect(refused('/etc/x.kicad_mod')).toMatch(/not in a KiCad footprint library/);
    expect(refused('/lib/Package_SO.pretty/../../etc/passwd')).toMatch(/\.\./);
    expect(refused('/lib/Package_SO.pretty/../Package_SO.pretty/SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod')).toMatch(/\.\./);
    expect(refused('/lib/Package_SO.pretty/notes.txt')).toMatch(/\.kicad_mod/);
    expect(refused('/lib/Package_SO.pretty.kicad_mod')).toMatch(/not in a KiCad footprint library/);
    expect(refused('/lib/Package_SO.pretty/sub/x.kicad_mod')).toMatch(/not in a KiCad footprint library/);
    expect(refused('lib/Package_SO.pretty/SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod')).toMatch(/absolute/);
    expect(refused('/lib/Device.kicad_sym', 'footprint')).toMatch(/\.kicad_mod/);
    expect(refused('/lib/Other.kicad_sym', 'symbol')).toMatch(/not a KiCad symbol library/);
    expect(refused('/lib/Package_SO.pretty/SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod', 'symbol')).toMatch(/\.kicad_sym/);
    expect(files.reads).toEqual([]);
  });

  it('Windows paths compare without case and with either separator', () => {
    const w = memFiles(
      {
        'C:\\Users\\u\\AppData\\Roaming\\kicad\\9.0\\fp-lib-table': fpTable(row('Lib', 'D:/kicad/Lib.pretty')),
        'D:\\kicad\\Lib.pretty\\R.kicad_mod': MOD,
        'D:\\kicad\\Other\\R.kicad_mod': MOD,
      },
      '\\',
    );
    const wl = discoverKicad({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, home: 'C:\\Users\\u', files: w });
    expect(wl.libraries.map((x) => x.path)).toEqual(['D:\\kicad\\Lib.pretty']);
    expect(resolveFootprint(wl, 'Lib:R', w)).toEqual({ path: 'D:\\kicad\\Lib.pretty\\R.kicad_mod' });
    // Allowed (Windows paths ignore case), but this in-memory disk only knows the other spelling.
    expect(readKicadFile(wl, 'd:/KICAD/lib.pretty/R.kicad_mod', 'footprint', w)).toEqual({ error: expect.stringMatching(/could not read/) });
    expect(readKicadFile(wl, 'D:/kicad/Lib.pretty/R.kicad_mod', 'footprint', w)).toEqual({ text: MOD });
    expect(readKicadFile(wl, 'D:\\kicad\\Lib.pretty\\..\\Other\\R.kicad_mod', 'footprint', w)).toEqual({ error: expect.stringMatching(/\.\./) });
  });
});

describe('KiCad: searching symbols', () => {
  // units inside their symbol, a power symbol, a derived one, a name with an escaped quote
  const LIB = `(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor")
	(symbol "LM358" (pin_names (offset 0.127)) (exclude_from_sim no)
		(property "Reference" "U" (at 0 5.08 0))
		(symbol "LM358_0_1" (polyline (pts (xy 0 0) (xy 1 1))))
		(symbol "LM358_1_1" (pin input line (at -7.62 2.54 0) (length 2.54) (name "+" ) (number "3")))
	)
	(symbol "LM358_DGK" (extends "LM358")
		(property "Reference" "U" (at 0 5.08 0))
	)
	(symbol "+3V3" (power) (pin_names (offset 0))
		(property "Reference" "#PWR" (at 0 0 0))
		(symbol "+3V3_0_1" (polyline (pts (xy 0 0) (xy 1 1))))
	)
	(symbol "TL072" (in_bom yes)
		(property "Description" "has (power) in it" (at 0 0 0))
		(symbol "TL072_1_1")
	)
	(symbol "Q \\"x\\"" (in_bom yes))
)
`;
  const setup = (more: Record<string, string> = {}) => {
    const text: Record<string, string> = {
      '/home/u/.config/kicad/9.0/sym-lib-table': symTable(row('Amplifier', '/lib/Amplifier.kicad_sym')),
      '/lib/Amplifier.kicad_sym': LIB,
      ...more,
    };
    const mem = memFiles(text);
    const mtimes: Record<string, number> = {};
    const files: KicadFiles = { ...mem, stat: (p) => (p in text ? { mtimeMs: mtimes[p] ?? 1, size: text[p]!.length } : null) };
    const cache: KicadSymbolNameCache = new Map();
    const host = { platform: 'linux' as const, env: {}, home: '/home/u', files };
    const search = (q: string, limit?: number) => searchSymbols(host, q, limit, cache) as KicadSymbolSearch & { error?: string };
    return { text, mtimes, reads: mem.reads, search };
  };
  const libReads = (reads: string[]) => reads.filter((r) => r.endsWith('.kicad_sym')).length;

  it('lists the top-level symbols, not their units nor power symbols', () => {
    expect(kicadSymbolNames(LIB)).toEqual(['LM358', 'LM358_DGK', 'TL072', 'Q "x"']);
    expect(kicadSymbolNames('(kicad_symbol_lib (version 1))')).toEqual([]);
  });

  it('finds a symbol by part of its name, with its lib id, best first', () => {
    const { search } = setup();
    expect(search('lm358')).toEqual({
      query: 'lm358',
      symbols: [
        { id: 'Amplifier:LM358', library: 'Amplifier', name: 'LM358' },
        { id: 'Amplifier:LM358_DGK', library: 'Amplifier', name: 'LM358_DGK' },
      ],
      total: 2,
      libraries: 1,
    });
    expect(search('amp 072').symbols.map((s) => s.id)).toEqual(['Amplifier:TL072']);
    // units and power symbols are not offered
    expect(search('_1_1').symbols).toEqual([]);
    expect(search('3V3').symbols).toEqual([]);
  });

  it('says so for an empty query and finds nothing where nothing matches', () => {
    const { search } = setup();
    expect(search('  ')).toEqual({ error: expect.stringMatching(/give words/) });
    expect(search('NE555')).toEqual({ query: 'NE555', symbols: [], total: 0, libraries: 1 });
  });

  it('lists at most the cap, saying how many matched', () => {
    const many = Array.from({ length: KICAD_SEARCH_LIMIT + 20 }, (_, i) => `(symbol "R_${String(i).padStart(3, '0')}" (in_bom yes) (symbol "R_${String(i).padStart(3, '0')}_1_1"))`);
    const { search } = setup({ '/lib/Amplifier.kicad_sym': `(kicad_symbol_lib (version 1)\n${many.join('\n')})` });
    const all = search('R_');
    expect(all.symbols).toHaveLength(KICAD_SEARCH_LIMIT);
    expect(all.total).toBe(KICAD_SEARCH_LIMIT + 20);
    expect(search('R_', 3).symbols.map((s) => s.name)).toEqual(['R_000', 'R_001', 'R_002']);
  });

  it('reads an unchanged library once, and again when it changed', () => {
    const { text, mtimes, reads, search } = setup();
    expect(search('LM358').total).toBe(2);
    expect(libReads(reads)).toBe(1);
    expect(search('TL072').total).toBe(1);
    expect(libReads(reads)).toBe(1);
    // the same size, a later mtime
    text['/lib/Amplifier.kicad_sym'] = LIB.replace('TL072', 'TL082');
    mtimes['/lib/Amplifier.kicad_sym'] = 2;
    expect(search('TL082').symbols.map((s) => s.id)).toEqual(['Amplifier:TL082']);
    expect(libReads(reads)).toBe(2);
    // the same mtime, another size
    text['/lib/Amplifier.kicad_sym'] = LIB.replace('TL072', 'TL0720');
    expect(search('TL0720').total).toBe(1);
    expect(libReads(reads)).toBe(3);
    expect(search('TL0720').total).toBe(1);
    expect(libReads(reads)).toBe(3);
  });
});
