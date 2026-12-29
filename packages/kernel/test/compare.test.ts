import { describe, expect, it } from 'vitest';
import { diffDesigns, diffRows, type Design } from '@4k7/schema';
import { boardList, diffOverlay, Kernel, type Comparison, type Side } from '../src/index.ts';
import { migrate } from '../src/canonical.ts';
import { viewOf } from '../src/drawing.ts';
import { build, GOLDEN } from '../bench/schematic-golden.ts';
import { buck, twoBoards } from './fixtures.ts';

/** Kernel.compare: the working copy against the pending changeset's base, a history step, the design as opened, or a file. See docs/design/diff-overlay.md §3. */

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};
/** One side built by hand, as diffoverlay.test.ts builds it. */
const side = (k: Kernel, d: Design): Side => ({ design: d, sheets: viewOf(d).sheets, boards: new Map(boardList(d).map(({ id }) => [id, k['lookAt'](d, id)])) });
/** The comparison of `a` with `b` built by hand from the same pieces compare uses. */
const byHand = (k: Kernel, a: Design, b: Design): Comparison => {
  const diff = diffDesigns(a, b);
  return { diff, rows: diffRows(diff), overlay: diffOverlay(diff, side(k, a), side(k, b)) };
};
const committed = (k: Kernel): Design => k['committed'];
const draft = (k: Kernel): Design => k['draft'];
const compared = (r: Comparison | { error: string }): Comparison => {
  if ('error' in r) throw new Error(r.error);
  return r;
};
const rowIds = (c: Comparison) => c.rows.map((r) => r.row);
/** A pending comparison without its row → hunk map (only pending has one; checked on its own below). */
const noHunks = ({ hunks: _, ...c }: Comparison): Comparison => c;

describe('Kernel.compare', () => {
  it('pending: the committed design against the draft, as diffOverlay gives it by hand', () => {
    const k = buck();
    ok(k, [
      { op: 'set_param', ref: 'R1', params: { resistance: '33k' } },
      { op: 'remove', ref: 'D1' },
    ]);
    const c = compared(k.compare('pending'));
    expect(noHunks(c)).toEqual(byHand(k, committed(k), draft(k)));
    expect(rowIds(c)).toEqual(expect.arrayContaining(['parts:R1', 'parts:D1']));
    // every overlay item belongs to a row of the list, except the moves of parts the placer laid out again
    const rows = new Set(rowIds(c));
    expect(c.overlay.items.filter((i) => !rows.has(i.row)).every((i) => i.mark === 'moved')).toBe(true);
    expect(c.overlay.items.some((i) => i.row === 'parts:D1' && i.mark === 'removed')).toBe(true);
  });

  it('pending with nothing pending: an empty diff and no items', () => {
    const c = compared(buck().compare('pending'));
    expect(c.diff.empty).toBe(true);
    expect(c.rows).toEqual([]);
    expect(c.overlay).toEqual({ items: [], copperUnknown: [], collapsed: [] });
  });

  it('a history step: the design before it against now, or against the design after it (step)', () => {
    const k = buck();
    ok(k, [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } }]);
    k.accept();
    const [second, first] = k.state().history;
    const beforeSecond = committed(k);
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    k.accept();
    ok(k, [{ op: 'remove', ref: 'D1' }]);
    expect(k.state().history.map((h) => h.id)).toEqual([k.state().history[0]!.id, second!.id, first!.id]);

    // with now: everything since R9 came, the pending removal of D1 included
    const now = compared(k.compare({ history: second!.id }));
    const before = k['undoStack'][1]!.design as Design;
    expect(now).toEqual(byHand(k, before, draft(k)));
    expect(rowIds(now)).toEqual(expect.arrayContaining(['parts:R9', 'parts:R1', 'parts:D1']));

    // what that step did: R9 added, nothing else
    const step = compared(k.compare({ history: second!.id, step: true }));
    expect(step.diff).toEqual(diffDesigns(before, beforeSecond));
    expect(step.rows.filter((r) => r.section === 'parts').map((r) => r.row)).toEqual(['parts:R9']);

    // the newest commit's "after" is the committed design
    const last = compared(k.compare({ history: k.state().history[0]!.id, step: true }));
    expect(last.diff).toEqual(diffDesigns(beforeSecond, committed(k)));
    expect(rowIds(last)).toEqual(['parts:R1']);

    expect(k.compare({ history: 999 })).toEqual({ error: `No history step 999. Steps: ${k['undoStack'].map((u: { entry: { id: number } }) => u.entry.id).join(', ')}.` });
  });

  it('as opened: the design the kernel was given against the working copy', () => {
    const opened = buck().committedDesign();
    const k = new Kernel(opened);
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    k.accept();
    ok(k, [{ op: 'remove', ref: 'D1' }]);
    const c = compared(k.compare('opened'));
    expect(c).toEqual(byHand(k, k['opened'], draft(k)));
    expect(rowIds(c).filter((r) => r.startsWith('parts:'))).toEqual(['parts:D1', 'parts:R1']);
  });

  it('a file of the one-board format (2) against an open design of several boards (3), through migrate', () => {
    const text = buck().exportDesign();
    expect(JSON.parse(text).format).toBe(2);
    const k = twoBoards();
    expect(committed(k).format).toBe(3);
    const c = compared(k.compare({ file: text }));
    expect(c.diff.multiBoard).toBe(true);
    const led = boardList(draft(k)).find((x) => x.name === 'LED board')!.id;
    expect(c.rows.filter((r) => r.section === 'boards')).toEqual([expect.objectContaining({ row: `boards:${led}`, change: 'added', name: 'LED board' })]);
    expect(c.rows.filter((r) => r.section === 'parts').map((r) => [r.row, r.change, r.board])).toEqual([
      ['parts:J2', 'added', 'Main'],
      ['parts:D2', 'added', 'LED board'],
      ['parts:J3', 'added', 'LED board'],
      ['parts:R4', 'added', 'LED board'],
    ]);
    // the added parts framed on their own boards
    const frames = (ref: string) => c.overlay.items.filter((i) => i.row === `parts:${ref}` && i.view === 'board').map((i) => i.view === 'board' && i.board);
    expect(frames('J2')).toEqual(['b_1']);
    expect(frames('R4')).toEqual([led]);
    // the same as by hand, from the file's design as migrate leaves it
    expect(c).toEqual(byHand(k, k['compared']!.design, draft(k)));
    // asked again, the file is not read again
    const kept = k['compared']!.design;
    expect(compared(k.compare({ file: text }))).toEqual(c);
    expect(k['compared']!.design).toBe(kept);
  });

  it('on two boards, pending: a part moved to the other board, with its rows naming the boards', () => {
    const k = twoBoards();
    ok(k, [{ op: 'assign_board', board: 'Main', refs: ['R4'] }]);
    const c = compared(k.compare('pending'));
    expect(noHunks(c)).toEqual(byHand(k, committed(k), draft(k)));
    expect(c.rows.find((r) => r.row === 'parts:R4')).toMatchObject({ change: 'changed', board: 'Main', text: expect.stringContaining('board LED board → Main') });
    expect(new Set(c.overlay.items.filter((i) => i.row === 'parts:R4').map((i) => i.view === 'board' && i.board)).size).toBe(2);
  });

  it('pending: each row with the changeset hunk that carries it, paired through the designs (rowHunks)', () => {
    const k = twoBoards();
    ok(k, [
      { op: 'set_param', ref: 'R1', params: { resistance: '33k' } },
      { op: 'remove', ref: 'D1' },
      { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } },
      { op: 'assign_board', board: 'Main', refs: ['R4'] },
      { op: 'set_net', net: 'LED_A', max_current: 0.5 },
    ]);
    const c = compared(k.compare('pending'));
    const hunks = new Set(k.state().proposal!.hunks.map((h) => h.id));
    const idOf = (d: Design, ref: string) => Object.values(d.components).find((x) => x.refdes === ref)!.id;
    // a part's row: its component hunk, by its id in the draft, or in the committed design for one removed
    expect(c.hunks!['parts:R1']).toBe(`component:${idOf(draft(k), 'R1')}`);
    expect(c.hunks!['parts:R9']).toBe(`component:${idOf(draft(k), 'R9')}`);
    expect(c.hunks!['parts:R4']).toBe(`component:${idOf(draft(k), 'R4')}`);
    expect(c.hunks!['parts:D1']).toBe(`component:${idOf(committed(k), 'D1')}`);
    // a net's row (keyed by name): its net hunk, by id
    const ledA = Object.values(draft(k).nets).find((n) => n.name === 'LED_A')!.id;
    expect(c.hunks!['nets:LED_A']).toBe(`net:${ledA}`);
    // every hunk named is one of the proposal's; the other compares carry no map
    for (const h of Object.values(c.hunks!)) expect(hunks.has(h)).toBe(true);
    expect(compared(k.compare('opened')).hunks).toBeUndefined();
  });

  it('refuses text that is not a design, and a format too old, with the reason (migrate\'s own for the format)', () => {
    const k = buck();
    expect(k.compare({ file: 'hello' })).toEqual({ error: expect.stringMatching(/^The file could not be read: .+\.$/) });
    expect(k.compare({ file: '{"name":"x"}' })).toEqual({ error: 'The file could not be read: not a design.' });
    expect(k.compare({ file: '[1, 2]' })).toEqual({ error: 'The file could not be read: not a design.' });
    const old = { ...JSON.parse(k.exportDesign()), format: 1 } as Design;
    let why = '';
    try {
      migrate(structuredClone(old));
    } catch (e) {
      why = (e as Error).message;
    }
    expect(why).toMatch(/Unsupported design format 1/);
    expect(k.compare({ file: JSON.stringify(old) })).toEqual({ error: `The file could not be read: ${why}.` });
  });

  it('takes a time worth noting on the largest golden design, compared with a saved copy of it', () => {
    // The largest golden circuit by parts (mixed-board, 29 parts). The copy differs in one value, so its
    // sheets and board are laid out for side a, not found in the memos: what opening it costs.
    // Measured 2026-12-29 on the shared box: 26–27 ms for the whole comparison (the log line gives each run's).
    const kernels = GOLDEN.map((g) => ({ g, k: build(g) }));
    const { g, k } = kernels.reduce((x, y) => (Object.keys(y.k.committedDesign().components).length > Object.keys(x.k.committedDesign().components).length ? y : x));
    const copy = JSON.parse(k.exportDesign()) as Design;
    const r = Object.values(copy.components).find((c) => c.part === 'generic:R')!;
    r.params = { ...r.params, resistance: '1.23k' };
    const ref = Object.values(committed(k).components).find((c) => c.part === 'generic:C')!.refdes;
    ok(k, [{ op: 'remove', ref }]);
    const t0 = performance.now();
    const c = compared(k.compare({ file: JSON.stringify(copy) }));
    const ms = performance.now() - t0;
    console.log(`compare with a file: ${g.id}, ${Object.keys(copy.components).length} parts, ${ms.toFixed(0)} ms`);
    expect(rowIds(c)).toEqual(expect.arrayContaining([`parts:${ref}`, `parts:${r.refdes}`]));
  });
});
