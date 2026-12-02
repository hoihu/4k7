import { describe, expect, it } from 'vitest';
import { cleanFindings, faultTable, loadFaults, scoreFault } from '../eval/faults.ts';

describe('seeded faults (docs/design/seeded-faults.md)', () => {
  const faults = loadFaults();

  it('has five faults, one of them on the second board of a two-board design', () => {
    expect(faults.map((f) => f.id)).toEqual(['i2c-pullup-missing', 'cap-under-rated', 'regulator-input-over', 'boot-pin-loaded', 'mate-socket-reversed']);
    expect(faults.find((f) => f.id === 'mate-socket-reversed')!.base).toBe('two-board-stack.json');
  });

  for (const fault of faults) {
    it(`${fault.id}: ${fault.expect.result} by a check`, () => {
      const score = scoreFault(fault);
      expect(score.check).toBe(fault.expect.result);
      expect(score.reviewer).toBe('not run');
      if (fault.expect.result === 'missed') expect(fault.expect.why).toBeTruthy();
    });
  }

  it('lists the findings on the clean originals, and prints the table', () => {
    const clean = cleanFindings(faults);
    expect(clean.map((c) => c.base)).toEqual(['esp32c3-sensor.json', 'buck-12v.json', 'rp2040-qspi.json', 'two-board-stack.json']);
    // parts of these bases without a footprint, so in no BOM: reported, counted, not failed on
    expect(clean.flatMap((c) => c.codes)).toEqual(['XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM U3', 'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM Y1']);
    expect(faultTable(faults.map(scoreFault), clean)).toMatch(/found by a check: 4 of 5; by a reviewer: not run; missed: 1/);
  });
});
