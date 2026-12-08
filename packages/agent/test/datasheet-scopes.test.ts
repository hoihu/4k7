/**
 * Datasheet scopes on the eval's two-board stack, and what may review them: nothing yet (A4c).
 * See docs/design/datasheet-reviewer.md §2 (A4b).
 */
import { describe, expect, it } from 'vitest';
import { Kernel, reviewScopes } from '@4k7/kernel';
import type { Design, EditOp } from '@4k7/schema';
import { solvedBase } from '../eval/faults.ts';
import { reviewScope, staleScopes } from '../src/review.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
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

  it('staleScopes leaves them out; get_review_scopes lists them, marked; reviewScope refuses one', async () => {
    const k = stack();
    const d = k.draftDesign();
    expect(staleScopes(d).length).toBeGreaterThan(0);
    expect(staleScopes(d).filter((key) => key.startsWith('datasheet:'))).toEqual([]);
    const listed = (k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; kind: string; part?: string; review: string; boards?: string[] }[] }).scopes;
    expect(listed.filter((s) => s.kind === 'datasheet').map((s) => [s.part, s.review, s.boards])).toEqual([
      ['U1', 'missing', ['Main']],
      ['U2', 'missing', ['Main']],
      ['U3', 'missing', ['LED board']],
    ]);
    const key = ds(d)[0]!.key;
    await expect(reviewScope(d, key, { provider: new ScriptedProvider([]), exec: async () => ({ content: '', isError: false, label: '', detail: '' }), task: '' })).rejects.toThrow(/not built yet \(A4c\)/);
  });
});
