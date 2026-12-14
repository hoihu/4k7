import { describe, expect, it } from 'vitest';
import type { BoardView, Zone } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { pourSlivers } from '../src/fabdrc.ts';
import { buck, twoBoards } from './fixtures.ts';

// A pour's copper narrower than the fab etches (a strip between its edge and another net's
// clearance) is dropped from the exact shape the Gerber writes, and DRC.POUR_SLIVER (info) says so.
// Issue #465. See docs/design/fab-rules.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'sliver', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const slivers = (b: BoardView) => b.diagnostics.filter((d) => d.code === 'DRC.POUR_SLIVER');
/** The GND pour on F.Cu, and the slivers still in its shape against a 0.2 mm minimum. */
const gndPour = (b: BoardView) => b.zones.find((z) => b.netNames[z.netId] === 'GND' && z.layer === 'F.Cu')!;
const left = (b: BoardView) => [...pourSlivers([gndPour(b)], 0.2).values()].flatMap((f) => f.slivers);
/**
 * A track of `net` (0.25 wide, 0.2 clearance: cut from y − 0.325 to y + 0.325) along y, and a GND pour
 * on F.Cu whose top edge is `strip` above that cut: a strip that wide is left above the track. The
 * pour is 3 mm deep, so its bottom edge stays clear of the buck's pads.
 */
const trackUnderPourEdge = (net: string, x0: number, x1: number, y: number, strip: number, board?: string) => {
  const on = board ? { board } : {};
  return [
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
    { op: 'erase_copper', all: true, ...on },
    { op: 'draw_track', net, from: [x0, y], to: [x1, y], ...on },
    { op: 'set_plane', layer: 'F.Cu', net: 'GND', rect: { x_mm: x0 - 1, y_mm: y - 0.325 - strip, width_mm: x1 - x0 + 2, height_mm: 3 }, ...on },
  ];
};

describe('DRC.POUR_SLIVER: pour copper narrower than the fab makes is dropped', () => {
  it('drops a 0.1 mm strip of the GND pour above another net\'s track (Eurocircuits 4C: 0.2 mm) and says so, not a 0.4 mm one', () => {
    const k = buck();
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    const b = k.board();
    const [x, ...rest] = slivers(b);
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ severity: 'info', entities: ['net:GND'] });
    expect(x!.at!.y).toBeCloseTo(4.625, 1);
    expect(x!.at!.x).toBeGreaterThan(2);
    expect(x!.at!.x).toBeLessThan(10);
    expect(x!.message).toMatch(/^The GND pour on F\.Cu had a sliver of copper narrower than Eurocircuits makes \(0\.2 mm\); it is left out of the pour and its Gerber \(the biggest about 0\.1\d* mm wide near /);
    expect(left(b)).toEqual([]);
    // the same pour without a fab profile: the shape gains only cuts over the strip (y 4.575 to 4.675, along the track and its round ends)
    const bare = buck();
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    const was = gndPour(bare.board()).shape!;
    const now = gndPour(b).shape!;
    expect(now.cuts.slice(0, was.cuts.length)).toEqual(was.cuts);
    const added = now.cuts.slice(was.cuts.length);
    expect(added.length).toBeGreaterThan(0);
    for (const c of added) {
      if (c.k !== 'rect') throw new Error(c.k);
      expect(c.y).toBeGreaterThan(4.575 - 0.06);
      expect(c.y + c.h).toBeLessThan(4.675 + 0.06);
      expect(c.x).toBeGreaterThan(1.6);
      expect(c.x + c.w).toBeLessThan(10.4);
    }

    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    const wide = k.board();
    expect(slivers(wide)).toEqual([]);
    expect(gndPour(wide).shape).toEqual(gndPour(bare.board()).shape);
  });

  it('is left as it is without a fab profile, and a profile that makes 0.1 mm keeps the 0.1 mm strip', () => {
    const k = buck();
    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    const bare = k.board();
    expect(slivers(bare)).toEqual([]);
    expect(left(bare)).toHaveLength(1);
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/8C' });
    const fine = k.board();
    expect(slivers(fine)).toEqual([]);
    expect(gndPour(fine).shape).toEqual(gndPour(bare).shape);
  });

  it('the routed boards with a fab profile have no slivers', () => {
    for (const preset of ['jlcpcb/2l-1oz', 'eurocircuits/4C']) {
      const k = buck();
      ok(k, { op: 'set_fab_profile', preset }, { op: 'route' });
      expect(k.board().zones.length).toBeGreaterThan(0);
      expect(slivers(k.board())).toEqual([]);
    }
  });

  it('holds on the second board of a design: the LED board\'s pour', () => {
    const k = twoBoards();
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('LED_A', 3, 8, 4, 0.1, 'LED board'));
    expect(slivers(k.board())).toEqual([]);
    const led = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    expect(slivers(led).map((d) => d.message)).toEqual([expect.stringMatching(/^The GND pour on F\.Cu had a sliver .* left out/)]);
    expect(left(led)).toEqual([]);
  });

  it('measures the gap between two cuts at any angle: 0.06 mm is a sliver, 0.2 mm (the minimum) is not', () => {
    // two 0.65 mm wide cuts 6 mm long through the middle of a 10 mm square pour, `gap` apart
    const pour = (deg: number, gap: number): Zone => {
      const [ux, uy] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
      const line = (o: number) => ({ k: 'stroke' as const, pts: [5 - 3 * ux - o * uy, 5 - 3 * uy + o * ux, 5 + 3 * ux - o * uy, 5 + 3 * uy + o * ux], w: 0.65 });
      return { netId: 'gnd', layer: 'F.Cu', rects: [], shape: { outline: [0, 0, 10, 10], cuts: [line(-(0.65 + gap) / 2), line((0.65 + gap) / 2)], adds: [] } };
    };
    const found = (z: Zone) => pourSlivers([z], 0.2).get(z)?.slivers ?? [];
    for (let deg = 0; deg < 180; deg += 7.5) {
      const [x, ...rest] = found(pour(deg, 0.06));
      expect(rest, `${deg}°`).toEqual([]);
      expect(x!.wide, `${deg}°`).toBeGreaterThan(0.04);
      expect(x!.wide, `${deg}°`).toBeLessThan(0.09);
      expect([Math.round(x!.x * 1000) / 1000, Math.round(x!.y * 1000) / 1000], `${deg}°`).toEqual([5, 5]);
      expect(found(pour(deg, 0.2)), `${deg}°`).toEqual([]);
    }
  });
});
