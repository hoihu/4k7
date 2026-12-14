import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

// The route helper's drops to a plane on drawn copper: one track at one width the pad takes, straight
// onto the via, and routing again stacks nothing. See docs/design/layout.md (issue #359).

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const netId = (k: Kernel, name: string) => Object.values(k.draftDesign().nets).find((n) => n.name === name)!.id;
/** 4 layers (GND an inner plane), GND set to 1 mm, via 0.5 / 0.3, drawn copper routed by the helper. */
const setUp = (k: Kernel, board?: string) => {
  const on = board ? { board } : {};
  ok(k, [
    { op: 'set_board', ...on, layers: 4, via_drill_mm: 0.3, via_pad_mm: 0.5 },
    { op: 'set_net', net: 'GND', ...on, track_mm: 1 },
    { op: 'set_copper_mode', ...on, mode: 'drawn', keep: false },
  ]);
  ok(k, [{ op: 'route', ...on }]);
};
const key = (t: { layer: string; netId: string; width: number; pts: number[] }) => JSON.stringify([t.layer, t.netId, t.width, t.pts]);
const at = (x: number, y: number, px: number, py: number) => Math.abs(x - px) < 1e-6 && Math.abs(y - py) < 1e-6;

/** Every pad-to-via drop of GND: one track from the pad centre to the via, at one width the pad takes. */
function checkDrops(b: BoardView, gnd: string) {
  const tracks = b.drawn!.tracks.filter((t) => t.netId === gnd);
  const vias = b.drawn!.vias.filter((v) => v.netId === gnd);
  const pads = b.parts.flatMap((p) => p.pads.filter((q) => q.netId === gnd && !q.drill));
  let drops = 0;
  for (const v of vias) {
    const onVia = tracks.filter((t) => at(t.pts[0]!, t.pts[1]!, v.x, v.y) || at(t.pts.at(-2)!, t.pts.at(-1)!, v.x, v.y));
    for (const t of onVia) {
      const pad = pads.find((p) => at(t.pts[0]!, t.pts[1]!, p.x, p.y) || at(t.pts.at(-2)!, t.pts.at(-1)!, p.x, p.y));
      // (a piece onto the via that does not start on a pad: the wide stub of a neck)
      if (!pad) {
        const other = [t.pts[0]!, t.pts[1]!, t.pts.at(-2)!, t.pts.at(-1)!];
        const neck = tracks.find((u) => u !== t && u.width !== t.width && [[u.pts[0]!, u.pts[1]!], [u.pts.at(-2)!, u.pts.at(-1)!]].some(([x, y]) => at(x!, y!, other[0]!, other[1]!) || at(x!, y!, other[2]!, other[3]!)));
        expect(neck, `a ${t.width} mm stub ${JSON.stringify(t.pts)} onto the via at ${v.x}, ${v.y} off a ${neck?.width} mm neck`).toBeUndefined();
        continue;
      }
      drops++;
      // (no wider than the pad: issues #497, #498)
      expect(t.width).toBeLessThanOrEqual(Math.min(pad.w, pad.h) + 0.001 + 1e-9);
      expect(t.width).toBeGreaterThanOrEqual(b.rules.track);
    }
  }
  expect(drops).toBeGreaterThan(0);
}
const noDuplicates = (b: BoardView) => {
  const keys = b.drawn!.tracks.map(key);
  expect(keys.length - new Set(keys).size).toBe(0);
  const vs = b.drawn!.vias.map((v) => `${v.netId} ${v.x} ${v.y}`);
  expect(vs.length - new Set(vs).size).toBe(0);
};

describe('route helper: pad-to-via drops', () => {
  it('a 0603 pad on a 1 mm GND drops in one track of one width, no thin neck into a 1 mm blob at the via', () => {
    const k = buck();
    setUp(k);
    const b = k.board();
    checkDrops(b, netId(k, 'GND'));
    noDuplicates(b);
    // (narrower than the net all along, but no longer than a neck into its pad)
    expect(b.diagnostics.filter((x) => x.code === 'DRC.NECK')).toEqual([]);
    // a 0603 pad (0.628 mm short side) takes the power width, 0.5 mm
    const c3 = b.parts.find((p) => p.refdes === 'C3')!.pads.find((q) => q.number === '2')!;
    const drop = b.drawn!.tracks.find((t) => at(t.pts[0]!, t.pts[1]!, c3.x, c3.y) || at(t.pts.at(-2)!, t.pts.at(-1)!, c3.x, c3.y))!;
    expect(drop.width).toBe(b.rules.powerTrack);
  });

  it('routing again (plain or fresh), or after erasing a piece of a drop, gives the same copper, nothing stacked', () => {
    const k = buck();
    setUp(k);
    const once = k.board().drawn!.tracks.map(key).sort();
    ok(k, [{ op: 'route' }]);
    expect(k.board().drawn!.tracks.map(key).sort()).toEqual(once);
    ok(k, [{ op: 'route', fresh: true }]);
    expect(k.board().drawn!.tracks.map(key).sort()).toEqual(once);
    noDuplicates(k.board());
    // erase the piece of C3's drop at its pad: routing again lays the drop once, the rest of it (a
    // piece onto the via, the via) not stacked a second time
    const gnd = netId(k, 'GND');
    const c3 = k.board().parts.find((p) => p.refdes === 'C3')!.pads.find((q) => q.number === '2')!;
    const t = k.board().drawn!.tracks.find((x) => x.netId === gnd && at(x.pts[0]!, x.pts[1]!, c3.x, c3.y))!;
    ok(k, [{ op: 'erase_copper', ids: [t.id] }]);
    ok(k, [{ op: 'route' }]);
    noDuplicates(k.board());
    checkDrops(k.board(), gnd);
  });

  it('holds on each board of a design of two (the LED board\'s own drops)', () => {
    const k = twoBoards();
    setUp(k, 'LED board');
    const b = k.board({}, 'b_2');
    checkDrops(b, netId(k, 'GND'));
    noDuplicates(b);
    ok(k, [{ op: 'route', board: 'LED board' }]);
    noDuplicates(k.board({}, 'b_2'));
  });
});
