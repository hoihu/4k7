import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { HAND_SCRIPT, handAssemblyHtml } from '../src/lib/handassemblydoc.ts';
import { standaloneHtml } from '../src/lib/docfile.ts';
import { buck, twoBoards } from '../../../packages/kernel/test/fixtures.ts';

/** The refs of each BOM row, per board block. */
function rowsOf(html: string): { board: string | null; refs: string[] }[] {
  const out: { board: string | null; refs: string[] }[] = [];
  for (const block of html.split('<div class="ha-board"').slice(1)) {
    const board = /^ data-board="([^"]*)"/.exec(block)?.[1] ?? null;
    for (const m of block.matchAll(/<tr data-refs="([^"]*)"/g)) out.push({ board, refs: m[1]!.split(' ') });
  }
  return out;
}
/** The refs drawn as parts, with their board. */
function partsOf(html: string): { ref: string; board: string | null }[] {
  return [...html.matchAll(/<g class="hp[^"]*" data-ref="([^"]*)"(?: data-board="([^"]*)")?/g)].map((m) => ({ ref: m[1]!, board: m[2] ?? null }));
}

describe('design document: hand-assembly page', () => {
  it('draws one board with a BOM row per line, every ref of a row drawn as a part', () => {
    const b = buck().boardPlacement();
    const html = handAssemblyHtml([{ name: 'Buck', board: b }], 'Buck');
    const rows = rowsOf(html);
    const parts = partsOf(html);
    expect(rows.length).toBeGreaterThan(0);
    expect(html).not.toContain('data-board=');
    expect(html).not.toContain('<h3>');
    // every placed part is in the drawing, every row's refs are among them
    const placed = b.parts.filter((p) => !p.componentId.startsWith('hole:')).map((p) => p.refdes).sort();
    expect(parts.map((p) => p.ref).sort()).toEqual(placed);
    for (const r of rows) for (const ref of r.refs) expect(parts.some((p) => p.ref === ref)).toBe(true);
    expect(rows.flatMap((r) => r.refs).sort()).toEqual(placed);
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg" class="ha-svg"');
    expect(html).toContain('data-store="4k7-hand-assembly:Buck"');
    expect(html).toContain('<input type="checkbox"');
    expect(html).not.toContain('<th>Side</th>');
  });

  it('is the same for the same board (deterministic)', () => {
    const b = buck().boardPlacement();
    expect(handAssemblyHtml([{ name: 'x', board: b }], 'x')).toBe(handAssemblyHtml([{ name: 'x', board: b }], 'x'));
  });

  it('has a script that parses, holds nothing of the design and cannot be closed early', () => {
    expect(() => new Function(HAND_SCRIPT)).not.toThrow();
    expect(HAND_SCRIPT).not.toMatch(/<\/script/i);
    const html = handAssemblyHtml([{ name: 'a', board: buck().boardPlacement() }], '</script><b>');
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html.split('<script>')[1]).toBe(`${HAND_SCRIPT}</script></div>`);
    expect(html).toContain('data-store="4k7-hand-assembly:&lt;/script&gt;&lt;b&gt;"');
  });

  it('runs: a clicked line lights up its parts, a clicked part picks its line, a tick is kept (and a blocked store is no error)', () => {
    const html = handAssemblyHtml([{ name: 'Buck', board: buck().boardPlacement() }], 'Buck');
    // a tiny DOM, enough for the script: elements by the rows and parts the page has
    type El = ReturnType<typeof el>;
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    function el(tag: string, attrs: Record<string, string>, parent: El | null) {
      const classes = new Set((attrs.class ?? '').split(' ').filter(Boolean));
      const e = {
        tag,
        attrs,
        parent,
        children: [] as El[],
        checked: false,
        own: new Map<string, ((e: unknown) => void)[]>(),
        classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)), contains: (c: string) => classes.has(c) },
        getAttribute: (k: string) => e.attrs[k] ?? null,
        setAttribute: (k: string, v: string) => (e.attrs[k] = v),
        matches: (sel: string) => match(e, sel),
        closest: (sel: string): El | null => (match(e, sel) ? e : (e.parent?.closest(sel) ?? null)),
        querySelectorAll: (sel: string) => all(e).filter((x) => match(x, sel)),
        querySelector: (sel: string) => all(e).find((x) => match(x, sel)) ?? null,
        addEventListener: (t: string, f: (e: unknown) => void) => e.own.set(t, [...(e.own.get(t) ?? []), f]),
        scrollIntoView: () => {},
      };
      parent?.children.push(e);
      return e;
    }
    const all = (e: El): El[] => e.children.flatMap((c) => [c, ...all(c)]);
    function match(e: El, sel: string): boolean {
      const m = /^(\w+)?(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/.exec(sel)!;
      return (!m[1] || e.tag === m[1]) && (!m[2] || e.classList.contains(m[2])) && (!m[3] || e.attrs[m[3]] !== undefined);
    }
    const doc = el('html', {}, null);
    const stack: El[] = [doc];
    for (const m of html.matchAll(/<(\/?)(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>/g)) {
      if (m[1]) {
        stack.pop();
        continue;
      }
      const attrs = Object.fromEntries([...m[3]!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((a) => [a[1]!, (a[2] ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')]));
      const e = el(m[2]!, attrs, stack.at(-1)!);
      if (!m[4] && !['input'].includes(m[2]!)) stack.push(e);
    }
    const fire = (e: El, type: string, target: El = e) => {
      for (let x: El | null = e; x; x = x.parent) for (const f of x.own.get(type) ?? []) f({ target });
    };
    const store = new Map<string, string>();
    const run = (localStorage: unknown) =>
      new Function('document', 'localStorage', HAND_SCRIPT)({ querySelectorAll: doc.querySelectorAll, addEventListener: (t: string, f: (e: unknown) => void) => listeners.set(t, [...(listeners.get(t) ?? []), f]) }, localStorage);
    run({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });

    const ha = doc.querySelector('div.ha')!;
    const rows = ha.querySelectorAll('tr[data-refs]');
    const row = rows.find((r) => r.attrs['data-refs']!.includes(' ')) ?? rows[0]!;
    const refs = row.attrs['data-refs']!.split(' ');
    const parts = ha.querySelectorAll('g.hp');
    const lit = () => parts.filter((p) => p.classList.contains('on')).map((p) => p.attrs['data-ref']);
    fire(row, 'click');
    expect(row.classList.contains('on')).toBe(true);
    expect(lit().sort()).toEqual([...refs].sort());
    expect(ha.querySelector('div.ha-board')!.classList.contains('sel')).toBe(true);
    // again: off
    fire(row, 'click');
    expect(lit()).toEqual([]);
    // a part of another line picks that line
    const other = rows.find((r) => r !== row)!;
    const part = parts.find((p) => p.attrs['data-ref'] === other.attrs['data-refs']!.split(' ')[0])!;
    fire(part.children.at(-1)!, 'click');
    expect(other.classList.contains('on')).toBe(true);
    expect(row.classList.contains('on')).toBe(false);
    // ticked: kept under the project's key, and the parts show as placed
    const box = row.querySelector('input')!;
    box.checked = true;
    fire(box, 'change');
    expect(JSON.parse(store.get('4k7-hand-assembly:Buck')!)).toEqual({ [row.attrs['data-key']!]: 1 });
    expect(parts.filter((p) => refs.includes(p.attrs['data-ref']!)).every((p) => p.classList.contains('done'))).toBe(true);
    // a store the browser blocks: no error, the page still works
    const blocked = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
    };
    ha.attrs['data-live'] = undefined as never;
    delete ha.attrs['data-live'];
    expect(() => run(blocked)).not.toThrow();
  });

  it('draws each board of a design of several under its name, the rows and parts of each on their own board', () => {
    const k = twoBoards();
    const boards = k.boardList().map((x) => ({ name: x.name, board: k.boardPlacement(x.id) }));
    expect(boards).toHaveLength(2);
    const html = handAssemblyHtml(boards, 'Two');
    for (const { name } of boards) expect(html).toContain(`<div class="ha-board" data-board="${name}"><h3>${name}</h3>`);
    const rows = rowsOf(html);
    const parts = partsOf(html);
    // each ref is drawn once, on its own board, and its row is in that board's block
    expect(new Set(parts.map((p) => p.ref)).size).toBe(parts.length);
    for (const r of rows) for (const ref of r.refs) expect(parts.find((p) => p.ref === ref)?.board).toBe(r.board);
    expect(parts.find((p) => p.ref === 'D2')?.board).toBe('LED board');
    expect(parts.find((p) => p.ref === 'U1')?.board).toBe(boards[0]!.name);
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(html.match(/<script>/g)).toHaveLength(1);
  });

  it('says which side a part is on when a board has parts on the bottom, and draws them dashed', () => {
    const b = buck().boardPlacement();
    const flipped: BoardView = { ...b, parts: b.parts.map((p) => (p.refdes === 'C1' ? { ...p, side: 'bottom' as const } : p)) };
    const html = handAssemblyHtml([{ name: 'x', board: flipped }], 'x');
    expect(html).toContain('<th>Side</th>');
    expect(html).toContain('<g class="hp bottom" data-ref="C1"');
    expect(html).toContain('blue and dashed');
    // the bottom side's parts are drawn first, under the top side's
    expect(html.indexOf('data-ref="C1"')).toBeLessThan(html.indexOf('<g class="hp" data-ref='));
  });

  it('is left out without a board or without parts on it', () => {
    expect(handAssemblyHtml(null, 'x')).toBe('');
    expect(handAssemblyHtml([], 'x')).toBe('');
    expect(handAssemblyHtml([{ name: 'x', board: null }], 'x')).toBe('');
    const b = buck().boardPlacement();
    expect(handAssemblyHtml([{ name: 'x', board: { ...b, parts: b.parts.filter((p) => p.componentId.startsWith('hole:')) } }], 'x')).toBe('');
  });

  it('stays whole in the downloaded file', () => {
    const page = handAssemblyHtml([{ name: 'Buck', board: buck().boardPlacement() }], 'Buck');
    const html = `<!doctype html><html><body><div class="hero"><canvas data-pic="iso"></canvas></div><section>${page}</section></body></html>`;
    const file = standaloneHtml(html, { iso: 'data:image/png;base64,AAA=' });
    expect(file).toContain(`<section>${page}</section>`);
    expect(file).toContain('<img data-pic="iso"');
  });
});
