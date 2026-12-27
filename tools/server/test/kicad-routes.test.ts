import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storageHandler } from '../src/storage.ts';
import { diskFiles, discoverKicad, readKicadFile, type KicadHost } from '../src/kicad.ts';

/**
 * The /api/kicad routes on a fake KiCad in a temp dir (a config dir with an fp-lib-table naming a .pretty dir),
 * read through the real file system. See docs/design/kicad-import.md §3 (step 3c-2).
 */

const KEY = '0cd22f19-30de-4d39-9287-ab0123456789';
const MOD = '(footprint "R_0603" (layer "F.Cu") (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu")))';
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

/** A KiCad 9 config dir whose fp-lib-table names one library, Lib, with R_0603 in it; a file outside it. */
function fakeKicad(): { host: KicadHost; root: string; pretty: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), '4k7-kicad-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cfg = join(root, 'cfg', '9.0');
  const pretty = join(root, 'libs', 'Lib.pretty');
  mkdirSync(cfg, { recursive: true });
  mkdirSync(pretty, { recursive: true });
  // KiCad writes the uri with forward slashes on every platform
  writeFileSync(join(cfg, 'fp-lib-table'), `(fp_lib_table (version 7)\n  (lib (name "Lib")(type "KiCad")(uri "${pretty.replace(/\\/g, '/')}")(options "")(descr "mine"))\n)\n`);
  writeFileSync(join(pretty, 'R_0603.kicad_mod'), MOD);
  const outside = join(root, 'secret.kicad_mod');
  writeFileSync(outside, '(footprint "SECRET")');
  return { host: { platform: process.platform, env: { KICAD_CONFIG_HOME: join(root, 'cfg') }, home: root, files: diskFiles }, root, pretty, outside };
}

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

describe('/api/kicad', () => {
  it('needs the access key and one of the app\'s origins', async () => {
    const { api, port } = await start(fakeKicad().host);
    for (const path of ['kicad/libraries', file('Lib:R_0603')]) {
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
});
