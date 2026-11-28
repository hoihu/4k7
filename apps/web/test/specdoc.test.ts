import { describe, expect, it } from 'vitest';
import type { SpecAnswer } from '@4k7/schema';
import { SPEC_EMPTY, specHtml, specLine, specTab } from '../src/lib/specdoc.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

type Item = SpecAnswer['items'][number];
const user = { type: 'user' as const };
const items: Item[] = [
  {
    id: 'q_1',
    text: 'USB-C input',
    source: user,
    assumed: false,
    status: 'verified',
    verify: [{ kind: 'part', category: 'connector', pins: ['CC1', 'CC2'], result: 'holds', why: 'J1: 1 fitted connector that has pins CC1 and CC2' }],
  },
  {
    id: 'q_2',
    text: 'Board at most 50 mm wide',
    source: user,
    assumed: false,
    status: 'violated',
    verify: [{ kind: 'measure', of: 'board.width_mm', max: 50, result: 'fails', why: 'the board is 62 mm wide' }],
  },
  {
    id: 'q_3',
    text: 'Input is 5 V <from USB> & nothing else',
    source: { type: 'agent' },
    assumed: true,
    status: 'unverified',
    verify: [{ kind: 'check', code: 'DRC.TRACK_CURRENT', entities: ['net:+5V'], result: 'unknown', why: 'the board is not routed for its placement' }],
  },
  {
    id: 'q_4',
    text: 'No electrolytic capacitors',
    source: user,
    assumed: false,
    status: 'waived',
    verify: [{ kind: 'part', text: ['electrolytic'], min: 0, max: 0, result: 'fails', why: 'C3 is a fitted part that matches "electrolytic": none may be' }],
  },
  { id: 'q_5', text: 'Fits the old case', source: user, assumed: false, status: 'unverified', verify: [] },
];
const answer: SpecAnswer = { counts: { verified: 1, violated: 1, unverified: 2, waived: 1, assumed: 1 }, items };
const row = (html: string, text: string) => html.split('<tr>').find((r) => r.includes(text))!;

describe('design document: spec section', () => {
  it('has a row per item with its status and how it was verified', () => {
    const html = specHtml(answer)!;
    expect(html).toContain('<th>Item</th><th>Status</th><th>How it was verified</th>');
    expect(row(html, 'USB-C input')).toContain('verified');
    expect(row(html, 'USB-C input')).toContain('a fitted connector with pins CC1 and CC2');
    expect(row(html, 'USB-C input')).toContain('holds: J1: 1 fitted connector');
    expect(row(html, '50 mm wide')).toContain('violated');
    expect(row(html, '50 mm wide')).toContain('board width at most 50 mm');
    expect(row(html, '50 mm wide')).toContain('fails: the board is 62 mm wide');
    expect(row(html, 'electrolytic capacitors')).toContain('waived');
    expect(row(html, 'electrolytic capacitors')).toContain('none fitted');
  });

  it('prints unverified and assumed items as such, never as passing', () => {
    const html = specHtml(answer)!;
    const assumed = row(html, 'Input is 5 V');
    expect(assumed).toContain('unverified');
    expect(assumed).not.toMatch(/>verified</);
    expect(assumed).toContain('assumed');
    expect(assumed).toContain('<span class="mono">DRC.TRACK_CURRENT</span> finds nothing on net:+5V');
    expect(assumed).toContain('unknown: the board is not routed');
    expect(row(html, 'old case')).toContain('unverified');
    expect(row(html, 'old case')).toContain('no verifier yet');
    expect(row(html, 'USB-C input')).not.toContain('assumed');
  });

  it('escapes the text', () => {
    const html = specHtml(answer)!;
    expect(html).toContain('Input is 5 V &lt;from USB&gt; &amp; nothing else');
    expect(html).not.toContain('<from USB>');
  });

  it('is left out without a spec', () => {
    expect(specHtml(null)).toBeNull();
    expect(specHtml({ counts: { verified: 0, violated: 0, unverified: 0, waived: 0, assumed: 0 }, items: [] })).toBeNull();
  });

  it('shows a real spec of a design of two boards, an item about the second board', () => {
    const k = twoBoards();
    const r = k.transact({ summary: 'spec', ops: [{ op: 'specify', text: 'The LED board has an LED', verify: [{ kind: 'part', category: 'led', board: 'LED board' }] }] }, 'user');
    expect(r.status).toBe('ok');
    const html = specHtml(k.state().spec)!;
    const led = row(html, 'The LED board has an LED');
    expect(led).toContain('a fitted led on board LED board');
    expect(led).toContain('holds: D2');
    expect(led).toMatch(/>verified</);
  });
});

describe('changeset card: spec line', () => {
  it('counts the items, waived before assumed, and names the violated ones', () => {
    expect(specLine(answer, undefined)).toEqual({ counts: 'Spec: 1 of 5 verified · 1 violated · 2 unverified · 1 waived · 1 assumed', violated: ['Board at most 50 mm wide'], open: null });
  });

  it('leaves zero counts out', () => {
    const one: SpecAnswer = { counts: { verified: 1, violated: 0, unverified: 0, waived: 0, assumed: 0 }, items: [items[0]!] };
    expect(specLine(one, undefined)).toEqual({ counts: 'Spec: 1 of 1 verified', violated: [], open: null });
  });

  it("shows the agent's spec_open text", () => {
    expect(specLine(answer, '  The width comes in step 3 of the plan. ')?.open).toBe('The width comes in step 3 of the plan.');
    expect(specLine(answer, '  ')?.open).toBeNull();
  });

  it('is null without a spec', () => {
    expect(specLine(null, 'x')).toBeNull();
    expect(specLine({ counts: { verified: 0, violated: 0, unverified: 0, waived: 0, assumed: 0 }, items: [] }, undefined)).toBeNull();
  });

  it('reads a real spec of two boards, an item about the second board violated', () => {
    const k = twoBoards();
    const r = k.transact({ summary: 'spec', ops: [
      { op: 'specify', text: 'The LED board has an LED', verify: [{ kind: 'part', category: 'led', board: 'LED board' }] },
      { op: 'specify', text: 'The LED board has no LED', verify: [{ kind: 'part', category: 'led', board: 'LED board', min: 0, max: 0 }] },
    ] }, 'user');
    expect(r.status).toBe('ok');
    expect(specLine(k.state().spec, 'The LED stays: the user decides')).toEqual({ counts: 'Spec: 1 of 2 verified · 1 violated', violated: ['The LED board has no LED'], open: 'The LED stays: the user decides' });
  });
});

describe('inspector: Spec tab', () => {
  it('has the counts of the card line and a row per item, violated first', () => {
    const tab = specTab(answer)!;
    expect(tab.counts).toBe(specLine(answer, null)!.counts);
    expect(tab.rows.map((r) => [r.text, r.status])).toEqual([
      ['Board at most 50 mm wide', 'violated'],
      ['Input is 5 V <from USB> & nothing else', 'unverified · assumed'],
      ['Fits the old case', 'unverified'],
      ['No electrolytic capacitors', 'waived'],
      ['USB-C input', 'verified'],
    ]);
    expect(tab.rows[0]!.bad).toBe(true);
    expect(tab.rows.slice(1).every((r) => !r.bad)).toBe(true);
  });

  it('says how each item was verified, in plain text', () => {
    const how = (text: string) => specTab(answer)!.rows.find((r) => r.text === text)!.how;
    expect(how('USB-C input')).toEqual([{ text: 'Part: a fitted connector with pins CC1 and CC2', result: 'holds', why: 'J1: 1 fitted connector that has pins CC1 and CC2' }]);
    expect(how('Board at most 50 mm wide')[0]).toMatchObject({ text: 'Measure: board width at most 50 mm', result: 'fails', why: 'the board is 62 mm wide' });
    expect(how('Input is 5 V <from USB> & nothing else')[0]!.text).toBe('Check: DRC.TRACK_CURRENT finds nothing on net:+5V');
    expect(how('Fits the old case')).toEqual([]);
  });

  it('is null without a spec, and the tab says so', () => {
    expect(specTab(null)).toBeNull();
    expect(specTab({ counts: { verified: 0, violated: 0, unverified: 0, waived: 0, assumed: 0 }, items: [] })).toBeNull();
    expect(SPEC_EMPTY).toBe('No spec yet. The agent writes one with specify.');
  });

  it("names the board of an item about the second board of a real spec", () => {
    const k = twoBoards();
    const r = k.transact({ summary: 'spec', ops: [
      { op: 'specify', text: 'The LED board has no LED', verify: [{ kind: 'part', category: 'led', board: 'LED board', min: 0, max: 0 }] },
      { op: 'specify', text: 'At most 200 parts', verify: [{ kind: 'measure', of: 'parts.fitted', max: 200 }] },
    ] }, 'user');
    expect(r.status).toBe('ok');
    const tab = specTab(k.state().spec)!;
    expect(tab.counts).toBe('Spec: 1 of 2 verified · 1 violated');
    expect(tab.rows[0]).toMatchObject({ text: 'The LED board has no LED', status: 'violated', bad: true, boards: ['LED board'] });
    expect(tab.rows[0]!.how[0]!.text).toBe('Part: a fitted led on board LED board, none fitted');
    expect(tab.rows[1]).toMatchObject({ text: 'At most 200 parts', status: 'verified', boards: [] });
  });
});
