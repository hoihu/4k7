import { describe, expect, it } from 'vitest';
import { diffDesigns, formatDesignDiff, type Design, type DesignDiff } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** design_query get_diff: the agent's words for what changed. See docs/design/diff-overlay.md §3 ("Agent"). */

const ok = (k: Kernel, ops: unknown[], summary = 'test') => {
  const r = k.transact({ summary, ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};
/** A kernel that opens `k`'s committed design, as the app opens a project: "opened" is that design. */
const opened = (k: Kernel) => new Kernel(k['committed'] as Design);
const diff = (k: Kernel, against: unknown, ctx = {}) => k.query({ op: 'get_diff', against }, ctx);

describe('design_query get_diff', () => {
  it('opened: everything since the design was opened, accepted and pending, as formatDesignDiff writes it', () => {
    const k = opened(buck());
    const before = k['committed'] as Design;
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    k.accept();
    ok(k, [{ op: 'remove', ref: 'D1' }]);
    const text = diff(k, 'opened');
    expect(text).toBe(formatDesignDiff(diffDesigns(before, k['draft'] as Design)));
    expect(text).toContain('~ R1: resistance 31.6k → 33k');
    expect(text).toMatch(/^  - D1\b/m);
  });

  it('committed: only the pending change', () => {
    const k = opened(buck());
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    k.accept();
    ok(k, [{ op: 'remove', ref: 'D1' }]);
    const text = diff(k, 'committed') as string;
    expect(text).toMatch(/^  - D1\b/m);
    expect(text).not.toContain('R1');
  });

  it('a history step: the design before it, or only what it did (step)', () => {
    const k = opened(buck());
    ok(k, [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } }], 'R9');
    k.accept();
    const first = k.state().history[0]!.id;
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }], 'R1');
    k.accept();
    const since = diff(k, { history: first }) as string;
    expect(since).toMatch(/^  \+ R9\b/m);
    expect(since).toContain('~ R1: resistance 31.6k → 33k');
    const step = diff(k, { history: first, step: true }) as string;
    expect(step).toMatch(/^  \+ R9\b/m);
    expect(step).not.toContain('R1:');
  });

  it('an unknown history step is refused with the steps there are', () => {
    const k = opened(buck());
    expect(diff(k, { history: 7 })).toEqual({ error: 'No history step 7: nothing has been accepted since the design was opened.', code: 'INVALID_OP', candidates: [] });
    ok(k, [{ op: 'remove', ref: 'D1' }], 'Take D1 out');
    k.accept();
    const id = k.state().history[0]!.id;
    expect(diff(k, { history: 7 })).toMatchObject({ error: expect.stringMatching(/^No history step 7: /), code: 'INVALID_OP', candidates: [`${id}: Take D1 out`] });
  });

  it('a project in sources, read like a file; json gives the DesignDiff', () => {
    const saved = buck();
    const k = opened(saved);
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    const sources = { projects: ['buck-revA', 'other'], files: { 'buck-revA': saved.exportDesign() } };
    const text = diff(k, { project: 'buck-revA' }, { sources });
    expect(text).toBe('Parts (1)\n  ~ R1: resistance 31.6k → 33k\n\n1 change.\n');
    const json = k.query({ op: 'get_diff', against: { project: 'buck-revA' }, json: true }, { sources }) as DesignDiff;
    expect(json.empty).toBe(false);
    expect(json.parts).toEqual([expect.objectContaining({ change: 'changed', name: 'R1', fields: [{ field: 'resistance', from: '31.6k', to: '33k' }] })]);
    expect(formatDesignDiff(json)).toBe(text);
  });

  it('an unknown project is refused with the candidates; no server, and an unreadable file, say so', () => {
    const k = opened(buck());
    const sources = { projects: ['buck-revA', 'other'], files: { broken: '{"name":"x"}' } };
    expect(diff(k, { project: 'buck-revB' }, { sources })).toMatchObject({ error: 'No project "buck-revB" in the projects folder.', code: 'PROJECT_UNKNOWN', candidates: expect.arrayContaining(['buck-revA']), projects: ['buck-revA', 'other'] });
    expect(diff(k, { project: 'buck-revA' })).toEqual({ error: 'No projects folder: the app is not connected to the 4k7 server.' });
    expect(diff(k, { project: 'broken' }, { sources: { ...sources, projects: ['broken'] } })).toEqual({ error: 'broken could not be read: not a design.' });
  });

  it('nothing differs: a short answer, not an empty one; json says empty', () => {
    const k = opened(buck());
    expect(diff(k, 'opened')).toBe('No differences: the design is the same as then.');
    expect(diff(k, 'committed')).toBe('No differences: the design is the same as then.');
    expect(k.query({ op: 'get_diff', against: 'opened', json: true })).toMatchObject({ empty: true, parts: [] });
  });

  it('an against it does not know is refused by the schema', () => {
    expect(diff(opened(buck()), { file: '{}' })).toMatchObject({ error: expect.any(String) });
    expect(diff(opened(buck()), 'pending')).toMatchObject({ error: expect.any(String) });
  });

  it('two boards: changes on both boards are named with their board', () => {
    const k = opened(twoBoards());
    ok(k, [
      { op: 'set_param', ref: 'R1', params: { resistance: '33k' } },
      { op: 'set_param', ref: 'R4', params: { resistance: '470' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C9', params: { capacitance: '100nF' }, sheet: 'LED' },
    ]);
    const text = diff(k, 'opened') as string;
    expect(text).toContain('~ R1 [Main]: resistance 31.6k → 33k');
    expect(text).toContain('~ R4 [LED board]: resistance 1k → 470');
    expect(text).toMatch(/^ {2}\+ C9 \[LED board\]/m);
    const json = k.query({ op: 'get_diff', against: 'opened', json: true }) as DesignDiff;
    expect(json.multiBoard).toBe(true);
    expect(json.parts.map((e) => [e.name, e.board])).toEqual(expect.arrayContaining([['R1', 'Main'], ['R4', 'LED board'], ['C9', 'LED board']]));
  });
});
