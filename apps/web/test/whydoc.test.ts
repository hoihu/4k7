import { describe, expect, it } from 'vitest';
import type { ExplainAnswer, ExplainNetAnswer } from '@4k7/schema';
import type { Kernel } from '@4k7/kernel';
import { whyNetSection, whySection } from '../src/lib/whydoc.ts';
import { buck, twoBoards } from '../../../packages/kernel/test/fixtures.ts';

// The Inspector's "Why" section for one part, from the kernel's explain answer (docs/design/agent-workflows.md §6).

const explain = (k: Kernel, ref: string) => k.query({ op: 'explain', ref }) as ExplainAnswer;
const explainNet = (k: Kernel, net: string) => k.query({ op: 'explain', net }) as ExplainNetAnswer;
const ok = (k: Kernel, summary: string, ops: unknown[], by: 'user' | 'agent' = 'agent') => {
  const r = k.transact({ summary, ops } as never, by);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
};

describe('whySection', () => {
  it('lists the changeset that added the part, then the one that changed its value, in order', () => {
    const k = buck();
    ok(k, 'Lower the feedback divider', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }], 'user');
    k.accept(undefined, 'user', 'Output to 3.4 V');
    const w = whySection(explain(k, 'R1'));
    expect(w.history.map((h) => [h.text, h.tag])).toEqual([
      ['#1 added · 12V to 3.3V buck converter', 'agent'],
      ['#2 changed · Output to 3.4 V', 'you'],
    ]);
    expect(w.history[1]!.what).toEqual(['resistance 31.6k → 33k']);
  });

  it('marks the pending change as pending', () => {
    const k = buck();
    ok(k, 'R1 to 33k', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    expect(whySection(explain(k, 'R1')).history.at(-1)).toMatchObject({ text: 'pending · R1 to 33k', tag: 'pending' });
  });

  it('shows the spec items that name it with their status', () => {
    const k = buck();
    ok(k, 'spec', [{ op: 'specify', text: 'a buck regulator U1 makes 3.3 V', verify: [{ kind: 'part', category: 'ic', pins: ['VIN', 'PH'] }] }], 'agent');
    const w = whySection(explain(k, 'U1'));
    expect(w.spec).toEqual([{ text: 'a buck regulator U1 makes 3.3 V', status: 'verified · assumed', bad: false }]);
  });

  it('shows the not-recorded lines as they are', () => {
    const k = buck();
    const a = explain(k, 'C1');
    expect(a.not_recorded.length).toBeGreaterThan(0);
    expect(whySection(a).notRecorded).toEqual(a.not_recorded);
    expect(whySection(a).notRecorded).toContain('no ledger entry names C1');
  });

  it('names the board of a part on the second board', () => {
    const w = whySection(explain(twoBoards(), 'R4'));
    expect(w.where).toContain('board LED board');
    expect(w.where).toContain('sheet LED');
  });

  it('leaves the board out on a design of one board', () => {
    expect(whySection(explain(buck(), 'R1')).where).not.toContain('board');
  });

  it('says "no part card" when the card is missing', () => {
    const a = { ...explain(buck(), 'R1'), card: null };
    expect(whySection(a).card).toEqual({ text: 'no part card' });
  });

  it('says where the card comes from', () => {
    const a = explain(buck(), 'U1');
    expect(whySection({ ...a, card: { provenance: { source: 'datasheet', document: 'tps54331.pdf', page: 3 }, datasheet: 'https://x/ds.pdf' } }).card).toEqual({
      text: 'part card from the datasheet tps54331.pdf, page 3',
      href: 'https://x/ds.pdf',
    });
    expect(whySection({ ...a, card: { provenance: { source: 'builtin' } } }).card).toEqual({ text: 'built-in part card' });
  });

  it('carries the ledger entries with their quote, the waivers and the block', () => {
    const k = buck();
    ok(k, 'notes', [
      { op: 'constrain', kind: 'near', a: 'C1', b: 'U1', max_mm: 3, quote: 'keep the input cap close' },
      { op: 'describe', blocks: [{ title: '3.3 V buck', refs: ['J1', 'U1', 'C1', 'C2', 'C3', 'L1', 'D1', 'R1', 'R2', 'R3', 'C5', 'C4'] }] },
    ], 'user');
    const w = whySection(explain(k, 'C1'));
    expect(w.ledger).toEqual([expect.objectContaining({ quote: 'keep the input cap close' })]);
    expect(w.where).toContain('block 3.3 V buck');
  });
});

describe('whyNetSection', () => {
  it('lists the changeset that created the net, then the one that set its voltage, in order', () => {
    const k = buck();
    ok(k, 'Output to 3.4 V', [{ op: 'set_net', net: '+3V3', voltage: 3.4 }], 'user');
    k.accept(undefined, 'user', 'Output to 3.4 V');
    ok(k, 'Rename', [{ op: 'set_net', net: '+3V3', rename: 'VOUT' }]);
    const w = whyNetSection(explainNet(k, 'VOUT'));
    expect(w.history.map((h) => [h.text, h.tag, h.what])).toEqual([
      ['#1 added · 12V to 3.3V buck converter', 'agent', []],
      ['#2 changed · Output to 3.4 V', 'you', ['voltage 3.3 → 3.4']],
      ['pending · Rename', 'pending', ['renamed +3V3 → VOUT']],
    ]);
  });

  it('shows each attribute with the changeset that last set it', () => {
    const k = buck();
    ok(k, 'Output to 3.4 V', [{ op: 'set_net', net: '+3V3', voltage: 3.4 }], 'user');
    k.accept(undefined, 'user', 'Output to 3.4 V');
    ok(k, 'More current', [{ op: 'set_net', net: '+3V3', max_current: 3 }]);
    expect(whyNetSection(explainNet(k, '+3V3')).attrs).toEqual([
      { text: 'voltage 3.4', set_by: 'set by #2' },
      { text: 'max_current 3', set_by: 'not accepted yet' },
    ]);
  });

  it('shows the spec items that name or measure it with their status', () => {
    const k = buck();
    ok(k, 'spec', [
      { op: 'specify', text: 'the rail holds 3.3 V', verify: [{ kind: 'measure', of: 'net.voltage', net: '+3V3', min: 3.2, max: 3.4 }] },
      { op: 'specify', text: '+3V3 carries 2 A' },
    ], 'user');
    expect(whyNetSection(explainNet(k, '+3V3')).spec).toEqual([
      { text: 'the rail holds 3.3 V', status: 'verified', bad: false },
      { text: '+3V3 carries 2 A', status: 'unverified', bad: false },
    ]);
  });

  it('shows the not-recorded lines as they are, and no card', () => {
    const a = explainNet(buck(), 'SW');
    expect(whyNetSection(a).notRecorded).toEqual(a.not_recorded);
    expect(whyNetSection(a).notRecorded).toContain('no ledger entry names SW');
    expect(whyNetSection(a).card).toBeNull();
    expect(whyNetSection(a).where).toBe('');
  });

  it('names both boards and the mate of a net that crosses to the second board', () => {
    const k = twoBoards();
    ok(k, 'join', [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }]);
    const a = explainNet(k, '+3V3');
    const w = whyNetSection(a);
    expect(w.where).toBe(`boards ${a.boards!.join(', ')}`);
    expect(a.boards).toHaveLength(2);
    expect(w.where).toContain('LED board');
    expect(w.mates).toEqual(['J2 ↔ J3 (cable): J2.1↔J3.1']);
    expect(w.notRecorded).not.toContain('no mate carries +3V3');
  });
});
