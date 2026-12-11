import { describe, expect, it } from 'vitest';
import type { Design } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// get_copper on the router's copper: listed read-only, by the ids set_copper_mode drawn keep: true
// would give it, without taking it over; and DRC.FAB_HOLE_SPACING located (where, which vias).
// See docs/design/layout.md.
type T = { id: string; net: string; layer: string; width: number; pts: [number, number][] };
type V = { id?: string; group?: string; net: string; at: [number, number]; drill: number; size: number };
type Copper = { copper: string; tracks: T[]; vias: V[]; total: { tracks: number; vias: number }; more?: string };

const ops = (k: Kernel, ...o: unknown[]) => k.transact({ summary: 'test', ops: o as never });

/** Route a board as the app does: the route step, then its copper kept with the design. */
function route(k: Kernel, board?: string) {
  const r = ops(k, { op: 'route', ...(board ? { board } : {}) });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  const id = board ? resolveBoard(k.draftDesign(), board).id : undefined;
  const c = k.board({}, id).newCopper;
  if (c) k.keepCopper(c);
  return k.board({}, id);
}

describe('get_copper on the router\'s copper', () => {
  it('lists the tracks and vias with id, net, layer and points, filtered by nets and rect, and takes nothing over', () => {
    const k = buck();
    const b = route(k);
    expect(b.tracks.length).toBeGreaterThan(0);
    const all = k.query({ op: 'get_copper' }) as Copper;
    expect(all.copper).toMatch(/router/);
    expect(all.copper).toMatch(/set_copper_mode drawn/);
    expect(all.total).toEqual({ tracks: b.tracks.length, vias: b.vias.length });
    expect(all.tracks.length + all.vias.length).toBeGreaterThan(0);
    for (const t of all.tracks) expect(t).toMatchObject({ id: expect.stringMatching(/^t\d+$/), net: expect.any(String), layer: expect.any(String), width: expect.any(Number) });
    expect(all.tracks[0]!.pts.length).toBeGreaterThanOrEqual(2);
    // filtered by net and rect as drawn copper is
    const gnd = k.query({ op: 'get_copper', nets: ['GND'] }) as Copper;
    expect(gnd.tracks.length).toBeGreaterThan(0);
    expect(gnd.tracks.every((t) => t.net === 'GND') && gnd.vias.every((v) => v.net === 'GND')).toBe(true);
    const t0 = gnd.tracks[0]!;
    const [x, y] = t0.pts[0]!;
    const near = k.query({ op: 'get_copper', nets: ['GND'], rect: { x_mm: x - 0.5, y_mm: y - 0.5, width_mm: 1, height_mm: 1 } }) as Copper;
    expect(near.tracks.map((t) => t.id)).toContain(t0.id);
    expect(near.tracks.length).toBeLessThanOrEqual(gnd.tracks.length);
    // nothing taken over: still the router's copper, the same answer again
    expect(k.draftDesign().board?.drawn).toBeUndefined();
    expect(k.query({ op: 'get_copper' })).toEqual(all);
    // the ids are the ones the takeover gives
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: true }).status).toBe('ok');
    const drawn = k.query({ op: 'get_copper' }) as { tracks: T[]; vias: V[] };
    expect(drawn.tracks.map((t) => [t.id, t.net, t.pts])).toEqual(all.tracks.map((t) => [t.id, t.net, t.pts]));
    expect(drawn.vias.map((v) => [v.id, v.at])).toEqual(all.vias.filter((v) => v.id).map((v) => [v.id, v.at]));
  });

  it('per board on two boards: the LED board\'s copper, not the main board\'s', () => {
    const k = twoBoards();
    route(k, 'LED board');
    const led = k.query({ op: 'get_copper', board: 'LED board' }) as Copper;
    expect(led.tracks.length).toBeGreaterThan(0);
    expect(led.tracks.some((t) => t.net === 'LED_A')).toBe(true);
    expect(led.tracks.every((t) => ['LED_A', '+3V3', 'GND'].includes(t.net))).toBe(true);
    expect(k.query({ op: 'get_copper', nets: ['LED_A'] })).toEqual(k.query({ op: 'get_copper', board: 'LED board', nets: ['LED_A'] }));
    const main = k.query({ op: 'get_copper', board: 'Main', nets: ['LED_A'] }) as Copper;
    expect(main.tracks).toEqual([]);
  });
});

describe('DRC.FAB_HOLE_SPACING says where', () => {
  /** The buck routed for JLCPCB, then one router via doubled 0.028 mm off (as the issue found them). */
  function tight() {
    const k = buck();
    expect(ops(k, { op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz' }).status).toBe('ok');
    route(k);
    const d = k.draftDesign();
    const c = d.board!.copper!;
    const v = c.vias.find((x) => !x.group) ?? { netId: Object.values(d.nets).find((n) => n.name === 'GND')!.id, x: 20, y: 10, drill: 0.3, pad: 0.6 };
    const m = new Kernel();
    m.load({ ...d, board: { ...d.board!, copper: { ...c, vias: [...c.vias, v.x === 20 ? v : null, { ...v, y: v.y + 0.028 }].filter((x) => !!x) } } } as Design);
    return { k: m, v };
  }

  it('names both holes with their positions and ids, at the spot; get_diagnostics lists it by its code', () => {
    const { k, v } = tight();
    const y2 = Math.round((v.y + 0.028) * 1000) / 1000;
    const f = k.board().diagnostics.filter((x) => x.code === 'DRC.FAB_HOLE_SPACING' && x.message.includes(`at ${v.x}, ${y2}`));
    expect(f.length, JSON.stringify(k.board().diagnostics.filter((x) => x.code === 'DRC.FAB_HOLE_SPACING'))).toBe(1);
    expect(f[0]!.message).toContain(`at ${v.x}, ${v.y}`);
    expect(f[0]!.at!.x).toBeCloseTo(v.x, 6);
    expect(f[0]!.at!.y).toBeCloseTo(v.y + 0.014, 6);
    // the ids the listing gives these two vias
    const listed = (k.query({ op: 'get_copper', rect: { x_mm: v.x - 0.1, y_mm: v.y - 0.1, width_mm: 0.2, height_mm: 0.2 } }) as Copper).vias;
    expect(listed.length).toBe(2);
    for (const x of listed) {
      expect(f[0]!.message).toContain(`via ${x.id} (${x.net})`);
      expect(f[0]!.entities).toContain(x.id);
    }
    const diags = k.query({ op: 'get_diagnostics', code: 'DRC.FAB_HOLE_SPACING' }) as { diagnostics: { message: string }[] };
    expect(diags.diagnostics.some((x) => x.message === f[0]!.message), JSON.stringify(diags)).toBe(true);
  });

  it('names a via group by its id', () => {
    const k = buck();
    expect(ops(k, { op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz' }, { op: 'add_vias', kind: 'points', net: 'GND', at: [{ x_mm: 3, y_mm: 3 }, { x_mm: 3, y_mm: 3.4 }] }).status).toBe('ok');
    route(k);
    const f = k.board().diagnostics.find((x) => x.code === 'DRC.FAB_HOLE_SPACING' && x.message.includes('at 3, 3.4'));
    expect(f, JSON.stringify(k.board().diagnostics.map((x) => x.message))).toBeDefined();
    const g = k.board().viaGroups[0]!.id;
    expect(f!.message).toContain(`group ${g}`);
    expect(f!.entities).toContain(g);
  });
});
