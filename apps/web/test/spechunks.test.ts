import { describe, expect, it } from 'vitest';
import { hunkLines } from '../src/lib/specdoc.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

// The changeset card shows a spec hunk's verifiers in words, then the user's quote or "assumed", under its row;
// the user accepts or rejects it like any hunk (docs/design/spec.md §4).
describe('changeset card: spec hunks', () => {
  it('shows each spec item with its verifiers, naming the board, and the quote or assumed', () => {
    const k = twoBoards();
    const r = k.transact({
      summary: 'spec',
      ops: [
        { op: 'specify', text: 'An LED on the LED board', quote: 'a status LED on the small board', verify: [{ kind: 'part', category: 'led', board: 'LED board' }] },
        { op: 'specify', text: 'LED board at most 30 mm wide', verify: [{ kind: 'measure', of: 'board.width_mm', board: 'LED board', max: 30 }] },
      ],
    });
    expect(r.status).toBe('ok');
    const hunks = k.proposal()!.hunks.filter((h) => h.kind === 'spec');
    const led = hunks.find((h) => h.title === 'spec: An LED on the LED board')!;
    const wide = hunks.find((h) => h.title === 'spec: LED board at most 30 mm wide')!;
    expect(hunkLines(led)).toEqual(['a fitted led on board "LED board"', '“a status LED on the small board”']);
    expect(hunkLines(wide)).toEqual(['board.width_mm on board "LED board" at most 30', 'assumed: not confirmed by the user']);
    // other hunks keep their details for the row's tooltip
    expect(k.proposal()!.hunks.filter((h) => h.kind !== 'spec').flatMap(hunkLines)).toEqual([]);

    // rejecting the assumed one on the card: the app accepts the hunks not switched off
    const off: Record<string, boolean> = { [wide.id]: true };
    k.accept(k.proposal()!.hunks.filter((h) => !off[h.id]).map((h) => h.id), 'user');
    expect(Object.values(k.committedDesign().spec!).map((x) => x.text)).toEqual(['An LED on the LED board']);
  });

  it('shows a removed item with nothing under it', () => {
    const k = twoBoards();
    k.transact({ summary: 'spec', ops: [{ op: 'specify', text: 'Two boards', quote: 'two boards' }] });
    k.accept();
    const id = Object.keys(k.committedDesign().spec!)[0]!;
    k.transact({ summary: 'drop', ops: [{ op: 'remove_spec', id, quote: 'forget it' }] });
    const h = k.proposal()!.hunks.find((x) => x.kind === 'spec')!;
    expect(h).toMatchObject({ change: 'remove', title: 'spec: Two boards' });
    expect(hunkLines(h)).toEqual([]);
  });
});
