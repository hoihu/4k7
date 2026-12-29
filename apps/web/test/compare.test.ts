import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Comparison, Kernel, OverlayItem } from '@4k7/kernel';
import type { DiffRow } from '@4k7/schema';
import { compareChoices, fileCompare, historyCompare, projectCompare, rowFocus, sameAgainst, shownCompare } from '../src/lib/compare.ts';
import { resolveSchematicFocus } from '../src/lib/focus.ts';
import { disk } from '../src/lib/disk.svelte.ts';
import { buck, twoBoards } from '../../../packages/kernel/test/fixtures.ts';

/** The Compare panel's logic: sources, the pause around a changeset, and rows to where they zoom. See docs/design/diff-overlay.md §3. */

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
};
const compared = (r: Comparison | { error: string }): Comparison => {
  if ('error' in r) throw new Error(r.error);
  return r;
};
/** The open design's file as saved (the kernel's committed design, as the app writes it). */
const saved = (k: Kernel) => JSON.stringify(k['committed']);
const row = (c: Comparison, id: string): DiffRow => {
  const r = c.rows.find((x) => x.row === id);
  if (!r) throw new Error(`no row ${id}: ${c.rows.map((x) => x.row).join(', ')}`);
  return r;
};
const boardId = (k: Kernel, name: string) => k.state().boards.find((b) => b.name === name)!.id;

describe('rowFocus', () => {
  const items: OverlayItem[] = [
    { row: 'parts:D1', mark: 'removed', view: 'board', board: 'main', shape: { t: 'ghost', rect: { x: 10, y: 20, w: 4, h: 2 } } },
    { row: 'parts:D1', mark: 'removed', view: 'schematic', sheet: 's1', shape: { t: 'ghost', rect: { x: 1000, y: 2000, w: 400, h: 200 } } },
    { row: 'parts:R4', mark: 'moved', view: 'board', board: 'led', shape: { t: 'ghost', rect: { x: 0, y: 0, w: 2, h: 1 } } },
    { row: 'parts:R4', mark: 'moved', view: 'board', board: 'main', shape: { t: 'frame', rect: { x: 30, y: 0, w: 2, h: 1 } } },
    { row: 'nets:LED_A', mark: 'changed', view: 'board', board: 'main', shape: { t: 'net', netId: 'n7' } },
    { row: 'mates:m1', mark: 'changed', view: 'board', board: 'main', shape: { t: 'frame', rect: { x: 0, y: 0, w: 2, h: 2 } } },
    { row: 'mates:m1', mark: 'changed', view: 'board', board: 'main', shape: { t: 'frame', rect: { x: 8, y: 6, w: 2, h: 2 } } },
  ];
  const r = (row: string, change: DiffRow['change']): DiffRow => ({ row, section: row.split(':')[0] as DiffRow['section'], change, name: row.split(':')[1]!, text: row });

  it('an entity of the current design: a part by refdes on the board it is on now, a net by id, a board by id', () => {
    expect(rowFocus(r('parts:R4', 'changed'), items, 'sch', 'main')).toEqual({ view: 'either', refs: ['R4'], board: 'main' });
    expect(rowFocus(r('parts:R9', 'added'), [], 'lay', 'main')).toEqual({ view: 'either', refs: ['R9'] });
    expect(rowFocus(r('nets:LED_A', 'changed'), items, 'lay', 'main')).toEqual({ view: 'either', net: 'n7' });
    expect(rowFocus(r('boards:b2', 'added'), [], 'lay', 'main')).toEqual({ view: 'board', board: 'b2' });
  });

  it('a removed one: the box of its ghosts, on the view shown (the board in mm, the sheet in mils)', () => {
    expect(rowFocus(r('parts:D1', 'removed'), items, 'lay', 'main')).toEqual({ view: 'board', board: 'main', boardRect: { x: 10, y: 20, w: 4, h: 2 } });
    expect(rowFocus(r('parts:D1', 'removed'), items, 'sch', 'main')).toEqual({ view: 'schematic', sheet: 's1', sheetRect: { x: 1000, y: 2000, w: 400, h: 200 } });
    // a row the focus has no word for: the box round all its marks on one board
    expect(rowFocus(r('mates:m1', 'changed'), items, 'lay', 'main')).toEqual({ view: 'board', board: 'main', boardRect: { x: 0, y: 0, w: 10, h: 8 } });
  });

  it('a row with nothing on the canvas (the spec, copper counts) gives none', () => {
    expect(rowFocus(r('spec:s1', 'changed'), items, 'sch', 'main')).toBeNull();
    expect(rowFocus(r('copper:main', 'changed'), [], 'lay', 'main')).toBeNull();
  });

  it("a schematic box zooms there (focus.ts): the sheet's rectangle, padded", () => {
    const sheets = buck().state().view.sheets;
    const f = resolveSchematicFocus({ view: 'schematic', sheet: sheets[0]!.id, sheetRect: { x: 1000, y: 2000, w: 400, h: 200 } }, sheets, 0);
    expect(f?.sheetIndex).toBe(0);
    expect(f!.rect!.x).toBeLessThan(1000);
    expect(f!.rect!.x + f!.rect!.w).toBeGreaterThan(1400);
  });
});

describe('sources', () => {
  const projects = [{ id: 'board' }, { id: 'board-revA' }];

  it('Compare with…: as opened, the other projects of the folder, a file; no server leaves only those without the folder', () => {
    expect(compareChoices(projects, true, 'board').map((c) => c.label)).toEqual(['As opened', 'board-revA', 'A file…']);
    expect(compareChoices(projects, false, 'board').map((c) => c.kind)).toEqual(['opened', 'file']);
    expect(historyCompare({ id: 12, summary: 'Complete 3V3 buck' })).toEqual({ against: { history: 12 }, label: '#12 Complete 3V3 buck' });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('a project is read through the server (disk.loadProject) and compared as a file', async () => {
    const k = buck();
    const copy = saved(k);
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    // a fake 4k7 server: the storage info, and the projects folder
    const folder: Record<string, string> = { 'board-revA': copy };
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/storage') return new Response(JSON.stringify({ projectsDir: '/p' }), { headers: { 'content-type': 'application/json' } });
      const id = decodeURIComponent(path.replace('/api/projects/', ''));
      return id in folder ? new Response(folder[id]) : new Response('', { status: 404 });
    });
    expect(await disk.find('key', { sameOrigin: false })).toBe(true);
    expect(compareChoices([{ id: 'board' }, { id: 'board-revA' }], disk.status === 'ok', 'board').map((c) => c.label)).toContain('board-revA');
    const o = await projectCompare('board-revA', (id) => disk.loadProject(id));
    expect(o).toEqual({ against: { file: copy }, label: 'board-revA' });
    const c = compared(k.compare((o as { against: { file: string } }).against));
    expect(row(c, 'parts:R1')).toMatchObject({ change: 'changed', details: expect.stringContaining('→ 33k') });
    // gone from the folder, or the server failing: refused with the reason
    expect(await projectCompare('gone', (id) => disk.loadProject(id))).toEqual({ error: 'gone is no longer in the projects folder.' });
    vi.stubGlobal('fetch', async () => Promise.reject(new Error('refused')));
    expect(await projectCompare('board-revA', (id) => disk.loadProject(id))).toEqual({ error: 'Could not read board-revA: The 4k7 server is not reachable.' });
    // and with it gone, Compare with… offers only the design as opened and a file
    expect(compareChoices([{ id: 'board' }, { id: 'board-revA' }], disk.status === 'ok', 'board').map((c) => c.kind)).toEqual(['opened', 'file']);
  });

  it('a file that is not a design is refused with its reason', () => {
    const o = fileCompare('notes.json', '{"name":"x"}');
    expect(o.label).toBe('notes.json');
    expect(buck().compare(o.against)).toEqual({ error: 'The file could not be read: not a design.' });
  });
});

describe('the pause around a changeset', () => {
  const open = fileCompare('board-revA.twd.json', '{}');

  it('a pending changeset is shown instead, and the comparison is paused; it comes back after', () => {
    expect(shownCompare(false, null)).toBeNull();
    expect(shownCompare(true, null)).toEqual({ against: 'pending', paused: false });
    expect(shownCompare(true, open)).toEqual({ against: 'pending', paused: true });
    expect(shownCompare(false, open)).toEqual({ against: open.against, paused: false });
    expect(sameAgainst(open.against, { file: '{}' })).toBe(true);
    expect(sameAgainst(open.against, 'pending')).toBe(false);
  });

  it('in the kernel: the comparison with a saved copy is the same before the changeset and after its Reject', () => {
    const k = buck();
    const copy = saved(k);
    ok(k, [{ op: 'remove', ref: 'D1' }]);
    const before = compared(k.compare({ file: copy }));
    const r = k.transact({ summary: 'pending', ops: [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }] });
    expect(r.status).toBe('ok');
    expect(shownCompare(!!k.state().proposal, fileCompare('copy', copy))?.paused).toBe(true);
    k.reject();
    expect(shownCompare(!!k.state().proposal, fileCompare('copy', copy))?.paused).toBe(false);
    expect(compared(k.compare({ file: copy }))).toEqual(before);
  });
});

describe('two boards: compare to a saved copy ("rev A")', () => {
  it('rows and focus hints on both boards', () => {
    const k = twoBoards();
    const revA = saved(k);
    ok(k, [
      { op: 'set_param', ref: 'R4', params: { resistance: '2k2' } },
      { op: 'remove', ref: 'D1' },
      { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } },
    ]);
    const c = compared(k.compare(fileCompare('board-revA.twd.json', revA).against));
    const [main, led] = [boardId(k, 'Main'), boardId(k, 'LED board')];
    expect(row(c, 'parts:R4')).toMatchObject({ change: 'changed', board: 'LED board' });
    expect(row(c, 'parts:R9')).toMatchObject({ change: 'added', board: 'Main' });
    expect(row(c, 'parts:D1')).toMatchObject({ change: 'removed', board: 'Main' });
    // the marks of each board are on that board
    expect(c.overlay.items.some((i) => i.row === 'parts:R4' && i.view === 'board' && i.board === led)).toBe(true);
    expect(c.overlay.items.some((i) => i.row === 'parts:R9' && i.view === 'board' && i.board === main)).toBe(true);
    // a click: a part still there zooms to it on its own board (switching to it), a removed one to its ghost on its board
    expect(rowFocus(row(c, 'parts:R4'), c.overlay.items, 'lay', main)).toEqual({ view: 'either', refs: ['R4'], board: led });
    expect(rowFocus(row(c, 'parts:R9'), c.overlay.items, 'lay', led)).toEqual({ view: 'either', refs: ['R9'], board: main });
    expect(rowFocus(row(c, 'parts:D1'), c.overlay.items, 'lay', led)).toMatchObject({ view: 'board', board: main, boardRect: expect.any(Object) });
    expect(rowFocus(row(c, 'parts:D1'), c.overlay.items, 'sch', led)).toMatchObject({ view: 'schematic', sheetRect: expect.any(Object) });
  });
});
