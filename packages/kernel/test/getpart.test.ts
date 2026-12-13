import { describe, expect, it } from 'vitest';
import { buck, twoBoards } from './fixtures.ts';

// get_part takes the part id in id; the keys an agent reaches for (ref, text) are taken as the
// id too, and without any of them the error names id. See docs/design/ops-api.md and issue 453.
describe('get_part', () => {
  it('answers the card by id, and the same card for ref or text', () => {
    const k = buck();
    const card = k.query({ op: 'get_part', id: 'generic:L' }) as { id?: string; error?: string };
    expect(card.error).toBeUndefined();
    expect(card.id).toBe('generic:L');
    for (const key of ['ref', 'text']) expect(k.query({ op: 'get_part', [key]: 'generic:L' })).toEqual(card);
  });

  it('without the id: an error that says get_part needs id', () => {
    const out = buck().query({ op: 'get_part' }) as { error: string };
    expect(out.error).toMatch(/^id: get_part needs the part id in id/);
  });

  it('is design-wide: the same card on a design of two boards', () => {
    const one = buck().query({ op: 'get_part', id: 'generic:LED' });
    const k = twoBoards();
    expect(k.query({ op: 'get_part', id: 'generic:LED' })).toEqual(one);
    expect(k.query({ op: 'get_part', ref: 'generic:LED' })).toEqual(one);
  });
});
