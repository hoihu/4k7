import { expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { buck } from './fixtures.ts';

// A plane's cut round another net's via reaches past its pad to the fab's hole-to-copper distance from the drill. See docs/design/layout.md.
const board = (...rules: unknown[]) => {
  const k = buck();
  expect(k.transact({ summary: 'test', ops: [{ op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, ...rules, { op: 'route' }] as never }).status).toBe('ok');
  return k.board();
};
/** The radius of every inner plane's cut at another net's via. */
const antipads = (b: BoardView) => {
  const out: number[] = [];
  for (const z of b.zones.filter((z) => z.layer.startsWith('In'))) {
    for (const v of b.vias.filter((v) => v.netId !== z.netId)) {
      const c = z.shape!.cuts.find((c) => c.k === 'circle' && Math.abs(c.x - v.x) < 1e-6 && Math.abs(c.y - v.y) < 1e-6);
      expect(c, `${z.layer} ${v.x},${v.y}`).toBeDefined();
      out.push((c as { d: number }).d / 2);
    }
  }
  expect(out.length).toBeGreaterThan(0);
  return out;
};

it('cuts an inner plane 0.15 + 0.2 mm round another net\'s 0.4 / 0.3 via on 0.1 clearance (JLCPCB)', () => {
  for (const r of antipads(board({ op: 'set_board', clearance_mm: 0.1, via_drill_mm: 0.3, via_pad_mm: 0.4 }))) expect(r).toBeCloseTo(0.35, 6);
});

it('leaves the cut round a 0.6 / 0.3 via on the default 0.2 clearance as it was: 0.5 mm', () => {
  for (const r of antipads(board())) expect(r).toBeCloseTo(0.5, 6);
});
