import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storageHandler } from '../src/storage.ts';
import { diskFiles, discoverKicad, KICAD_SEARCH_LIMIT, readKicadFile, type KicadHost, type KicadSearch, type KicadSymbolSearch } from '../src/kicad.ts';
import { fakeKicad as fake, MOD } from './kicad-fixture.ts';
import { OPA8_SYM } from '../../../packages/parts/test/fixtures/kicad.ts';

/**
 * The /api/kicad routes on a fake KiCad in a temp dir (a config dir with an fp-lib-table naming a .pretty dir),
 * read through the real file system. See docs/design/kicad-import.md §3 (step 3c-2).
 */

const KEY = '0cd22f19-30de-4d39-9287-ab0123456789';
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});
const fakeKicad = (symbols?: string) => fake(cleanups, {}, symbols);

async function start(host: KicadHost) {
  const root = mkdtempSync(join(tmpdir(), '4k7-kicad-store-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const handler = storageHandler({ accessKey: KEY, projectsDir: join(root, 'p'), dataDir: join(root, 'd'), allowedOrigin: (o) => o === 'http://localhost:5173', kicad: () => host });
  const http: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => http.close());
  const port = (http.address() as { port: number }).port;
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/api/${path}`, { ...init, headers: { authorization: `Bearer ${KEY}`, ...(init.headers as Record<string, string>) } });
  return { api, port };
}

const file = (id: string) => `kicad/file?id=${encodeURIComponent(id)}`;
const symbol = (id: string) => `kicad/symbol?id=${encodeURIComponent(id)}`;

describe('/api/kicad', () => {
  it('needs the access key and one of the app\'s origins', async () => {
    const { api, port } = await start(fakeKicad(OPA8_SYM).host);
    for (const path of ['kicad/libraries', file('Lib:R_0603'), symbol('Mine:OPA8'), 'kicad/search?q=R_0603', 'kicad/search?q=OPA&kind=symbol']) {
      expect((await fetch(`http://127.0.0.1:${port}/api/${path}`)).status, path).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/api/${path}`, { headers: { authorization: 'Bearer nope' } })).status, path).toBe(401);
      expect((await api(path, { headers: { origin: 'https://evil.example' } })).status, path).toBe(403);
    }
    expect((await api('kicad/libraries', { method: 'POST' })).status).toBe(405);
  });

  it('lists the libraries found, with the version and the config dir', async () => {
    const { host, pretty } = fakeKicad();
    const { api } = await start(host);
    const r = await api('kicad/libraries');
    expect(r.status).toBe(200);
    const l = (await r.json()) as ReturnType<typeof discoverKicad>;
    expect(l.version).toBe('9.0');
    expect(l.libraries).toEqual([expect.objectContaining({ name: 'Lib', kind: 'footprint', descr: 'mine' })]);
    expect(l.libraries[0]!.path.toLowerCase()).toBe(pretty.toLowerCase());
    expect(l.skipped).toEqual([]);
  });

  it("gives a footprint's text by lib id", async () => {
    const { api } = await start(fakeKicad().host);
    const r = await api(file('Lib:R_0603'));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ text: MOD, path: expect.stringMatching(/R_0603\.kicad_mod$/) });
  });

  it('says why for an unknown library or footprint, with the closest names', async () => {
    const { api } = await start(fakeKicad().host);
    expect(await (await api(file('Lob:R_0603'))).json()).toEqual({ error: expect.stringMatching(/no footprint library "Lob"/), candidates: ['Lib'] });
    expect(await (await api(file('Lib:R_0605'))).json()).toEqual({ error: expect.stringMatching(/has no footprint "R_0605"/), candidates: ['R_0603'] });
    expect(await (await api(file('R_0603'))).json()).toEqual({ error: expect.stringMatching(/<Library>:<Name>/), candidates: [] });
  });

  it('refuses a name that leaves the library', async () => {
    const { api } = await start(fakeKicad().host);
    for (const id of ['Lib:../../secret', 'Lib:..\\..\\secret', 'Lib:..', 'Lib:sub/R_0603']) {
      const body = (await (await api(file(id))).json()) as { text?: string; error?: string };
      expect(body.text, id).toBeUndefined();
      expect(body.error, id).toMatch(/not a footprint name/);
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a link in a .pretty dir to a file outside the libraries', async () => {
    const { host, pretty, outside } = fakeKicad();
    symlinkSync(outside, join(pretty, 'Evil.kicad_mod'));
    const { api } = await start(host);
    const body = (await (await api(file('Lib:Evil'))).json()) as { text?: string; error?: string };
    expect(body.text).toBeUndefined();
    expect(body.error).toMatch(/a link to a file outside the KiCad libraries/);
    // a link inside the library to a file of it is fine
    symlinkSync(join(pretty, 'R_0603.kicad_mod'), join(pretty, 'Alias.kicad_mod'));
    expect(await (await api(file('Lib:Alias'))).json()).toMatchObject({ text: MOD });
    // and the library dir itself may be a link (a distribution's /usr/share/kicad often is)
    const libs = discoverKicad(host);
    expect(readKicadFile(libs, join(pretty, 'Evil.kicad_mod'), 'footprint', diskFiles)).toEqual({ error: expect.stringMatching(/outside/) });
  });

  it.skipIf(process.platform === 'win32')('reads a library whose dir is a link', async () => {
    const { host, root, pretty } = fakeKicad();
    const linked = join(root, 'linked.pretty');
    symlinkSync(pretty, linked);
    writeFileSync(join(root, 'cfg', '9.0', 'fp-lib-table'), `(fp_lib_table (version 7)\n  (lib (name "Lib")(type "KiCad")(uri "${linked}")(options "")(descr ""))\n)\n`);
    const { api } = await start(host);
    expect(await (await api(file('Lib:R_0603'))).json()).toMatchObject({ text: MOD });
  });

  describe('symbol', () => {
    type Sym = { text?: string; path?: string; name?: string; error?: string; candidates?: string[] };
    const get = async (api: (p: string) => Promise<Response>, id: string) => (await (await api(symbol(id))).json()) as Sym;

    it("gives a symbol's text by lib id, cut from its library with the symbol it derives from", async () => {
      const { host, symLib } = fakeKicad(OPA8_SYM);
      const { api } = await start(host);
      const r = await api(symbol('Mine:OPA8X'));
      expect(r.status).toBe(200);
      const body = (await r.json()) as Sym;
      expect(body).toMatchObject({ name: 'OPA8X', path: symLib });
      expect(body.text).toMatch(/^\(kicad_symbol_lib \(version 20231120\)/);
      expect(body.text).toContain('(symbol "OPA8" ');
      expect(body.text).toContain('(symbol "OPA8X" (extends "OPA8")');
      expect(body.text).not.toContain('BUF9');
      // the name ignoring case where none is exact
      expect(await get(api, 'Mine:buf9')).toMatchObject({ name: 'BUF9' });
    });

    it('says why for an unknown library or symbol, with the closest names', async () => {
      const { api } = await start(fakeKicad(OPA8_SYM).host);
      expect(await get(api, 'Mien:OPA8')).toEqual({ error: expect.stringMatching(/no symbol library "Mien"/), candidates: ['Mine'] });
      expect(await get(api, 'Mine:OPA9')).toEqual({ error: 'KiCad library "Mine": no symbol "OPA9"', candidates: expect.arrayContaining(['OPA8', 'OPA8X']) });
      expect(await get(api, 'OPA8')).toEqual({ error: expect.stringMatching(/<Library>:<Symbol>/), candidates: [] });
    });

    it('never reads anything but a symbol library found', async () => {
      const { host, root } = fakeKicad(OPA8_SYM);
      writeFileSync(join(root, 'secret.kicad_sym'), '(kicad_symbol_lib (symbol "SECRET"))');
      const { api } = await start(host);
      for (const id of ['Mine:../secret', 'Mine:../../secret.kicad_sym', 'secret:SECRET', '../secret:SECRET']) {
        const body = await get(api, id);
        expect(body.text, id).toBeUndefined();
        expect(JSON.stringify(body), id).not.toContain('SECRET"');
      }
    });

    it.skipIf(process.platform === 'win32')('reads a symbol library that is itself a link, and refuses a file outside the libraries', async () => {
      const { host, root, symLib } = fakeKicad(OPA8_SYM);
      const secret = join(root, 'secret.kicad_sym');
      writeFileSync(secret, '(kicad_symbol_lib (symbol "SECRET"))');
      // the library found is the link; the file it leads to is read (as a library dir that is a link)
      rmSync(symLib);
      symlinkSync(secret, symLib);
      expect(await get(await start(host).then((s) => s.api), 'Mine:SECRET')).toMatchObject({ name: 'SECRET' });
      // a file outside, named directly, is refused before it is read
      expect(readKicadFile(discoverKicad(host), secret, 'symbol', diskFiles)).toEqual({ error: expect.stringMatching(/not a KiCad symbol library found/) });
    });
  });

  describe('search', () => {
    const search = async (api: (p: string) => Promise<Response>, q: string, limit?: number) =>
      (await (await api(`kicad/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`)).json()) as KicadSearch & { error?: string };

    it('finds a footprint by words of its lib id, case ignored, with its lib id', async () => {
      const { host, pretty } = fakeKicad();
      writeFileSync(join(pretty, 'R_0805.kicad_mod'), MOD);
      writeFileSync(join(pretty, 'C_0603.kicad_mod'), MOD);
      writeFileSync(join(pretty, 'notes.txt'), 'not a footprint');
      const { api } = await start(host);
      expect(await search(api, 'r_0603')).toEqual({ query: 'r_0603', footprints: [{ id: 'Lib:R_0603', library: 'Lib', name: 'R_0603' }], total: 1, libraries: 1 });
      // every word, in any order; the library's name counts
      expect((await search(api, '0603 lib')).footprints.map((f) => f.id)).toEqual(['Lib:C_0603', 'Lib:R_0603']);
      // a name equal to the query, then one starting with it, first
      expect((await search(api, 'R_0')).footprints.map((f) => f.id)).toEqual(['Lib:R_0603', 'Lib:R_0805']);
      expect((await search(api, 'txt')).footprints).toEqual([]);
    });

    it('says so for an empty query and finds nothing where nothing matches', async () => {
      const { api } = await start(fakeKicad().host);
      expect(await search(api, '  ')).toEqual({ error: expect.stringMatching(/give words/) });
      expect(await search(api, 'QFN-48')).toEqual({ query: 'QFN-48', footprints: [], total: 0, libraries: 1 });
    });

    it('lists at most the cap, saying how many matched', async () => {
      const { host, pretty } = fakeKicad();
      for (let i = 0; i < KICAD_SEARCH_LIMIT + 20; i++) writeFileSync(join(pretty, `C_${String(i).padStart(3, '0')}.kicad_mod`), MOD);
      const { api } = await start(host);
      const all = await search(api, 'C_');
      expect(all.footprints).toHaveLength(KICAD_SEARCH_LIMIT);
      expect(all.total).toBe(KICAD_SEARCH_LIMIT + 20);
      expect(all.footprints[0]!.id).toBe('Lib:C_000');
      expect((await search(api, 'C_', 5)).footprints.map((f) => f.name)).toEqual(['C_000', 'C_001', 'C_002', 'C_003', 'C_004']);
    });

    it('finds symbols with kind=symbol, not their units, and only footprints without it', async () => {
      const { api } = await start(fakeKicad(OPA8_SYM).host);
      const sym = async (q: string) => (await (await api(`kicad/search?kind=symbol&q=${encodeURIComponent(q)}`)).json()) as KicadSymbolSearch & { error?: string };
      expect(await sym('opa')).toEqual({
        query: 'opa',
        symbols: [
          { id: 'Mine:OPA8', library: 'Mine', name: 'OPA8' },
          { id: 'Mine:OPA8X', library: 'Mine', name: 'OPA8X' },
        ],
        total: 2,
        libraries: 1,
      });
      expect((await sym('_1_1')).symbols).toEqual([]);
      expect(await sym(' ')).toEqual({ error: expect.stringMatching(/give words/) });
      expect((await search(api, 'OPA8')).footprints).toEqual([]);
      expect((await api('kicad/search?q=OPA8&kind=both')).status).toBe(400);
    });
  });
});
