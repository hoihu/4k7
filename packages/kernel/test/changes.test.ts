import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_changes: what changed on a board since the last look (docs/design/ops-api.md). */
type Answer = { error?: string; code?: string; board?: string; parts?: Record<string, unknown>[]; tracks?: Record<string, unknown>[]; vias?: unknown[]; planes?: unknown[]; findings?: unknown; copper?: string; boards?: Answer[] };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const changes = (k: Kernel, q: object = {}) => k.query({ op: 'get_changes', ...q } as never) as Answer;

describe('get_changes', () => {
  it('lists a moved part and a new track with numbers, then nothing until the next edit', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    changes(k);
    const r3 = k.boardPlacement().parts.find((p) => p.refdes === 'R3')!;
    ok(k, [
      { op: 'place', ref: 'R3', x_mm: r3.x + 2, y_mm: r3.y, rot: 90 },
      { op: 'draw_track', from: 'U1.SS', to: 'C3.1', via: [[11.2, 14.8]] },
    ]);
    const out = changes(k);
    expect(out.error).toBeUndefined();
    expect(out.parts).toEqual([
      { ref: 'R3', change: 'moved, turned', from: { x_mm: r3.x, y_mm: r3.y, rot: r3.rot, side: 'top' }, to: { x_mm: r3.x + 2, y_mm: r3.y, rot: 90, side: 'top' }, moved_mm: 2 },
    ]);
    expect(out.tracks).toHaveLength(1);
    expect(out.tracks![0]).toMatchObject({ change: 'added', net: 'SS', layer: 'F.Cu' });
    expect(out.tracks![0]!.id).toEqual(expect.any(String));
    expect(out.tracks![0]!.length_mm).toBeCloseTo(0.6 + 1.89, 2);
    expect(out.vias).toBeUndefined();
    expect(out.planes).toBeUndefined();
    // a second look with no edit in between: nothing
    expect(changes(k)).toEqual({});
  });

  it('names a removed track and the findings it brings back; since committed reads only the pending change', () => {
    const k = buck();
    ok(k, [
      { op: 'set_copper_mode', mode: 'drawn', keep: false },
      { op: 'draw_track', from: 'U1.SS', to: 'C3.1', via: [[11.2, 14.8]] },
    ]);
    k.accept();
    const id = (changes(k).tracks![0]!.id) as string;
    ok(k, [{ op: 'erase_copper', ids: [id] }]);
    const out = changes(k);
    expect(out).toEqual({
      tracks: [{ change: 'removed', id, net: 'SS', layer: 'F.Cu', width_mm: 0.25, length_mm: 2.49 }],
      findings: { introduced: { 'DRC.UNROUTED': 1 } },
    });
    expect(changes(k, { since: 'committed' }).tracks).toMatchObject([{ change: 'removed', id }]);
    expect(changes(k, { since: 'opened' }).tracks).toBeUndefined();
  });

  it('on a design of several boards: per board, every board without board', () => {
    const k = twoBoards();
    changes(k);
    ok(k, [
      { op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false },
      { op: 'draw_track', from: 'R4.2', to: 'D2.A' },
    ]);
    expect(changes(k, { board: 'Main' })).toEqual({ board: 'Main' });
    const led = changes(k, { board: 'LED board' });
    expect(led.board).toBe('LED board');
    expect(led.tracks).toMatchObject([{ change: 'added', net: 'LED_A' }]);
    expect(led.parts).toBeUndefined();
    // each board's look is its own: both were just read
    expect(changes(k)).toEqual({ boards: [{ board: 'Main' }, { board: 'LED board' }] });
  });
});
