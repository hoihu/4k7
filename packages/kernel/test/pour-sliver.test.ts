import { describe, expect, it } from 'vitest';
import type { BoardView, Zone } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { fabCopperDrc } from '../src/fabdrc.ts';
import { buck, twoBoards } from './fixtures.ts';

// A pour's copper narrower than the fab etches (a strip between its edge and another net's
// clearance) is DRC.POUR_SLIVER, on the exact shape the Gerber writes. Issue #465. See docs/design/fab-rules.md.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'sliver', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};
const slivers = (b: BoardView) => b.diagnostics.filter((d) => d.code === 'DRC.POUR_SLIVER');
/**
 * A track of `net` (0.25 wide, 0.2 clearance: cut from y − 0.325 to y + 0.325) along y, and a GND pour
 * on F.Cu whose top edge is `strip` above that cut: a strip that wide is left above the track.
 */
const trackUnderPourEdge = (net: string, x0: number, x1: number, y: number, strip: number, board?: string) => {
  const on = board ? { board } : {};
  return [
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
    { op: 'erase_copper', all: true, ...on },
    { op: 'draw_track', net, from: [x0, y], to: [x1, y], ...on },
    { op: 'set_plane', layer: 'F.Cu', net: 'GND', rect: { x_mm: x0 - 1, y_mm: y - 0.325 - strip, width_mm: x1 - x0 + 2, height_mm: 4 }, ...on },
  ];
};

describe('DRC.POUR_SLIVER: pour copper narrower than the fab makes', () => {
  it('names a 0.1 mm strip of the GND pour above another net\'s track (Eurocircuits 4C: 0.2 mm), not a 0.4 mm one', () => {
    const k = buck();
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    const [x, ...rest] = slivers(k.board());
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ severity: 'warning', entities: ['net:GND'] });
    expect(x!.at!.y).toBeCloseTo(4.625, 1);
    expect(x!.at!.x).toBeGreaterThan(2);
    expect(x!.at!.x).toBeLessThan(10);
    expect(x!.message).toMatch(/^The GND pour on F\.Cu leaves a sliver of copper about 0\.1\d* mm wide near .*Eurocircuits makes 0\.2 mm at the narrowest/);

    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    expect(slivers(k.board())).toEqual([]);
  });

  it('is not checked without a fab profile, and a profile that makes 0.1 mm passes the 0.1 mm strip', () => {
    const k = buck();
    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    expect(slivers(k.board())).toEqual([]);
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/8C' });
    expect(slivers(k.board())).toEqual([]);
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
    expect(slivers(led).map((d) => d.message)).toEqual([expect.stringMatching(/^The GND pour on F\.Cu leaves a sliver/)]);
  });

  it('measures the gap between two cuts at any angle: 0.06 mm is a sliver, 0.2 mm (the minimum) is not', () => {
    const k = buck();
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'erase_copper', all: true });
    const b = k.board();
    const gnd = Object.keys(b.netNames).find((id) => b.netNames[id] === 'GND')!;
    // two 0.65 mm wide cuts 6 mm long through the middle of a 10 mm square pour, `gap` apart
    const pour = (deg: number, gap: number): Zone => {
      const [ux, uy] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
      const line = (o: number) => ({ k: 'stroke' as const, pts: [5 - 3 * ux - o * uy, 5 - 3 * uy + o * ux, 5 + 3 * ux - o * uy, 5 + 3 * uy + o * ux], w: 0.65 });
      return { netId: gnd, layer: 'F.Cu', rects: [], shape: { outline: [0, 0, 10, 10], cuts: [line(-(0.65 + gap) / 2), line((0.65 + gap) / 2)], adds: [] } };
    };
    const found = (z: Zone) => fabCopperDrc({ ...b, tracks: [], vias: [], zones: [z] }).filter((d) => d.code === 'DRC.POUR_SLIVER');
    for (let deg = 0; deg < 180; deg += 7.5) {
      const [x] = found(pour(deg, 0.06));
      expect(x?.message, `${deg}°`).toMatch(/about 0\.0[4-8]\d* mm wide near 5, 5;/);
      expect(found(pour(deg, 0.2)), `${deg}°`).toEqual([]);
    }
  });
});
