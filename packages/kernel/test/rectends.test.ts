import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/**
 * get_neighbourhood and get_region_ascii take a draw_rect track's ends square, as DRC and the
 * Gerbers do, not round half its width beyond the rectangle (hoihu/4k7#465). See docs/design/ops-api.md.
 */
type Item = { kind: string; id?: string; ref?: string; net?: string; dist_mm: number };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const q = (k: Kernel, x: object) => k.query(x as never) as Record<string, unknown>;

/** Pad `pad` (net and centre from get_neighbourhood, its half width measured from a point left of it), and a 0.6 mm high rectangle of `net` ending 0.2 mm left of it. */
function rectBeside(k: Kernel, pad: string, net: string, cap: 'rect' | 'round', board?: string) {
  const b = board ? { board } : {};
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...b }]);
  const [x, y] = (q(k, { op: 'get_neighbourhood', ref: pad }).centre as { at: [number, number] }).at;
  const probe = (q(k, { op: 'get_neighbourhood', x_mm: x - 3, y_mm: y, r_mm: 3, layer: 'F.Cu', ...b }).items as Item[]).find((i) => i.ref === pad)!;
  const right = x - (3 - probe.dist_mm) - 0.2;
  const draw =
    cap === 'rect'
      ? { op: 'draw_rect', from: [right - 2, y - 0.3], to: [right, y + 0.3], net, layer: 'F.Cu', ...b }
      : { op: 'draw_track', from: [right - 2 - 0.3, y], to: [right - 0.3, y], net, layer: 'F.Cu', width_mm: 0.6, ...b };
  const r = ok(k, [draw]) as { results?: { ids?: string[] }[] };
  const id = (r.results ?? []).flatMap((x) => x.ids ?? []).find((i) => i.startsWith('t'))!;
  return { id, right, y, b };
}

const cases: [string, () => Kernel, string, string, string | undefined][] = [
  ['the main board', () => buck(), 'C3.1', 'GND', undefined],
  ['the second board of two (LED board)', () => twoBoards(), 'R4.1', 'GND', 'LED board'],
];

describe.each(cases)('a square-ended rect beside a pad on %s', (_, make, pad, net, board) => {
  it('get_neighbourhood measures 0.2 mm from its square end to the pad, as DRC does', () => {
    const k = make();
    const { id, b } = rectBeside(k, pad, net, 'rect', board);
    const items = q(k, { op: 'get_neighbourhood', id, layer: 'F.Cu', r_mm: 1, ...b }).items as Item[];
    expect(items.find((i) => i.ref === pad)?.dist_mm).toBeCloseTo(0.2, 2);
    const back = q(k, { op: 'get_neighbourhood', ref: pad, layer: 'F.Cu', r_mm: 1, ...b }).items as Item[];
    expect(back.find((i) => i.id === id)?.dist_mm).toBeCloseTo(0.2, 2);
  });

  it('get_region_ascii shows no overlap between it and the pad', () => {
    const k = make();
    const { right, y, b } = rectBeside(k, pad, net, 'rect', board);
    const a = q(k, { op: 'get_region_ascii', rect: { x_mm: right - 1, y_mm: y - 1, width_mm: 2, height_mm: 2 }, cell_mm: 0.1, layer: 'F.Cu', ...b }) as { raster: string[]; error?: string };
    expect(a.error).toBeUndefined();
    expect(a.raster.slice(2).join('\n')).not.toContain('X');
  });

  it('a round-ended track keeps its round end: 0.3 mm short of the same spot it is 0.2 mm off too', () => {
    const k = make();
    const { id, b } = rectBeside(k, pad, net, 'round', board);
    const back = q(k, { op: 'get_neighbourhood', ref: pad, layer: 'F.Cu', r_mm: 1, ...b }).items as Item[];
    expect(back.find((i) => i.id === id)?.dist_mm).toBeCloseTo(0.2, 2);
  });
});
