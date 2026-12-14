import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { jogLength } from '../src/drc.ts';
import { buck, twoBoards } from './fixtures.ts';

// The route helper (drawn copper) ends its tracks on pad centres without grid steps, and puts a
// drop's via on its pad's axis (issue #406, point 1): the last corner slides, not the pad end. A
// step stays only where no track at 0/45/90° between the two ends could do without a short piece.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection ?? r));
  return r;
};
/** Route every open connection with the helper; the board after it. */
const routed = (k: Kernel, board?: string) => {
  ok(k, [{ op: 'set_copper_mode', ...(board ? { board } : {}), mode: 'drawn', keep: false }]);
  ok(k, [{ op: 'route', ...(board ? { board } : {}) }]);
  return k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
};
/** The helper's tracks DRAW.JOG names whose two ends admit a track without a short piece. */
const avoidableJogs = (b: BoardView) =>
  b.diagnostics
    .filter((x) => x.code === 'DRAW.JOG')
    .map((x) => b.drawn!.tracks.find((t) => t.id === x.entities[0])!)
    .filter((t) => {
      const [dx, dy] = [Math.abs(t.pts.at(-2)! - t.pts[0]!), Math.abs(t.pts.at(-1)! - t.pts[1]!)];
      const short = (v: number) => v > 1e-3 && v < jogLength(t.width) - 1e-3;
      return !short(Math.min(dx, dy)) && !short(Math.abs(dx - dy));
    })
    .map((t) => `${t.id} ${t.netId} ${JSON.stringify(t.pts)}`);
/** Drop vias (a track from a pad of the net ends on it) within their radius of the pad's axis but not on it. */
const offAxis = (b: BoardView) => {
  const pads = b.parts.flatMap((p) => p.pads.map((q) => ({ ...q, ref: `${p.refdes}.${q.number}` })));
  return b.drawn!.vias.flatMap((v) =>
    b.drawn!.tracks.flatMap((t) => {
      const n = t.pts.length / 2 - 1;
      const far = [0, n].find((i) => Math.hypot(t.pts[2 * (n - i)]! - v.x, t.pts[2 * (n - i) + 1]! - v.y) < 1e-3);
      if (t.netId !== v.netId || far === undefined) return [];
      const [fx, fy] = [t.pts[2 * far]!, t.pts[2 * far + 1]!];
      const pad = pads.find((q) => q.netId === t.netId && Math.abs(q.x - fx) < 1e-3 && Math.abs(q.y - fy) < 1e-3);
      const off = pad ? Math.min(Math.abs(v.x - pad.x), Math.abs(v.y - pad.y)) : 0;
      return off > 1e-3 && off <= v.pad / 2 ? [`${v.id} ${off.toFixed(3)} mm off ${pad!.ref}`] : [];
    }),
  );
};
const clean = (b: BoardView) => {
  expect(b.stats.unrouted).toBe(0);
  expect(b.diagnostics.filter((x) => x.severity === 'error').map((x) => x.message)).toEqual([]);
};

describe('the route helper ends tracks on pad centres without steps', () => {
  it('on a 2-layer board: no step at a pad end where the track could go without one; all connected and clear', () => {
    const k = buck();
    ok(k, [{ op: 'set_board', layers: 2, via_drill_mm: 0.3, via_pad_mm: 0.5 }]);
    const b = routed(k);
    clean(b);
    // (FB went 16.5,12.91 → 16.5,12.9 → 16.8,13.2: a 0.01 mm step on R2's pad)
    expect(avoidableJogs(b)).toEqual([]);
    expect(offAxis(b)).toEqual([]);
  });

  it('holds on each board of a design of two, a drop via on its pad\'s axis', () => {
    const k = twoBoards();
    const main = routed(k, 'Main');
    clean(main);
    // (FB stepped 0.01 mm on U1's pad across its long side; GND's drop from U1.7 ended in a 0.03 mm
    // step under its via, the via 0.03 mm off the pad's line). One step stays since the schematic,
    // and so the placement seeded from it, keeps to the 100-mil grid (#461): COMP enters U1.6 across
    // its end with a 0.04 mm step, as sliding its last corner onto the pad's line would leave that
    // corner 0.04 mm past the pad's end, nearer its edge than alignEnd allows (routetracks.ts)
    expect(avoidableJogs(main)).toEqual(['t9 n_j [16.1,17.64,16.1,17.6,16.2,17.7,16.9,17.7,18,18.8,18,21]']);
    expect(offAxis(main)).toEqual([]);
    const led = routed(k, 'LED board');
    clean(led);
    expect(avoidableJogs(led)).toEqual([]);
    expect(offAxis(led)).toEqual([]);
  });
});
