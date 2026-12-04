import { describe, expect, it } from 'vitest';
import type { SpecAnswer, Transaction } from '@4k7/schema';
import type { Kernel } from '@4k7/kernel';
import { specEdit } from '../src/lib/specedit.ts';
import { specTab } from '../src/lib/specdoc.ts';
import { onShownBoard } from '../src/lib/shownBoard.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

// The user's own edits in the Spec tab: what each action sends (docs/design/spec.md §7).

describe('the Spec tab: an action to its op', () => {
  it('adds an item with its text only: no verifiers, and no id, so the kernel gives it a fresh one', () => {
    const e = specEdit({ kind: 'add', text: '  Runs from a USB-C port  ' });
    expect(e).toEqual({ summary: 'Spec: add "Runs from a USB-C port"', ops: [{ op: 'specify', text: 'Runs from a USB-C port' }] });
    const op = (e as { ops: object[] }).ops[0]!;
    expect(op).not.toHaveProperty('id');
    expect(op).not.toHaveProperty('verify');
  });

  it('refuses empty, blank or too short text', () => {
    for (const text of ['', '   ', 'ab', ' a  ']) {
      expect(specEdit({ kind: 'add', text })).toHaveProperty('error');
      expect(specEdit({ kind: 'edit', id: 'q_1', text, was: 'USB-C input' })).toHaveProperty('error');
    }
  });

  it('edits the text of the item by its id and leaves its verifiers as they are', () => {
    const e = specEdit({ kind: 'edit', id: 'q_1', text: 'USB-C input, 5 V ', was: 'USB-C input' });
    expect(e).toEqual({ summary: 'Spec: "USB-C input" → "USB-C input, 5 V"', ops: [{ op: 'specify', id: 'q_1', text: 'USB-C input, 5 V' }] });
    expect((e as { ops: object[] }).ops[0]).not.toHaveProperty('verify');
    // the same text again: nothing to send
    expect(specEdit({ kind: 'edit', id: 'q_1', text: ' USB-C input', was: 'USB-C input' })).toBeNull();
  });

  it('removes an item with remove_spec', () => {
    expect(specEdit({ kind: 'remove', id: 'q_2', was: 'Two layers' })).toEqual({ summary: 'Spec: remove "Two layers"', ops: [{ op: 'remove_spec', id: 'q_2' }] });
  });

  it('ticks and unticks the manual verifier of an item with specify done: text, id and other verifiers are left alone', () => {
    const tick = specEdit({ kind: 'tick', id: 'q_3', was: 'Fits the old case', verifier: 'manual', done: true });
    expect(tick).toEqual({ summary: 'Spec: ticked "Fits the old case"', ops: [{ op: 'specify', id: 'q_3', done: true }] });
    const op = (tick as { ops: object[] }).ops[0]!;
    expect(op).not.toHaveProperty('text');
    expect(op).not.toHaveProperty('verify');
    expect(specEdit({ kind: 'tick', id: 'q_3', was: 'Fits the old case', verifier: 'manual', done: false })).toEqual({ summary: 'Spec: tick taken back on "Fits the old case"', ops: [{ op: 'specify', id: 'q_3', done: false }] });
  });

  it('refuses to tick a verifier the kernel judges', () => {
    for (const verifier of ['part', 'measure', 'check'] as const) expect(specEdit({ kind: 'tick', id: 'q_1', was: 'USB-C input', verifier, done: true })).toHaveProperty('error');
  });

  it('confirms an assumed item with specify and its id only; a confirmed one has nothing to send', () => {
    const e = specEdit({ kind: 'confirm', id: 'q_2', was: 'Input is 5 V', assumed: true });
    expect(e).toEqual({ summary: 'Spec: confirm "Input is 5 V"', ops: [{ op: 'specify', id: 'q_2' }] });
    expect(specEdit({ kind: 'confirm', id: 'q_2', was: 'Input is 5 V', assumed: false })).toBeNull();
  });
});

describe('the Spec tab: a queued question', () => {
  const asked = { question: 'Which package for the decoupling caps?', options: ['0402', '0603'], default: '0603' };
  const answer = (items: Partial<SpecAnswer['items'][number]>[]): SpecAnswer => ({
    counts: { verified: 0, violated: 0, unverified: items.length, waived: 0, assumed: 1 },
    items: items.map((x, i) => ({ id: `q_${i + 1}`, text: 't', source: { type: 'agent' }, assumed: true, status: 'unverified', verify: [], ...x })),
  });

  it('shows the question, its options and the default on an assumed item that carries one, and none elsewhere', () => {
    const rows = specTab(answer([{ asked }, {}, { asked, assumed: false, source: { type: 'user' } }]))!.rows;
    expect(rows.map((r) => r.question)).toEqual([asked, null, null]);
  });

  it('answers with specify by the item\'s id and the chosen option as its text; refuses another answer', () => {
    const item = { id: 'q_1', assumed: true, asked };
    expect(specEdit({ kind: 'answer', item, answer: '0402' })).toEqual({ summary: `Spec: answered "${asked.question}": 0402`, ops: [{ op: 'specify', id: 'q_1', text: `0402 (answer to "${asked.question}")` }] });
    expect(specEdit({ kind: 'answer', item, answer: '1206' })).toEqual({ error: `"1206" is not one of the options for "${asked.question}": 0402, 0603.` });
  });
});

describe('the Spec tab on a design of several boards', () => {
  const spec = (k: Kernel) => k.query({ op: 'get_spec' }) as SpecAnswer;
  /** As the app's userEdit sends it: the shown board added, applied as the user's, accepted. */
  const send = (k: Kernel, e: ReturnType<typeof specEdit>) => {
    if (!e || 'error' in e) throw new Error('nothing to send');
    const r = k.transact({ summary: e.summary, ops: onShownBoard(e.ops, k.boardList().length, 'b_2') as Transaction['ops'] }, 'user');
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.accept(undefined, 'user', e.summary);
    return r.results[0]!.ids![0]!;
  };

  it('adds, edits and removes items through the kernel, each undoable', () => {
    const k = twoBoards();
    const agent = k.transact({ summary: 'spec', ops: [{ op: 'specify', text: 'An LED on the LED board', verify: [{ kind: 'part', category: 'led', board: 'LED board' }] }] }, 'agent');
    expect(agent.status).toBe('ok');
    k.accept();
    const led = agent.results[0]!.ids![0]!;

    const added = send(k, specEdit({ kind: 'add', text: 'Fits the old case' }));
    expect(added).not.toBe(led);
    expect(spec(k).items.find((x) => x.id === added)).toMatchObject({ text: 'Fits the old case', status: 'unverified', assumed: false, verify: [] });
    expect(spec(k).items.find((x) => x.id === led)).toMatchObject({ text: 'An LED on the LED board', status: 'verified' });

    send(k, specEdit({ kind: 'edit', id: led, text: 'A red LED on the LED board', was: 'An LED on the LED board' }));
    // the text is the user's now, the verifier is kept
    expect(spec(k).items.find((x) => x.id === led)).toMatchObject({ text: 'A red LED on the LED board', status: 'verified', verify: [{ board: 'LED board', result: 'holds' }] });

    send(k, specEdit({ kind: 'remove', id: added, was: 'Fits the old case' }));
    expect(spec(k).items.map((x) => x.id)).toEqual([led]);

    k.undo();
    expect(spec(k).items.map((x) => x.text)).toEqual(['A red LED on the LED board', 'Fits the old case']);
    k.undo();
    expect(spec(k).items.find((x) => x.id === led)!.text).toBe('An LED on the LED board');
    k.undo();
    expect(spec(k).items.map((x) => x.id)).toEqual([led]);
  });
  it('ticks a manual verifier and confirms an assumed item through the kernel, each undoable', () => {
    const k = twoBoards();
    const agent = k.transact({ summary: 'spec', ops: [
      { op: 'specify', text: 'The LED board fits the old case', verify: [{ kind: 'part', category: 'led', board: 'LED board' }, { kind: 'manual', note: 'try it in the case' }] },
      { op: 'specify', text: 'Two boards', verify: [{ kind: 'measure', of: 'board.layers', min: 2, board: 'LED board' }] },
    ] }, 'agent');
    expect(agent.status, JSON.stringify(agent.rejection)).toBe('ok');
    k.accept();
    const [fits, two] = [agent.results[0]!.ids![0]!, agent.results[1]!.ids![0]!];
    const item = (id: string) => spec(k).items.find((x) => x.id === id)!;
    const before = item(fits);
    expect(before).toMatchObject({ status: 'unverified', assumed: true, verify: [{ result: 'holds' }, { kind: 'manual', result: 'unknown' }] });
    expect(item(two).assumed).toBe(true);
    expect(specTab(spec(k))!.rows.find((r) => r.id === fits)).toMatchObject({ assumed: true, kinds: ['part', 'manual'] });

    send(k, specEdit({ kind: 'tick', id: fits, was: before.text, verifier: 'manual', done: true }));
    expect(item(fits)).toMatchObject({ id: fits, text: before.text, status: 'verified', verify: [before.verify[0], { kind: 'manual', note: 'try it in the case', done: true, result: 'holds' }] });

    const twoBefore = item(two);
    send(k, specEdit({ kind: 'confirm', id: two, was: 'Two boards', assumed: true }));
    expect(item(two)).toEqual({ ...twoBefore, source: { type: 'user' }, assumed: false });
    expect(spec(k).counts.assumed).toBe(0);

    k.undo();
    expect(item(two).assumed).toBe(true);
    k.undo();
    expect(item(fits)).toMatchObject({ status: 'unverified', assumed: true, verify: [{}, { kind: 'manual', result: 'unknown' }] });
    expect(item(fits).verify[1]).not.toHaveProperty('done');

    // and unticking takes it back
    k.redo();
    send(k, specEdit({ kind: 'tick', id: fits, was: before.text, verifier: 'manual', done: false }));
    expect(item(fits)).toMatchObject({ status: 'unverified', verify: [{}, { kind: 'manual', result: 'unknown' }] });
  });
});
