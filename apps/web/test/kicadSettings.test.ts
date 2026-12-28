import { afterEach, describe, expect, it } from 'vitest';
import { discoverKicad } from '../../../tools/server/src/kicad.ts';
import { fakeKicad } from '../../../tools/server/test/kicad-fixture.ts';
import { KICAD_SETTINGS_NO_SERVER, kicadLibrariesView, loadKicadLibraries } from '../src/lib/kicadSettings.ts';

/**
 * Settings → KiCad libraries without the Svelte: the server's /api/kicad/libraries answer made into the lines,
 * counts and rows shown. See docs/design/kicad-import.md §3 (UI, step 3h).
 */

const lib = (name: string, kind: 'footprint' | 'symbol') => ({ name, kind, path: `/k/${name}.${kind === 'footprint' ? 'pretty' : 'kicad_sym'}`, descr: '', from: '/cfg/9.0/fp-lib-table' });

const LEGACY = `type "Legacy": only KiCad's own format is read`;

const FAKE = {
  platform: 'linux',
  version: '9.0',
  configDir: '/home/u/.config/kicad/9.0',
  others: [{ version: '8.0', configDir: '/home/u/.config/kicad/8.0' }],
  stock: { footprints: '/usr/share/kicad/footprints', symbols: '/usr/share/kicad/symbols' },
  libraries: [lib('Package_SO', 'footprint'), lib('Resistor_SMD', 'footprint'), lib('Device', 'symbol')],
  skipped: [{ name: 'Legacy', kind: 'footprint', uri: '/old/legacy.mod', reason: LEGACY, from: '/cfg/9.0/fp-lib-table' }],
  errors: ['/cfg/9.0/sym-lib-table: unbalanced parenthesis'],
};

const port = (answer: unknown, connected = true) => {
  const calls: string[] = [];
  return {
    calls,
    port: {
      connected: () => connected,
      libraries: async () => {
        calls.push('libraries');
        return answer;
      },
    },
  };
};

describe('Settings → KiCad libraries', () => {
  it('counts and lists the footprint and symbol libraries, and the skipped ones with why', async () => {
    const { port: p } = port(FAKE);
    const v = await loadKicadLibraries(p);
    if (v.state !== 'found') throw new Error(`expected found, got ${v.state}`);
    expect(v.where).toBe('KiCad 9.0, settings in /home/u/.config/kicad/9.0.');
    expect(v.others).toEqual(['KiCad 8.0 (/home/u/.config/kicad/8.0), not used: 4k7 reads the newest.']);
    expect(v.counts).toEqual({ footprint: 2, symbol: 1, skipped: 1 });
    expect(v.summary).toBe('2 footprint libraries · 1 symbol library · 1 skipped');
    expect(v.footprints.map((r) => r.name)).toEqual(['Package_SO', 'Resistor_SMD']);
    expect(v.footprints[0]).toMatchObject({ kind: 'footprint', path: '/k/Package_SO.pretty' });
    expect(v.symbols).toEqual([expect.objectContaining({ name: 'Device', kind: 'symbol', path: '/k/Device.kicad_sym' })]);
    expect(v.skipped).toEqual([{ name: 'Legacy', kind: 'footprint', uri: '/old/legacy.mod', reason: LEGACY }]);
    expect(v.errors).toEqual(['/cfg/9.0/sym-lib-table: unbalanced parenthesis']);
  });

  it('reads the answer the server gives for a real KiCad dir', async () => {
    const cleanups: (() => void)[] = [];
    try {
      const { host } = fakeKicad(cleanups, {}, '(kicad_symbol_lib (version 20231120))');
      const v = kicadLibrariesView(discoverKicad(host));
      if (v.state !== 'found') throw new Error(`expected found, got ${v.state}`);
      expect(v.where).toMatch(/^KiCad 9\.0, settings in .*9\.0\.$/);
      expect(v.summary).toBe('1 footprint library · 1 symbol library');
      expect(v.footprints[0]).toMatchObject({ name: 'Lib', descr: 'mine' });
      expect(v.symbols[0]).toMatchObject({ name: 'Mine', descr: 'my symbols' });
      expect(v.skipped).toEqual([]);
    } finally {
      for (const c of cleanups.splice(0).reverse()) c();
    }
  });

  it('says plainly when KiCad is not found', () => {
    const v = kicadLibrariesView({ ...FAKE, version: null, configDir: null, others: [], stock: { footprints: null, symbols: null }, libraries: [], skipped: [], errors: [] });
    expect(v).toEqual({ state: 'none', line: expect.stringMatching(/^KiCad was not found on this computer: no settings of KiCad 6 to 10 and no stock libraries\./) });
  });

  it('names stock libraries read without settings', () => {
    const v = kicadLibrariesView({ ...FAKE, version: null, configDir: null, others: [], skipped: [], errors: [] });
    if (v.state !== 'found') throw new Error(`expected found, got ${v.state}`);
    expect(v.where).toBe("No KiCad settings found (KiCad not started yet?): KiCad's stock libraries in /usr/share/kicad/footprints and /usr/share/kicad/symbols.");
  });

  it('says so when KiCad is found but lists no library', () => {
    const v = kicadLibrariesView({ ...FAKE, others: [], libraries: [], skipped: [], errors: [] });
    if (v.state !== 'found') throw new Error(`expected found, got ${v.state}`);
    expect(v.summary).toBe('No libraries found');
    expect(v.footprints).toEqual([]);
  });

  it('without the server gives the no-server line and asks nothing', async () => {
    const { port: p, calls } = port(FAKE, false);
    expect(await loadKicadLibraries(p)).toEqual({ state: 'error', line: KICAD_SETTINGS_NO_SERVER });
    expect(calls).toEqual([]);
    expect(KICAD_SETTINGS_NO_SERVER).toMatch(/needs the 4k7 server: start 4k7 on this computer/);
  });

  it('an older server or a failed request gives a line', async () => {
    expect(await loadKicadLibraries(port(null).port)).toEqual({ state: 'error', line: 'This 4k7 server does not read KiCad libraries: update it.' });
    const failing = { connected: () => true, libraries: async () => Promise.reject(new Error('HTTP 500')) };
    expect(await loadKicadLibraries(failing)).toEqual({ state: 'error', line: 'The 4k7 server could not read the KiCad libraries: HTTP 500' });
  });
});
