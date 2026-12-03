import { describe, expect, it } from 'vitest';
import { cleanFindings, faultTable, loadFaults, scoreFault } from '../eval/faults.ts';

describe('seeded faults (docs/design/seeded-faults.md)', () => {
  const faults = loadFaults();

  it('has twenty faults, six on a laid-out board, five on a two-board design', () => {
    expect(faults.map((f) => f.id)).toEqual([
      'i2c-pullup-missing', 'cap-under-rated', 'regulator-input-over', 'boot-pin-loaded', 'mate-socket-reversed',
      'decoupling-missing', 'regulator-outputs-shorted', 'shutdown-pin-floating', 'led-net-typo', 'usb-dp-dm-swapped',
      'track-too-narrow', 'plane-split-cuts-vin', 'track-too-close', 'via-in-pad', 'led-off-board',
      'ldo-too-hot', 'strap-io8-pulled-down', 'swd-header-rotated', 'reset-button-off-header', 'connector-at-edge',
    ]);
    for (const id of ['mate-socket-reversed', 'led-net-typo', 'via-in-pad', 'led-off-board', 'reset-button-off-header']) expect(faults.find((f) => f.id === id)!.base).toBe('two-board-stack.json');
    expect(faults.filter((f) => f.layout).map((f) => f.id)).toEqual(['track-too-narrow', 'plane-split-cuts-vin', 'track-too-close', 'via-in-pad', 'led-off-board', 'connector-at-edge']);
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
    expect(clean.map((c) => c.base)).toEqual(['esp32c3-sensor.json', 'buck-12v.json', 'rp2040-qspi.json', 'two-board-stack.json', 'rs485-isolated.json', 'hbridge-5a.json', 'stm32-usb-swd.json',
      'buck-12v.json laid out', 'two-board-stack.json laid out',
    ]);
    // parts of these bases without a footprint, so in no BOM and not on the board: reported, counted, not failed on
    expect(clean.flatMap((c) => c.codes)).toEqual([
      'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM U3', 'DRC.NO_FOOTPRINT U1', 'DRC.NO_FOOTPRINT U3', 'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM Y1', 'DRC.NO_FOOTPRINT U1', 'DRC.NO_FOOTPRINT Y1',
      'XCHK.NOT_IN_BOM U1', 'DRC.NO_FOOTPRINT U1', 'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM Y1', 'DRC.NO_FOOTPRINT U1', 'DRC.NO_FOOTPRINT Y1',
    ]);
    expect(faultTable(faults.map(scoreFault), clean)).toMatch(/found by a check: 19 of 20; by a reviewer: not run; missed: 1/);
  });
});
