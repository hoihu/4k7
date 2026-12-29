import type { CopperLayer, Point, Rect, SheetView } from '@4k7/schema';
import type { Mark, OverlayItem } from '@4k7/kernel';

/**
 * The diff overlay's items (Kernel.compare) turned into what a canvas draws: the board's Changes layer
 * (Layout → layers → Changes) on the board shown, and the schematic's marks (◧) on the sheet shown. Added green, removed red, changed and
 * moved amber (the theme's --ok, --err, --warn: the changeset card's colours). A hunk switched off on
 * the changeset card hides its items; the hovered row's items are drawn thicker, and last, on top.
 * See docs/design/diff-overlay.md §3 ("Visual language") and docs/design/ui.md §3, §4.
 */

/** The CSS class of a mark: add (green), remove (red), change (amber, also for moves). */
export type MarkClass = 'add' | 'remove' | 'change';
export const MARK_CLASS: Record<Mark, MarkClass> = { added: 'add', removed: 'remove', changed: 'change', moved: 'change' };

/** One shape of the layer, in mm (board) or mils (schematic). `ghost`: where it was (dashed, no fill); `hot`: its row is hovered. */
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
  return build(items, (it) => it.view === 'board' && it.board === o.board, o);
}

/** Which way a value label's text runs from its point (SVG text-anchor). */
export type Anchor = 'start' | 'middle' | 'end';

/** A component hunk of the pending changeset (Proposal.hunks), for the frames the overlay gives no item. */
export interface PartHunk {
  id: string;
  /** The component's id (SymbolView.componentId). */
  entityId: string;
  change: 'add' | 'remove' | 'change';
}

export interface SchematicLayerOptions extends Omit<DiffLayerOptions, 'board'> {
  /**
   * The changeset's component hunks. A part whose hunk the word diff does not draw on the sheet (a pin
   * moved to another net, another board or sheet, a calc behind an unchanged value) is still framed,
   * added green or changed amber, as the changeset card lists it.
   */
  parts?: readonly PartHunk[];
}

/** A schematic shape: a frame may name the symbol it frames (its index on the sheet), a changed value's label where to stand. */
export type SchematicDiffShape = DiffShape & { sym?: number; labelAt?: { x: number; y: number; anchor: Anchor } };

export interface SchematicLayer {
  shapes: SchematicDiffShape[];
  /** Nets whose wires and labels the canvas lights, by net id. */
  nets: DiffLayer['nets'];
}

/** Below a part's value, the line its "10k → 4k7" stands on (mils). */
const VALUE_LINE = 85;

/**
 * The schematic's diff marks (the ◧ button) on the sheet shown: frames on added and changed symbols, a
 * changed value's label below the value, ghosts of removed symbols where they stood on this sheet, pins
 * that joined or left a net ringed, and the changed nets to light. As the board's layer: a hunk switched
 * off hides its items, the hovered row's are drawn thicker and last.
 */
export function schematicLayer(items: readonly OverlayItem[], sheet: SheetView, o: SchematicLayerOptions): SchematicLayer {
  const l = build(items, (it) => it.view === 'schematic' && (it.sheet === undefined || it.sheet === sheet.id), o);
  const shapes: SchematicDiffShape[] = l.shapes;
  const framed = new Set<string>();
  for (const d of shapes) {
    if (d.t !== 'frame' || !d.row.startsWith('parts:')) continue;
    const ref = d.row.slice('parts:'.length);
    framed.add(ref);
    const i = sheet.symbols.findIndex((s) => s.refdes === ref && sameRect(s.bbox, d.rect));
    if (i < 0) continue;
    d.sym = i;
    const s = sheet.symbols[i]!;
    if (d.label) d.labelAt = { x: s.valuePos.x, y: s.valuePos.y + (s.valueLines?.length ?? 1) * VALUE_LINE, anchor: s.valuePos.anchor };
  }
  // the changeset's own part marks, where the word diff draws none on this sheet
  const extra: SchematicDiffShape[] = [];
  for (const h of o.parts ?? []) {
    if (h.change === 'remove' || o.off?.[h.id]) continue;
    sheet.symbols.forEach((s, i) => {
      if (s.componentId !== h.entityId || framed.has(s.refdes)) return;
      extra.push({ row: `parts:${s.refdes}`, cls: h.change === 'add' ? 'add' : 'change', hot: !!o.hot && (o.hot === h.id || o.hot === `parts:${s.refdes}`), t: 'frame', rect: s.bbox, sym: i });
    });
  }
  if (extra.length) {
    shapes.push(...extra);
    shapes.sort((x, y) => Number(x.hot) - Number(y.hot));
  }
  return { shapes, nets: l.nets };
}

const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/** Both layers: the items `keep` takes to shapes, hunks switched off left out, the hot row's last. */
function build(items: readonly OverlayItem[], keep: (it: OverlayItem) => boolean, o: Omit<DiffLayerOptions, 'board'>): DiffLayer {
  const shapes: DiffShape[] = [];
  const nets: DiffLayer['nets'] = new Map();
  for (const it of items) {
    if (!keep(it)) continue;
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
