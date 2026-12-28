/**
 * Datasheet scopes on the eval's two-board stack, picked and reviewed as the schematic ones are.
 * See docs/design/datasheet-reviewer.md §2 (A4b, A4c).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Kernel, boardOf, reviewScopes } from '@4k7/kernel';
import { gateCard, proposedConstraints, type Design, type EditOp } from '@4k7/schema';
import { solvedBase } from '../eval/faults.ts';
import { reviewScope, staleScopes } from '../src/review.ts';
import { ScriptedProvider, type ScriptStep } from '../src/providers/scripted.ts';
import type { Block, Provider } from '../src/types.ts';
import type { ToolExecutor } from '../src/tools.ts';
import { cardOf } from '../../kernel/src/doc.ts';
import { boardNameOf } from '../../kernel/src/boards.ts';

const MCU = 'microchip:ATTINY85-20SU';
const LDO = 'microchip:MCP1700T-3302E/TT';

/** The stack with datasheets on its two ICs' cards and a third IC (another ATtiny85) on the LED board. */
function stack(): Kernel {
  const d = solvedBase('two-board-stack.json').draftDesign();
  for (const id of [MCU, LDO]) d.parts[id] = { ...cardOf(d, id)!, datasheet: `https://example.com/${id}.pdf`, provenance: { source: 'datasheet', document: `sha256:${id.length}` } };
  const k = new Kernel(d);
  const r = k.transact({ summary: 'LED board IC', ops: [{ op: 'add_part', part: MCU, refdes: 'U3', sheet: 'LED', board: 'LED board' }, { op: 'connect', pins: ['U3.VCC'], net: '+3V3' }] as EditOp[] });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}
const ds = (d: Design) => reviewScopes(d).filter((s) => s.key.startsWith('datasheet:'));
const refdes = (d: Design, id: string) => d.components[id]!.refdes;
const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
const TASKS = { schematic: doc('review-schematic'), datasheet: doc('review-datasheet') };
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
/** read_datasheet answers a page as text; nothing else is called. */
const stub: ToolExecutor = async (name) => ({ content: name === 'read_datasheet' ? 'page 4: decouple VCC with 100 nF.' : `no ${name}`, isError: name !== 'read_datasheet', label: name, detail: '' });
function ok(k: Kernel, ops: EditOp[]): Kernel {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}

describe('datasheet scopes on two boards', () => {
  it('one per IC with a datasheet, on both boards of two-board-stack', () => {
    const d = stack().draftDesign();
    const scopes = ds(d);
    expect(scopes.map((s) => refdes(d, s.parts[0]!))).toEqual(['U1', 'U2', 'U3']);
    const boardOfIc = (ref: string) => boardNameOf(d, scopes.find((s) => refdes(d, s.parts[0]!) === ref)!.boards[0]!);
    expect([boardOfIc('U1'), boardOfIc('U2'), boardOfIc('U3')]).toEqual(['Main', 'Main', 'LED board']);
  });

  it('holds parts on the other board when the IC’s block spans the mate, and lists both boards', () => {
    const k = stack();
    const d0 = k.draftDesign();
    const others = Object.values(d0.components).map((c) => c.refdes).filter((r) => !['U2', 'J2', 'J3', 'R4', 'R5', 'D1', 'D2', 'SW1', 'R3', 'C3'].includes(r));
    const r = k.transact({ summary: 'blocks', ops: [{ op: 'describe', blocks: [{ title: 'Power', refs: others }, { title: 'MCU and LEDs', refs: ['U2', 'R3', 'C3', 'J2', 'J3', 'R4', 'R5', 'D1', 'D2', 'SW1'] }] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.accept();
    const d = k.draftDesign();
    const u2 = ds(d).find((s) => refdes(d, s.parts[0]!) === 'U2')!;
    expect(u2.parts.map((id) => refdes(d, id))).toEqual(expect.arrayContaining(['J2', 'J3', 'R4']));
    expect(u2.boards.map((b) => boardNameOf(d, b))).toEqual(['Main', 'LED board']);
  });

  it('staleScopes lists them while missing or stale, not once fresh; get_review_scopes marks them', () => {
    const k = stack();
    const d = k.draftDesign();
    const keys = ds(d).map((s) => s.key);
    expect(staleScopes(d).filter((key) => key.startsWith('datasheet:'))).toEqual(keys); // missing
    const listed = (k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; kind: string; part?: string; review: string; boards?: string[] }[] }).scopes;
    expect(listed.filter((s) => s.kind === 'datasheet').map((s) => [s.part, s.review, s.boards])).toEqual([
      ['U1', 'missing', ['Main']],
      ['U2', 'missing', ['Main']],
      ['U3', 'missing', ['LED board']],
    ]);
    const s0 = ds(d)[0]!;
    ok(k, [{ op: 'record_review', scope: s0.key, fingerprint: s0.fingerprint, findings: [] } as EditOp]);
    expect(staleScopes(k.draftDesign())).not.toContain(s0.key); // fresh
    const c = ds(k.draftDesign())[0]!.parts.find((id) => k.draftDesign().components[id]!.refdes.startsWith('C'))!;
    ok(k, [{ op: 'set_param', ref: refdes(k.draftDesign(), c), params: { capacitance: '2.2uF' } }]);
    expect(staleScopes(k.draftDesign())).toContain(s0.key); // stale
  });

  it('a scripted reviewer runs and records the datasheet scope of the IC on each board', async () => {
    const k = stack();
    for (const ref of ['U1', 'U3']) {
      const d = k.draftDesign();
      const scope = ds(d).find((s) => refdes(d, s.parts[0]!) === ref)!;
      let system = '';
      let prompt = '';
      const steps: ScriptStep[] = [
        ({ messages }) => ((prompt = (messages[0]!.content[0] as { text: string }).text), [use('read_datasheet', { part: ref, page: 4 })]),
        [use('report_finding', { severity: 'info', message: `Page 4 asks for a 100 nF decoupling capacitor at ${ref}'s VCC/VDD pin.`, entities: [ref], evidence: [{ kind: 'datasheet', part: ref, page: 4 }] })],
        [{ type: 'text', text: 'Done.' }],
      ];
      const s = new ScriptedProvider([{ name: 'r', match: /./, steps }]);
      const provider: Provider = { id: 's', label: 's', step: (r) => ((system = r.system), s.step(r)) };
      const op = await reviewScope(d, scope.key, { provider, exec: stub, task: TASKS });
      expect(system).toBe(TASKS.datasheet);
      expect(prompt).toContain(`Datasheet review of ${ref}`);
      expect(prompt).toContain(ref === 'U3' ? '(on LED board)' : '(on Main)');
      expect(op.findings).toEqual([expect.objectContaining({ code: 'REV.DATASHEET', entities: [ref] })]);
      ok(k, [op]);
      expect(k.committedDesign().reviews![scope.key]).toMatchObject({ kind: 'datasheet', scope: { part: scope.parts[0] } });
    }
    expect(k.diagnostics().filter((x) => x.code === 'REV.DATASHEET').map((x) => x.entities)).toEqual([['U1'], ['U3']]);
  });

  it('a proposal on each board: applied pending, accepted for the LED board only, the main board\'s stays proposed (A4d)', async () => {
    const k = stack();
    const near: Record<string, string> = { U2: 'C3', U3: 'J3' };
    for (const ref of ['U2', 'U3']) {
      const d = k.draftDesign();
      const scope = ds(d).find((s) => refdes(d, s.parts[0]!) === ref)!;
      const constraint = { kind: 'near', a: near[ref], b: ref, pin: 'VCC', max_mm: 3 };
      const steps: ScriptStep[] = [
        [use('read_datasheet', { part: ref, page: 4 })],
        [use('report_finding', { severity: 'warning', message: `Page 4 asks for ${near[ref]} close to ${ref}'s VCC pin; 3 mm.`, entities: [near[ref]!, `${ref}.VCC`], evidence: [{ kind: 'datasheet', part: ref, page: 4 }], constraint })],
        [{ type: 'text', text: 'Done.' }],
      ];
      const op = await reviewScope(d, scope.key, { provider: new ScriptedProvider([{ name: 'r', match: /./, steps }]), exec: stub, task: TASKS });
      expect(op.findings, ref).toHaveLength(1);
      ok(k, [op]);
    }
    const proposed = () => k.diagnostics().filter((x) => x.code === 'REV.DATASHEET').flatMap(proposedConstraints);
    const gate = () => gateCard({ ...k.state(), scorecard: k.scorecard() }, 'schematic').proposals ?? 0;
    expect(proposed().map((o) => `${o.a}-${o.b}`)).toEqual(['C3-U2', 'J3-U3']);
    expect(gate()).toBe(2);
    // the LED board's: the hint as it is, no board added, pending until accepted
    const hint = proposed().find((o) => o.b === 'U3')!;
    expect(hint).not.toHaveProperty('board');
    expect(k.transact({ summary: 'Add constraint', ops: [hint] }, 'user').status).toBe('ok');
    expect(k.state().proposal).toBeTruthy();
    expect(Object.values(k.committedDesign().ledger).filter((c) => c.kind === 'near')).toEqual([]);
    k.accept(undefined, 'user');
    const d = k.committedDesign();
    const ledger = Object.values(d.ledger).filter((c) => c.kind === 'near');
    expect(ledger.map((c) => [refdes(d, c.a!), refdes(d, c.b!), boardNameOf(d, boardOf(d, d.components[c.b!]!))])).toEqual([['J3', 'U3', 'LED board']]);
    expect(proposed().map((o) => `${o.a}-${o.b}`)).toEqual(['C3-U2']);
    expect(gate()).toBe(1);
  });
});
