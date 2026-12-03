import { describe, expect, it } from 'vitest';
import type { PartCard, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';

/** A cut-down card with the pins under test, named (and described) as the library names them. */
const card = (id: string, category: PartCard['category'], pins: [string, string, string?][]): PartCard => ({
  id,
  mpn: id.split(':')[1]!,
  description: id,
  category,
  refPrefix: category === 'connector' ? 'J' : 'U',
  pins: pins.map(([number, name, description]) => ({ number, name, type: category === 'connector' ? 'passive' : 'bidir', ...(description ? { description } : {}) })),
  params: {},
  provenance: { source: 'datasheet' },
});
// micro-B as in the STM32 golden: D- on 2, D+ on 3
const MICRO_B = card('project:USB_MICRO_B', 'connector', [['1', 'VBUS'], ['2', 'D-'], ['3', 'D+'], ['4', 'ID'], ['5', 'GND']]);
// STM32F103: the USB function is only in the pin's description
const STM32 = card('project:STM32F103C8T6', 'ic', [['1', 'VDD'], ['2', 'VSS'], ['32', 'PA11', 'USBDM (USB D-)'], ['33', 'PA12', 'USBDP (USB D+), 1.5k pull-up to 3.3 V for full speed']]);
const RP2040 = card('project:RP2040', 'ic', [['1', 'IOVDD'], ['2', 'GND'], ['46', 'USB_DM', 'USB D-, 27 ohm series resistor'], ['47', 'USB_DP', 'USB D+, 27 ohm series resistor']]);
// USB-C: two D+ and two D- pins, one pair per plug orientation
const USB_C = card('project:USB_C', 'connector', [['A4', 'VBUS'], ['A6', 'D+'], ['A7', 'D-'], ['B6', 'D+'], ['B7', 'D-'], ['A1', 'GND']]);
// a part with only D+ known (a display's decimal point, say): never evidence
const ONE = card('project:SEG7', 'ic', [['1', 'DP'], ['2', 'A']]);

function withCards(): Kernel {
  const k = new Kernel();
  const d = k.committedDesign();
  for (const c of [MICRO_B, STM32, RP2040, USB_C, ONE]) d.parts[c.id] = c;
  k.load(d);
  return k;
}
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return k;
};
const swaps = (k: Kernel) => k.state().diagnostics.filter((d) => d.code === 'SEM.USB_DP_DM' && !d.waivedBy);

/** STM32 + micro-B; `swap` puts J1's D+ on USB_DM and D- on USB_DP (the seeded fault). Net names stay. */
function stm32(swap: boolean, more: Transaction['ops'] = []): Kernel {
  return ok(withCards(), [
    ...more,
    { op: 'add_part', part: STM32.id, refdes: 'U1' },
    { op: 'add_part', part: MICRO_B.id, refdes: 'J1' },
    { op: 'connect', pins: ['U1.PA12', swap ? 'J1.2' : 'J1.3'], net: 'USB_DP' },
    { op: 'connect', pins: ['U1.PA11', swap ? 'J1.3' : 'J1.2'], net: 'USB_DM' },
  ]);
}

describe('USB D+/D- crossed between two parts (SEM.USB_DP_DM)', () => {
  it('STM32 and micro-B wired D+ to D+: nothing', () => {
    expect(swaps(stm32(false))).toEqual([]);
  });

  it('STM32 and micro-B with D+ and D- swapped at the connector: one warning naming both parts', () => {
    const [f, ...rest] = swaps(stm32(true));
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ severity: 'warning' });
    expect(f!.entities).toEqual(expect.arrayContaining(['J1.D+', 'J1.D-', 'U1.PA11', 'U1.PA12']));
    expect(f!.message).toMatch(/J1\.D\+ is on USB_DM with U1\.PA11/);
  });

  it('USB-C with both D+ pins and both D- pins tied, to an RP2040: nothing; swapped: a warning', () => {
    const k = ok(withCards(), [
      { op: 'add_part', part: RP2040.id, refdes: 'U1' },
      { op: 'add_part', part: USB_C.id, refdes: 'J1' },
      { op: 'connect', pins: ['U1.USB_DP', 'J1.A6', 'J1.B6'], net: 'USB_DP' },
      { op: 'connect', pins: ['U1.USB_DM', 'J1.A7', 'J1.B7'], net: 'USB_DM' },
    ]);
    expect(swaps(k)).toEqual([]);
    // one orientation crossed: B6/B7 swapped
    ok(k, [{ op: 'disconnect', pins: ['J1.B6', 'J1.B7'] }, { op: 'connect', pins: ['J1.B6'], net: 'USB_DM' }, { op: 'connect', pins: ['J1.B7'], net: 'USB_DP' }]);
    expect(swaps(k)).toHaveLength(1);
  });

  it('RP2040 through 27R series resistors: crossed behind the resistors fires, straight does not', () => {
    const build = (swap: boolean) =>
      ok(withCards(), [
        { op: 'add_part', part: RP2040.id, refdes: 'U1' },
        { op: 'add_part', part: MICRO_B.id, refdes: 'J1' },
        { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '27' } },
        { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '27' } },
        { op: 'connect', pins: ['U1.USB_DP', 'R1.1'], net: 'DP_MCU' },
        { op: 'connect', pins: ['U1.USB_DM', 'R2.1'], net: 'DM_MCU' },
        { op: 'connect', pins: ['R1.2', swap ? 'J1.2' : 'J1.3'], net: 'USB_DP' },
        { op: 'connect', pins: ['R2.2', swap ? 'J1.3' : 'J1.2'], net: 'USB_DM' },
      ]);
    expect(swaps(build(false))).toEqual([]);
    const [f, ...rest] = swaps(build(true));
    expect(rest).toEqual([]);
    expect(f!.message).toMatch(/through R1/);
  });

  it('a pull-up to a rail is not a path: 1.5k from D+ and from D- to the same net does not join them', () => {
    const k = stm32(false);
    ok(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1.5k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '1.5k' } },
      { op: 'connect', pins: ['R1.1'], net: 'USB_DP' },
      { op: 'connect', pins: ['R2.1'], net: 'USB_DM' },
      { op: 'connect', pins: ['R1.2', 'R2.2'], net: 'PULL' },
    ]);
    expect(swaps(k)).toEqual([]);
  });

  it('a part with only one of D+/D- known is no evidence', () => {
    const k = stm32(false, [{ op: 'add_part', part: ONE.id, refdes: 'U2' }, { op: 'connect', pins: ['U2.DP'], net: 'USB_DM' }]);
    expect(swaps(k)).toEqual([]);
  });

  it('two boards: the MCU on the main board, the socket on the USB board; the lines cross on a mated header and are followed', () => {
    const build = (swap: boolean) =>
      ok(withCards(), [
        { op: 'add_sheet', name: 'USB' },
        { op: 'add_part', part: STM32.id, refdes: 'U1' },
        { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J2' },
        { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J3', sheet: 'USB' },
        { op: 'add_part', part: MICRO_B.id, refdes: 'J1', sheet: 'USB' },
        { op: 'connect', pins: ['U1.PA12', 'J2.1', 'J3.1', swap ? 'J1.2' : 'J1.3'], net: 'USB_DP' },
        { op: 'connect', pins: ['U1.PA11', 'J2.2', 'J3.2', swap ? 'J1.3' : 'J1.2'], net: 'USB_DM' },
        { op: 'add_board', name: 'USB board', sheets: ['USB'] },
      ]);
    expect(swaps(build(false))).toEqual([]);
    expect(swaps(build(true))).toHaveLength(1);
  });
});
