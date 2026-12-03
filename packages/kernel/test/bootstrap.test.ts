import { describe, expect, it } from 'vitest';
import type { PartCard, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/** A cut-down card: the supply, ground and the pins under test, named as the datasheet names them. */
const mcu = (id: string, mpn: string, pins: [string, PartCard['pins'][number]['type']][]): PartCard => ({
  id,
  mpn,
  description: `${mpn} MCU`,
  category: 'ic',
  refPrefix: 'U',
  pins: pins.map(([name, type], i) => ({ number: String(i + 1), name, type })),
  params: {},
  provenance: { source: 'datasheet' },
});
const RP2040 = mcu('project:RP2040', 'RP2040', [['IOVDD', 'pwr_in'], ['GND', 'pwr_in'], ['QSPI_SS', 'bidir']]);
const C3 = mcu('project:ESP32-C3-MINI-1', 'ESP32-C3-MINI-1-N4X', [['3V3', 'pwr_in'], ['GND', 'pwr_in'], ['IO8', 'bidir'], ['IO9', 'bidir']]);

function withCards(k = new Kernel()): Kernel {
  const d = k.committedDesign();
  d.parts[RP2040.id] = RP2040;
  d.parts[C3.id] = C3;
  k.load(d);
  return k;
}
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const straps = (k: Kernel) => k.state().diagnostics.filter((d) => d.code === 'SEM.BOOT_STRAP' && !d.waivedBy);
const R = (refdes: string, resistance: string, sheet?: string) => ({ op: 'add_part' as const, part: 'generic:R', refdes, params: { resistance }, ...(sheet ? { sheet } : {}) });

/** An RP2040 on +3V3 with the flash chip select pulled up by R1 10k. */
function rp2040(): Kernel {
  const k = withCards();
  ok(k, [
    { op: 'add_part', part: RP2040.id, refdes: 'U1' },
    R('R1', '10k'),
    { op: 'connect', pins: ['U1.IOVDD', 'R1.1'], net: '+3V3' },
    { op: 'set_net', net: '+3V3', external: true, voltage: 3.3 },
    { op: 'connect', pins: ['U1.GND'], net: 'GND' },
    { op: 'connect', pins: ['U1.QSPI_SS', 'R1.2'], net: 'QSPI_SS' },
  ]);
  return k;
}

/** An ESP32-C3 module on +3V3, IO9 with a pull-up R2 and a boot jumper J1 to GND, IO8 on R1 (its other end given). */
function esp32c3(io8To: string, k = withCards(), sheet?: string): Kernel {
  const on = sheet ? { sheet } : {};
  ok(k, [
    { op: 'add_part', part: C3.id, refdes: 'U9', ...on },
    R('R11', '10k', sheet),
    R('R12', '10k', sheet),
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J9', ...on },
    { op: 'connect', pins: ['U9.3V3', 'R12.1'], net: '+3V3' },
    { op: 'set_net', net: '+3V3', voltage: 3.3 },
    { op: 'connect', pins: ['U9.GND', 'J9.2'], net: 'GND' },
    { op: 'connect', pins: ['U9.IO9', 'R12.2', 'J9.1'], net: 'BOOT' },
    { op: 'connect', pins: ['R11.1'], net: io8To },
    { op: 'connect', pins: ['U9.IO8', 'R11.2'], net: 'IO8' },
  ]);
  return k;
}

describe('boot and strapping pins (SEM.BOOT_STRAP)', () => {
  it('RP2040: the 10k pull-up on QSPI_SS alone is fine', () => {
    expect(straps(rp2040())).toEqual([]);
  });

  it('RP2040: a 4.7k pull-down beside the pull-up holds QSPI_SS low (USB boot on every reset)', () => {
    const k = rp2040();
    ok(k, [R('R7', '4.7k'), { op: 'connect', pins: ['R7.1'], net: 'QSPI_SS' }, { op: 'connect', pins: ['R7.2'], net: 'GND' }]);
    const [f, ...rest] = straps(k);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ severity: 'warning', entities: ['U1.QSPI_SS', 'R7'] });
    expect(f!.message).toMatch(/1\.06 V of 3\.3 V/);
    // a weak pull-down the 10k pull-up still beats is no fault: 3.3 V × 100k / 110k = 3 V
    ok(k, [{ op: 'set_param', ref: 'R7', params: { resistance: '100k' } }]);
    expect(straps(k)).toEqual([]);
    // fitted no more, it pulls nothing
    ok(k, [{ op: 'set_param', ref: 'R7', params: { resistance: '4.7k' } }, { op: 'set_dnp', refs: ['R7'], dnp: true }]);
    expect(straps(k)).toEqual([]);
  });

  it('RP2040: a pull-down alone fires; QSPI_SS unconnected does not', () => {
    const k = rp2040();
    ok(k, [{ op: 'disconnect', pins: ['R1.1'] }, { op: 'connect', pins: ['R1.1'], net: 'GND' }]);
    expect(straps(k).map((x) => x.entities)).toEqual([['U1.QSPI_SS', 'R1']]);
    ok(k, [{ op: 'remove', ref: 'R1' }]);
    expect(straps(k)).toEqual([]);
  });

  it('ESP32-C3: IO8 pulled up and IO9 on a pull-up with a boot jumper to GND are fine', () => {
    expect(straps(esp32c3('+3V3'))).toEqual([]);
  });

  it('ESP32-C3: IO8 to GND through a resistor fires', () => {
    const f = straps(esp32c3('GND'));
    expect(f.map((x) => x.entities)).toEqual([['U9.IO8', 'R11']]);
    expect(f[0]!.message).toMatch(/download/);
  });

  it('ESP32-C3: IO9 pulled down fires (a boot button to GND does not)', () => {
    const k = esp32c3('+3V3');
    ok(k, [{ op: 'disconnect', pins: ['R12.1'] }, { op: 'connect', pins: ['R12.1'], net: 'GND' }]);
    expect(straps(k).map((x) => x.entities)).toEqual([['U9.IO9', 'R12']]);
  });

  it('STM32: BOOT0 on 10k to GND is fine; tied to +3V3 it fires', () => {
    const k = withCards();
    const d = k.committedDesign();
    d.parts['project:STM32F103C8T6'] = mcu('project:STM32F103C8T6', 'STM32F103C8T6', [['VDD', 'pwr_in'], ['VSS', 'pwr_in'], ['BOOT0', 'in']]);
    k.load(d);
    ok(k, [
      { op: 'add_part', part: 'project:STM32F103C8T6', refdes: 'U1' },
      R('R1', '10k'),
      { op: 'connect', pins: ['U1.VDD'], net: '+3V3' },
      { op: 'set_net', net: '+3V3', external: true, voltage: 3.3 },
      { op: 'connect', pins: ['U1.VSS', 'R1.2'], net: 'GND' },
      { op: 'connect', pins: ['U1.BOOT0', 'R1.1'], net: 'BOOT0' },
    ]);
    expect(straps(k)).toEqual([]);
    ok(k, [{ op: 'remove', ref: 'R1' }, { op: 'disconnect', pins: ['U1.BOOT0'] }, { op: 'connect', pins: ['U1.BOOT0'], net: '+3V3' }]);
    expect(straps(k).map((x) => [x.entities, x.message])).toEqual([[['U1.BOOT0'], expect.stringMatching(/held high \(on \+3V3\)/)]]);
  });

  it('works on the second board of a design of several boards', () => {
    const k = withCards(twoBoards());
    esp32c3('GND', k, 'LED');
    expect(straps(k).map((x) => x.entities)).toEqual([['U9.IO8', 'R11']]);
    ok(k, [{ op: 'disconnect', pins: ['R11.1'] }, { op: 'connect', pins: ['R11.1'], net: '+3V3' }]);
    expect(straps(k)).toEqual([]);
  });
});
