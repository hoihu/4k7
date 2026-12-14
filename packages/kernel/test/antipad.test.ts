import { expect, it } from 'vitest';
import { zoneContains, type BoardView } from '@4k7/schema';
import { segDist } from '../src/geom.ts';
import { buck } from './fixtures.ts';

// A plane's cut round another net's via reaches past its pad to the fab's hole-to-copper distance from the drill. See docs/design/layout.md.
const board = (...rules: unknown[]) => {
  const k = buck();
  expect(k.transact({ summary: 'test', ops: [{ op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, ...rules, { op: 'route' }] as never }).status).toBe('ok');
  return k.board();
};
/** Each inner plane's nearest copper to the centre of every other net's via standing in it (the radius of its cut there). */
const antipads = (b: BoardView) => {
  const out: number[] = [];
  for (const z of b.zones.filter((z) => z.layer.startsWith('In'))) {
    for (const v of b.vias.filter((v) => v.netId !== z.netId)) {
      expect(zoneContains(z, v.x, v.y), `${z.layer} ${v.x},${v.y}`).toBe(false);
      let d = Infinity;
      for (const p of z.polys) for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) d = Math.min(d, segDist(p[j]!, p[j + 1]!, p[i]!, p[i + 1]!)(v.x, v.y));
      out.push(d);
    }
  }
  expect(out.length).toBeGreaterThan(0);
  return out;
};
/** No cut is smaller than `r`, and the cut of a via that stands alone is that (the 4 µm the filler adds, its arcs as chords). */
const cutTo = (cuts: number[], r: number) => {
  for (const d of cuts) expect(d).toBeGreaterThanOrEqual(r);
  expect(Math.min(...cuts)).toBeLessThan(r + 0.008);
};

it('cuts an inner plane 0.15 + 0.2 mm round another net\'s 0.4 / 0.3 via on 0.1 clearance (JLCPCB)', () => {
  cutTo(antipads(board({ op: 'set_board', clearance_mm: 0.1, via_drill_mm: 0.3, via_pad_mm: 0.4 })), 0.35);
});

it('leaves the cut round a 0.6 / 0.3 via on the default 0.2 clearance as it was: 0.5 mm', () => {
  cutTo(antipads(board()), 0.5);
});
