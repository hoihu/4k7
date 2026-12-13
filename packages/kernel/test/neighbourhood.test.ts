import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_neighbourhood: what is next to a pad, track, via or point (docs/design/ops-api.md). */
type Item = { kind: string; id?: string; ref?: string; net?: string; layer?: string; dir: string; dist_mm: number };
type Answer = { error?: string; code?: string; candidates?: string[]; board?: string; centre: Record<string, unknown>; items: Item[]; more?: string };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const nb = (k: Kernel, q: object) => k.query({ op: 'get_neighbourhood', ...q } as never) as Answer;

// buck: C3 at (10.6, 15.5) turned 90°, its pad 1 (SS) at (10.6, 14.8), U1's courtyard ends 0.53 mm above it
const drawn = () => {
  const k = buck();
  ok(k, [
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
    { op: 'draw_track', from: 'U1.SS', to: 'C3.1' },
    { op: 'draw_via', net: 'GND', at: [12.6, 14.8] },
  ]);
  return k;
};

describe('get_neighbourhood', () => {
  it('lists the track on a pad, a via of another net and a courtyard nearby, with direction, distance and net, nearest first', () => {
    const k = drawn();
    const out = nb(k, { ref: 'C3', pad: '1', layer: 'F.Cu' });
    expect(out.error).toBeUndefined();
    expect(out.centre).toMatchObject({ pad: 'C3.1', net: 'SS' });
    const by = (kind: string) => out.items.find((i) => i.kind === kind)!;
    // the track ends on the pad and leaves it towards U1, above
    expect(by('track')).toMatchObject({ id: 't1', net: 'SS', layer: 'F.Cu', dist_mm: 0 });
    expect(['N', 'NE']).toContain(by('track').dir);
    // the via 2 mm to the east, centre to centre: edge to edge, less the pad's half width and the via's radius
    const via = by('via');
    expect(via).toMatchObject({ id: 'v2', net: 'GND', dir: 'E' });
    const size = (k.query({ op: 'get_copper' }) as { vias: { size: number }[] }).vias[0]!.size;
    expect(via.dist_mm).toBeCloseTo(2 - 0.95 / 2 - size / 2, 3);
    expect(out.items.find((i) => i.kind === 'courtyard' && i.ref === 'U1')).toMatchObject({ dir: 'N', dist_mm: 0.531 });
    expect(out.items.find((i) => i.ref === 'C3.2')).toMatchObject({ kind: 'pad', net: 'GND', dir: 'S', dist_mm: 0.8 });
    // the pad itself and its own part's courtyard are not listed; sorted by distance
    expect(out.items.some((i) => i.ref === 'C3.1' || (i.kind === 'courtyard' && i.ref === 'C3'))).toBe(false);
    const d = out.items.map((i) => i.dist_mm);
    expect(d).toEqual([...d].sort((a, b) => a - b));
    // the same pad named as "C3.1", or its pin's name
    expect(nb(k, { ref: 'C3.1', layer: 'F.Cu' }).items).toEqual(out.items);
    expect(nb(k, { ref: 'U1', pad: 'SS', layer: 'F.Cu' }).centre).toMatchObject({ pad: 'U1.4' });
  });

  it('keeps to r_mm', () => {
    const k = drawn();
    const near = nb(k, { ref: 'C3', pad: '1', r_mm: 1, layer: 'F.Cu' });
    expect(near.items.every((i) => i.dist_mm <= 1)).toBe(true);
    expect(near.items.some((i) => i.kind === 'via')).toBe(false);
    expect(near.items.some((i) => i.kind === 'courtyard' && i.ref === 'U1')).toBe(true);
    expect(k.query({ op: 'get_neighbourhood', ref: 'C3', pad: '1', r_mm: 11 } as never)).toHaveProperty('error');
  });

  it('a via or track by id is a centre too; an unknown part, pad or id is an error as in the other queries', () => {
    const k = drawn();
    const v = nb(k, { id: 'v2', layer: 'F.Cu' });
    expect(v.centre).toMatchObject({ via: 'v2', net: 'GND' });
    expect(v.items.find((i) => i.ref === 'C3.1')).toMatchObject({ dir: 'W' });
    expect(nb(k, { id: 't1' }).items.find((i) => i.ref === 'C3.2')?.net).toBe('GND');
    expect(nb(k, { ref: 'C33', pad: '1' })).toMatchObject({ code: 'REF_UNKNOWN', candidates: expect.arrayContaining(['C3']) });
    expect(nb(k, { ref: 'C3', pad: '9' })).toMatchObject({ code: 'PIN_UNKNOWN' });
    expect(nb(k, { id: 'v9' })).toMatchObject({ code: 'REF_UNKNOWN' });
    expect(nb(k, {})).toHaveProperty('error');
  });

  it('lists at most 40, then says how many more', () => {
    const k = drawn();
    ok(k, Array.from({ length: 12 }, (_, i) => ({ op: 'draw_via', net: 'GND', at: [2 + i * 1.5, 13] })));
    const out = nb(k, { x_mm: 11, y_mm: 12, r_mm: 10 });
    expect(out.items).toHaveLength(40);
    expect(out.more).toMatch(/^and \d+ more within 10 mm/);
  });

  it('works on the router\'s copper, by the ids get_copper gives it', () => {
    const k = buck();
    ok(k, [{ op: 'route' }]);
    const copper = k.query({ op: 'get_copper' }) as { tracks: { id: string; net: string }[] };
    const t = copper.tracks[0]!;
    const out = nb(k, { id: t.id });
    expect(out.centre).toMatchObject({ track: t.id, net: t.net });
    expect(out.items.length).toBeGreaterThan(0);
    expect(out.items.some((i) => i.kind === 'pad' && i.net === t.net && i.dist_mm === 0)).toBe(true);
  });

  it('on a design of several boards: a point sees only its own board\'s items', () => {
    const k = twoBoards();
    const r4 = nb(k, { ref: 'R4', pad: '1' });
    expect(r4.board).toBe('LED board');
    const at = r4.centre.at as [number, number];
    const led = nb(k, { board: 'LED board', x_mm: at[0], y_mm: at[1], r_mm: 10 });
    const refs = (a: Answer) => new Set(a.items.flatMap((i) => (i.ref ? [i.ref.split('.')[0]!] : [])));
    expect([...refs(led)].sort()).toEqual(expect.arrayContaining(['R4']));
    expect([...refs(led)].every((r) => ['R4', 'D2', 'J3'].includes(r))).toBe(true);
    const main = nb(k, { board: 'Main', x_mm: at[0], y_mm: at[1], r_mm: 10 });
    expect([...refs(main)].some((r) => ['R4', 'D2', 'J3'].includes(r))).toBe(false);
    // a point names no part: which board must be said
    expect(nb(k, { x_mm: at[0], y_mm: at[1] })).toMatchObject({ code: 'BOARD_AMBIGUOUS' });
  });
});
