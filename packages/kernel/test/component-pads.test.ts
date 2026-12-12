import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_component gives a part's pads: where they land at a pose, else where they are (issue #412; docs/design/ops-api.md). */

type Pad = { pad: string; name?: string; net: string | null; x_mm: number; y_mm: number };
type Answer = { pads: Pad[]; pads_frame: string; error?: string; code?: string };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const get = (k: Kernel, q: Record<string, unknown>) => k.query({ op: 'get_component', ...q }) as Answer;
const pad = (a: Answer, n: string) => a.pads.find((p) => p.pad === n)!;
const boardPads = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!.pads;

describe('get_component: pad positions', () => {
  it('a parked part without a pose: offsets from its centre at rot 0, with nets', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'park', refs: ['R1'] }]);
    const a = get(k, { ref: 'R1' });
    expect(a.pads_frame).toMatch(/centre at rot 0/);
    const [p1, p2] = [pad(a, '1'), pad(a, '2')];
    // a two-pin part at rot 0: pad 1 left of the centre, pad 2 right, symmetric
    expect(p1.x_mm).toBeLessThan(0);
    expect(p2.x_mm).toBeCloseTo(-p1.x_mm, 3);
    expect(p1.y_mm).toBe(0);
    const nets = k.query({ op: 'get_component', ref: 'R1' }) as { pins: { pin: string; net: string | null }[] };
    expect(p1.net).toBe(nets.pins.find((p) => p.pin === '1')!.net);
  });

  it('a pose: absolute pad centres, turned clockwise with rot; bottom mirrors first', () => {
    const k = buck();
    const at0 = get(k, { ref: 'R1', rot: 0, x_mm: 0, y_mm: 0 });
    const a = pad(at0, '1').x_mm;
    const at90 = get(k, { ref: 'R1', x_mm: 10, y_mm: 20, rot: 90 });
    expect(at90.pads_frame).toMatch(/x 10, y 20, rot 90/);
    // clockwise with y down: the left pad goes to the top
    expect(pad(at90, '1')).toMatchObject({ x_mm: 10, y_mm: 20 + a });
    expect(pad(at90, '2')).toMatchObject({ x_mm: 10, y_mm: 20 - a });
    const bottom = get(k, { ref: 'R1', x_mm: 10, y_mm: 20, rot: 0, side: 'bottom' });
    expect(pad(bottom, '1')).toMatchObject({ x_mm: 10 - a, y_mm: 20 });
  });

  it('a placed part without a pose: where its pads are now, as the board has them', () => {
    const k = buck();
    ok(k, [{ op: 'place', ref: 'R1', x_mm: 12, y_mm: 9, rot: 270 }]);
    const a = get(k, { ref: 'R1' });
    expect(a.pads_frame).toMatch(/on the board now/);
    for (const p of boardPads(k.board(), 'R1')) expect(pad(a, p.number)).toMatchObject({ x_mm: p.x, y_mm: p.y });
  });

  it('an unknown ref is an error as for the other queries', () => {
    expect(get(buck(), { ref: 'R99', rot: 90 })).toMatchObject({ code: 'REF_UNKNOWN' });
  });

  it('several boards: a part on the second board gives its pads on that board', () => {
    const k = twoBoards();
    ok(k, [{ op: 'place', board: 'LED board', ref: 'R4', x_mm: 8, y_mm: 6, rot: 90 }]);
    const a = get(k, { ref: 'R4' });
    const led = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    for (const p of boardPads(led, 'R4')) expect(pad(a, p.number)).toMatchObject({ x_mm: p.x, y_mm: p.y });
    expect(pad(a, '2').net).toBe('LED_A');
    const posed = get(k, { ref: 'R4', x_mm: 1, y_mm: 1, rot: 180 });
    expect(pad(posed, '1').x_mm).toBeGreaterThan(1);
  });
});
