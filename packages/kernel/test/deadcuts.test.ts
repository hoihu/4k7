import { describe, expect, it } from 'vitest';
import { insidePolygon, zoneContains, type BoardPad, type BoardPart, type BoardRules, type Track, type Zone } from '@4k7/schema';
import { route } from '../src/router.ts';

// GND poured on F.Cu, its pad at the left; a wall of other nets' copper at x 12–16 leaves the right
// of the board an island of the pour that touches nothing of GND (dead copper, cut out)
const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const pad = (number: string, x: number, y: number, w: number, h: number, netId: string): BoardPad => ({ number, x, y, w, h, shape: 'rect', layers: ['F.Cu'], netId });
const part = (refdes: string, pads: BoardPad[]): BoardPart => ({ componentId: refdes, refdes, x: 0, y: 0, rot: 0, pads, courtyard: { x: 0, y: 0, w: 1, h: 1 } }) as unknown as BoardPart;
const track = (netId: string, pts: number[], width = 0.25): Track => ({ netId, layer: 'F.Cu', width, pts });
const gnd = part('G', [pad('1', 4, 5, 1, 1, 'GND')]);
const board = (parts: BoardPart[], tracks: Track[], rules = RULES) => route({ outline: { w: 20, h: 10 }, layers: ['F.Cu'], rules, parts: [...parts, gnd], powerNets: new Set(), planes: [{ netId: 'GND', layer: 'F.Cu' }], keep: { tracks, vias: [] } } as never);
const pour = (r: ReturnType<typeof route>) => r.zones.find((z) => z.netId === 'GND')!;
// a row of 13 pads 0.45 mm wide (a TSSOP's side), each on its own net
const row = Array.from({ length: 13 }, (_, k) => pad(String(k + 1), 14.03, 0.47 + k * 0.7333, 1.6, 0.45, `N${k}`));
// a track from the top edge to the bottom, with a 45° run
const diagonal = (width: number, clearance: number) =>
  board([part('P', [pad('1', 12, 0.5, 2 * width, 2 * width, 'A'), pad('2', 16, 9.5, 2 * width, 2 * width, 'A')])], [track('A', [12, 0.5, 12, 2.5, 16, 6.5, 16, 9.5], width)], { ...RULES, clearance, track: width });

/** The pour's pieces of copper: the area (mm²) of each outline that lies in no other (a hole's island counts too), biggest first. */
function pieces(z: Zone) {
  const area = (p: number[]) => Math.abs(p.reduce((s, _, i) => (i % 2 ? s : s + p[i]! * p[(i + 3) % p.length]! - p[(i + 2) % p.length]! * p[i + 1]!), 0)) / 2;
  const outer = z.polys.filter((p) => z.polys.filter((q) => q !== p && insidePolygon(q, p[0]!, p[1]!) > 0).length % 2 === 0);
  return outer.map(area).sort((a, b) => b - a);
}

describe('dead pour islands', () => {
  it('are left out whole: no slivers beside a row of pads or along a diagonal track', () => {
    // (before the pours were polygons: 0.07 mm strips beside each pad, a row of 0.04 mm specks along the track, a 0.15 mm strip at 0.1 mm rules)
    for (const r of [board([part('U', row)], []), diagonal(0.25, 0.2), diagonal(0.1, 0.1)]) {
      const z = pour(r);
      expect(z.removed).toMatchObject({ islands: 1 });
      expect(z.removed!.at.x).toBeGreaterThan(14);
      // the kept fill, left of the wall, and nothing else
      expect(pieces(z)).toHaveLength(1);
      expect(zoneContains(z, 2, 5)).toBe(true);
      for (let y = 0.6; y < 10; y += 0.1) for (let x = 16.5; x < 19.5; x += 0.1) expect(zoneContains(z, x, y)).toBe(false);
    }
  });
});
