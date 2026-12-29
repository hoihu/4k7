import type { CopperLayer, Point, Rect } from '@4k7/schema';
import type { Mark, OverlayItem } from '@4k7/kernel';

/**
 * The board's Changes layer (Layout → layers → Changes): the diff overlay's items (Kernel.compare)
 * turned into what the board canvas draws on the board shown. Added green, removed red, changed and
 * moved amber (the theme's --ok, --err, --warn: the changeset card's colours). A hunk switched off on
 * the changeset card hides its items; the hovered row's items are drawn thicker, and last, on top.
 * See docs/design/diff-overlay.md §3 ("Visual language") and docs/design/ui.md §4.
 */

/** The CSS class of a mark: add (green), remove (red), change (amber, also for moves). */
export type MarkClass = 'add' | 'remove' | 'change';
export const MARK_CLASS: Record<Mark, MarkClass> = { added: 'add', removed: 'remove', changed: 'change', moved: 'change' };

/** One shape of the layer, in mm. `ghost`: where it was (dashed, no fill); `hot`: its row is hovered. */
export type DiffShape = { row: string; cls: MarkClass; hot: boolean; label?: string } & (
  | { t: 'frame' | 'ghost'; rect: Rect }
  | { t: 'arrow'; from: Point; to: Point }
  | { t: 'pin'; at: Point; joined: boolean }
  | { t: 'track'; pts: number[]; width: number; layer: CopperLayer; ghost: boolean }
  | { t: 'via'; x: number; y: number; d: number; ghost: boolean }
);

export interface DiffLayer {
  shapes: DiffShape[];
  /** Nets the canvas lights in its own copper, by net id: their class, and whether their row is hovered. */
  nets: Map<string, { cls: MarkClass; hot: boolean }>;
}

export interface DiffLayerOptions {
  /** The board shown: other boards' items are left out. */
  board: string;
  /** Pending changeset: the hunk that carries each row (Comparison.hunks). A row without one is always shown. */
  hunks?: Record<string, string>;
  /** Hunks switched off on the changeset card (AppState.hunkOff). */
  off?: Record<string, boolean>;
  /** The row under the pointer, or the hunk under it on the changeset card: its items thicken. */
  hot?: string | null;
}

/** The shapes of the shown board's items, hunks switched off left out, the hot row's last. */
export function diffLayer(items: readonly OverlayItem[], o: DiffLayerOptions): DiffLayer {
  const shapes: DiffShape[] = [];
  const nets: DiffLayer['nets'] = new Map();
  for (const it of items) {
    if (it.view !== 'board' || it.board !== o.board) continue;
    const hunk = o.hunks?.[it.row];
    if (hunk && o.off?.[hunk]) continue;
    const hot = !!o.hot && (it.row === o.hot || hunk === o.hot);
    const cls = MARK_CLASS[it.mark];
    const base = { row: it.row, cls, hot, ...(it.label ? { label: it.label } : {}) };
    const s = it.shape;
    const removed = it.mark === 'removed';
    switch (s.t) {
      case 'net': {
        const was = nets.get(s.netId);
        nets.set(s.netId, { cls: was?.cls ?? cls, hot: hot || !!was?.hot });
        break;
      }
      case 'frame':
      case 'ghost':
        shapes.push({ ...base, t: s.t, rect: s.rect });
        break;
      case 'arrow':
        shapes.push({ ...base, t: 'arrow', from: s.from, to: s.to });
        break;
      case 'pin':
        shapes.push({ ...base, t: 'pin', at: s.at, joined: s.joined });
        break;
      case 'track':
        shapes.push({ ...base, t: 'track', pts: s.pts, width: s.width, layer: s.layer, ghost: removed });
        break;
      case 'via':
        shapes.push({ ...base, t: 'via', x: s.x, y: s.y, d: s.d, ghost: removed });
        break;
    }
  }
  // the hovered row on top (a stable sort: the rest keep the kernel's order)
  shapes.sort((x, y) => Number(x.hot) - Number(y.hot));
  return { shapes, nets };
}

/** A move's arrowhead at `to`, `size` long (mm): an SVG path, or '' for a move too short to point. */
export function arrowHead(from: Point, to: Point, size: number): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return '';
  const ux = dx / len;
  const uy = dy / len;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  const bx = to.x - ux * size;
  const by = to.y - uy * size;
  const w = size * 0.5;
  return `M${r(bx - uy * w)} ${r(by + ux * w)}L${r(to.x)} ${r(to.y)}L${r(bx + uy * w)} ${r(by - ux * w)}`;
}
