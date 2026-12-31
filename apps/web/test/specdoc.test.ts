import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design, DesignSummary, SpecAnswer, Transaction } from '@4k7/schema';
import { Kernel } from '@4k7/kernel';
import { SPEC_EMPTY, specHtml, specLine, specTab, type TolerancesAnswer } from '../src/lib/specdoc.ts';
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

// The band in the Spec tab (docs/design/tolerances.md §5, step 6): the golden briefs with their scripts applied.
const tasks = new URL('../../../packages/agent/eval/tasks/', import.meta.url);
const json = <T>(f: string) => JSON.parse(readFileSync(new URL(f, tasks), 'utf8')) as T;
function brief(file: string): Kernel {
  const task = json<{ design?: string; script?: { type: string; name?: string; input?: Transaction }[][] }>(file);
  const k = new Kernel(task.design ? json<Design>(task.design) : undefined);
  for (const b of (task.script ?? []).flat()) if (b.type === 'tool_use' && b.name === 'design_edit') k.transact(b.input!);
  k.accept();
  return k;
}
const edit = (k: Kernel, ops: unknown[]) => expect(k.transact({ summary: 'edit', ops } as never).status).toBe('ok');
const tabOf = (k: Kernel) =>
  specTab(k.query({ op: 'get_spec' }) as SpecAnswer, k.query({ op: 'get_tolerances' }) as TolerancesAnswer, (k.query({ op: 'get_summary' }) as DesignSummary).components)!;
const how = (k: Kernel, text: string) => tabOf(k).rows.find((r) => r.text === text)!.how[0]!;
const grade = (t: string) => ['R1', 'R2'].map((ref) => ({ op: 'set_param', ref, params: { tolerance: t } }));

describe('inspector: Spec tab, a band verifier', () => {
  it('a violated rail: its band, the reference from U1\'s card and R1/R2 at 5 %, and the grade the message names', () => {
    const k = brief('buck-12v.json');
    edit(k, grade('5%'));
    const h = how(k, 'A 5 V rail');
    expect(h.result).toBe('fails');
    expect(h.band).toEqual([
      '+5V is 4.43–5.61 V worst case (RSS 4.64–5.33 V), nominal 4.98 V',
      "from reference 0.772–0.828 V from U1's card and R1/R2 at 5 % (stated)",
    ]);
    expect(h.why).toBe('wanted 4.75–5.25 V; with R1 and R2 at 0.5 % (set_param tolerance) it is 4.77–5.2 V');
  });

  it('a verified rail, and a resistor taken by its series named as such', () => {
    const k = brief('buck-12v.json');
    expect(how(k, 'A 5 V rail')).toMatchObject({ result: 'holds', why: 'inside 4.75–5.25 V' });
    expect(how(k, 'A 5 V rail').band![1]).toBe("from reference 0.772–0.828 V from U1's card and R1/R2 at 0.5 % (stated)");
    edit(k, [{ op: 'set_param', ref: 'R2', params: { tolerance: null } }]);
    expect(how(k, 'A 5 V rail').band![1]).toContain('R1 52.3 kΩ at 0.5 % (stated) and R2 10 kΩ at 5 % (no tolerance set: by its E series)');
  });

  it('an RSS basis puts the RSS band first and says it is the item\'s', () => {
    const k = brief('buck-12v.json');
    edit(k, [...grade('1%'), { op: 'specify', text: 'Rail by RSS', quote: 'by RSS', verify: [{ kind: 'measure', of: 'net.voltage', net: '+5V', min: 4.75, max: 5.25, basis: 'rss' }] }]);
    const r = tabOf(k).rows.find((x) => x.text === 'Rail by RSS')!;
    expect(r.how[0]!.text).toBe('Measure: voltage of +5V 4.75 to 5.25 V (RSS)');
    expect(r.how[0]!.band![0]).toMatch(/^\+5V is 4\.\d+–5\.\d+ V RSS \(worst case 4\.73–5\.25 V\), nominal 4\.98 V; the item is held to RSS, not the worst case$/);
  });

  it('an LED\'s current with its supply, Vf and resistor', () => {
    const k = new Kernel();
    edit(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '150', tolerance: '5%' } },
      { op: 'add_part', part: 'generic:LED', refdes: 'D1', params: { vf: '2V' } },
      { op: 'connect', pins: ['R1.1'], net: '+5V' },
      { op: 'connect', pins: ['R1.2', 'D1.A'], net: 'LED_A' },
      { op: 'connect', pins: ['D1.K'], net: 'GND' },
      { op: 'set_net', net: '+5V', voltage: 5 },
      { op: 'specify', text: 'Status LED at 15–25 mA', quote: 'the status LED at 15–25 mA', verify: [{ kind: 'measure', of: 'led.current', part: 'D1', min: 0.015, max: 0.025 }] },
    ]);
    const h = how(k, 'Status LED at 15–25 mA');
    expect(h.result).toBe('unknown');
    expect(h.band).toEqual([
      "D1's current is 17.8–22.5 mA worst case (RSS 18.3–21.7 mA), nominal 20 mA",
      "from supply 5 V (+5V has no regulator band: its declared 5 V taken as exact), D1's Vf 2 V at 10 % (no tolerance set: the default) and R1 150 Ω at 5 % (stated)",
    ]);
    expect(h.why).toMatch(/^inside 15–25 mA, but /);
  });

  it('two boards: the LED on the LED board, its supply from the main board, each part with its board', () => {
    const k = brief('two-board-stack.json');
    edit(k, [{ op: 'set_param', ref: 'D1', params: { vf: '2V', tolerance: '5%' } }, { op: 'specify', text: 'LED1 at 2–6 mA', quote: 'LED1 at 2–6 mA', verify: [{ kind: 'measure', of: 'led.current', part: 'D1', min: 0.002, max: 0.006 }] }]);
    const h = how(k, 'LED1 at 2–6 mA');
    expect(h.band![1]).toContain("supply 3.23–3.37 V (driven from U2.PB0, on U2's supply: +3V3's band from U1)");
    expect(h.band![2]).toBe('on the boards: D1 and R4 on LED board, U2 on Main');
  });
});
