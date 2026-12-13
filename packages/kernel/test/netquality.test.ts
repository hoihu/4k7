import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_net_quality: per net, how well its copper is drawn (docs/design/ops-api.md). */
type Net = { net: string; length_mm: number; detour?: number; vias: number; bends: number; short_pieces: number; staircases: number; findings: Record<string, number> };
type Answer = { error?: string; code?: string; board?: string; nets: Net[]; more?: string };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const nq = (k: Kernel, q: object = {}) => k.query({ op: 'get_net_quality', ...q } as never) as Answer;

// buck: U1.SS (11.2, 12.91) to C3.1 (10.6, 14.8) drawn straight; U1.COMP (16.5, 11.64) to R3.1
// (18.5, 11.1) drawn the long way: a 0.06 mm jog, down to a via, across on B.Cu, a via, up to the pad
const drawn = () => {
  const k = buck();
  ok(k, [
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
    { op: 'draw_track', from: 'U1.SS', to: 'C3.1', via: [[11.2, 14.8]] },
    { op: 'draw_via', net: 'COMP', at: [17.5, 14] },
    { op: 'draw_via', net: 'COMP', at: [18.5, 14] },
  ]);
  ok(k, [
    { op: 'draw_track', from: 'U1.COMP', to: 'v2', via: [[16.9, 11.64], [16.9, 11.7], [17.5, 12.3]] },
    { op: 'draw_track', from: 'v2', to: 'v3', layer: 'B.Cu' },
    { op: 'draw_track', from: 'v3', to: 'R3.1' },
  ]);
  return k;
};

describe('get_net_quality', () => {
  it('gives each net its length, detour, vias, bends, short pieces and findings, worst first', () => {
    const k = drawn();
    const out = nq(k);
    expect(out.error).toBeUndefined();
    // supplies are left out by default
    expect(out.nets.map((n) => n.net)).toEqual(['COMP', 'SS']);
    const [comp, ss] = out.nets as [Net, Net];
    expect(ss).toMatchObject({ vias: 0, bends: 1, short_pieces: 0, staircases: 0, findings: {} });
    expect(ss.length_mm).toBeCloseTo(0.6 + 1.89, 2);
    expect(ss.detour).toBeCloseTo((0.6 + 1.89) / Math.hypot(0.6, 1.89), 2);
    expect(comp).toMatchObject({ vias: 2, short_pieces: 1, staircases: 0 });
    expect(comp.findings['DRAW.JOG']).toBe(1);
    // 0.4 + 0.06 + 0.6√2 + 1.7 on F.Cu, 1 on B.Cu, 2.9 up to R3.1, over the 2.07 mm straight line
    const len = 0.4 + 0.06 + 0.6 * Math.SQRT2 + 1.7 + 1 + 2.9;
    expect(comp.length_mm).toBeCloseTo(len, 2);
    expect(comp.detour).toBeCloseTo(len / Math.hypot(2, 0.54), 1);
    // right, down, diagonal, down to the via; the B.Cu piece and the way up are straight
    expect(comp.bends).toBe(3);
  });

  it('keeps to the nets asked for, supplies too; an unknown net is an error', () => {
    const k = drawn();
    expect(nq(k, { nets: ['SS'] }).nets.map((n) => n.net)).toEqual(['SS']);
    // (+3V3 has no copper yet: nothing to fault, after SS's detour)
    expect(nq(k, { nets: ['SS', '+3V3'] }).nets).toMatchObject([{ net: 'SS' }, { net: '+3V3', length_mm: 0, vias: 0 }]);
    expect(nq(k, { nets: ['SSS'] })).toMatchObject({ code: 'NET_UNKNOWN', candidates: expect.arrayContaining(['SS']) });
  });

  it("reads the router's copper too", () => {
    const k = buck();
    ok(k, [{ op: 'route' }]);
    const out = nq(k);
    expect(out.nets.length).toBeGreaterThan(0);
    expect(out.nets.every((n) => n.length_mm > 0 && (n.detour ?? 1) >= 0.99)).toBe(true);
  });

  it('on a design of several boards: one board at a time', () => {
    const k = twoBoards();
    ok(k, [
      { op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false },
      { op: 'draw_track', from: 'R4.2', to: 'D2.A' },
    ]);
    const led = nq(k, { board: 'LED board' });
    expect(led.board).toBe('LED board');
    expect(led.nets.map((n) => n.net)).toEqual(['LED_A']);
    // a net names its board; nothing named on several boards: which board must be said
    expect(nq(k, { nets: ['LED_A'] }).board).toBe('LED board');
    expect(nq(k, { board: 'Main' }).nets.some((n) => n.net === 'LED_A')).toBe(false);
    expect(nq(k)).toMatchObject({ code: 'BOARD_AMBIGUOUS' });
  });
});
