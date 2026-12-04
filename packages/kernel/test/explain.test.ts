import { describe, expect, it } from 'vitest';
import type { ExplainAnswer, QueryError } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

// design_query explain { ref }: where a part comes from, from what the design records (docs/design/agent-workflows.md §6).

const explain = (k: Kernel, ref: string) => k.query({ op: 'explain', ref }) as ExplainAnswer;
const ok = (k: Kernel, summary: string, ops: unknown[], by: 'user' | 'agent' = 'agent') => {
  const r = k.transact({ summary, ops }, by);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
};

describe('explain a part', () => {
  it('names the changeset that added it, with its message', () => {
    const k = buck();
    const a = explain(k, 'U1');
    expect(a.ref).toBe('U1');
    expect(a.part).toBe('ti:TPS54331DR');
    expect(a.history).toEqual([expect.objectContaining({ entry: 1, change: 'added', summary: '12V to 3.3V buck converter', by: 'agent' })]);
    expect(a.history[0]!.time).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('lists the changeset that changed its value after the one that added it, then what is pending', () => {
    const k = buck();
    ok(k, 'Lower the feedback divider', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }], 'user');
    k.accept(undefined, 'user', 'Output to 3.4 V');
    ok(k, 'R1 back', [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' } }]);
    const h = explain(k, 'R1').history;
    expect(h.map((x) => [x.entry, x.change, x.summary])).toEqual([
      [1, 'added', '12V to 3.3V buck converter'],
      [2, 'changed', 'Output to 3.4 V'],
      [null, 'pending', 'R1 back'],
    ]);
    expect(h[1]!.by).toBe('user');
    expect(h[1]!.what).toEqual(['resistance 31.6k → 33k']);
    // a part the later changesets left alone keeps only the one that added it
    expect(explain(k, 'R2').history.map((x) => x.change)).toEqual(['added']);
  });

  it('names the spec items that name or count it, with their result', () => {
    const k = buck();
    ok(k, 'spec', [
      { op: 'specify', text: 'a buck regulator U1 makes 3.3 V', verify: [{ kind: 'part', category: 'ic', pins: ['VIN', 'PH'] }] },
      { op: 'specify', text: 'EN left open', verify: [{ kind: 'check', code: 'ERC.PIN_UNCONNECTED', entities: ['U1.EN'] }] },
      { op: 'specify', text: 'a USB-C input', verify: [{ kind: 'part', category: 'connector', pins: ['CC1', 'CC2'] }] },
    ], 'user');
    const s = explain(k, 'U1').spec;
    expect(s.map((x) => x.text)).toEqual(['a buck regulator U1 makes 3.3 V', 'EN left open']);
    expect(s[0]).toMatchObject({ status: 'verified', in_text: true, verifiers: [{ kind: 'part', result: 'holds' }] });
    expect(s[1]).toMatchObject({ in_text: false, verifiers: [{ kind: 'check', code: 'ERC.PIN_UNCONNECTED' }] });
    expect(explain(k, 'C1').spec).toEqual([]);
    expect(explain(k, 'C1').not_recorded).toContain('no spec item names or counts C1');
  });

  it('carries the ledger, waivers, block and card provenance it has', () => {
    const k = buck();
    ok(k, 'notes', [
      { op: 'constrain', kind: 'near', a: 'C1', b: 'U1', max_mm: 3, quote: 'keep the input cap close' },
      { op: 'describe', blocks: [{ title: '3.3 V buck', refs: ['J1', 'U1', 'C1', 'C2', 'C3', 'L1', 'D1', 'R1', 'R2', 'R3', 'C5', 'C4'] }] },
    ], 'user');
    const a = explain(k, 'C1');
    expect(a.ledger).toEqual([expect.objectContaining({ strength: expect.any(String), quote: 'keep the input cap close' })]);
    expect(a.block).toBe('3.3 V buck');
    expect(a.sheet).toBe('Main');
    expect(a.card?.provenance.source).toBeDefined();
  });

  it('says per kind what is not recorded, guessing nothing', () => {
    const k = new Kernel();
    ok(k, 'one part', [{ op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } }]);
    const a = explain(k, 'R1');
    expect(a.history).toEqual([{ entry: null, change: 'pending', summary: 'one part', by: null, time: null }]);
    expect(a.spec).toEqual([]);
    expect(a.ledger).toEqual([]);
    expect(a.waivers).toEqual([]);
    expect(a.block).toBeNull();
    expect(a).not.toHaveProperty('board');
    expect(a.not_recorded).toEqual([
      'no accepted changeset in this session\'s history added R1 (the history starts when the project is opened)',
      'no spec item names or counts R1 (the design has no spec)',
      'no ledger entry names R1',
      'no waiver names R1',
      'R1 is in no functional block (describe)',
    ]);
  });

  it('refuses an unknown ref with the nearest refs', () => {
    const a = buck().query({ op: 'explain', ref: 'U9' }) as QueryError;
    expect(a.code).toBe('REF_UNKNOWN');
    expect(a.error).toContain('U9');
    expect(a.candidates).toContain('U1');
  });

  it('names the board on a design of several boards', () => {
    const k = twoBoards();
    expect(explain(k, 'R4').board).toBe('LED board');
    expect(explain(k, 'R4').sheet).toBe('LED');
    expect(explain(k, 'U1').board).not.toBe('LED board');
    expect(explain(k, 'U1').board).toBeTruthy();
  });

  it('changes nothing: neither the design nor the history', () => {
    const k = buck();
    const before = [k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()];
    explain(k, 'U1');
    expect([k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()]).toEqual(before);
  });
});
