import { describe, expect, it } from 'vitest';
import { draftToCard } from '@4k7/parts';
import type { LabelView, PartCard, PartDraft, SheetView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

// place_block of a buck on a sheet the user arranged (hoihu/4k7#457): an imported regulator, its
// pins sided by role, was drawn the ordinary way (the inductor standing off to the side, supply
// symbols at every input pin), not in power flow. See docs/design/schematic-drawing.md.

const roles: [string, PartDraft['pins'][number]['type']][] = [['AVIN', 'pwr_in'], ['PVIN', 'pwr_in'], ['EN', 'in'], ['SW', 'pwr_out'], ['VOS', 'in'], ['FB', 'in'], ['PG', 'oc'], ['SS', 'passive'], ['GND', 'pwr_in']];

/** A TLV62095-like buck as import_part makes it: inputs left; SW, VOS, FB, PG, SS right; ground below. */
function buckCard(): PartCard {
  const card = draftToCard({
    mpn: 'BUCK9', manufacturer: 'Acme', description: 'Step-down converter', category: 'ic',
    package: { name: 'QFN9', family: 'QFN', pins: 9, pitch_mm: 0.5, body_mm: [3, 3], span_mm: [3, 3] },
    pins: roles.map(([name, type], i) => ({ number: String(i + 1), name, type })),
  }).card!;
  return { ...card, symbolLayout: { left: [['1'], ['2'], ['3']], right: [['4'], ['5'], ['6'], ['7'], ['8']], top: [], bottom: [['9']] } };
}

const ok = (k: Kernel, ops: unknown[], by: 'user' | 'agent' = 'agent') => {
  const r = k.transact({ summary: 'test', ops } as never, by);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept(undefined, by, 'test');
  return r;
};

const BLOCK = ['U9', 'L9', 'C91', 'C92', 'C93', 'R91', 'R92'];

/** The user arranges the sheet's symbols (in a row at the top), then the agent adds a buck there and places its block in free space. */
function arrangedBuck(k: Kernel, sheet: string) {
  const view = () => k.state().view.sheets.find((s) => s.name === sheet)!;
  const s0 = view();
  const mine = s0.symbols.map((s) => s.refdes);
  ok(k, mine.map((ref, i) => ({ op: 'place_symbol', ref, page: s0.pages[0]!.number, x: 1500 + 1200 * i, y: 1800 })), 'user');
  const before = new Map(view().symbols.map((s) => [s.refdes, s.bbox]));
  const d = k.committedDesign();
  d.parts['acme:BUCK9'] = { ...buckCard(), id: 'acme:BUCK9' };
  k.load(d);
  const on = { sheet };
  ok(k, [
    { op: 'add_part', part: 'acme:BUCK9', refdes: 'U9', ...on },
    { op: 'add_part', part: 'generic:L', refdes: 'L9', params: { inductance: '1uH', current: '4A' }, ...on },
    { op: 'add_part', part: 'generic:C', refdes: 'C91', params: { capacitance: '10uF', voltage: '10V' }, ...on },
    { op: 'add_part', part: 'generic:C', refdes: 'C92', params: { capacitance: '22uF', voltage: '10V' }, ...on },
    { op: 'add_part', part: 'generic:C', refdes: 'C93', params: { capacitance: '3.3nF', voltage: '10V' }, ...on },
    { op: 'add_part', part: 'generic:R', refdes: 'R91', params: { resistance: '470k' }, ...on },
    { op: 'add_part', part: 'generic:R', refdes: 'R92', params: { resistance: '100k' }, ...on },
    { op: 'connect', pins: ['U9.AVIN', 'U9.PVIN', 'U9.EN', 'C91.1'], net: 'VBUS9' },
    { op: 'set_net', net: 'VBUS9', voltage: 5 },
    { op: 'connect', pins: ['U9.GND', 'C91.2', 'C92.2', 'C93.2', 'R92.2'], net: 'GND' },
    { op: 'connect', pins: ['U9.SW', 'L9.1'], net: 'SW9' },
    { op: 'connect', pins: ['L9.2', 'U9.VOS', 'C92.1', 'R91.1'], net: '+4V5_LED' },
    { op: 'set_net', net: '+4V5_LED', voltage: 4.5 },
    { op: 'connect', pins: ['R91.2', 'R92.1', 'U9.FB'], net: 'FB9' },
    { op: 'connect', pins: ['C93.1', 'U9.SS'], net: 'SS9' },
    { op: 'no_connect', pins: ['U9.PG'] },
    { op: 'describe', blocks: [{ title: 'Buck', refs: BLOCK }] },
  ]);
  const r = ok(k, [{ op: 'place_block', block: 'Buck', page: s0.pages[0]!.number, x: 6500, y: 5000 }]);
  expect(r.results[0]!.effect).toMatch(/drawn afresh/);
  expect(r.results[0]!.effect).not.toMatch(/lies on|runs into/);
  return { s: view(), before, mine };
}

function expectPowerFlow(k: Kernel, s: SheetView, before: Map<string, unknown>, mine: string[]) {
  const u9 = Object.values(k.draftDesign().components).find((c) => c.refdes === 'U9')!;
  const nets = new Map(Object.entries(u9.pins));
  const sym = (ref: string) => s.symbols.find((x) => x.refdes === ref)!;
  const pin = (ref: string, name: string) => sym(ref).pins.find((p) => p.name === name || p.number === name)!;
  // the user's symbols stay where the user put them
  for (const ref of mine) {
    expect(sym(ref).bbox, ref).toEqual(before.get(ref));
    expect(sym(ref).by, ref).toBe('user');
  }
  // SW → L9 in line, by a wire at the switch pin's level, not a label
  const sw = pin('U9', 'SW');
  expect([pin('L9', '1').y, pin('L9', '2').y]).toEqual([sw.y, sw.y]);
  expect(s.labels.filter((l) => l.text === 'SW9')).toEqual([]);
  expect(s.wires.some((w) => w.pts.length === 4 && w.pts[1] === sw.y && w.pts[3] === sw.y && [w.pts[0], w.pts[2]].includes(sw.x) && [w.pts[0], w.pts[2]].includes(pin('L9', '1').x))).toBe(true);
  // the input cap on the input side; PVIN and EN joined to AVIN: one VBUS9 supply symbol
  expect(sym('C91').bbox.x).toBeLessThan(sym('U9').bbox.x);
  const supplies = s.labels.filter((l) => l.kind !== 'net' && !l.auto);
  expect(supplies.filter((l) => l.text === 'VBUS9')).toHaveLength(1);
  // no two supply symbols pointing one way on one spot (where the symbol stands: past its stub and
  // stem), none standing on another pin of the regulator
  const at = (l: LabelView) => ({ x: l.x + (l.stub === 'left' ? -1 : l.stub === 'right' ? 1 : 0) * (l.stubLen ?? 0), y: l.y + (l.dir === 'up' ? -1 : 1) * (l.rise ?? 0) });
  for (const [i, a] of supplies.entries()) {
    for (const b of supplies.slice(i + 1)) {
      const close = a.dir === b.dir && Math.abs(at(a).x - at(b).x) < 300 && Math.abs(at(a).y - at(b).y) < 300;
      expect(close, `${a.text} (${a.x}, ${a.y}) and ${b.text} (${b.x}, ${b.y})`).toBe(false);
    }
    for (const p of sym('U9').pins) {
      if (p.x === a.x && p.y === a.y) expect(nets.get(p.number), `${a.text} at U9.${p.name}`).toBe(a.netId);
      else expect(Math.abs(p.x - at(a).x) < 100 && Math.abs(p.y - at(a).y) < 100, `${a.text} on U9.${p.name}`).toBe(false);
    }
  }
}

describe('place_block of a regulator on a sheet the user arranged (#457)', () => {
  it('draws the block in power flow and leaves the user\'s symbols where they stand', () => {
    const k = new Kernel();
    ok(k, [
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1k' } },
      { op: 'add_part', part: 'generic:LED', refdes: 'D1' },
      { op: 'connect', pins: ['J1.1', 'R1.1'], net: 'VBUS' },
      { op: 'connect', pins: ['R1.2', 'D1.A'], net: 'LED_A' },
      { op: 'connect', pins: ['J1.2', 'D1.K'], net: 'GND' },
    ]);
    const { s, before, mine } = arrangedBuck(k, k.state().view.sheets[0]!.name);
    expect(mine.sort()).toEqual(['D1', 'J1', 'R1']);
    expectPowerFlow(k, s, before, mine);
  });

  it('the same on the second board of a design of two', () => {
    const k = twoBoards();
    const { s, before, mine } = arrangedBuck(k, 'LED');
    expect(mine.length).toBeGreaterThan(0);
    expectPowerFlow(k, s, before, mine);
  });
});
