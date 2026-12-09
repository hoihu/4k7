import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { boardNet, listParts, netSummary, padCount, pinLabel, pinNames, sheetOfNet, type BoardNetPart } from '../src/lib/boardNet.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

const pad = (number: string, netId?: string, also?: string[]) => ({ number, x: 0, y: 0, w: 1, h: 1, shape: 'rect', layers: ['F.Cu'], ...(netId ? { netId } : {}), ...(also ? { also } : {}) });

const board = {
  layers: ['F.Cu', 'In1.Cu', 'B.Cu'],
  netNames: { n1: '+3V3', n2: 'GND', n3: 'SCK' },
  parts: [
    { refdes: 'C10', value: '100nF', pads: [pad('1', 'n1'), pad('2', 'n2')] },
    { refdes: 'C2', value: '1µF', pads: [pad('1', 'n1'), pad('2', 'n2')] },
    { refdes: 'U1', value: 'STM32G0', pads: [pad('1', 'n1'), pad('5', 'n1'), pad('2', 'n2'), pad('3', 'n3'), pad('4')] },
    { refdes: 'J1', value: 'USB-C', pads: [pad('A1', 'n2', ['B12']), pad('A4', 'n1'), pad('S1', 'n2')] },
  ],
  tracks: [
    { netId: 'n1', layer: 'F.Cu', width: 0.3, pts: [0, 0, 3, 0, 3, 4] },
    { netId: 'n1', layer: 'B.Cu', width: 0.3, pts: [3, 4, 3, 6.5] },
    { netId: 'n3', layer: 'F.Cu', width: 0.2, pts: [0, 0, 1, 0] },
  ],
  vias: [{ netId: 'n1', x: 3, y: 4, drill: 0.3, pad: 0.6 }],
  planes: [{ netId: 'n2', layer: 'In1.Cu', auto: true }],
  ratsnest: [{ netId: 'n1', x1: 0, y1: 0, x2: 9, y2: 9 }],
  unrouted: [],
} as unknown as BoardView;

describe('boardNet', () => {
  const names = new Map([
    ['U1.1', 'VDD'],
    ['U1.5', 'VDDA'],
    ['U1.2', 'VSS'],
  ]);

  it('lists the parts a net joins, the parts with most pads first, with pin names where the symbol has them', () => {
    const n = boardNet(board, 'n1', names)!;
    expect(n.name).toBe('+3V3');
    expect(n.parts.map(pinLabel)).toEqual(['U1.VDD/VDDA', 'J1.A4', 'C2.1', 'C10.1']);
    expect(n.parts[0]).toMatchObject({ ref: 'U1', value: 'STM32G0', pads: 2 });
    expect(n.pads).toBe(5);
  });

  it('sums its copper and what is open', () => {
    const n = boardNet(board, 'n1', names)!;
    expect(n).toMatchObject({ trackMm: 9.5, layers: ['F.Cu', 'B.Cu'], vias: 1, open: 1, planes: [] });
    expect(netSummary(n)).toBe('5 pads on 4 parts · 9.5 mm of track on F.Cu, B.Cu · 1 via · 1 open');
  });

  it('names every pin of a pad that carries several, and the plane of a net', () => {
    const n = boardNet(board, 'n2', names)!;
    expect(n.parts.find((p) => p.ref === 'J1')).toMatchObject({ pins: ['A1', 'B12', 'S1'], pads: 2 });
    expect(n.planes).toEqual(['In1.Cu']);
    expect(netSummary(n)).toBe('5 pads on 4 parts · plane on In1.Cu');
  });

  it('counts the open connections of drawn copper from what is not drawn yet', () => {
    const drawn = { ...board, drawn: { tracks: [], vias: [] }, unrouted: [{ netId: 'n3', from: 'U1.3', to: 'J1.A5' }] } as unknown as BoardView;
    expect(boardNet(drawn, 'n3')!.open).toBe(1);
    expect(boardNet(drawn, 'n1')!.open).toBe(0);
  });

  it('is null for a net that is not on this board', () => {
    expect(boardNet(board, 'n_elsewhere')).toBeNull();
  });
});

describe('a net of many parts', () => {
  const part = (ref: string, category: BoardNetPart['category'], size = 2, pins = ['1']): BoardNetPart => ({ ref, value: '', pins, pads: pins.length, size, ...(category ? { category } : {}) });
  const caps = Array.from({ length: 22 }, (_, i) => part(`C${i + 1}`, 'capacitor'));
  const supply = [
    part('U1', 'ic', 48, ['VSS', 'VSSA', 'VREF-', 'EP', 'VSS2']),
    part('J1', 'connector', 16, ['A1', 'B12']),
    part('U2', 'ic', 8),
    part('Q1', 'transistor', 3),
    ...caps,
    part('J2', 'connector'),
    part('R1', 'resistor'),
    part('R2', 'resistor'),
    part('D1', 'diode'),
    part('D2', 'led'),
    part('Y1', 'crystal', 4),
    part('H1', undefined, 1),
  ];

  it('is listed whole while it fits', () => {
    expect(listParts(supply.slice(0, 8), 8)).toEqual({ shown: supply.slice(0, 8), rest: 0, kinds: '' });
  });

  it('lists the ICs, connectors and transistors of a supply and counts the rest by kind', () => {
    const l = listParts(supply, 8);
    // a two-pin connector is listed too: it is where the supply comes in
    expect(l.shown.map((p) => p.ref)).toEqual(['U1', 'J1', 'U2', 'Q1', 'J2']);
    expect(l.rest).toBe(28);
    expect(l.kinds).toBe('22 capacitors, 2 resistors, 1 crystal, …');
  });

  it('keeps to its rows on a net of many ICs, and lists the first parts of a net without one', () => {
    const bus = Array.from({ length: 12 }, (_, i) => part(`U${i + 1}`, 'ic', 8));
    expect(listParts(bus, 8)).toMatchObject({ rest: 5, kinds: '5 ICs' });
    expect(listParts(bus, 8).shown).toHaveLength(7);
    expect(listParts(caps, 8)).toMatchObject({ shown: caps.slice(0, 7), rest: 15, kinds: '15 capacitors' });
    expect(listParts(caps, Infinity).rest).toBe(0);
  });

  it('takes a part of no category by its pads', () => {
    const odd = [part('X1', undefined, 6), part('X2', 'other', 2), ...caps];
    expect(listParts(odd, 8)).toMatchObject({ shown: [odd[0]], rest: 23, kinds: '22 capacitors, 1 other' });
  });

  it('names three pins of a part and says how many pads the rest are', () => {
    expect(pinLabel(supply[0]!)).toBe('U1.VSS/VSSA/VREF-/…');
    expect(padCount(supply[0]!)).toBe(5);
    expect(pinLabel(supply[1]!)).toBe('J1.A1/B12');
    expect(padCount(supply[1]!)).toBe(0);
    // six pads all named GND: one name, the count beside it
    expect(padCount({ ...part('U3', 'ic', 20, ['GND']), pads: 6 })).toBe(6);
  });
});

describe('a selected net in the schematic', () => {
  const sheets = twoBoards().state().view.sheets;
  const netOf = (text: string) => sheets.flatMap((s) => s.labels).find((l) => l.text === text)!.netId;

  it('stays on the sheet shown when that draws the net, else goes to the first that does', () => {
    const led = sheets.findIndex((s) => s.name === 'LED');
    expect(led).toBeGreaterThan(0);
    // LED_A joins R4 and D2, both on the LED sheet
    const onLed = sheets[led]!;
    const ledA = [...onLed.wires, ...onLed.labels].map((x) => x.netId).find((id) => !sheets[0]!.wires.some((w) => w.netId === id) && !sheets[0]!.labels.some((l) => l.netId === id))!;
    expect(ledA).toBeTruthy();
    expect(sheetOfNet(sheets, ledA, 0)).toBe(led);
    expect(sheetOfNet(sheets, ledA, led)).toBe(led);
    // GND is on both sheets: the one shown stays
    const gnd = netOf('GND');
    expect(sheetOfNet(sheets, gnd, 0)).toBe(0);
    expect(sheetOfNet(sheets, gnd, led)).toBe(led);
    expect(sheetOfNet(sheets, 'n_gone', 0)).toBeNull();
  });

  it('gives the board the pin names of the symbols', () => {
    const names = pinNames(sheets);
    // the LED's pins are named A and K, a resistor's are its numbers (no entry)
    expect([...names.keys()].some((k) => k.startsWith('D2.'))).toBe(true);
    expect([...names.keys()].some((k) => k.startsWith('R4.'))).toBe(false);
  });
});
