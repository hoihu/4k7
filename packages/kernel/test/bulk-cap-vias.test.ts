import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { bulkCaps, powerPads } from '../src/board.ts';
import { bulkCapPads, bulkCapViaDrc, padDrop } from '../src/drc.ts';
import { buck, twoBoards } from './fixtures.ts';

// DRC.BULK_CAP_VIAS: a bulk cap (≥ 10 µF or electrolytic) on a rail with max_current ≥ 1 A whose pad
// reaches its plane through fewer vias than the current wants, or only at the end of a long stub.
// Issue #409.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const found = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.BULK_CAP_VIAS');
const of = (b: BoardView, ref: string) => found(b).filter((x) => x.entities.includes(ref));

/** The buck on 4 layers (GND on In1.Cu) with a 220 µF electrolytic C11 on +3V3 / GND, then `ops`. */
const bulk = (ops: unknown[] = [], cap: Record<string, string> = { capacitance: '220uF', voltage: '10V' }, part = 'generic:CP') => {
  const k = buck();
  ok(k, [{ op: 'set_board', layers: 4 }, { op: 'add_part', part, refdes: 'C11', params: cap }, { op: 'connect', pins: ['C11.1'], net: '+3V3' }, { op: 'connect', pins: ['C11.2'], net: 'GND' }, ...ops]);
  return k;
};
const routed = (k: Kernel, board?: string) => {
  ok(k, [{ op: 'route', ...(board ? { board } : {}) }]);
  return k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
};
/** n spots in a row beside a pad, on the side away from its part, as add_vias drop at wants them. */
const beside = (k: Kernel, ref: string, num: string, n: number) => {
  const b = k.board();
  const part = b.parts.find((p) => p.refdes === ref)!;
  const pad = part.pads.find((q) => q.number === num)!;
  const off = b.rules.viaPad / 2 + b.rules.clearance + 0.05;
  const q = b.rules.viaPad + b.rules.clearance + 0.1;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return Array.from({ length: n }, (_, i) => {
    const along = (i - (n - 1) / 2) * q;
    return Math.abs(pad.y - part.y) > Math.abs(pad.x - part.x)
      ? { x_mm: r2(pad.x + along), y_mm: r2(pad.y + Math.sign(pad.y - part.y) * (pad.h / 2 + off)) }
      : { x_mm: r2(pad.x + Math.sign(pad.x - part.x) * (pad.w / 2 + off)), y_mm: r2(pad.y + along) };
  });
};
const CURRENT = ['DRC.CURRENT_UNVERIFIED', 'DRC.VIA_CURRENT', 'DRC.CURRENT_UNKNOWN'];
const THREE_A = { op: 'set_net', net: '+3V3', max_current: 3 };

describe('DRC.BULK_CAP_VIAS', () => {
  it('flags a 220 µF cap on a 3 A rail dropping to its plane through one via, naming pad, net, count and the count wanted; waivable', () => {
    const k = bulk([THREE_A]);
    const b = routed(k);
    const f = of(b, 'C11');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'warning', entities: ['C11'] });
    expect(f[0]!.message).toMatch(/^C11\.2 \(GND, 220uF bulk cap on \+3V3\) reaches the In1\.Cu plane through 1 via; \+3V3's 3 A wants 4 vias right beside the pad/);
    // the buck's own 47 µF output cap is a bulk cap on that rail too
    expect(of(b, 'C2')).toHaveLength(1);
    // get_net lists the bulk caps' pads on the net with their vias and the count wanted
    const net = k.query({ op: 'get_net', net: 'GND' }) as { plane_vias: { bulk_caps?: { pad: string; vias: number; wants: number; short?: boolean }[] } };
    expect(net.plane_vias.bulk_caps).toContainEqual(expect.objectContaining({ pad: 'C11.2', cap: '220uF', vias: 1, for_a: 3, wants: 4, short: true }));
    ok(k, [{ op: 'add_waiver', code: 'DRC.BULK_CAP_VIAS', entities: ['C11'], reason: 'a test of waiving a soft rule' }]);
    expect(of(k.board(), 'C11')[0]?.waivedBy).toBeDefined();
  });

  it('names a single via at the end of a long stub, and is silent with enough vias right at the pad', () => {
    const k = bulk([THREE_A]);
    ok(k, [{ op: 'add_vias', kind: 'drop', ref: 'C11', pad: '2', at: beside(k, 'C11', '2', 4) }]);
    const b = routed(k);
    expect(of(b, 'C11')).toEqual([]);
    expect(b.diagnostics.filter((x) => x.code === 'DRC.PLANE_VIAS')).toEqual([]);
    // counted on the copper too, without the drop group asking for them
    const caps = new Map([['C11', { value: '220uF', rail: '+3V3', amps: 3, want: 4 }]]);
    expect(bulkCapViaDrc({ ...b, viaGroups: [] }, caps)).toEqual([]);
    // one via, 2.6 mm off the pad's edge on a stub
    const pad = b.parts.find((p) => p.refdes === 'C11')!.pads.find((q) => q.number === '2')!;
    const gnd = pad.netId!;
    const [x, y] = [pad.x + pad.w / 2 + 2.6, pad.y];
    const stub = { ...b, viaGroups: [], vias: [...b.vias.filter((v) => v.netId !== gnd), { netId: gnd, x, y, drill: 0.3, pad: 0.6 }], tracks: [...b.tracks, { netId: gnd, layer: pad.layers[0]!, width: 0.5, pts: [pad.x, pad.y, x, y] }] } as BoardView;
    const f = bulkCapViaDrc(stub, caps);
    expect(f.map((x) => x.message)).toEqual([expect.stringMatching(/^C11\.2 \(GND, 220uF bulk cap on \+3V3\) reaches the In1\.Cu plane through 1 via on a 2\.6 mm stub;/)]);
    // even where one via would do for the current, the long stub is named
    expect(bulkCapViaDrc(stub, new Map([['C11', { ...caps.get('C11')!, amps: 0.5, want: 1 }]]))).toHaveLength(1);
  });

  it('is silent for a 100 nF cap, and where the rail has no max_current', () => {
    expect(of(routed(bulk([THREE_A], { capacitance: '100nF', voltage: '25V', package: '0402' }, 'generic:C')), 'C11')).toEqual([]);
    expect(found(routed(bulk([{ op: 'set_net', net: '+3V3', max_current: null }])))).toEqual([]);
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    ok(k, [
      { op: 'set_board', board: 'LED board', layers: 4 },
      { op: 'add_part', part: 'generic:CP', refdes: 'C11', params: { capacitance: '220uF', voltage: '10V' }, sheet: 'LED' },
      { op: 'connect', pins: ['C11.1'], net: '+3V3' },
      { op: 'connect', pins: ['C11.2'], net: 'GND' },
      THREE_A,
    ]);
    const led = routed(k, 'LED board');
    expect(of(led, 'C11').length).toBeGreaterThan(0);
    expect(of(led, 'C2')).toEqual([]);
    expect(of(k.board(), 'C11')).toEqual([]);
  });
});

// The route helper's drop of a bulk cap's pad: right beside the pad (within BULK_CAP_STUB of its
// edge), in the courtyard's margin where the end beyond it is crowded. Issue #409, point 3.
describe('drop vias of a bulk cap', () => {
  /** C11 (`cap`) on +3V3 (its own In2.Cu plane, 3 A) and GND, at the board's right edge: nothing beyond its pad 2. */
  const atEdge = (cap: Record<string, string> = { capacitance: '220uF', voltage: '16V' }, part = 'generic:CP', ops: unknown[] = []) => {
    const k = bulk([THREE_A, { op: 'set_plane', layer: 'In2.Cu', net: '+3V3' }], cap, part);
    ok(k, [{ op: 'place', ref: 'C11', x_mm: 30, y_mm: 20, rot: 0 }, ...ops]);
    return k;
  };
  /** Each of C11's pads: the nearest via of its net, and how far that via's centre lies off the pad's edge (mm). */
  const drops = (b: BoardView, ref = 'C11') =>
    b.parts
      .find((p) => p.refdes === ref)!
      .pads.map((pad) => {
        const off = (v: { x: number; y: number }) => Math.hypot(Math.max(Math.abs(v.x - pad.x) - pad.w / 2, 0), Math.max(Math.abs(v.y - pad.y) - pad.h / 2, 0));
        const via = b.vias.filter((v) => v.netId === pad.netId).sort((x, y) => off(x) - off(y))[0]!;
        return { pad: pad.number, via, stub: Math.round(off(via) * 100) / 100 };
      });
  // (one via for 3 A is DRC.VIA_CURRENT's: more vias are add_vias')
  const errors = (b: BoardView) => b.diagnostics.filter((x) => x.severity === 'error' && x.code.startsWith('DRC.') && !CURRENT.includes(x.code));

  it('puts a 220 µF cap’s drop via right beside its pad where the end beyond it is crowded (was 3.85 mm off it)', () => {
    const k = atEdge();
    const b = routed(k);
    const c = b.parts.find((p) => p.refdes === 'C11')!;
    // pad 2 ends 0.55 mm from the board's edge: its drop used to go round the courtyard, 3.85 mm off the pad
    expect(c.pads[1]!.x + c.pads[1]!.w / 2).toBeGreaterThan(b.outline.w - 1);
    for (const d of drops(b)) expect(d.stub, `C11.${d.pad}`).toBeLessThanOrEqual(1);
    // no stub DRC.BULK_CAP_VIAS names (only the count the current wants, add_vias' part)
    expect(of(b, 'C11').map((x) => x.message)).not.toContainEqual(expect.stringMatching(/stub|no via/));
    expect(errors(b)).toEqual([]);
  });

  it('leaves a 100 nF cap’s drops to the land-pattern rule as before', () => {
    const k = atEdge({ capacitance: '100nF', voltage: '25V', package: '0402' }, 'generic:C');
    const b = routed(k);
    const cy = b.parts.find((p) => p.refdes === 'C11')!.courtyard;
    const r = b.rules.viaPad / 2;
    for (const d of drops(b)) expect(d.via.x > cy.x - r && d.via.x < cy.x + cy.w + r && d.via.y > cy.y - r && d.via.y < cy.y + cy.h + r, `C11.${d.pad}`).toBe(false);
    expect(errors(b)).toEqual([]);
  });

  it('falls back to the old drop where vias may not stand beside the pad', () => {
    // a keep-out for vias over the courtyard's margin round pad 2 (in the part's frame: pad 2 at +3.25, 0)
    const k = atEdge(undefined, undefined, [{ op: 'add_keepout', name: 'no vias', part: 'C11', rect: { x_mm: -0.5, y_mm: -3.5, width_mm: 6.5, height_mm: 7 }, forbid: ['vias'] }]);
    const b = routed(k);
    const d = drops(b)[1]!;
    expect(d.stub).toBeGreaterThan(1);
    expect(errors(b)).toEqual([]);
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    ok(k, [
      { op: 'set_board', board: 'LED board', layers: 4 },
      { op: 'add_part', part: 'generic:CP', refdes: 'C11', params: { capacitance: '220uF', voltage: '10V' }, sheet: 'LED' },
      { op: 'connect', pins: ['C11.1'], net: '+3V3' },
      { op: 'connect', pins: ['C11.2'], net: 'GND' },
      THREE_A,
    ]);
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    const w = k.board({}, led).outline.w;
    ok(k, [{ op: 'place', board: 'LED board', ref: 'C11', x_mm: w, y_mm: 6, rot: 0 }]);
    const b = routed(k, 'LED board');
    const c = b.parts.find((p) => p.refdes === 'C11')!;
    expect(c.pads[1]!.x + c.pads[1]!.w / 2).toBeGreaterThan(b.outline.w - 1);
    expect(drops(b)[1]!.stub).toBeLessThanOrEqual(1);
    expect(errors(b)).toEqual([]);
    // the main board's bulk cap (C2, 47 µF on the 3 A rail) drops as close; each board its own
    const main = routed(k, 'Main');
    const pads = bulkCapPads(main, bulkCaps(k.draftDesign(), main));
    expect(pads.map((x) => `${x.part.refdes}.${x.pad.number}`)).toEqual(['C2.2']);
    for (const x of pads) expect(x.stub).toBeLessThanOrEqual(1);
  });
});

// get_net plane_vias.power_pads: the other pads a rail's current flows through (an inductor's pads,
// a regulator's power input and output pins, a connector's supply pins), each with its vias to the
// plane and the count its net's max_current wants. Listed only: no check of its own. Issue #409, point 1.
describe('get_net plane_vias.power_pads', () => {
  type PowerPads = { plane_vias: { power_pads?: { pad: string; part: string; vias: number; stub_mm?: number; for_a: number; wants: number; short?: boolean }[] } };
  /** The buck on 4 layers with `net` on In2.Cu, routed. */
  const onPlane = (net: string, ops: unknown[] = []) => {
    const k = buck();
    ok(k, [{ op: 'set_board', layers: 4 }, { op: 'set_net', net: '+12V', max_current: 2 }, { op: 'set_plane', layer: 'In2.Cu', net }, ...ops]);
    routed(k);
    return k;
  };
  const listed = (k: Kernel, net: string) => (k.query({ op: 'get_net', net }) as PowerPads).plane_vias.power_pads;

  it('lists the inductor’s pad on a 2 A rail with its via count and the count wanted', () => {
    const k = onPlane('+3V3');
    expect(listed(k, '+3V3')).toEqual([expect.objectContaining({ pad: 'L1.2', part: 'inductor', vias: 1, for_a: 2, wants: 3, short: true })]);
    expect(listed(k, '+3V3')![0]!.stub_mm).toBeLessThanOrEqual(1);
    // the bulk caps stay in their own list; no new check
    expect(k.board().diagnostics.map((x) => x.code)).not.toContain('DRC.POWER_PAD_VIAS');
  });

  it('lists the regulator’s input pin; the connector’s supply pin is a candidate, but a through-hole one sits in the plane already', () => {
    const k = onPlane('+12V');
    const b = k.board();
    expect(powerPads(k.draftDesign(), b).map((x) => `${x.ref}.${x.pad} ${x.kind}`).sort()).toEqual(['J1.1 connector', 'L1.2 inductor', 'U1.2 regulator']);
    const pads = listed(k, '+12V')!;
    expect(pads).toEqual([expect.objectContaining({ pad: 'U1.2', part: 'regulator', vias: 1, for_a: 2, wants: 3, short: true })]);
    const j1 = b.parts.find((p) => p.refdes === 'J1')!;
    expect(padDrop(b, j1, j1.pads[0]!, 3)).toBeUndefined();
    // the regulator's ground pin is not one of them (GND has no max_current here)
    expect(listed(k, 'GND')).toBeUndefined();
  });

  it('lists nothing on a net without max_current', () => {
    expect(listed(onPlane('+3V3', [{ op: 'set_net', net: '+3V3', max_current: null }]), '+3V3')).toBeUndefined();
    expect(listed(onPlane('+12V', [{ op: 'set_net', net: '+12V', max_current: null }]), '+12V')).toBeUndefined();
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    ok(k, [
      { op: 'set_board', board: 'Main', layers: 4 },
      { op: 'set_board', board: 'LED board', layers: 4 },
      { op: 'set_plane', board: 'Main', layer: 'In2.Cu', net: '+3V3' },
      { op: 'set_plane', board: 'LED board', layer: 'In2.Cu', net: '+3V3' },
    ]);
    const main = routed(k, 'Main');
    const led = routed(k, 'LED board');
    const of = (b: BoardView) => powerPads(k.draftDesign(), b).map((x) => `${x.ref}.${x.pad}`).sort();
    expect(of(main)).toEqual(['J2.1', 'L1.2']);
    expect(of(led)).toEqual(['J3.1']);
    // get_net gives the facts of the board of the net's first pin: the main board's pads only
    k.board({}, resolveBoard(k.draftDesign(), 'Main').id);
    expect((k.query({ op: 'get_net', net: '+3V3' }) as { board_facts_for?: string }).board_facts_for).toBe('Main');
    expect(listed(k, '+3V3')!.map((x) => x.pad)).toEqual(['L1.2']);
  });
});
