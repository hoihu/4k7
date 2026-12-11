/**
 * While the Layout view moves, a pour may be drawn from its cells (the router's grid) instead of its
 * exact shape, an SVG mask that WebKit draws again on every frame. The cells are as fine as the
 * grid: once one is wider than a screen pixel, their edges show as steps (a track's clearance turns
 * into a staircase until the view rests).
 */

/** The smallest side of a board's pour cells, mm: the router's grid (Infinity without cells). */
export function cellPitch(zones: { rects: number[] }[]): number {
  let pitch = Infinity;
  for (const z of zones) {
    for (let i = 0; i + 3 < z.rects.length; i += 4) pitch = Math.min(pitch, z.rects[i + 2]!, z.rects[i + 3]!);
  }
  return pitch;
}

/** The cells look like the exact shape at this zoom (`mmPerPx`: one screen pixel in mm): none is wider than a pixel. */
export const cellsLookExact = (pitch: number, mmPerPx: number) => pitch <= mmPerPx;
