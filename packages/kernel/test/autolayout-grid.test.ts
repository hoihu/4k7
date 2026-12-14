import { describe, expect, it } from 'vitest';
import type { PartCard, SheetView } from '@4k7/schema';
import { connectivity } from '../bench/schematic-eval.ts';
import { gridOff } from '../src/drawing.ts';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/**
 * The auto-layout puts every symbol so its pin ends land on the 100-mil grid, the way place_symbol
 * does, and the wires still end on the pins (hoihu/4k7#461 point 1). Symbols turned by 45° (a
 * bridge's diodes) are the exception. See docs/design/schematic-drawing.md §2a.
 */

/** The symbols of a sheet with a pin end off the grid, e.g. "U1 (OUT x 6980)". */
const offGrid = (s: SheetView) =>
  s.symbols.flatMap((sym) => {
    const off = sym.pins.filter((p) => gridOff(p.x) || gridOff(p.y)).map((p) => `${p.name} x ${p.x} y ${p.y}`);
    return off.length ? [`${sym.refdes} (${off.join(', ')})`] : [];
  });
const sheets = (k: Kernel) => k.state().view.sheets;
/** (the buck's switch node rises to its rail: that jog was there before) */
const SW_JOG = 'SCH.JOG L1 and U1 face each other on SW but are not in line: the wire jogs';
const schFindings = (k: Kernel) => k.state().diagnostics.filter((x) => x.code.startsWith('SCH.') && x.severity !== 'info').map((x) => `${x.code} ${x.message}`);

/** An IC with two pins, IN and OUT, between a connector and a load resistor. */
const twoPinIc: PartCard = {
  id: 'acme:FUSE_IC',
  mpn: 'acme:FUSE_IC',
  description: 'two-pin protection IC',
  category: 'ic',
  refPrefix: 'U',
  pins: [
    { number: '1', name: 'IN', type: 'pwr_in' },
    { number: '2', name: 'OUT', type: 'pwr_out' },
  ],
  params: {},
  provenance: { source: 'datasheet' },
};

function withTwoPinIc(): Kernel {
  const k = new Kernel();
  const d = k.committedDesign();
  d.parts[twoPinIc.id] = twoPinIc;
  k.load(d);
  const r = k.transact({
    summary: 'two-pin IC',
    ops: [
      { op: 'add_part', part: 'acme:FUSE_IC', refdes: 'U1' },
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '1u' } },
      { op: 'connect', pins: ['J1.1', 'U1.IN'], net: 'VIN' },
      { op: 'connect', pins: ['U1.OUT', 'R1.1', 'C1.1'], net: 'VPROT' },
      { op: 'connect', pins: ['J1.2', 'R1.2', 'C1.2'], net: 'GND' },
    ],
  } as never);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return k;
}

describe('the auto-layout puts pin ends on the 100-mil grid', () => {
  it('on the buck: every part, and the wires still end on their pins', () => {
    const k = buck();
    const [main] = sheets(k);
    expect(main!.symbols.length).toBe(12);
    expect(offGrid(main!)).toEqual([]); // (all 12 sat 80 or 30 mil off in x)
    expect(connectivity(k.committedDesign(), sheets(k))).toEqual({ unconnected: [], shorts: [] });
    expect(schFindings(k)).toEqual([SW_JOG]);
  });

  it('on an IC with two pins, its OUT too', () => {
    const k = withTwoPinIc();
    for (const s of sheets(k)) expect(offGrid(s)).toEqual([]);
    expect(connectivity(k.committedDesign(), sheets(k))).toEqual({ unconnected: [], shorts: [] });
  });

  it('on each sheet of a design of two boards, the LED board\'s too', () => {
    const k = twoBoards();
    expect(sheets(k).map((s) => s.name)).toEqual(['Main', 'LED']);
    for (const s of sheets(k)) expect(offGrid(s), s.name).toEqual([]);
    expect(connectivity(k.committedDesign(), sheets(k))).toEqual({ unconnected: [], shorts: [] });
    expect(schFindings(k)).toEqual([SW_JOG]);
  });

  it('on a sheet drawn in functional blocks', () => {
    const k = twoBoards();
    const r = k.transact({ summary: 'blocks', ops: [{ op: 'describe', blocks: [{ title: 'Buck converter', refs: ['U1', 'L1', 'D1', 'C2', 'C3', 'R1', 'R2'] }, { title: 'Input', refs: ['J1', 'C1'] }] }] } as never);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(sheets(k)[0]!.blocks?.length).toBeGreaterThan(0);
    for (const s of sheets(k)) expect(offGrid(s), s.name).toEqual([]);
    expect(connectivity(k.draftDesign(), sheets(k))).toEqual({ unconnected: [], shorts: [] });
  });

  it('and a sheet the agent takes over keeps them there', () => {
    const k = buck();
    const r = k.transact({ summary: 'arrange', ops: [{ op: 'place_symbol', ref: 'J1', page: 1, x: 1500, y: 3000 }] } as never);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(offGrid(sheets(k)[0]!)).toEqual([]);
  });
});
