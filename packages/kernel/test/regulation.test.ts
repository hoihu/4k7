import { describe, expect, it } from 'vitest';
import { getBuiltinPart, withGivenPinText } from '@4k7/parts';
import { agentTools, type Design } from '@4k7/schema';
import { Kernel, boardOf } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** P1 step 2: tolerances on C, L and LED by category, and a regulator pin's band (docs/design/tolerances.md). */

const edit = (k: Kernel, ops: unknown[]) => k.transact({ summary: 'edit', ops } as never);

describe('tolerance on capacitors, inductors and LEDs', () => {
  it('is taken by set_param on a design saved before it existed, which loads unchanged', () => {
    const saved = JSON.parse(JSON.stringify(buck().committedDesign())) as Design;
    expect(saved.parts['generic:C']!.params.tolerance).toBeUndefined();
    const k = new Kernel();
    k.load(saved);
    expect(k.committedDesign()).toEqual(saved);
    const r = edit(k, [
      { op: 'set_param', ref: 'C2', params: { tolerance: '10%' } },
      { op: 'set_param', ref: 'L1', params: { tolerance: '20%' } },
    ]);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const d = k.draftDesign();
    expect(Object.values(d.components).find((c) => c.refdes === 'C2')!.params.tolerance).toBe('10%');
    expect(Object.values(d.components).find((c) => c.refdes === 'L1')!.params.tolerance).toBe('20%');
  });

  it('is an LED\'s spread of Vf, and still refused on a part with no such param', () => {
    const k = twoBoards();
    expect(edit(k, [{ op: 'set_param', ref: 'D2', params: { tolerance: '10%' } }]).status).toBe('ok');
    const r = edit(k, [{ op: 'set_param', ref: 'U1', params: { tolerance: '1%' } }]);
    expect(r.rejection?.code).toBe('PARAM_UNKNOWN');
  });
});

describe('set_regulation', () => {
  /** The two-board stack with a second TPS54331 on the LED board. */
  function stacked() {
    const k = twoBoards();
    expect(edit(k, [{ op: 'add_part', part: 'ti:TPS54331DR', refdes: 'U9', sheet: 'LED' }]).status).toBe('ok');
    k.accept();
    const d = k.committedDesign();
    const comp = (ref: string) => Object.values(d.components).find((c) => c.refdes === ref)!;
    expect(boardOf(d, comp('U1'))).not.toBe(boardOf(d, comp('U9')));
    return k;
  }
  const vsns = (k: Kernel) => k.draftDesign().parts['ti:TPS54331DR']!.pins.find((p) => p.name === 'VSNS')!.regulates;

  it('the built-in regulators carry their datasheet bands', () => {
    expect(getBuiltinPart('ti:TPS54331DR')!.pins.find((p) => p.name === 'VSNS')!.regulates).toEqual({ v: 0.8, min: 0.772, max: 0.828, page: 5 });
    expect(getBuiltinPart('ams:AMS1117-3.3')!.pins.find((p) => p.name === 'VOUT')!.regulates).toMatchObject({ v: 3.3, min: 3.251, max: 3.349 });
    expect(getBuiltinPart('microchip:MCP1700T-3302E/TT')!.pins.find((p) => p.name === 'VOUT')!.regulates).toMatchObject({ v: 3.3, min: 3.234, max: 3.366 });
  });

  it('sets a pin\'s band for the part on both boards, by name or number, and undoes cleanly', () => {
    const k = stacked();
    const before = vsns(k);
    const r = edit(k, [{ op: 'set_regulation', ref: 'U9', pin: 'VSNS', v: 0.8, min: 0.788, max: 0.812, page: 5 }]);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(r.results[0]!.effect).toContain('U1, U9');
    expect(r.results[0]!.effect).toContain('0.788–0.812 V');
    expect(vsns(k)).toEqual({ v: 0.8, min: 0.788, max: 0.812, page: 5 });
    k.accept();
    // one card for U1 (main board) and U9 (LED board)
    expect(k.committedDesign().parts['ti:TPS54331DR']!.pins.find((p) => p.number === '5')!.regulates).toMatchObject({ min: 0.788 });
    expect(edit(k, [{ op: 'set_regulation', ref: 'U1', pin: '5', v: 0.8 }]).status).toBe('ok');
    k.accept();
    expect(vsns(k)).toEqual({ v: 0.8 });
    k.undo();
    expect(vsns(k)).toEqual({ v: 0.8, min: 0.788, max: 0.812, page: 5 });
    k.undo();
    expect(vsns(k)).toEqual(before);
  });

  it('refuses an unknown pin, min above max, a typical value outside them, and a generic part', () => {
    const k = stacked();
    const unknown = edit(k, [{ op: 'set_regulation', ref: 'U1', pin: 'FB', v: 0.8 }]);
    expect(unknown.rejection?.code).toBe('PIN_UNKNOWN');
    expect(unknown.rejection?.message).toBe('U1 (ti:TPS54331DR) has no pin "FB".');
    expect(unknown.rejection?.candidates).toContain('5 VSNS');
    const flipped = edit(k, [{ op: 'set_regulation', ref: 'U1', pin: 'VSNS', v: 0.8, min: 0.828, max: 0.772 }]);
    expect(flipped.rejection?.code).toBe('PARAM_INVALID');
    expect(flipped.rejection?.message).toContain('min 0.828 V is above max 0.772 V');
    expect(edit(k, [{ op: 'set_regulation', ref: 'U1', pin: 'VSNS', v: 0.9, min: 0.772, max: 0.828 }]).rejection?.message).toContain('outside its own min/max');
    expect(edit(k, [{ op: 'set_regulation', ref: 'R1', pin: '1', v: 1 }]).rejection?.message).toContain('generic part');
    expect(vsns(k)).toEqual(getBuiltinPart('ti:TPS54331DR')!.pins.find((p) => p.name === 'VSNS')!.regulates);
  });

  it('goes back to the library part with the design\'s copy', () => {
    const lib = getBuiltinPart('microchip:MCP1700T-3302E/TT')!;
    const own = structuredClone(lib);
    own.pins[1]!.regulates = { v: 3.3, min: 3.201, max: 3.399 };
    expect(withGivenPinText(lib, own).pins[1]!.regulates).toEqual({ v: 3.3, min: 3.201, max: 3.399 });
    expect(withGivenPinText(lib, structuredClone(lib))).toBe(lib);
  });

  it('the agent is offered it with the design tools', () => {
    const tool = agentTools('chat').find((t) => t.name === 'design_edit')!;
    expect(JSON.stringify(tool.input_schema)).toContain('set_regulation');
  });
});
