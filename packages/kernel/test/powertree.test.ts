import { describe, expect, it } from 'vitest';
import { getBuiltinPart } from '@4k7/parts';
import type { Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { buck, buckTransaction, twoBoards } from './fixtures.ts';

interface Rail {
  net: string;
  voltage: number | 'unknown';
  source: { kind: string; ref?: string; regulator?: string; from?: string; board?: string };
  through?: { ref: string; category: string; from: string }[];
  also_through?: { ref: string; category: string; from: string }[];
  feeds?: string[];
  supplies?: string[];
  loads?: { pin: string; a: number; board?: string }[];
  boards?: string[];
  crosses?: { mate: string; a: string; a_board: string; b: string; b_board: string; pins: number }[];
  current: { max_a: number | 'unknown'; basis: string; loads_a?: number; feeds_a?: number | 'unknown'; budget: string };
  dissipation?: { ref: string; watts?: number; limit_w?: number; package?: string; status: string; missing?: string };
}
const tree = (k: Kernel) => k.query({ op: 'get_power_tree' }) as { rails: Rail[]; note?: string };
const rail = (k: Kernel, net: string) => tree(k).rails.find((r) => r.net === net)!;

function build(ops: Transaction['ops']): Kernel {
  const k = new Kernel();
  const r = k.transact({ summary: 'power', ops });
  expect(r.status, JSON.stringify(r)).toBe('ok');
  return k;
}

/** 5 V in from J1, an MCP1700 (SOT-23) to 3.3 V, a 3.3 V load (U2's supply pin) and R1 from +3V3 to +3V3A. */
const ldoBoard = (opts: { amps?: number } = {}) =>
  build([
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
    { op: 'add_part', part: 'microchip:MCP1700T-3302E/TT', refdes: 'U1' },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '16V' } },
    { op: 'add_part', part: 'generic:C', refdes: 'C2', params: { capacitance: '10uF', voltage: '10V' } },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10' } },
    { op: 'add_part', part: 'generic:C', refdes: 'C3', params: { capacitance: '1uF', voltage: '10V' } },
    { op: 'connect', pins: ['J1.1', 'U1.VIN', 'C1.1'], net: '+5V' },
    { op: 'connect', pins: ['J1.2', 'U1.GND', 'C1.2', 'C2.2', 'C3.2'], net: 'GND' },
    { op: 'connect', pins: ['U1.VOUT', 'C2.1', 'R1.1'], net: '+3V3' },
    { op: 'connect', pins: ['R1.2', 'C3.1'], net: '+3V3A' },
    { op: 'set_net', net: '+5V', external: true, voltage: 5 },
    { op: 'set_net', net: '+3V3', voltage: 3.3, ...(opts.amps !== undefined ? { max_current: opts.amps } : {}), loads: [{ pin: 'C2.1', amps: 0.1 }] },
    { op: 'set_net', net: '+3V3A', voltage: 3.3 },
  ]);

describe('get_power_tree', () => {
  it('shows the connector feeding 5 V, the LDO feeding 3.3 V with its load and its dissipation against the package', () => {
    const k = ldoBoard({ amps: 0.5 });
    const in5 = rail(k, '+5V');
    expect(in5).toMatchObject({ voltage: 5, source: { kind: 'connector', ref: 'J1' }, feeds: ['+3V3'] });
    const v33 = rail(k, '+3V3');
    expect(v33).toMatchObject({
      voltage: 3.3,
      source: { kind: 'regulator', ref: 'U1', regulator: 'linear', from: '+5V' },
      loads: [{ pin: 'C2.1', a: 0.1 }],
      current: { max_a: 0.5, basis: 'max_current', loads_a: 0.1 },
      dissipation: { ref: 'U1', watts: 0.85, limit_w: 0.29, package: 'SOT-23', status: 'error' },
    });
    // the same numbers SEM.LDO_DISSIPATION reports
    const f = k.state().diagnostics.find((x) => x.code === 'SEM.LDO_DISSIPATION')!;
    expect(f.severity).toBe('error');
    expect(f.message).toContain('0.85 W');
    expect(tree(k).rails.map((r) => r.net)).not.toContain('GND');
  });

  it('shows a series part between two rails, and the rail behind it as fed through it', () => {
    const k = ldoBoard({ amps: 0.5 });
    expect(rail(k, '+3V3').feeds).toContain('+3V3A');
    expect(rail(k, '+3V3A')).toMatchObject({
      source: { kind: 'regulator', ref: 'U1' },
      through: [{ ref: 'R1', category: 'resistor', from: '+3V3' }],
    });
    expect(rail(k, '+3V3A').dissipation).toBeUndefined();
  });

  it('says unknown for a rail without max_current or loads, never 0 or fine', () => {
    const k = ldoBoard();
    const a = rail(k, '+3V3A');
    expect(a.current).toMatchObject({ max_a: 'unknown', basis: 'unknown', budget: 'unknown' });
    // +3V3 has only its loads: their sum is its current, the budget is not known without max_current
    expect(rail(k, '+3V3').current).toMatchObject({ max_a: 0.1, basis: 'loads', budget: 'unknown' });
    expect(rail(k, '+5V').current).toMatchObject({ max_a: 'unknown', budget: 'unknown' });
  });

  it('gives a buck-fed rail its regulator through the inductor, and no dissipation entry', () => {
    const k = new Kernel();
    expect(k.transact(buckTransaction()).status).toBe('ok');
    const r = rail(k, '+3V3');
    expect(r).toMatchObject({ source: { kind: 'regulator', ref: 'U1', regulator: 'switching', from: '+12V' }, through: [{ ref: 'L1', category: 'inductor', from: 'SW' }] });
    expect(r.dissipation).toBeUndefined();
    expect(rail(k, '+12V')).toMatchObject({ source: { kind: 'connector', ref: 'J1' }, current: { feeds_a: 'unknown' } });
  });

  it('returns an empty tree for a board with no power nets', () => {
    const k = build([
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '1k' } },
      { op: 'connect', pins: ['R1.2', 'R2.1'], net: 'MID' },
    ]);
    expect(tree(k).rails).toEqual([]);
    expect(tree(new Kernel()).rails).toEqual([]);
  });

  it('adds what the rails it feeds draw through linear parts to the budget', () => {
    const k = ldoBoard({ amps: 0.5 });
    k.transact({ summary: 'in', ops: [{ op: 'set_net', net: '+5V', max_current: 0.4 }, { op: 'set_net', net: '+3V3A', max_current: 0.05 }] });
    // +5V feeds the LDO's 0.5 A, over its 0.4 A
    expect(rail(k, '+5V').current).toMatchObject({ max_a: 0.4, feeds_a: 0.5, budget: 'over' });
    // +3V3: 0.1 A of loads + 0.05 A through R1, within 0.5 A
    expect(rail(k, '+3V3').current).toMatchObject({ loads_a: 0.1, feeds_a: 0.05, budget: 'ok' });
  });

  it('answers a single board exactly as before: no board or mate fields', () => {
    expect(tree(buck())).toEqual({
      rails: [
        {
          net: '+3V3',
          voltage: 3.3,
          // its feedback divider's band, worst case (docs/design/tolerances.md)
          band: { typ: 3.278, min: 3.093, max: 3.471 },
          source: { kind: 'regulator', ref: 'U1', regulator: 'switching', from: '+12V' },
          through: [{ ref: 'L1', category: 'inductor', from: 'SW' }],
          current: { max_a: 2, basis: 'max_current', budget: 'unknown' },
        },
        {
          net: '+12V',
          voltage: 12,
          source: { kind: 'connector', ref: 'J1' },
          feeds: ['+3V3'],
          supplies: ['U1'],
          current: { max_a: 'unknown', basis: 'unknown', feeds_a: 'unknown', budget: 'unknown' },
        },
      ],
    });
  });
});

describe('get_power_tree on two boards', () => {
  /** twoBoards: the buck on Main, +3V3 carried to the LED board by J2/J3, a stated load on the LED board's R4. */
  const leds = (mate?: 'stack' | 'cable') => {
    const k = twoBoards();
    const r = k.transact({
      summary: 'mate',
      ops: [{ op: 'set_net', net: '+3V3', loads: [{ pin: 'R4.1', amps: 0.01 }] }, ...(mate ? [{ op: 'mate' as const, a: 'J2', b: 'J3', kind: mate }] : [])],
    });
    expect(r.status, JSON.stringify(r)).toBe('ok');
    return k;
  };

  it('names the source board, the boards the rail is on, and the mate it crosses with its pin count', () => {
    const k = leds('stack');
    const mate = Object.values(k.draftDesign().mates!)[0]!;
    expect(rail(k, '+3V3')).toMatchObject({
      source: { kind: 'regulator', ref: 'U1', board: 'Main' },
      boards: ['Main', 'LED board'],
      loads: [{ pin: 'R4.1', a: 0.01, board: 'LED board' }],
      crosses: [{ mate: mate.id, a: 'J2', a_board: 'Main', b: 'J3', b_board: 'LED board', pins: 1 }],
    });
  });

  it('counts the pins of a cable mate that carry the rail', () => {
    const k = leds('cable');
    expect(rail(k, '+3V3').crosses).toEqual([expect.objectContaining({ a: 'J2', b: 'J3', pins: 1 })]);
  });

  it('gives a rail that stays on one board that board and no crosses', () => {
    const r = rail(leds('stack'), '+12V');
    expect(r).toMatchObject({ source: { kind: 'connector', ref: 'J1', board: 'Main' }, boards: ['Main'] });
    expect(r.crosses).toBeUndefined();
  });

  it('says no crosses for a rail on two boards until the connectors are mated', () => {
    const r = rail(leds(), '+3V3');
    expect(r.boards).toEqual(['Main', 'LED board']);
    expect(r.crosses).toBeUndefined();
  });
});

/** A TPS54560-like card (as one imported from its datasheet): the switch node SW a plain output, not pwr_out. */
const BUCK = 'ti:TPS54560';
const PFET = 'vishay:SI2301';
function withCards(k: Kernel): Kernel {
  const d = k.committedDesign();
  const card = structuredClone(getBuiltinPart('ti:TPS54331DR')!);
  card.id = BUCK;
  card.mpn = 'TPS54560';
  card.description = 'Step-down converter, 4.5–60 V in, 5 A';
  card.pins = card.pins.map((p) => (p.name === 'PH' ? { ...p, name: 'SW', type: 'out' as const } : p));
  card.requirements = [];
  d.parts[card.id] = card;
  const fet = structuredClone(getBuiltinPart('generic:NMOS')!);
  fet.id = PFET;
  fet.title = 'MOSFET';
  fet.description = 'P-channel MOSFET, 3 pins (G, S, D)';
  d.parts[fet.id] = fet;
  k.load(d);
  return k;
}

/** VBUS in on J1 → U1 (VIN; SW → L1 → +5V, FB divider R1/R2 from +5V), optionally the P-MOSFET bypass Q1 (S VBUS, D +5V) and an LDO U2 to +3V3. */
function usbBuck(opts: { bypass?: boolean; ldo?: boolean; sheet?: string } = {}): Transaction['ops'] {
  const on = opts.sheet ? { sheet: opts.sheet } : {};
  return [
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1', ...on },
    { op: 'add_part', part: BUCK, refdes: 'U1', ...on },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '10uF', voltage: '25V' }, ...on },
    { op: 'add_part', part: 'generic:C', refdes: 'C2', params: { capacitance: '47uF', voltage: '10V' }, ...on },
    { op: 'add_part', part: 'generic:L', refdes: 'L1', params: { inductance: '10uH', current: '5A' }, ...on },
    { op: 'add_part', part: 'generic:D', refdes: 'D1', params: { vr: '60V', current: '5A' }, ...on },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '52.3k' }, ...on },
    { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '10k' }, ...on },
    { op: 'connect', pins: ['J1.1', 'U1.VIN', 'C1.1'], net: 'VBUS' },
    { op: 'connect', pins: ['J1.2', 'U1.GND', 'C1.2', 'C2.2', 'D1.A', 'R2.2'], net: 'GND' },
    { op: 'set_net', net: 'VBUS', external: true, voltage: 12 },
    { op: 'connect', pins: ['U1.SW', 'L1.1', 'D1.K'], net: 'SW' },
    { op: 'connect', pins: ['L1.2', 'C2.1', 'R1.1'], net: '+5V' },
    { op: 'set_net', net: '+5V', voltage: 5, max_current: 3 },
    { op: 'connect', pins: ['R1.2', 'R2.1', 'U1.VSNS'], net: 'FB' },
    ...((opts.bypass
      ? [
          { op: 'add_part', part: PFET, refdes: 'Q1', ...on },
          { op: 'connect', pins: ['Q1.S'], net: 'VBUS' },
          { op: 'connect', pins: ['Q1.D'], net: '+5V' },
        ]
      : []) as Transaction['ops']),
    ...((opts.ldo
      ? [
          { op: 'add_part', part: 'microchip:MCP1700T-3302E/TT', refdes: 'U2', ...on },
          { op: 'add_part', part: 'generic:C', refdes: 'C3', params: { capacitance: '1uF', voltage: '10V' }, ...on },
          { op: 'connect', pins: ['U2.VIN'], net: '+5V' },
          { op: 'connect', pins: ['U2.GND', 'C3.2'], net: 'GND' },
          { op: 'connect', pins: ['U2.VOUT', 'C3.1'], net: '+3V3' },
          { op: 'set_net', net: '+3V3', voltage: 3.3 },
        ]
      : []) as Transaction['ops']),
  ];
}

describe('get_power_tree: a buck whose switch pin is a plain output', () => {
  const kernel = (opts: Parameters<typeof usbBuck>[0] = {}) => {
    const k = withCards(new Kernel());
    const r = k.transact({ summary: 'usb buck', ops: usbBuck(opts) });
    expect(r.status, JSON.stringify(r)).toBe('ok');
    return k;
  };

  it('shows the regulator from VBUS as the source of its output rail, through the inductor', () => {
    const k = kernel();
    expect(rail(k, '+5V')).toMatchObject({ source: { kind: 'regulator', ref: 'U1', regulator: 'switching', from: 'VBUS' }, through: [{ ref: 'L1', category: 'inductor', from: 'SW' }] });
    expect(rail(k, '+5V').dissipation).toBeUndefined();
    expect(rail(k, 'VBUS')).toMatchObject({ source: { kind: 'connector', ref: 'J1' }, feeds: ['+5V'], supplies: ['U1'], current: { feeds_a: 'unknown' } });
  });

  it('lists a P-MOSFET bypass from VBUS as a second path, and still the buck as the source', () => {
    const r = rail(kernel({ bypass: true }), '+5V');
    expect(r).toMatchObject({ source: { kind: 'regulator', ref: 'U1', regulator: 'switching', from: 'VBUS' }, through: [{ ref: 'L1' }] });
    expect(r.also_through).toEqual([{ ref: 'Q1', category: 'transistor', from: 'VBUS' }]);
    expect(rail(kernel(), '+5V').also_through).toBeUndefined();
  });

  it('resolves an LDO behind the buck unchanged, and +5V feeds it', () => {
    const k = kernel({ ldo: true });
    expect(rail(k, '+3V3')).toMatchObject({ source: { kind: 'regulator', ref: 'U2', regulator: 'linear', from: '+5V' } });
    expect(rail(k, '+3V3').through).toBeUndefined();
    expect(rail(k, '+5V').feeds).toEqual(['+3V3']);
  });

  it('on the second board of two', () => {
    const k = withCards(twoBoards());
    const ops = usbBuck({ sheet: 'LED' }).map((o) => {
      // twoBoards already has J1, U1, C1… on Main: these parts get their own refdes
      const ref = (x: string) => x.replace(/^(J|U|C|L|D|R)(\d)/, (_, p, n) => `${p}${Number(n) + 10}`);
      if (o.op === 'add_part') return { ...o, refdes: ref(o.refdes!) };
      if (o.op === 'connect') return { ...o, pins: o.pins.map(ref), net: o.net === 'GND' ? 'GND' : `B_${o.net}` };
      if (o.op === 'set_net') return { ...o, net: `B_${o.net}` };
      return o;
    });
    const r = k.transact({ summary: 'buck on the LED board', ops });
    expect(r.status, JSON.stringify(r)).toBe('ok');
    expect(rail(k, 'B_+5V')).toMatchObject({
      source: { kind: 'regulator', ref: 'U11', regulator: 'switching', from: 'B_VBUS', board: 'LED board' },
      through: [{ ref: 'L11', category: 'inductor', from: 'B_SW' }],
      boards: ['LED board'],
    });
    // the Main board's buck is as before
    expect(rail(k, '+3V3')).toMatchObject({ source: { kind: 'regulator', ref: 'U1', board: 'Main' }, through: [{ ref: 'L1' }] });
  });
});
