/**
 * `near` with a pin of b and a datasheet page, and the board check DRC.NEAR.
 * See docs/design/datasheet-reviewer.md (A4a) and docs/design/layout.md.
 */
import { describe, expect, it } from 'vitest';
import type { BoardView, Diagnostic, ExplainConstraintAnswer, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { canonicalJson } from '../src/canonical.ts';
import { madeBy } from '../src/doc.ts';
import { describeConstraint } from '../src/netops.ts';
import { buck } from './fixtures.ts';

const run = (k: Kernel, ops: unknown[]) => k.transact({ summary: 'test', ops } as Transaction);
const ledger = (k: Kernel) => Object.values(k.draftDesign().ledger).filter((c) => c.kind === 'near');
const near = (b: BoardView): Diagnostic[] => b.diagnostics.filter((x) => x.code === 'DRC.NEAR');
const part = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!;

/** The buck on a 40 × 30 mm board, placed; C1 is the input cap on +12V with U1.VIN. */
function board() {
  const k = buck();
  expect(run(k, [{ op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'propose_placement' }]).status).toBe('ok');
  return k;
}

/** C1 moved to a spot far from U1 (the opposite corner of the board from U1). */
function farFromU1(k: Kernel) {
  const u = part(k.board(), 'U1');
  const r = run(k, [{ op: 'place', ref: 'C1', x_mm: u.x < 20 ? 36 : 4, y_mm: u.y < 15 ? 26 : 4 }]);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
}

describe('constrain near with a pin and a datasheet page', () => {
  it('stores the pin of b in key (its number) and shows it as b.<pin>', () => {
    const k = board();
    const r = run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 2 }]);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const [c] = ledger(k);
    const vin = k.draftDesign().parts['ti:TPS54331DR']?.pins.find((p) => p.name === 'VIN')?.number ?? '2';
    expect(c).toMatchObject({ kind: 'near', key: vin, maxMm: 2, source: { type: 'user' } });
    expect(r.results[0]!.effect).toBe('near(C1, U1.VIN, ≤2mm)');
  });

  it('refuses a pin that is not a pin of b, a pin a does not share a net with, and pin on another kind', () => {
    const k = board();
    const before = canonicalJson(k.draftDesign());
    expect(run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'NOPE' }]).rejection?.code).toBe('PIN_UNKNOWN');
    const off = run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'COMP' }]).rejection;
    expect(off?.code).toBe('CONSTRAINT_INVALID');
    expect(off?.message).toContain('C1 is not connected to U1.COMP');
    const other = run(k, [{ op: 'constrain', kind: 'left_of', a: 'C1', b: 'U1', pin: 'VIN' }]).rejection;
    expect(other?.code).toBe('CONSTRAINT_INVALID');
    expect(other?.message).toContain('pin applies to near only');
    expect(canonicalJson(k.draftDesign())).toBe(before);
  });

  it('records a datasheet page as the agent\'s source, and get_ledger and explain show it', () => {
    const k = board();
    const r = run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', from: { part: 'U1', page: 31 }, quote: 'Place the input capacitor as close as possible to VIN.' }]);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const [c] = ledger(k);
    expect(c!.source).toEqual({ type: 'agent', quote: 'Place the input capacitor as close as possible to VIN.', datasheet: { card: 'ti:TPS54331DR', page: 31 } });
    expect(madeBy(c!)).toBe('agent');
    const mpn = k.draftDesign().parts['ti:TPS54331DR']?.mpn ?? 'ti:TPS54331DR';
    const text = `near(C1, U1.VIN, ≤3mm) (${mpn} datasheet p. 31)`;
    expect(describeConstraint(k.draftDesign(), c!)).toBe(text);
    expect(k.query({ op: 'get_ledger' })).toContainEqual(expect.objectContaining({ id: c!.id, text }));
    const e = k.query({ op: 'explain', constraint: c!.id }) as ExplainConstraintAnswer;
    expect(e).toMatchObject({ by: 'agent', datasheet: `${mpn} datasheet p. 31`, pins: ['U1.VIN'] });
    expect(e.not_recorded.join(' ')).not.toContain('no datasheet page');
    // without from it stays the user's
    run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1' }]);
    expect(ledger(k)[0]!.source).toEqual({ type: 'user' });
  });
});

describe('DRC.NEAR', () => {
  it('no finding while the parts are within the limit, pin or no pin', () => {
    const k = board();
    const b = k.board();
    const c1 = part(b, 'C1');
    const u1 = part(b, 'U1');
    const centres = Math.hypot(c1.x - u1.x, c1.y - u1.y);
    run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', max_mm: Math.ceil(centres) + 1 }]);
    expect(near(k.board())).toEqual([]);
    run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: Math.ceil(centres) + 1 }]);
    expect(near(k.board())).toEqual([]);
  });

  it('with a pin: pad edge to pad edge, a warning when soft, with the limit and the datasheet page', () => {
    const k = board();
    farFromU1(k);
    run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', from: { part: 'U1', page: 31 } }]);
    const id = ledger(k)[0]!.id;
    const [f, ...rest] = near(k.board());
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ severity: 'warning', entities: ['C1', 'U1.VIN', id] });
    expect(f!.board).toBeUndefined(); // one board
    expect(f!.message).toMatch(/C1's pad \d+ \(\+12V\) is [\d.]+ mm from U1\.VIN's pad, edge to edge, more than the 3 mm/);
    expect(f!.message).toContain('datasheet p. 31');
    // the gap is the copper's, less than the centres'
    const gap = Number(/is ([\d.]+) mm/.exec(f!.message)![1]);
    const b = k.board();
    expect(gap).toBeLessThan(Math.hypot(part(b, 'C1').x - part(b, 'U1').x, part(b, 'C1').y - part(b, 'U1').y));
    expect(gap).toBeGreaterThan(3);
  });

  it('without a pin: centre to centre, an error when hard, no page without a source', () => {
    const k = board();
    farFromU1(k);
    run(k, [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', max_mm: 4, strength: 'hard' }]);
    const [f] = near(k.board());
    expect(f).toMatchObject({ severity: 'error', entities: ['C1', 'U1', ledger(k)[0]!.id] });
    const b = k.board();
    const centres = Math.hypot(part(b, 'C1').x - part(b, 'U1').x, part(b, 'C1').y - part(b, 'U1').y);
    expect(f!.message).toContain(`C1 is ${Math.round(centres * 100) / 100} mm from U1, centre to centre, more than the 4 mm`);
    expect(f!.message).not.toContain('datasheet');
  });

  it('the placer pulls a\'s pad on the pin\'s net to the pin\'s pad, not the centres; what it cannot reach, DRC.NEAR reports', () => {
    // J1 near U1.VIN, 1 mm: pulling the centres, J1's +12V pad ended 3.3 mm from VIN; pulling the pad, about 1.5 mm
    const k = buck();
    run(k, [{ op: 'set_board', width_mm: 40, height_mm: 30 }]);
    expect(run(k, [{ op: 'constrain', kind: 'near', a: 'J1', b: 'U1', pin: 'VIN', max_mm: 1 }, { op: 'propose_placement' }]).status).toBe('ok');
    const gap = near(k.board()).map((f) => Number(/is ([\d.]+) mm/.exec(f.message)![1]))[0] ?? 0;
    expect(gap).toBeLessThan(2);
  });

  it('a near written before pins existed (no key, user source) is checked centre to centre', () => {
    const k = board();
    farFromU1(k);
    // as a stored design has it: a near with no pin
    const d = k.draftDesign();
    d.ledger.k_old = { id: 'k_old', kind: 'near', a: d.components[Object.keys(d.components).find((id) => d.components[id]!.refdes === 'C1')!]!.id, b: Object.keys(d.components).find((id) => d.components[id]!.refdes === 'U1')!, maxMm: 3, domain: 'placement', strength: 'soft', source: { type: 'user' } };
    const k2 = new Kernel();
    k2.load(d);
    expect(near(k2.board()).map((x) => x.entities)).toEqual([['C1', 'U1', 'k_old']]);
  });
});
