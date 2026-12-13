/**
 * A track's copper as the overlays draw it over the layout (the selected net's glow, the current
 * heat map) and the 3D view: `lines`, polylines as wide as the track with round ends and joints;
 * `polys`, filled polygons: a square end's four corners (Track.caps), a taper's trapezoid
 * (Track.taper), a filled polygon's outline (Track.fill). The same copper as trackPieces, so a
 * square end or a taper is not drawn as a round-capped line of the full width. See
 * docs/design/layout.md.
 */
import { buttCorners, trackPieces, type Track } from '@4k7/schema';

export function trackShape(t: Pick<Track, 'pts' | 'width' | 'caps' | 'taper' | 'fill'>): { lines: number[][]; polys: number[][] } {
  if (t.fill) return { lines: [], polys: [t.pts] };
  const { round, butt, poly } = trackPieces(t);
  return { lines: round.length >= 4 ? [round] : [], polys: [...butt.map((s) => buttCorners(s, t.width)), ...poly] };
}

/**
 * A glow round a track's true copper (trackShape), `grow` mm wider than it: lines `w` wide with
 * round ends, polygons filled and outlined `w` wide (half outside). The selected net's glow and
 * the agent's focus draw this, so a square end, a taper or a polygon glows as its shape.
 */
export function glowShape(t: Pick<Track, 'pts' | 'width' | 'caps' | 'taper' | 'fill'>, grow: number): { lines: { pts: number[]; w: number }[]; polys: { pts: number[]; w: number }[] } {
  const { lines, polys } = trackShape(t);
  return { lines: lines.map((pts) => ({ pts, w: t.width + grow })), polys: polys.map((pts) => ({ pts, w: grow })) };
}
