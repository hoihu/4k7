import { describe, expect, it } from 'vitest';
import { zoneContains, type EditOp, type Zone } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

/**
 * The gap of a split plane: an area plane inside another net's plane keeps at least 0.3 mm from it
 * by default, PLANE.GAP_NARROW names a narrower split, get_board shows the gap and clearance in
 * effect. See docs/design/layout.md.
 */
type Planes = { net: string; layer: string; gap_mm?: number; clearance_mm?: number }[];
const RECT = { x_mm: 4, y_mm: 4, width_mm: 8, height_mm: 6 };

function split(k: Kernel, ops: EditOp[]) {
  const r = k.transact({ summary: 'split', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
}
function route(k: Kernel, board?: string) {
  const r = k.transact({ summary: 'route', ops: [{ op: 'route', ...(board ? { board } : {}) }] });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
}
/** The +3V3 area inside the +12V plane on In2.Cu of the buck, the board's clearance 0.127 mm. */
function buckSplit(style: EditOp[] = []): Kernel {
  const k = buck();
  split(k, [
    { op: 'set_board', layers: 4, clearance_mm: 0.127 },
    { op: 'set_plane', layer: 'In2.Cu', net: '+12V' },
    { op: 'set_plane', layer: 'In2.Cu', net: '+3V3', rect: RECT },
    ...style,
  ]);
  return k;
}
const narrow = (k: Kernel) => k.board().diagnostics.filter((x) => x.code === 'PLANE.GAP_NARROW');
const planes = (k: Kernel, board?: string) => (k.query({ op: 'get_board', ...(board ? { board } : {}) }) as { planes: Planes }).planes;
/**
 * Where the +12V plane's copper ends left and right of the +3V3 area on In2.Cu (x), and where the
 * area's own begins and ends: along rows through the area, the edges nearest its sides.
 */
function edges(k: Kernel) {
  const b = k.board();
  const of = (net: string) => b.zones.find((x) => b.netNames[x.netId] === net && x.layer === 'In2.Cu')!;
  const [x0, x1] = [RECT.x_mm, RECT.x_mm + RECT.width_mm];
  const rows = [5.05, 6.05, 7.05, 8.05, 9.05];
  // the edge of the copper nearest `x` on a row
  const edge = (z: Zone, y: number, x: number) => {
    let best = Infinity;
    for (const p of z.polys) {
      for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
        const [ax, ay, bx, by] = [p[j]!, p[j + 1]!, p[i]!, p[i + 1]!];
        if (ay > y === by > y) continue;
        const at = ax + ((y - ay) * (bx - ax)) / (by - ay);
        if (Math.abs(at - x) < Math.abs(best - x)) best = at;
      }
    }
    return Math.round(best * 1000) / 1000;
  };
  // (a row that meets another net's via in the plane shows its cut: of the rows, the furthest the copper comes)
  return {
    left: Math.max(...rows.map((y) => edge(of('+12V'), y, x0))),
    right: Math.min(...rows.map((y) => edge(of('+12V'), y, x1))),
    area: [Math.min(...rows.map((y) => edge(of('+3V3'), y, x0))), Math.max(...rows.map((y) => edge(of('+3V3'), y, x1)))],
  };
}

describe('split plane gap', () => {
  it('an area plane without a gap of its own keeps 0.3 mm from the plane round it, not the board clearance, and get_board shows it', () => {
    const k = buckSplit();
    route(k);
    // the +12V plane goes round the area 0.3 mm off: its copper to x 4 - 0.3 and from 12 + 0.3, the area's own from 4 to 12
    expect(edges(k)).toEqual({ left: 3.7, right: 12.3, area: [4, 12] });
    expect(narrow(k)).toEqual([]);
    const ps = planes(k);
    expect(ps.find((p) => p.net === '+3V3' && p.layer === 'In2.Cu')).toMatchObject({ gap_mm: 0.3, clearance_mm: 0.127 });
    // a full plane has no gap, its clearance is listed all the same
    const full = ps.find((p) => p.net === '+12V' && p.layer === 'In2.Cu')!;
    expect(full.gap_mm).toBeUndefined();
    expect(full.clearance_mm).toBe(0.127);
  });

  it('a larger board clearance is the default gap where it is above 0.3 mm', () => {
    const k = buckSplit([{ op: 'set_board', clearance_mm: 0.4 }]);
    expect(planes(k).find((p) => p.net === '+3V3' && p.layer === 'In2.Cu')).toMatchObject({ gap_mm: 0.4, clearance_mm: 0.4 });
  });

  it('PLANE.GAP_NARROW: an explicit 0.127 mm gap between two nets is named with its layer, nets and gap; 0.5 mm is silent; it can be waived', () => {
    const k = buckSplit([{ op: 'set_plane_style', layer: 'In2.Cu', net: '+3V3', gap_mm: 0.127 }]);
    route(k);
    expect(edges(k)).toMatchObject({ left: 3.873, right: 12.127 });
    expect(planes(k).find((p) => p.net === '+3V3' && p.layer === 'In2.Cu')).toMatchObject({ gap_mm: 0.127 });
    const found = narrow(k);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'warning', entities: ['net:+3V3', 'net:+12V'] });
    expect(found[0]!.message).toMatch(/^In2\.Cu: the \+3V3 area is split from the \+12V plane round it by 0\.127 mm, under 0\.3 mm/);
    // waived: marked so, no longer open
    split(k, [{ op: 'add_waiver', code: 'PLANE.GAP_NARROW', entities: ['net:+3V3', 'net:+12V'], reason: 'tested at 0.127 mm' }]);
    expect(narrow(k).map((x) => !!x.waivedBy)).toEqual([true]);

    const wide = buckSplit([{ op: 'set_plane_style', layer: 'In2.Cu', net: '+3V3', gap_mm: 0.5 }]);
    route(wide);
    expect(narrow(wide)).toEqual([]);
    expect(planes(wide).find((p) => p.net === '+3V3' && p.layer === 'In2.Cu')).toMatchObject({ gap_mm: 0.5 });
  });

  it('two boards: each board keeps its own planes, gaps and findings', () => {
    const k = twoBoards();
    split(k, [
      { op: 'set_board', board: 'LED board', layers: 4, clearance_mm: 0.127 },
      { op: 'set_plane', board: 'LED board', layer: 'In2.Cu', net: '+3V3' },
      { op: 'set_plane', board: 'LED board', layer: 'In2.Cu', net: 'GND', rect: { x_mm: 1, y_mm: 1, width_mm: 3, height_mm: 3 } },
    ]);
    const led = () => planes(k, 'LED board').find((p) => p.net === 'GND' && p.layer === 'In2.Cu');
    expect(led()).toMatchObject({ gap_mm: 0.3, clearance_mm: 0.127 });
    // the main board has no area plane: no gap listed there
    expect(planes(k, 'Main').every((p) => p.gap_mm === undefined)).toBe(true);
    route(k, 'LED board');
    const ledBoard = () => k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    expect(ledBoard().diagnostics.filter((x) => x.code === 'PLANE.GAP_NARROW')).toEqual([]);
    split(k, [{ op: 'set_plane_style', board: 'LED board', layer: 'In2.Cu', net: 'GND', gap_mm: 0.15 }]);
    route(k, 'LED board');
    expect(led()).toMatchObject({ gap_mm: 0.15 });
    expect(ledBoard().diagnostics.filter((x) => x.code === 'PLANE.GAP_NARROW').map((x) => x.entities)).toEqual([['net:GND', 'net:+3V3']]);
    expect(k.board().diagnostics.filter((x) => x.code === 'PLANE.GAP_NARROW')).toEqual([]);
  });
});
