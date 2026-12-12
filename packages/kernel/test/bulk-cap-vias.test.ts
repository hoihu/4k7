import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { bulkCapViaDrc } from '../src/drc.ts';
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
