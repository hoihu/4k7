import { describe, expect, it } from 'vitest';
import type { ExplainAnswer, ExplainConstraintAnswer, ExplainNetAnswer, ExplainValueAnswer, QueryError } from '@4k7/schema';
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

// design_query explain { net }: where a net and its attributes come from.
const explainNet = (k: Kernel, net: string) => k.query({ op: 'explain', net }) as ExplainNetAnswer;

describe('explain a net', () => {
  it('names the changeset that created it, with its message', () => {
    const a = explainNet(buck(), '+3V3');
    expect(a.net).toBe('+3V3');
    expect(a.history).toEqual([expect.objectContaining({ entry: 1, change: 'added', summary: '12V to 3.3V buck converter', by: 'agent' })]);
    expect(a.attrs).toEqual([
      { attr: 'voltage', value: '3.3', set_by: 1 },
      { attr: 'max_current', value: '2', set_by: 1 },
    ]);
  });

  it('lists an attribute set later after the creation, with its current value and who set it', () => {
    const k = buck();
    ok(k, 'Output to 3.4 V', [{ op: 'set_net', net: '+3V3', voltage: 3.4 }], 'user');
    k.accept(undefined, 'user', 'Output to 3.4 V');
    ok(k, 'Rename', [{ op: 'set_net', net: '+3V3', rename: 'VOUT' }]);
    const a = explainNet(k, 'VOUT');
    expect(a.history.map((x) => [x.entry, x.change, x.summary, x.what])).toEqual([
      [1, 'added', '12V to 3.3V buck converter', undefined],
      [2, 'changed', 'Output to 3.4 V', ['voltage 3.3 → 3.4']],
      [null, 'pending', 'Rename', ['renamed +3V3 → VOUT']],
    ]);
    expect(a.history[1]!.by).toBe('user');
    expect(a.attrs).toEqual([
      { attr: 'voltage', value: '3.4', set_by: 2 },
      { attr: 'max_current', value: '2', set_by: 1 },
    ]);
  });

  it('names the spec items that name or verify it, with their result', () => {
    const k = buck();
    ok(k, 'spec', [
      { op: 'specify', text: 'the rail holds 3.3 V', verify: [{ kind: 'measure', of: 'net.voltage', net: '+3V3', min: 3.2, max: 3.4 }] },
      { op: 'specify', text: '+3V3 carries 2 A' },
      { op: 'specify', text: 'a 12 V input', verify: [{ kind: 'measure', of: 'net.voltage', net: '+12V', min: 11, max: 13 }] },
    ], 'user');
    const s = explainNet(k, '+3V3').spec;
    expect(s.map((x) => x.text)).toEqual(['the rail holds 3.3 V', '+3V3 carries 2 A']);
    expect(s[0]).toMatchObject({ status: 'verified', in_text: false, verifiers: [{ kind: 'measure', result: 'holds' }] });
    expect(s[1]).toMatchObject({ status: 'unverified', in_text: true, verifiers: [] });
    expect(explainNet(k, 'SW').not_recorded).toContain('no spec item names or verifies SW');
  });

  it('says per kind what is not recorded, guessing nothing', () => {
    const k = new Kernel();
    ok(k, 'one part', [{ op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } }, { op: 'connect', pins: ['R1.1'], net: 'A' }]);
    const a = explainNet(k, 'A');
    expect(a.history).toEqual([{ entry: null, change: 'pending', summary: 'one part', by: null, time: null }]);
    expect(a).toMatchObject({ attrs: [], spec: [], ledger: [], waivers: [], mates: [] });
    expect(a).not.toHaveProperty('boards');
    expect(a.not_recorded).toEqual([
      'no accepted changeset in this session\'s history created A (the history starts when the project is opened)',
      'no attribute is set on A (set_net)',
      'no spec item names or verifies A (the design has no spec)',
      'no ledger entry names A',
      'no waiver names A',
    ]);
  });

  it('refuses an unknown net with the nearest nets', () => {
    const a = buck().query({ op: 'explain', net: '+3V4' }) as QueryError;
    expect(a.code).toBe('NET_UNKNOWN');
    expect(a.error).toContain('+3V4');
    expect(a.candidates).toContain('+3V3');
  });

  it('refuses both a ref and a net, and neither', () => {
    for (const q of [{ op: 'explain', ref: 'U1', net: '+3V3' }, { op: 'explain' }]) {
      const a = buck().query(q) as QueryError;
      expect(a.code).toBe('INVALID_OP');
      expect(a.error).toContain('ref');
      expect(a.error).toContain('net');
    }
  });

  it('names the boards it is on and the mates that carry it', () => {
    const k = twoBoards();
    const a = explainNet(k, '+3V3');
    expect(a.boards).toHaveLength(2);
    expect(a.boards).toContain('LED board');
    expect(explainNet(k, 'LED_A').boards).toEqual(['LED board']);
    ok(k, 'join', [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }]);
    expect(explainNet(k, '+3V3').mates).toEqual([expect.objectContaining({ a: 'J2', b: 'J3', kind: 'cable', pins: ['J2.1↔J3.1'] })]);
  });

  it('changes nothing: neither the design nor the history', () => {
    const k = buck();
    const before = [k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()];
    explainNet(k, '+3V3');
    expect([k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()]).toEqual(before);
  });
});

// design_query explain { constraint }: where a ledger entry comes from and what it is about.
const explainK = (k: Kernel, constraint: string) => k.query({ op: 'explain', constraint }) as ExplainConstraintAnswer;
const ledgerId = (k: Kernel, text: string) => (k.query({ op: 'get_ledger' }) as { id: string; text: string }[]).find((x) => x.text.includes(text))!.id;

describe('explain a constraint', () => {
  it('names the changeset that added it, with its message and its source', () => {
    const k = buck();
    ok(k, 'Fix the input cap', [{ op: 'constrain', kind: 'param', a: 'C1', key: 'capacitance', value: '22u', strength: 'hard', quote: 'make C1 22 µF' }], 'user');
    k.accept(undefined, 'user', 'Input cap to 22 µF');
    const id = ledgerId(k, 'C1.capacitance');
    const a = explainK(k, id);
    expect(a).toMatchObject({ constraint: id, kind: 'param', text: 'C1.capacitance = 22u', strength: 'hard', domain: 'param', value: '22u', by: 'user', quote: 'make C1 22 µF' });
    expect(a.history).toEqual([expect.objectContaining({ entry: 2, change: 'added', summary: 'Input cap to 22 µF', by: 'user' })]);
    expect(a.parts).toEqual([{ ref: 'C1' }]);
  });

  it('shows the entry it replaced and the one that changed it, in order', () => {
    const k = buck();
    ok(k, 'Fix R1', [{ op: 'constrain', kind: 'param', a: 'R1', key: 'resistance', value: '31.6k' }]);
    k.accept(undefined, 'agent', 'Fix R1');
    ok(k, 'R1 to 33k', [{ op: 'constrain', kind: 'param', a: 'R1', key: 'resistance', value: '33k', quote: 'use 33k' }], 'user');
    k.accept(undefined, 'user', 'R1 to 33k');
    const old = (k.query({ op: 'get_ledger' }) as { id: string }[]).length; // one entry: the new one
    expect(old).toBe(1);
    const a = explainK(k, ledgerId(k, 'R1.resistance'));
    expect(a.history.map((x) => [x.entry, x.change, x.summary])).toEqual([
      [2, 'added', 'Fix R1'],
      [3, 'changed', 'R1 to 33k'],
    ]);
    expect(a.history[1]!.what?.[0]).toMatch(/^replaces k_\w+: R1\.resistance = 31\.6k → R1\.resistance = 33k$/);
  });

  it('names the parts it is on and the nets its words name', () => {
    const k = buck();
    ok(k, 'cap close', [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', max_mm: 3, quote: 'keep C1 close to U1 on +12V' }], 'user');
    const a = explainK(k, ledgerId(k, 'near('));
    expect(a.parts).toEqual([{ ref: 'C1' }, { ref: 'U1' }]);
    expect(a.nets).toEqual([{ name: '+12V' }]);
    expect(a.max_mm).toBe(3);
    // the net's own answer lists the same entry
    expect((k.query({ op: 'explain', net: '+12V' }) as ExplainNetAnswer).ledger.map((x) => x.id)).toEqual([a.constraint]);
  });

  it('lists the findings, waivers and spec items that name it', () => {
    const k = buck();
    ok(k, 'fix', [{ op: 'constrain', kind: 'param', a: 'R1', key: 'resistance', value: '47k' }], 'user');
    const id = ledgerId(k, 'R1.resistance');
    ok(k, 'spec and waiver', [
      { op: 'specify', text: `the ledger holds ${id}`, verify: [{ kind: 'check', code: 'LEDGER.PARAM', entities: [id] }] },
      { op: 'add_waiver', code: 'LEDGER.PARAM', entities: ['R1', id], reason: 'checking later' },
    ], 'user');
    const a = explainK(k, id);
    expect(a.findings).toEqual([expect.objectContaining({ code: 'LEDGER.PARAM', severity: 'warning', waived_by: a.waivers[0]!.id })]);
    expect(a.waivers).toEqual([expect.objectContaining({ code: 'LEDGER.PARAM', reason: 'checking later' })]);
    expect(a.spec).toEqual([expect.objectContaining({ in_text: true, verifiers: [expect.objectContaining({ kind: 'check', code: 'LEDGER.PARAM' })] })]);
  });

  it('says per kind what is not recorded, guessing nothing', () => {
    const k = new Kernel();
    ok(k, 'one part', [{ op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } }, { op: 'constrain', kind: 'layer', a: 'R1', value: 'bottom' }]);
    const a = explainK(k, ledgerId(k, 'layer('));
    expect(a.history).toEqual([{ entry: null, change: 'pending', summary: 'one part', by: null, time: null }]);
    expect(a).toMatchObject({ parts: [{ ref: 'R1' }], pins: [], nets: [], spec: [], waivers: [], findings: [] });
    expect(a).not.toHaveProperty('quote');
    expect(a.not_recorded).toEqual([
      `no accepted changeset in this session's history added ${a.constraint} (the history starts when the project is opened)`,
      `no quote: the words ${a.constraint} comes from are not recorded`,
      'no datasheet page or spec item is recorded as its source (a ledger entry records who set it and their words)',
      `no net is named by ${a.constraint}`,
      `no spec item names or verifies ${a.constraint} (the design has no spec)`,
      `no waiver names ${a.constraint}`,
      `no finding names ${a.constraint}`,
    ]);
  });

  it('refuses an unknown id with the nearest ids', () => {
    const k = buck();
    ok(k, 'fix', [{ op: 'constrain', kind: 'param', a: 'R1', key: 'resistance', value: '47k' }]);
    const id = ledgerId(k, 'R1.resistance');
    const a = k.query({ op: 'explain', constraint: 'k_999' }) as QueryError;
    expect(a.code).toBe('REF_UNKNOWN');
    expect(a.error).toContain('k_999');
    expect(a.candidates).toContain(id);
  });

  it('refuses a ref and a constraint together', () => {
    const a = buck().query({ op: 'explain', ref: 'U1', constraint: 'k_1' }) as QueryError;
    expect(a.code).toBe('INVALID_OP');
    expect(a.error).toContain('constraint');
  });

  it('names the board of each part and net on a design of several boards', () => {
    const k = twoBoards();
    ok(k, 'close', [{ op: 'constrain', kind: 'near', a: 'R4', b: 'J3', max_mm: 5, quote: 'R4 next to J3, LED_A short' }], 'user');
    const a = explainK(k, ledgerId(k, 'near('));
    expect(a.parts).toEqual([{ ref: 'R4', board: 'LED board' }, { ref: 'J3', board: 'LED board' }]);
    expect(a.nets).toEqual([{ name: 'LED_A', boards: ['LED board'] }]);
    ok(k, 'side', [{ op: 'constrain', kind: 'layer', a: 'U1', value: 'bottom' }]);
    const b = explainK(k, ledgerId(k, 'layer('));
    expect(b.parts).toHaveLength(1);
    expect(b.parts[0]!.board).toBeTruthy();
    expect(b.parts[0]!.board).not.toBe('LED board');
  });

  it('changes nothing: neither the design nor the history', () => {
    const k = buck();
    ok(k, 'fix', [{ op: 'constrain', kind: 'param', a: 'R1', key: 'resistance', value: '47k' }]);
    const id = ledgerId(k, 'R1.resistance');
    const before = [k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()];
    explainK(k, id);
    expect([k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()]).toEqual(before);
  });
});

// design_query explain { value }: where a part's values come from.
const explainV = (k: Kernel, ref: string) => k.query({ op: 'explain', value: ref }) as ExplainValueAnswer;

describe('explain a value', () => {
  it('names the changeset that set it with add_part', () => {
    const a = explainV(buck(), 'C1');
    expect(a.ref).toBe('C1');
    expect(a.value).toBe('10uF 25V');
    expect(a.params).toEqual([
      { param: 'capacitance', value: '10uF', set_by: 1 },
      { param: 'package', value: '1206', set_by: 1 },
      { param: 'voltage', value: '25V', set_by: 1 },
    ]);
    expect(a.history).toEqual([expect.objectContaining({ entry: 1, change: 'added', summary: '12V to 3.3V buck converter', what: ['capacitance 10uF', 'package 1206', 'voltage 25V'] })]);
  });

  it('shows a value changed later after the one it replaced, in order, and who set it now', () => {
    const k = buck();
    ok(k, 'Lower the feedback divider', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }], 'user');
    k.accept(undefined, 'user', 'Output to 3.4 V');
    ok(k, 'R1 placed', [{ op: 'constrain', kind: 'layer', a: 'R1', value: 'bottom' }]);
    k.accept();
    ok(k, 'R1 back', [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' } }]);
    const a = explainV(k, 'R1');
    // the layer changeset did not touch its value
    expect(a.history.map((x) => [x.entry, x.change, x.summary, x.what])).toEqual([
      [1, 'added', '12V to 3.3V buck converter', ['resistance 31.6k']],
      [2, 'changed', 'Output to 3.4 V', ['resistance 31.6k → 33k']],
      [null, 'pending', 'R1 back', ['resistance 33k → 31.6k']],
    ]);
    // the pending change sets nothing yet: the last accepted one is named
    expect(a.params).toEqual([{ param: 'resistance', value: '31.6k', set_by: 2 }]);
  });

  it('lists the ledger entries and spec items that name its value', () => {
    const k = buck();
    ok(k, 'fix', [
      { op: 'constrain', kind: 'param', a: 'R1', key: 'resistance', value: '31.6k', quote: 'keep 31.6k for 3.3 V' },
      { op: 'constrain', kind: 'near', a: 'R1', b: 'U1', max_mm: 5 },
      { op: 'specify', text: 'R1 with R2 sets 3.3 V', verify: [{ kind: 'measure', of: 'net.voltage', net: '+3V3', min: 3.2, max: 3.4 }] },
      { op: 'specify', text: 'a 3.3 V rail' },
    ], 'user');
    const a = explainV(k, 'R1');
    expect(a.ledger).toEqual([expect.objectContaining({ text: 'R1.resistance = 31.6k', quote: 'keep 31.6k for 3.3 V', by: 'user' })]);
    expect(a.spec.map((x) => x.text)).toEqual(['R1 with R2 sets 3.3 V']);
  });

  it('says per kind what is not recorded, the calculator included, guessing nothing', () => {
    const k = new Kernel();
    ok(k, 'one part', [{ op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } }]);
    const a = explainV(k, 'R1');
    expect(a.params).toEqual([{ param: 'resistance', value: '10k', set_by: null }]);
    expect(a).toMatchObject({ spec: [], ledger: [] });
    expect(a).not.toHaveProperty('board');
    expect(a.not_recorded).toEqual([
      "no accepted changeset in this session's history set R1's values (the history starts when the project is opened)",
      'no spec item names R1 (the design has no spec)',
      'no ledger entry fixes a value of R1 (constrain param)',
      "no calculator call is recorded behind R1's values (none was given with set_param or add_part calc)",
    ]);
    // a part that carries no value says so
    expect(explainV(buck(), 'U1').not_recorded).toContain('U1 carries no value of its own (set_param); its value is its part card\'s');
  });

  const divider = { fn: 'divider', args: { vout: 3.3, vref: 0.8 }, result: { r_top: '31.6k', r_bottom: '10k', vout_actual: 3.328 } };

  it('lists the calculator call that set_param recorded behind a value, as the op gave it', () => {
    const k = buck();
    ok(k, 'Divider from calc', [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' }, calc: divider }]);
    k.accept();
    const a = explainV(k, 'R1');
    expect(a.params).toEqual([{ param: 'resistance', value: '31.6k', set_by: 2, calc: { ...divider, matches: true } }]);
    expect(a.not_recorded.some((x) => x.includes('calculator'))).toBe(false);
  });

  it('records a calc given with add_part on the param it names; the others keep a per-param line', () => {
    const k = new Kernel();
    ok(k, 'LED', [{ op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '150', package: '0603' }, calc: { fn: 'led_resistor', args: { vsupply: 5, vf: 2, i: 0.02 }, result: { r: '150Ω', power: '60mW' }, param: 'resistance' } }]);
    const a = explainV(k, 'R1');
    expect(a.params).toEqual([
      { param: 'package', value: '0603', set_by: null },
      { param: 'resistance', value: '150', set_by: null, calc: { fn: 'led_resistor', args: { vsupply: 5, vf: 2, i: 0.02 }, result: { r: '150Ω', power: '60mW' }, matches: true } },
    ]);
    expect(a.not_recorded).toContain("no calculator call is recorded behind R1's package");
  });

  it('refuses a calc on a param the op does not set', () => {
    const r = buck().transact({ summary: 'x', ops: [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' }, calc: { ...divider, param: 'package' } }] }, 'agent');
    expect(r.status).toBe('rejected');
  });

  it('clears the calc when the value is set later without one', () => {
    const k = buck();
    ok(k, 'calc', [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' }, calc: divider }]);
    ok(k, 'by hand', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    const a = explainV(k, 'R1');
    expect(a.params[0]).not.toHaveProperty('calc');
    expect(a.not_recorded).toContain("no calculator call is recorded behind R1's values (none was given with set_param or add_part calc)");
  });

  it('flags a calc whose result is not the value set, and keeps it', () => {
    const k = buck();
    ok(k, 'rounded', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' }, calc: divider }]);
    expect(explainV(k, 'R1').params[0]).toMatchObject({ value: '33k', calc: { fn: 'divider', matches: false } });
  });

  it('keeps the calc through save and load; a design saved without one loads and explains as before', () => {
    const k = buck();
    const old = k.exportDesign();
    ok(k, 'calc', [{ op: 'set_param', ref: 'R1', params: { resistance: '31.6k' }, calc: divider }]);
    k.accept();
    const b = new Kernel(JSON.parse(k.exportDesign()));
    expect(explainV(b, 'R1').params[0]).toMatchObject({ calc: { ...divider, matches: true } });
    const c = new Kernel(JSON.parse(old));
    expect(explainV(c, 'R1').params[0]).not.toHaveProperty('calc');
    expect(explainV(c, 'R1').not_recorded).toContain("no calculator call is recorded behind R1's values (none was given with set_param or add_part calc)");
  });

  it('shows a calc on a part of the second board, with that board', () => {
    const k = twoBoards();
    const led = { fn: 'led_resistor', args: { vsupply: 3.3, vf: 2, i: 0.0013 }, result: { r: '1kΩ' } };
    ok(k, 'LED current', [{ op: 'set_param', ref: 'R4', params: { resistance: '1k' }, calc: led }]);
    expect(explainV(k, 'R4')).toMatchObject({ board: 'LED board', params: [{ param: 'resistance', value: '1k', calc: { ...led, matches: true } }] });
  });

  it('refuses an unknown ref with the nearest refs, and two subjects', () => {
    const a = buck().query({ op: 'explain', value: 'R9' }) as QueryError;
    expect(a.code).toBe('REF_UNKNOWN');
    expect(a.error).toContain('R9');
    expect(a.candidates).toContain('R1');
    const b = buck().query({ op: 'explain', ref: 'R1', value: 'R1' }) as QueryError;
    expect(b.code).toBe('INVALID_OP');
    expect(b.error).toContain('value');
  });

  it('names the board on a design of several boards', () => {
    const k = twoBoards();
    expect(explainV(k, 'R4')).toMatchObject({ ref: 'R4', board: 'LED board', params: [{ param: 'resistance', value: '1k' }] });
    expect(explainV(k, 'R1').board).not.toBe('LED board');
  });

  it('changes nothing: neither the design nor the history', () => {
    const k = buck();
    ok(k, 'R1', [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    const before = [k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()];
    explainV(k, 'R1');
    expect([k.exportDesign(), JSON.stringify(k.state().history), k.hasPending()]).toEqual(before);
  });
});
