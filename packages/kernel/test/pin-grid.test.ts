import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/**
 * place_symbol puts a symbol so its pin ends land on the 100-mil grid: the result is snapped, not
 * the move, so a part off the grid (drawn by an older version) comes onto it (hoihu/4k7#459, #461).
 * See docs/design/schematic-drawing.md §2a.
 */

const GRID = 100;
const onGrid = (v: number) => ((v % GRID) + GRID) % GRID === 0;

/** C1 and R1 side by side on A3 (the auto-layout put them 30 mil off the grid in y before #461). */
function capAndResistor(): Kernel {
  const k = new Kernel();
  const r = k.transact({
    summary: 'cap and resistor',
    ops: [
      { op: 'set_paper', size: 'A3' },
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '100n' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1k' } },
      { op: 'connect', pins: ['C1.1', 'R1.1'], net: 'A' },
      { op: 'connect', pins: ['C1.2', 'R1.2'], net: 'GND' },
    ],
  } as never);
  expect(r.status).toBe('ok');
  return k;
}

const symbolIn = (k: Kernel, ref: string, sheet = 0) => k.state().view.sheets[sheet]!.symbols.find((s) => s.refdes === ref)!;
const pinEnds = (k: Kernel, ref: string, sheet = 0) => symbolIn(k, ref, sheet).pins.map((p) => ({ x: p.x, y: p.y }));
const allOnGrid = (k: Kernel, ref: string, sheet = 0) => pinEnds(k, ref, sheet).every((p) => onGrid(p.x) && onGrid(p.y));
const place = (k: Kernel, ref: string, x: number, y: number, extra: object = {}) => {
  const r = k.transact({ summary: `place ${ref}`, ops: [{ op: 'place_symbol', ref, page: 1, x, y, ...extra }] } as never);
  expect(r.status).toBe('ok');
};

describe('place_symbol puts pin ends on the grid', () => {
  it('an upright capacitor lands with its pins on the grid, at y 8300 and 8340', () => {
    const k = capAndResistor();
    expect(allOnGrid(k, 'C1')).toBe(true); // the layout puts it on the grid too (autolayout-grid.test.ts)
    place(k, 'C1', 3000, 8300);
    expect(pinEnds(k, 'C1')).toEqual([{ x: 3000, y: 8100 }, { x: 3000, y: 8500 }]);
    place(k, 'C1', 3000, 8340);
    expect(allOnGrid(k, 'C1')).toBe(true);
    expect(pinEnds(k, 'C1').map((p) => p.y)).toEqual([8100, 8500]);
    // later moves keep it on the grid (#461: the offset no longer travels with it)
    place(k, 'C1', 3000, 6260);
    expect(pinEnds(k, 'C1').map((p) => p.y)).toEqual([6100, 6500]);
  });

  it('a lying capacitor lands with its pins on the grid', () => {
    const k = buck({ accept: true });
    expect(allOnGrid(k, 'C1')).toBe(true); // (the layout put it at x …30 before #461)
    place(k, 'C1', 2030, 6000, { orient: 'lying' });
    expect(allOnGrid(k, 'C1')).toBe(true);
    expect(pinEnds(k, 'C1').every((p) => p.y === 6000)).toBe(true);
  });

  it('a resistor placed at y 8300 stays at 8300, and put there again does not move', () => {
    const k = capAndResistor();
    place(k, 'R1', 5000, 8300);
    const r = symbolIn(k, 'R1').bbox;
    expect(r.y + r.h / 2).toBe(8300);
    expect(pinEnds(k, 'R1')).toEqual([{ x: 5000, y: 8100 }, { x: 5000, y: 8500 }]);
    place(k, 'R1', 5000, 8300);
    expect(pinEnds(k, 'R1')).toEqual([{ x: 5000, y: 8100 }, { x: 5000, y: 8500 }]);
  });

  it('holds on the second board of a two-board design', () => {
    const k = twoBoards();
    const led = k.state().view.sheets.findIndex((s) => s.name === 'LED');
    expect(allOnGrid(k, 'R4', led)).toBe(true); // (the layout put it at x 6085 before #461)
    const r = k.transact({ summary: 'cap on LED board', ops: [
      { op: 'add_part', part: 'generic:C', refdes: 'C9', params: { capacitance: '1u' }, sheet: 'LED' },
      { op: 'connect', pins: ['C9.1', 'J3.1'], net: '+3V3' },
      { op: 'connect', pins: ['C9.2', 'J3.2'], net: 'GND' },
      { op: 'place_symbol', ref: 'C9', page: 2, x: 4030, y: 5340 },
      { op: 'place_symbol', ref: 'R4', page: 2, x: 6060, y: 4500 },
    ] } as never);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(allOnGrid(k, 'C9', led)).toBe(true);
    expect(allOnGrid(k, 'R4', led)).toBe(true);
  });
});

/**
 * The stored drawing of k edited the way an older version left it: ref's symbol moved by dx, dy
 * (the layout puts parts on the grid since #461, so an off-grid part comes from an older drawing,
 * or from a turn or flip in place).
 */
function storedOffGrid(k: Kernel, ref: string, dx: number, dy: number) {
  const d = k.draftDesign();
  const comp = Object.values(d.components).find((c) => c.refdes === ref)!;
  const sym = Object.values(d.drawing!).flatMap((s) => s.symbols).find((s) => s.comp === comp.id)!;
  Object.assign(sym, { x: sym.x + dx, y: sym.y + dy, ...(sym.bbox ? { bbox: { ...sym.bbox, x: sym.bbox.x + dx, y: sym.bbox.y + dy } } : {}) });
  k.load(d);
}

/** SCH.OFF_GRID names each symbol whose pin ends are off the 100-mil grid, once per symbol (#461 point 3). */
describe('SCH.OFF_GRID', () => {
  const offGrid = (k: Kernel) => k.state().diagnostics.filter((x) => x.code === 'SCH.OFF_GRID');

  it('names a capacitor an older drawing left off the grid on an arranged sheet, and is gone once it is moved', () => {
    const k = capAndResistor();
    expect(offGrid(k)).toEqual([]); // a sheet the auto-layout draws is not checked
    place(k, 'R1', 5000, 8300); // the sheet is arranged now
    expect(offGrid(k)).toEqual([]); // and the layout left C1 on the grid
    storedOffGrid(k, 'C1', 0, 60);
    const c1 = offGrid(k).filter((x) => x.entities.includes('C1'));
    expect(c1).toHaveLength(1);
    expect(c1[0]).toMatchObject({ severity: 'info', entities: ['C1'] });
    expect(c1[0]!.message).toMatch(/^C1 pins 1 \(y \d+60\) and 2 \(y \d+60\) are 40 mil off the 100-mil grid/);
    expect(c1[0]!.message).toContain('place_symbol');
    place(k, 'C1', 3000, 8300);
    expect(offGrid(k)).toEqual([]);
  });

  it('checks each sheet, the second board\'s too', () => {
    const k = twoBoards();
    const arrange = k.transact({ summary: 'arrange the LED sheet', ops: [{ op: 'place_symbol', ref: 'J3', page: 2, x: 3000, y: 3000 }] } as never);
    expect(arrange.status).toBe('ok');
    expect(offGrid(k)).toEqual([]);
    storedOffGrid(k, 'R4', -15, 0); // at x 6085, as the layout put it before #461
    expect(offGrid(k).map((x) => x.message)).toEqual([
      'R4 pins 1 (x 6085) and 2 (x 6085) are 15 mil off the 100-mil grid: move it with place_symbol, which puts its pin ends on the grid',
    ]);
    const r = k.transact({ summary: 'R4 onto the grid', ops: [{ op: 'place_symbol', ref: 'R4', page: 2, x: 6060, y: 4500 }] } as never);
    expect(r.status).toBe('ok');
    expect(offGrid(k)).toEqual([]);
  });
});
