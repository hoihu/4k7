import { describe, expect, it } from 'vitest';
import { draftToCard, getBuiltinPart } from '@4k7/parts';
import type { PartCard } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { powerSources } from '../src/power.ts';
import { twoBoards } from './fixtures.ts';

// A buck's output rail (hoihu/4k7#450): U1.SW → L1 → +4V5_LED, its stated loads split from L1's pad.
// A TVS on the input and one on the rail join both to GND through diodes; the walk went through
// GND and gave +4V5_LED the rail's TVS as its source (and SW the inductor), so the split started at
// the TVS and the sense track to U1.VOS was judged at the whole rail current.

/** A synchronous buck like the TLV62095: SW a plain output, VOS the sense input on the output rail. */
function buckCard(): PartCard {
  const base = getBuiltinPart('ti:TPS54331DR')!;
  const card = structuredClone(base);
  const pin = (number: string, name: string, type: 'pwr_in' | 'in' | 'out') => ({ ...base.pins[0]!, number, name, type });
  return { ...card, id: 'test:TLV62095', mpn: 'TLV62095', pins: [pin('1', 'VIN', 'pwr_in'), pin('2', 'SW', 'out'), pin('3', 'VOS', 'in'), pin('4', 'FB', 'in'), pin('5', 'GND', 'pwr_in'), pin('6', 'EN', 'in'), pin('7', 'PG', 'out'), pin('8', 'SS', 'in')] };
}

/** The card import_part makes of a Sunlord SWPA4030S1R0NT power inductor. */
function importedInductor(): PartCard {
  const { card } = draftToCard({
    mpn: 'SWPA4030S1R0NT',
    manufacturer: 'Sunlord',
    description: 'Power inductor 1 uH, 4.2 A, 4×4×3 mm',
    category: 'inductor',
    package: { name: 'SWPA4030', family: 'CHIP', pins: 2, pitch_mm: 2.8, body_mm: [4, 4], height_mm: 3 },
    pins: [
      { number: '1', name: '1', type: 'passive', page: 1 },
      { number: '2', name: '2', type: 'passive', page: 1 },
    ],
  });
  return card!;
}

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops } as never);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};

/** The buck with its rail drawn: a wide track L1.2 → C8.1, a thin sense track C8.1 → U1.VOS; on `board` (and sheet) if given. */
function ledBuck(opts: { inductor?: string; k?: Kernel; board?: string; sheet?: string; more?: unknown[] } = {}) {
  const k = opts.k ?? new Kernel();
  const d = k.committedDesign();
  for (const c of [buckCard(), importedInductor()]) d.parts[c.id] = c;
  k.load(d);
  const on = opts.sheet ? { sheet: opts.sheet } : {};
  const b = opts.board ? { board: opts.board } : {};
  ok(k, [
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J5', ...on },
    { op: 'add_part', part: 'test:TLV62095', refdes: 'U5', ...on },
    opts.inductor ? { op: 'add_part', part: opts.inductor, refdes: 'L5', ...on } : { op: 'add_part', part: 'generic:L', refdes: 'L5', params: { inductance: '1uH', current: '4A', package: 'IND-4x4' }, ...on },
    { op: 'add_part', part: 'generic:C', refdes: 'C8', params: { capacitance: '22uF', voltage: '10V', package: '0805' }, ...on },
    { op: 'add_part', part: 'generic:D', refdes: 'D5', params: { mpn: 'SMAJ5.0A' }, ...on },
    { op: 'add_part', part: 'generic:D', refdes: 'D6', params: { mpn: 'SMAJ5.0A' }, ...on },
    { op: 'connect', pins: ['J5.1', 'U5.VIN', 'U5.EN', 'D5.K'], net: '+5V_IN' },
    { op: 'set_net', net: '+5V_IN', external: true, voltage: 5 },
    { op: 'connect', pins: ['J5.2', 'U5.GND', 'C8.2', 'D5.A', 'D6.A'], net: 'GND' },
    { op: 'connect', pins: ['U5.SW', 'L5.1'], net: 'SW5' },
    { op: 'connect', pins: ['L5.2', 'U5.VOS', 'C8.1', 'D6.K'], net: '+4V5_LED' },
    { op: 'set_net', net: '+4V5_LED', voltage: 4.5, max_current: 3 },
    { op: 'no_connect', pins: ['U5.FB', 'U5.PG', 'U5.SS'] },
    ...(opts.more ?? []),
  ]);
  k.accept();
  ok(k, [
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...b },
    { op: 'erase_copper', all: true, ...b },
    { op: 'draw_track', from: 'L5.2', to: 'C8.1', width_mm: 1.5, ...b },
    { op: 'draw_track', from: 'C8.1', to: 'U5.VOS', width_mm: 0.25, ...b },
    { op: 'set_net', net: '+4V5_LED', loads: [{ pin: 'C8.1', amps: 2.9 }, { pin: 'U5.VOS', amps: 0.001 }] },
  ]);
  return k;
}

type NetRow = { net: string; basis: string; status: string; loads_a?: number; unplaced_a?: number; why?: string };
type Hot = { kind: string; net: string; width_mm?: number; basis: string; status: string; amps: number };
const map = (k: Kernel, board?: string) => k.query({ op: 'get_current_map', include_ok: true, worst: 200, ...(board ? { board } : {}) }) as { nets: NetRow[]; hotspots: Hot[] };
const rail = (k: Kernel, board?: string) => map(k, board).nets.find((n) => n.net === '+4V5_LED')!;
const senseTrack = (k: Kernel, board?: string) => map(k, board).hotspots.find((h) => h.kind === 'track' && h.net === '+4V5_LED' && h.width_mm === 0.25)!;
const sourcesOf = (k: Kernel, name: string) => {
  const d = k.draftDesign();
  const id = Object.values(d.nets).find((n) => n.name === name)?.id;
  return (powerSources(d).get(id!) ?? []).map((s) => d.components[s.componentId]!.refdes).sort();
};

describe("a buck's output rail has its inductor from the switch node as its source (#450)", () => {
  it('with a generic inductor: L5 feeds the rail, not the TVS on it, and the switch node is no rail', () => {
    const k = ledBuck();
    expect(sourcesOf(k, '+4V5_LED')).toEqual(['L5']);
    expect(sourcesOf(k, 'SW5')).toEqual([]);
    expect(sourcesOf(k, 'GND')).toEqual([]);
    expect(rail(k)).toMatchObject({ basis: 'split' });
    expect(rail(k).why).toBeUndefined();
    // the sense track carries the 1 mA of U5.VOS, not the rail's 3 A
    expect(senseTrack(k)).toMatchObject({ basis: 'split', status: 'ok' });
    expect(senseTrack(k).amps).toBeLessThan(0.2);
    expect(k.board().diagnostics.filter((x) => x.code === 'DRC.CURRENT_UNVERIFIED' && x.message.includes('+4V5_LED'))).toEqual([]);
  });

  it('with an imported power inductor (import_part card) the same', () => {
    const k = ledBuck({ inductor: 'sunlord:SWPA4030S1R0NT' });
    expect(sourcesOf(k, '+4V5_LED')).toEqual(['L5']);
    expect(rail(k)).toMatchObject({ basis: 'split' });
    expect(senseTrack(k)).toMatchObject({ basis: 'split', status: 'ok' });
  });

  it('a second real source (a diode from another supply) is still reported as two sources', () => {
    const k = ledBuck({
      more: [
        { op: 'add_part', part: 'generic:D', refdes: 'D7', params: { mpn: 'B340A' } },
        { op: 'connect', pins: ['D7.A'], net: '+5V_IN' },
        { op: 'connect', pins: ['D7.K'], net: '+4V5_LED' },
      ],
    });
    expect(sourcesOf(k, '+4V5_LED')).toEqual(['D7', 'L5']);
    expect(rail(k)).toMatchObject({ basis: 'bound' });
    expect(rail(k).why).toMatch(/2 sources/);
  });

  it('on the second board of a two-board design', () => {
    const k = ledBuck({ k: twoBoards(), board: 'LED board', sheet: 'LED' });
    expect(sourcesOf(k, '+4V5_LED')).toEqual(['L5']);
    expect(rail(k, 'LED board')).toMatchObject({ basis: 'split' });
    expect(senseTrack(k, 'LED board')).toMatchObject({ basis: 'split', status: 'ok' });
  });
});
