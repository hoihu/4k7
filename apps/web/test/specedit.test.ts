import { describe, expect, it } from 'vitest';
import type { SpecAnswer, Transaction } from '@4k7/schema';
import type { Kernel } from '@4k7/kernel';
import { specEdit } from '../src/lib/specedit.ts';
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
});
