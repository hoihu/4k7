import { zoneRects, type BoardView, type CopperLayer, type Track, type Via } from '@4k7/schema';
import { box, padShape, rect, shapeDist, trackShapes, type Shape } from './neighbourhood.ts';

/**
 * get_region_ascii: an occupancy raster of a small board region on one copper layer, one character
 * per cell, for quick "is there room here?" questions without a picture. See docs/design/ops-api.md.
 */

/** The raster's size limits: a region of at most 10 × 10 mm, at most this many columns and rows. */
export const REGION_MAX_MM = 10;
export const REGION_MAX_COLS = 120;
export const REGION_MAX_ROWS = 60;

/** Copper of a net: these letters in order of first appearance (no O and X: those mean via and overlap), then digits, then '*'. */
const NET_CHARS = 'ABCDEFGHIJKLMNPQRSTUVWYZ123456789';

type Kind = 'cu' | 'via' | 'hole' | 'pour' | 'keepout' | 'courtyard';
interface Item {
  kind: Kind;
  net?: string;
  shapes: Shape[];
  boxes: [number, number, number, number][];
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

function insidePoly(poly: number[], x: number, y: number): boolean {
  let ins = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const [xi, yi, xj, yj] = [poly[i]!, poly[i + 1]!, poly[j]!, poly[j + 1]!];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}

/**
 * The raster of `area` (x0, y0, x1, y1 in mm) on `layer` of board `b`. `copper`: its tracks and vias
 * (drawn, or the router's) with their ids. `cellMm` grows when the region would need more cells
 * than the caps allow. A cell takes an item when the item comes within half a cell of its centre.
 */
export function regionAscii(
  b: BoardView,
  copper: { tracks: [Track, string][]; vias: [Via, string | undefined][] },
  area: [number, number, number, number],
  layer: CopperLayer,
  cellMm: number,
  name: (netId: string) => string,
) {
  const [x0, y0, x1, y1] = area;
  const w = x1 - x0;
  const h = y1 - y0;
  let cell = cellMm;
  const fit = Math.max(w / REGION_MAX_COLS, h / REGION_MAX_ROWS);
  const coarser = fit > cell + 1e-9;
  if (coarser) cell = Math.ceil(fit * 100 - 1e-6) / 100;
  const cols = Math.max(1, Math.ceil(w / cell - 1e-9));
  const rows = Math.max(1, Math.ceil(h / cell - 1e-9));

  const items: Item[] = [];
  const add = (kind: Kind, shapes: Shape[], net?: string) => {
    const boxes = shapes.map(box);
    // only what reaches the region
    if (!boxes.some((bx) => bx[0] <= x1 + cell && bx[2] >= x0 - cell && bx[1] <= y1 + cell && bx[3] >= y0 - cell)) return;
    items.push({ kind, shapes, boxes, ...(net !== undefined ? { net } : {}) });
  };
  const side: Record<string, CopperLayer> = { top: 'F.Cu', bottom: 'B.Cu' };
  for (const p of b.parts) {
    if (side[p.side] === layer) add('courtyard', [{ pts: rect(p.courtyard.x, p.courtyard.y, p.courtyard.w, p.courtyard.h), r: 0 }]);
    for (const pad of p.pads) {
      if (pad.npth) add('hole', [padShape(pad)]);
      else if (pad.layers.includes(layer)) add('cu', [padShape(pad)], pad.netId ?? `${p.refdes}.${pad.number}`);
    }
  }
  for (const [t] of copper.tracks) if (t.layer === layer) add('cu', trackShapes(t), t.netId);
  const vias: { id?: string; net: string; at: [number, number]; size: number }[] = [];
  for (const [v, id] of copper.vias) {
    const before = items.length;
    add('via', [{ pts: [v.x, v.y], r: v.pad / 2 }], v.netId);
    if (items.length > before) vias.push({ ...(id ? { id } : {}), net: name(v.netId), at: [r3(v.x), r3(v.y)], size: v.pad });
  }
  for (const z of b.zones) {
    if (z.layer !== layer) continue;
    const shapes: Shape[] = [];
    const rects = zoneRects(z);
    for (let i = 0; i + 3 < rects.length; i += 4) shapes.push({ pts: rect(rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!), r: 0 });
    add('pour', shapes, z.netId);
  }
  for (const k of b.keepouts) if (k.layers.includes(layer)) add('keepout', [{ pts: k.poly, r: 0 }]);

  const chars = new Map<string, string>();
  const charOf = (net: string): string => {
    let c = chars.get(net);
    if (!c) {
      c = NET_CHARS[chars.size] ?? '*';
      chars.set(net, c);
    }
    return c;
  };
  const used = new Set<string>();
  const pours = new Map<string, string>();
  const onBoard = (x: number, y: number) => x >= 0 && y >= 0 && x <= b.outline.w && y <= b.outline.h && (!b.shape || insidePoly(b.shape, x, y));
  const half = cell / 2;
  const lines: string[] = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    const cy = y0 + (r + 0.5) * cell;
    for (let c = 0; c < cols; c++) {
      const cx = x0 + (c + 0.5) * cell;
      const nets = new Set<string>();
      let via = false;
      let hole = false;
      let pour: string | undefined;
      let keepout = false;
      let court = false;
      for (const it of items) {
        let hit = false;
        for (let i = 0; i < it.shapes.length && !hit; i++) {
          const bx = it.boxes[i]!;
          if (bx[0] > cx + half || bx[2] < cx - half || bx[1] > cy + half || bx[3] < cy - half) continue;
          hit = shapeDist({ pts: [cx, cy], r: 0 }, it.shapes[i]!)[0] <= half + 1e-9;
        }
        if (!hit) continue;
        if (it.kind === 'cu') nets.add(it.net!);
        else if (it.kind === 'via') (via = true), nets.add(it.net!);
        else if (it.kind === 'hole') hole = true;
        else if (it.kind === 'pour') pour ??= it.net;
        else if (it.kind === 'keepout') keepout = true;
        else court = true;
      }
      let ch: string;
      if (nets.size > 1 || (hole && nets.size > 0)) ch = 'X';
      else if (via || hole) ch = 'o';
      else if (nets.size === 1) ch = charOf([...nets][0]!);
      else if (pour !== undefined) {
        const up = charOf(pour);
        ch = /[A-Z]/.test(up) ? up.toLowerCase() : '~';
        pours.set(ch, pour);
      } else if (keepout) ch = '#';
      else if (court) ch = '+';
      else if (!onBoard(cx, cy)) ch = ' ';
      else ch = '.';
      used.add(ch);
      line += ch;
    }
    lines.push(line);
  }

  // axes: every row starts with its top edge y; a ruler marks every 10th column with its left edge x
  const dec = Math.max(1, (String(cell).split('.')[1] ?? '').length);
  const ylab = (r: number) => (y0 + r * cell).toFixed(dec);
  const pad = Math.max(...Array.from({ length: rows }, (_, r) => ylab(r).length));
  let labels = '';
  let ruler = '';
  for (let c = 0; c < cols; c++) {
    if (c % 10 === 0) {
      const t = (x0 + c * cell).toFixed(dec);
      labels = labels.padEnd(c) + t;
    }
    ruler += c % 10 === 0 ? '|' : '-';
  }
  const raster = [`${'x'.padStart(pad)}  ${labels}`, `${'y'.padStart(pad)}  ${ruler}`, ...lines.map((l, r) => `${ylab(r).padStart(pad)}  ${l}`)];

  const legend: Record<string, string> = {};
  for (const [net, ch] of chars) if (used.has(ch)) legend[ch] = name(net);
  for (const [ch, net] of pours) legend[ch] = `${name(net)} pour`;
  const fixed: [string, string][] = [
    ['o', 'via or hole (vias lists them)'],
    ['X', 'copper of two nets overlapping, or copper on an unplated hole'],
    ['#', 'keep-out'],
    ['+', `courtyard of a part on this side`],
    ['.', 'free'],
    [' ', 'off the board'],
    ['~', 'pour of a net without a letter'],
    ['*', 'copper of a net beyond the letters and digits'],
  ];
  for (const [ch, what] of fixed) if (used.has(ch) && !(ch in legend)) legend[ch] = what;
  return {
    rect_mm: [r3(x0), r3(y0), r3(x1), r3(y1)],
    layer,
    cell_mm: cell,
    ...(coarser ? { note: `cell_mm ${cellMm} would need more than ${REGION_MAX_COLS} × ${REGION_MAX_ROWS} cells: ${cell} mm cells instead (a smaller region keeps them finer)` } : {}),
    cols,
    rows,
    reading: 'One character per cell, y down. The first line names the left edge x (mm) of every 10th column, marked | on the ruler below it; each row starts with its top edge y (mm). A cell shows what comes within half a cell of its centre.',
    raster,
    legend,
    ...(vias.length ? { vias: vias.slice(0, 30) } : {}),
  };
}
