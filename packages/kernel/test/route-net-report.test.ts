/**
 * The route helper's effect names the nets it laid that look bad (issue #405, docs/design/layout.md
 * §9): their layer changes and their detour (track length over the pads' shortest tree), worst
 * first, at most 8, silent when none.
 */
import { describe, expect, it } from 'vitest';
import type { BoardView, RouteHelperResult, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { laidNetsText } from '../src/copperops.ts';
import { buck, twoBoards } from './fixtures.ts';

const ok = (k: Kernel, ops: Transaction['ops'], results?: Record<number, RouteHelperResult>) => {
  const r = k.transact({ summary: 'test', ops }, 'agent', results ? { results } : undefined);
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return r;
};
const view = (k: Kernel, board?: string) => (board ? k.board({}, resolveBoard(k.draftDesign(), board).id) : k.board());

/** Two pads of a net, and the helper's result joining them: straight, or F→B→F→B with three vias out to one side. */
function join(b: BoardView, net: string, zigzag: boolean): RouteHelperResult {
  const netId = Object.entries(b.netNames).find(([, n]) => n === net)![0];
  const [a, z] = b.parts.filter((p) => !p.parked).flatMap((p) => p.pads.filter((q) => q.netId === netId));
  if (!a || !z) throw new Error(`${net} has fewer than two pads`);
  const w = b.rules.track;
  const via = (x: number, y: number) => ({ netId, x, y, drill: 0.3, pad: 0.6 });
  if (!zigzag) return { tracks: [{ netId, layer: 'F.Cu', width: w, pts: [a.x, a.y, z.x, z.y] }], vias: [], open: [], passes: 1 };
  // a long way round: 3 vias spaced along a line 8 mm off the straight one
  const off = 8;
  const pts = [0.25, 0.5, 0.75].map((f) => [a.x + (z.x - a.x) * f, a.y + (z.y - a.y) * f + off] as const);
  const tracks = [
    { netId, layer: 'F.Cu' as const, width: w, pts: [a.x, a.y, pts[0]![0], pts[0]![1]] },
    { netId, layer: 'B.Cu' as const, width: w, pts: [pts[0]![0], pts[0]![1], pts[1]![0], pts[1]![1]] },
    { netId, layer: 'F.Cu' as const, width: w, pts: [pts[1]![0], pts[1]![1], pts[2]![0], pts[2]![1]] },
    { netId, layer: 'B.Cu' as const, width: w, pts: [pts[2]![0], pts[2]![1], z.x, z.y] },
  ];
  return { tracks, vias: pts.map(([x, y]) => via(x, y)), open: [], passes: 1 };
}

describe('route effect: nets laid with layer changes or a detour', () => {
  it('names a net laid F→B→F→B with its layer changes and detour', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    const r = ok(k, [{ op: 'route', nets: ['FB'] }], { 0: join(view(k), 'FB', true) });
    expect(r.results[0]!.effect).toMatch(/; laid with layer changes or a detour, worth a look \(get_copper\): FB \(3 layer changes, detour \d+\.\d×\)/);
  });

  it('says nothing of a net laid straight', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    const r = ok(k, [{ op: 'route', nets: ['FB'] }], { 0: join(view(k), 'FB', false) });
    expect(r.results[0]!.effect).toMatch(/^route helper \(FB\): 1 track\(s\)/);
    expect(r.results[0]!.effect).not.toMatch(/layer change|detour/);
  });

  it('names 8 at most, worst first, and how many more', () => {
    const nets = Array.from({ length: 11 }, (_, i) => ({ name: `N${i}`, vias: i % 4, detour: 1 + i / 10, extraMm: 5 }));
    const text = laidNetsText(nets);
    // N0, N1, N4 have fewer than 2 vias and less than 1.5×: left out; 8 are bad
    expect(text).toBe('; laid with layer changes or a detour, worth a look (get_copper): N7 (3 layer changes, detour 1.7×), N3 (3 layer changes, detour 1.3×), N10 (2 layer changes, detour 2.0×), N6 (2 layer changes, detour 1.6×), N2 (2 layer changes, detour 1.2×), N9 (1 layer change, detour 1.9×), N5 (1 layer change, detour 1.5×), N8 (detour 1.8×)');
    const many = laidNetsText(Array.from({ length: 12 }, (_, i) => ({ name: `M${i}`, vias: 2, detour: 1 + i / 100, extraMm: 1 })));
    expect(many).toMatch(/^; laid .*: M11 \(2 layer changes, detour 1\.1×\), M10 .*, M4 \(2 layer changes, detour 1\.0×\) and 4 more$/);
    expect(many.match(/\(2 layer changes/g)!.length).toBe(8);
    // a short net a little longer than straight is no detour
    expect(laidNetsText([{ name: 'S', vias: 0, detour: 3, extraMm: 1 }])).toBe('');
  });

  it('on the second board it names that board\'s nets only', () => {
    const k = twoBoards();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'Main' }]);
    ok(k, [{ op: 'route', nets: ['FB'], board: 'Main' }], { 0: join(view(k, 'Main'), 'FB', true) });
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, board: 'LED board' }]);
    const led = view(k, 'LED board');
    const r = ok(k, [{ op: 'route', nets: ['LED_A'], board: 'LED board' }], { 0: join(led, 'LED_A', true) });
    expect(r.results[0]!.effect).toMatch(/worth a look \(get_copper\): LED_A \(3 layer changes, detour \d+\.\d×\)(;|$)/);
    expect(r.results[0]!.effect).not.toMatch(/\bFB\b/);
  });
});
