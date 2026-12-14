import type { Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';

/**
 * 12 V → 3.3 V / 2 A buck with TPS54331. `withBootCap: false` reproduces the classic
 * mistake the semantic checks must catch.
 */
export function buckTransaction(opts: { withBootCap?: boolean } = {}): Transaction {
  const withBoot = opts.withBootCap ?? true;
  return {
    summary: '12V to 3.3V buck converter',
    ops: [
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
      { op: 'add_part', part: 'ti:TPS54331DR', refdes: 'U1' },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V', package: '1206' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C2', params: { capacitance: '47uF', voltage: '10V', package: '1210' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C3', params: { capacitance: '10nF', voltage: '16V' } },
      { op: 'add_part', part: 'generic:L', refdes: 'L1', params: { inductance: '10uH', current: '3.2A', package: 'IND-4x4' } },
      { op: 'add_part', part: 'generic:D', refdes: 'D1', params: { mpn: 'B340A', vr: '40V', current: '3A', package: 'SOD-123' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '31.6k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '10.2k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R3', params: { resistance: '8.2k' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C5', params: { capacitance: '6.8nF', voltage: '16V' } },
      { op: 'connect', pins: ['J1.1', 'U1.VIN', 'C1.1'], net: '+12V' },
      { op: 'connect', pins: ['J1.2', 'U1.GND', 'C1.2', 'C2.2', 'C3.2', 'D1.A', 'R2.2', 'C5.2'], net: 'GND' },
      { op: 'set_net', net: '+12V', external: true, voltage: 12 },
      { op: 'connect', pins: ['U1.PH', 'L1.1', 'D1.K'], net: 'SW' },
      { op: 'connect', pins: ['L1.2', 'C2.1', 'R1.1'], net: '+3V3' },
      { op: 'set_net', net: '+3V3', voltage: 3.3, max_current: 2 },
      { op: 'connect', pins: ['R1.2', 'R2.1', 'U1.VSNS'], net: 'FB' },
      { op: 'connect', pins: ['U1.SS', 'C3.1'], net: 'SS' },
      { op: 'connect', pins: ['U1.COMP', 'R3.1'], net: 'COMP' },
      { op: 'connect', pins: ['R3.2', 'C5.1'] },
      { op: 'no_connect', pins: ['U1.EN'] },
      ...(withBoot
        ? ([
            { op: 'add_part', part: 'generic:C', refdes: 'C4', params: { capacitance: '100nF', voltage: '25V', package: '0402' } },
            { op: 'connect', pins: ['U1.BOOT', 'C4.1'], net: 'BOOT' },
            { op: 'connect', pins: ['C4.2'], net: 'SW' },
          ] as Transaction['ops'])
        : []),
    ],
  };
}

/** A kernel holding the buck of `buckTransaction`, accepted unless `accept: false`. */
export function buck(opts: { accept?: boolean } = {}): Kernel {
  const k = new Kernel();
  const r = k.transact(buckTransaction());
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  if (opts.accept ?? true) k.accept();
  return k;
}

/**
 * The buck on the main board, an LED board joined by a 2-pin header pair: J2 on the main board
 * (its +3V3 and GND), J3 on the LED board feeding D2 through R4. See docs/design/multi-board.md.
 */
export function twoBoards(): Kernel {
  const k = buck({ accept: false });
  const ops: Transaction['ops'] = [
    { op: 'add_sheet', name: 'LED' },
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J2' },
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J3', sheet: 'LED' },
    { op: 'add_part', part: 'generic:R', refdes: 'R4', params: { resistance: '1k' }, sheet: 'LED' },
    { op: 'add_part', part: 'generic:LED', refdes: 'D2', sheet: 'LED' },
    { op: 'connect', pins: ['J2.1', 'J3.1', 'R4.1'], net: '+3V3' },
    { op: 'connect', pins: ['R4.2', 'D2.A'], net: 'LED_A' },
    { op: 'connect', pins: ['J2.2', 'J3.2', 'D2.K'], net: 'GND' },
    { op: 'add_board', name: 'LED board', sheets: ['LED'] },
  ];
  const r = k.transact({ summary: 'LED board', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}

function ok(k: Kernel, ...o: unknown[]) {
  const r = k.transact({ summary: 'fixture', ops: o as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
}

/**
 * The issue's spot: a 0603 capacitor C15 whose GND pad sits between two 0.127 mm tracks of other nets
 * 1.1 mm above and below its centre, in a full F.Cu GND pour at a 0.127 mm clearance, thermal reliefs
 * on (the default). `apart`: the tracks' distance from the pad's centre. Issues #495, #496.
 */
export function reliefBoard(apart = 1.1): Kernel {
  const k = new Kernel();
  ok(
    k,
    { op: 'add_part', part: 'generic:C', refdes: 'C15', params: { capacitance: '100nF', voltage: '16V', package: '0603' } },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1k', package: '0603' } },
    { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '1k', package: '0603' } },
    { op: 'connect', pins: ['C15.2', 'R1.2', 'R2.2'], net: 'GND' },
    { op: 'connect', pins: ['C15.1'], net: '+3V3' },
    { op: 'connect', pins: ['R1.1'], net: 'LED_RED' },
    { op: 'connect', pins: ['R2.1'], net: 'LED_GRN' },
    { op: 'set_board', width_mm: 30, height_mm: 20, clearance_mm: 0.127, track_mm: 0.127 },
    { op: 'place', ref: 'C15', x_mm: 15, y_mm: 10, rot: 0, lock: true },
    // (turned: pin 1 on the right, its track running on past C15 clear of R's GND pin)
    { op: 'place', ref: 'R1', x_mm: 10, y_mm: 10 - apart, rot: 180, lock: true },
    { op: 'place', ref: 'R2', x_mm: 10, y_mm: 10 + apart, rot: 180, lock: true },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
  );
  const pad = k.board().parts.find((p) => p.refdes === 'C15')!.pads.find((p) => p.number === '2')!;
  ok(
    k,
    { op: 'draw_track', net: 'LED_RED', from: 'R1.1', to: [pad.x + 3, pad.y - apart], width_mm: 0.127 },
    { op: 'draw_track', net: 'LED_GRN', from: 'R2.1', to: [pad.x + 3, pad.y + apart], width_mm: 0.127 },
    { op: 'set_plane', layer: 'F.Cu', net: 'GND' },
  );
  return k;
}
