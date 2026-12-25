import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { blockedByMacOS, projectFileName, renameRetrying, storageHandler, validExportName } from '../src/storage.ts';

const KEY = '0cd22f19-30de-4d39-9287-ab0123456789';
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

async function start(extra: { download?: (url: string) => Promise<Uint8Array> } = {}) {
  const root = mkdtempSync(join(tmpdir(), '4k7-storage-'));
  const projectsDir = join(root, 'projects');
  const dataDir = join(root, 'data');
  const revealed: string[] = [];
  const handler = storageHandler({
    accessKey: KEY,
    projectsDir,
    dataDir,
    allowedOrigin: (o) => o === 'http://localhost:5173',
    reveal: (d) => revealed.push(d),
    ...extra,
  });
  const http: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => http.close());
  const port = (http.address() as { port: number }).port;
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}/api/${path}`, { ...init, headers: { authorization: `Bearer ${KEY}`, ...(init.headers as Record<string, string>) } });
  return { api, port, projectsDir, dataDir, revealed };
}

describe('storage on this computer', () => {
  it('needs the access key and one of the app\'s origins', async () => {
    const { api, port } = await start();
    expect((await fetch(`http://127.0.0.1:${port}/api/projects`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/projects`, { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await api('projects', { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    const ok = await api('projects', { headers: { origin: 'http://localhost:5173' } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
  });

  it('keeps one file per project, named after the design', async () => {
    const { api, projectsDir } = await start();
    const created = await api('projects', { method: 'POST', body: '{"name":"LED blinker","seq":1}' });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: 'LED blinker' });
    // the same name again gets a number
    expect(await (await api('projects', { method: 'POST', body: '{"name":"LED blinker"}' })).json()).toEqual({ id: 'LED blinker 2' });
    expect(readdirSync(projectsDir).sort()).toEqual(['LED blinker 2.twd.json', 'LED blinker.twd.json']);

    expect((await api(`projects/${encodeURIComponent('LED blinker')}`, { method: 'PUT', body: '{"name":"LED blinker","seq":2}' })).status).toBe(204);
    expect(await (await api(`projects/${encodeURIComponent('LED blinker')}`)).text()).toBe('{"name":"LED blinker","seq":2}');
    const list = (await (await api('projects')).json()) as { id: string }[];
    expect(list.map((p) => p.id).sort()).toEqual(['LED blinker', 'LED blinker 2']);
    expect((await api('projects/missing')).status).toBe(404);
  });

  it('renames a project\'s file, never over another one', async () => {
    const { api, projectsDir } = await start();
    await api('projects', { method: 'POST', body: '{"name":"a"}' });
    await api('projects', { method: 'POST', body: '{"name":"b"}' });
    expect(await (await api('projects/a/rename', { method: 'POST', body: '{"name":"b"}' })).json()).toEqual({ id: 'b 2' });
    expect(readdirSync(projectsDir).sort()).toEqual(['b 2.twd.json', 'b.twd.json']);
    // its own name: nothing moves
    expect(await (await api('projects/b/rename', { method: 'POST', body: '{"name":"b"}' })).json()).toEqual({ id: 'b' });
  });

  it('renames a project to its own name in other case', async () => {
    const { api, projectsDir } = await start();
    await api('projects', { method: 'POST', body: '{"name":"lamp"}' });
    // macOS and Windows find "Lamp" as the same file as "lamp"; a link gives a case-sensitive disk the same view
    const caseSensitive = !existsSync(join(projectsDir, 'Lamp.twd.json'));
    if (caseSensitive) symlinkSync('lamp.twd.json', join(projectsDir, 'Lamp.twd.json'));
    expect(await (await api('projects/lamp/rename', { method: 'POST', body: '{"name":"Lamp"}' })).json()).toEqual({ id: 'Lamp' });
    expect(readdirSync(projectsDir)).toEqual(['Lamp.twd.json']);
    expect(await (await api('projects/Lamp')).text()).toBe('{"name":"lamp"}');
  });

  it('does not rename over another project that differs only in case', async () => {
    const { api, projectsDir } = await start();
    await api('projects', { method: 'POST', body: '{"name":"lamp"}' });
    if (existsSync(join(projectsDir, 'Lamp.twd.json'))) return; // one file on a case-insensitive disk
    writeFileSync(join(projectsDir, 'Lamp.twd.json'), '{"name":"Lamp"}');
    expect(await (await api('projects/lamp/rename', { method: 'POST', body: '{"name":"Lamp"}' })).json()).toEqual({ id: 'Lamp 2' });
    expect(readdirSync(projectsDir).sort()).toEqual(['Lamp 2.twd.json', 'Lamp.twd.json']);
  });

  it('refuses names that leave the folder', async () => {
    const { api } = await start();
    expect((await api(`projects/${encodeURIComponent('../escape')}`, { method: 'PUT', body: '{}' })).status).toBe(400);
    expect((await api('projects/.hidden', { method: 'PUT', body: '{}' })).status).toBe(400);
    expect(projectFileName('../a/b:c')).toBe('-a-b-c');
    expect(projectFileName('  ')).toBe('untitled');
  });

  it('keeps library records as JSON files, and leaves one in place when asked to', async () => {
    const { api, dataDir } = await start();
    expect(await (await api('records/library')).json()).toEqual([]);
    expect((await api('records/library/user%2Fne555', { method: 'PUT', body: '{"id":"user/ne555","format":1}' })).status).toBe(204);
    expect(existsSync(join(dataDir, 'library', 'user%2Fne555.json'))).toBe(true);
    await api('records/library/user%2Fne555?ifAbsent=1', { method: 'PUT', body: '{"id":"user/ne555","format":9}' });
    expect(await (await api('records/library')).json()).toEqual([{ id: 'user/ne555', format: 1 }]);
    expect((await api('records/library/x', { method: 'PUT', body: 'not json' })).status).toBe(400);
    expect((await api('records/library/user%2Fne555', { method: 'DELETE' })).status).toBe(204);
    expect(await (await api('records/library')).json()).toEqual([]);
    expect((await api('records/other')).status).toBe(404);
    // the agent's notes on 4k7 (app_feedback) are records of their own
    expect((await api('records/feedback/route-no-path-m1', { method: 'PUT', body: '{"id":"route-no-path-m1","count":1,"format":1}' })).status).toBe(204);
    expect(await (await api('records/feedback')).json()).toEqual([{ id: 'route-no-path-m1', count: 1, format: 1 }]);
    expect(await (await api('records/library')).json()).toEqual([]);
  });

  it('writes an exported PDF next to the projects, under a plain .pdf name only', async () => {
    const { api, projectsDir } = await start();
    const pdf = new TextEncoder().encode('%PDF-1.7\n%%EOF\n');
    const put = (name: string, body: Uint8Array<ArrayBuffer> = pdf) => api(`exports/${encodeURIComponent(name)}`, { method: 'PUT', body, headers: { 'content-type': 'application/pdf' } });
    const r = await put('Lamp_2-schematic.pdf');
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ path: join(projectsDir, 'Lamp_2-schematic.pdf') });
    expect(readFileSync(join(projectsDir, 'Lamp_2-schematic.pdf'))).toEqual(Buffer.from(pdf));
    // again: the file is replaced, no temporary file is left
    expect((await put('Lamp_2-schematic.pdf', new TextEncoder().encode('%PDF-1.7\nnew'))).status).toBe(201);
    expect(readFileSync(join(projectsDir, 'Lamp_2-schematic.pdf'), 'utf8')).toBe('%PDF-1.7\nnew');
    expect(readdirSync(projectsDir)).toEqual(['Lamp_2-schematic.pdf']);
    // names that leave the folder, hide, or are not a PDF's; a project file is never written
    writeFileSync(join(projectsDir, 'Lamp.twd.json'), '{"name":"Lamp"}');
    for (const bad of ['../x.pdf', '..\\x.pdf', 'a/b.pdf', 'a..pdf', '.hidden.pdf', 'Lamp.twd.json', 'Lamp.twd.json.', 'x.txt', '.pdf', 'C:x.pdf', 'x.pdf\u0000']) {
      expect((await put(bad)).status, bad).toBe(400);
    }
    expect((await put('x.pdf', new TextEncoder().encode('<html>'))).status).toBe(422);
    expect((await api('exports/x.pdf')).status).toBe(405);
    expect(readFileSync(join(projectsDir, 'Lamp.twd.json'), 'utf8')).toBe('{"name":"Lamp"}');
    expect(readdirSync(projectsDir).sort()).toEqual(['Lamp.twd.json', 'Lamp_2-schematic.pdf']);
    // a project id may have 80 characters: its export name is longer than a project file name may be
    const long = `${'a'.repeat(80)}-schematic.pdf`;
    expect((await put(long)).status).toBe(201);
    expect(readFileSync(join(projectsDir, long))).toEqual(Buffer.from(pdf));
    expect(validExportName('My board-schematic.pdf')).toBe(true);
    expect(validExportName(`${'x'.repeat(100)}-schematic.pdf`)).toBe(true);
    expect(validExportName('x'.repeat(130) + '.pdf')).toBe(false);
    expect(validExportName(' x.pdf')).toBe(false);
    expect(validExportName('x.pdf ')).toBe(false);
  });

  it('keeps datasheets by hash with their names', async () => {
    const { api, dataDir } = await start();
    const hash = 'a'.repeat(64);
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255]);
    expect((await api(`datasheets/${hash}`, { method: 'PUT', body: pdf, headers: { 'x-name': encodeURIComponent('NE555 – TI.pdf') } })).status).toBe(204);
    const r = await api(`datasheets/${hash}`);
    expect(decodeURIComponent(r.headers.get('x-name')!)).toBe('NE555 – TI.pdf');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(pdf);
    expect(readFileSync(join(dataDir, 'datasheets', `${hash}.pdf`))).toEqual(Buffer.from(pdf));
    await api(`datasheets/${hash}`, { method: 'DELETE' });
    expect((await api(`datasheets/${hash}`)).status).toBe(404);
    expect((await api('datasheets/nothex')).status).toBe(404);
  });

  it('downloads the datasheet behind a link once and keeps it by hash', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3]);
    const hash = createHash('sha256').update(pdf).digest('hex');
    const fetched: string[] = [];
    const { api, dataDir } = await start({
      download: async (url) => {
        fetched.push(url);
        return url.endsWith('.pdf') ? pdf : new TextEncoder().encode('<html>');
      },
    });
    const post = (url: unknown) => api('datasheets/fetch', { method: 'POST', body: JSON.stringify({ url }), headers: { 'content-type': 'application/json' } });
    const url = 'https://www.ti.com/lit/ds/symlink/tps54331.pdf';
    expect(await (await post(url)).json()).toEqual({ hash, name: 'tps54331.pdf' });
    expect(await (await post(url)).json()).toEqual({ hash, name: 'tps54331.pdf' });
    expect(fetched).toEqual([url]);
    expect(readFileSync(join(dataDir, 'datasheets', `${hash}.pdf`))).toEqual(Buffer.from(pdf));
    expect(JSON.parse(readFileSync(join(dataDir, 'datasheets', `${hash}.json`), 'utf8'))).toEqual({ name: 'tps54331.pdf', url });
    // a new name for the stored file keeps its link
    await api(`datasheets/${hash}`, { method: 'PUT', body: pdf, headers: { 'x-name': 'TPS54331.pdf' } });
    expect(await (await post(url)).json()).toEqual({ hash, name: 'TPS54331.pdf' });
    expect((await post('https://example.com/page')).status).toBe(422);
    expect((await post('file:///etc/passwd')).status).toBe(400);
  });

  it('shows the projects folder', async () => {
    const { api, projectsDir, revealed } = await start();
    expect(await (await api('storage')).json()).toMatchObject({ projectsDir });
    expect((await api('reveal', { method: 'POST' })).status).toBe(204);
    expect(revealed).toEqual([projectsDir]);
  });
});

describe('files on Windows', () => {
  const asWindows = () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    cleanups.push(() => Object.defineProperty(process, 'platform', { value: platform }));
  };

  it('does not call a project after a device', () => {
    if (process.platform !== 'win32') expect(projectFileName('NUL')).toBe('NUL');
    asWindows();
    expect(projectFileName('NUL')).toBe('NUL-');
    expect(projectFileName('com1.v2')).toBe('com1.v2-');
    expect(projectFileName('console')).toBe('console');
    // an export is named after the project with its own extension: only "NUL.pdf" itself is a device
    expect(validExportName('NUL-schematic.pdf')).toBe(true);
    expect(validExportName('con_.x-schematic.pdf')).toBe(true);
    expect(validExportName('NUL.pdf')).toBe(false);
    expect(validExportName('com1.x-schematic.pdf')).toBe(false);
  });

  it('keeps records with a device name or a star in their name', async () => {
    const { api, dataDir } = await start();
    asWindows();
    for (const id of ['aux', 'a*b']) {
      expect((await api(`records/artwork/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ id }) })).status).toBe(204);
      expect(await (await api(`records/artwork/${encodeURIComponent(id)}`)).json()).toEqual({ id });
    }
    expect(readdirSync(join(dataDir, 'artwork')).sort()).toEqual(['%61ux.json', 'a%2Ab.json']);
  });

  it('tries a rename again while something has the file open', () => {
    const busy = (code: string) => Object.assign(new Error(code), { code });
    let calls = 0;
    const flaky = () => {
      if (++calls < 3) throw busy('EPERM');
    };
    renameRetrying('a', 'b', flaky, 'win32');
    expect(calls).toBe(3);

    // only there, and only for that
    calls = 0;
    expect(() => renameRetrying('a', 'b', flaky, 'darwin')).toThrow('EPERM');
    expect(calls).toBe(1);
    expect(() => renameRetrying('a', 'b', () => { throw busy('ENOENT'); }, 'win32')).toThrow('ENOENT');
  });

  it('knows a folder macOS keeps from the server', () => {
    const err = (code: string) => Object.assign(new Error(code), { code, path: '/Users/x/Documents/4k7' });
    expect(blockedByMacOS(err('EPERM'), 'darwin')).toBe(true);
    expect(blockedByMacOS(err('EACCES'), 'darwin')).toBe(false);
    expect(blockedByMacOS(err('EPERM'), 'linux')).toBe(false);
  });
});
