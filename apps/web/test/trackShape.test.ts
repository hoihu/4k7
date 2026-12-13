import { describe, expect, it } from 'vitest';
import { glowShape, trackShape } from '../src/lib/trackShape.ts';

// The overlays (selected-net glow, current heat map) and the 3D view draw a track's true copper:
// the canvases have no test harness, so the shared shape is tested here. Issue #381.
describe('trackShape: the copper the overlays draw', () => {
  it('a round-ended track: one round-capped line, no polygons', () => {
    expect(trackShape({ pts: [0, 0, 4, 0, 4, 3], width: 0.5 })).toEqual({ lines: [[0, 0, 4, 0, 4, 3]], polys: [] });
  });

  it('a square end: the line stops half the width short, the rest a rectangle ending at the end point', () => {
    const { lines, polys } = trackShape({ pts: [0, 0, 6, 0], width: 1.5, caps: ['round', 'square'] });
    expect(lines).toEqual([[0, 0, 5.25, 0]]);
    expect(polys).toHaveLength(1);
    const xs = polys[0]!.filter((_, i) => i % 2 === 0);
    const ys = polys[0]!.filter((_, i) => i % 2 === 1);
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([5.25, 6]);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([-0.75, 0.75]);
  });

  it('a draw_rect (square at both ends, shorter than its width): only the rectangle', () => {
    const { lines, polys } = trackShape({ pts: [0, 0, 1, 0], width: 2, caps: ['square', 'square'] });
    expect(lines).toEqual([]);
    expect(polys).toHaveLength(1);
  });

  it('a taper: the trapezoid narrowing to its end, the track square where it begins', () => {
    const { lines, polys } = trackShape({ pts: [2, 2, 6, 2], width: 1.5, taper: [{ end: 1, mm: 2, to: 0.5 }] });
    expect(lines).toEqual([[2, 2, 3.25, 2]]);
    expect(polys).toHaveLength(2); // the square end at x 4, the trapezoid from 4 to 6
    const trap = polys[1]!;
    expect(trap.filter((_, i) => i % 2 === 0)).toEqual([6, 4, 4, 6]);
    expect(trap.filter((_, i) => i % 2 === 1).map((y) => Math.abs(y - 2))).toEqual([0.25, 0.75, 0.75, 0.25]);
  });

  it('a filled polygon (draw_polygon): its area, not a 0 mm line round its outline', () => {
    const pts = [0, 0, 4, 0, 4, 4, 0, 4, 0, 0];
    expect(trackShape({ pts, width: 0, fill: true })).toEqual({ lines: [], polys: [pts] });
  });

  // the agent-focus glow (BoardCanvas focusTracks): grown by `grow` round the true copper
  it('glowShape: a line `grow` wider, a polygon outlined `grow` wide (half each side), none round-capped past a square end', () => {
    expect(glowShape({ pts: [0, 0, 4, 0], width: 0.5 }, 0.3)).toEqual({ lines: [{ pts: [0, 0, 4, 0], w: 0.8 }], polys: [] });
    const rect = glowShape({ pts: [0, 0, 4, 0], width: 2, caps: ['square', 'square'] }, 0.4);
    expect(rect.lines.every((l) => Math.max(...l.pts.filter((_, i) => i % 2 === 0)) + l.w / 2 <= 4 + 0.2 + 1e-9)).toBe(true);
    expect(rect.polys.map((p) => p.w)).toEqual([0.4, 0.4]);
    const pts = [0, 0, 4, 0, 4, 4, 0, 4, 0, 0];
    expect(glowShape({ pts, width: 0, fill: true }, 0.4)).toEqual({ lines: [], polys: [{ pts, w: 0.4 }] });
  });
});
