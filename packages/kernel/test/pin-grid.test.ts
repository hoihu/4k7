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
      'R4 pins 1 (x 6085) and 2 (x 6085) are 15 mil off the 100-mil grid: snap_to_grid puts every part of the sheet on it, or move it with place_symbol',
    ]);
    const r = k.transact({ summary: 'R4 onto the grid', ops: [{ op: 'place_symbol', ref: 'R4', page: 2, x: 6060, y: 4500 }] } as never);
    expect(r.status).toBe('ok');
    expect(offGrid(k)).toEqual([]);
  });
});

/** snap_to_grid puts every part of an arranged sheet that is off the grid on it in one op (#461 point 3). */
describe('snap_to_grid', () => {
  const offGrid = (k: Kernel) => k.state().diagnostics.filter((x) => x.code === 'SCH.OFF_GRID');
  const snap = (k: Kernel, sheet?: string) => {
    const r = k.transact({ summary: 'snap', ops: [{ op: 'snap_to_grid', ...(sheet ? { sheet } : {}) }] } as never);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    return (r as { results: { effect: string }[] }).results[0]!.effect;
  };
  /** The connections the reload cut wired again to the pins off the grid, as an older drawing had them. */
  const wire = (k: Kernel, pairs: [string, string][]) => {
    const r = k.transact({ summary: 'wire', ops: pairs.map(([from, to]) => ({ op: 'wire', from, to })) } as never);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.accept();
  };
  const sheetOf = (k: Kernel, name: string) => k.state().view.sheets.findIndex((s) => s.name === name);
  const symbols = (k: Kernel, sheet: number) => k.state().view.sheets[sheet]!.symbols.map((s) => `${s.refdes} ${s.bbox.x} ${s.bbox.y}`);
  /** Each pin of these parts that is wired: a wire ends on it or runs through it. */
  const wiredEnds = (k: Kernel, refs: string[], sheet: number) => {
    const sh = k.state().view.sheets[sheet]!;
    const on = (x: number, y: number) => sh.wires.some((w) => w.pts.some((_, i) => i % 2 === 0 && i + 3 < w.pts.length && onSegment(w.pts.slice(i, i + 4) as [number, number, number, number], x, y)));
    return sh.symbols.filter((s) => refs.includes(s.refdes)).flatMap((s) => s.pins.map((p) => `${s.refdes}.${p.number} ${on(p.x, p.y)}`));
  };
  const onSegment = ([x1, y1, x2, y2]: [number, number, number, number], x: number, y: number) =>
    (x1 === x2 || y1 === y2) && x >= Math.min(x1, x2) && x <= Math.max(x1, x2) && y >= Math.min(y1, y2) && y <= Math.max(y1, y2);

  it('puts two parts an older drawing left off the grid on it, wired as before; the rest stays; twice changes nothing; undo brings them back', () => {
    const k = buck({ accept: true });
    place(k, 'J1', 1500, 3000); // the sheet is arranged now
    storedOffGrid(k, 'C3', 0, 60);
    storedOffGrid(k, 'R3', -15, 0);
    wire(k, [['C3.1', 'U1.SS'], ['C3.2', 'U1.GND'], ['R3.1', 'U1.COMP'], ['R3.2', 'C5.1']]);
    const wiredBefore = wiredEnds(k, ['C3', 'R3'], 0);
    expect(wiredBefore.every((p) => p.endsWith('true'))).toBe(true);
    expect(offGrid(k).map((x) => x.entities[0]).sort()).toEqual(['C3', 'R3']);
    const before = symbols(k, 0);
    const effect = snap(k);
    k.accept();
    expect(effect).toMatch(/^2 parts put on the grid: C3, R3/);
    expect(offGrid(k)).toEqual([]);
    expect(allOnGrid(k, 'C3') && allOnGrid(k, 'R3')).toBe(true);
    const after = symbols(k, 0);
    expect(after.filter((s, i) => s !== before[i]).map((s) => s.split(' ')[0]).sort()).toEqual(['C3', 'R3']);
    expect(wiredEnds(k, ['C3', 'R3'], 0)).toEqual(wiredBefore);
    expect(snap(k)).toMatch(/^no part moved/);
    expect(symbols(k, 0)).toEqual(after);
    k.reject();
    expect(k.undo()?.summary).toBe('snap');
    expect(symbols(k, 0)).toEqual(before);
  });

  it('works on the LED sheet of the second board', () => {
    const k = twoBoards();
    const led = sheetOf(k, 'LED');
    expect(k.transact({ summary: 'arrange the LED sheet', ops: [{ op: 'place_symbol', ref: 'J3', page: 2, x: 3000, y: 3000 }] } as never).status).toBe('ok');
    storedOffGrid(k, 'R4', -15, 0);
    storedOffGrid(k, 'D2', 30, 40);
    wire(k, [['R4.1', 'J3.1'], ['R4.2', 'D2.A'], ['D2.K', 'J3.2']]);
    const wiredBefore = wiredEnds(k, ['R4', 'D2'], led);
    expect(wiredBefore.every((p) => p.endsWith('true'))).toBe(true);
    const main = symbols(k, 0);
    const effect = snap(k, 'LED');
    expect(effect).toMatch(/^2 parts put on the grid: D2, R4/);
    expect(offGrid(k)).toEqual([]);
    expect(allOnGrid(k, 'R4', led) && allOnGrid(k, 'D2', led)).toBe(true);
    expect(wiredEnds(k, ['R4', 'D2'], led)).toEqual(wiredBefore);
    expect(symbols(k, 0)).toEqual(main);
  });
});
