import { zoneRects, type BoardView, type CopperLayer, type Track, type Via } from '@4k7/schema';
import { box, padShape, rect, trackShapes, type Shape } from './neighbourhood.ts';

/**
 * get_region_svg: a small board region as a vector SVG in board millimetres (viewBox = the region,
 * y down), every element with its id, ref or net, written here rather than taken from the web app's
 * renderer. Shares the pad and track shapes of get_neighbourhood and get_region_ascii. See
 * docs/design/ops-api.md.
 */

/** At most this many elements are drawn; the rest are counted in a note. */
export const REGION_SVG_CAP = 400;

/** Net colours in order of first appearance, then grey. */
const PALETTE = ['#d62728', '#1f77b4', '#2ca02c', '#ff7f0e', '#9467bd', '#8c564b', '#e377c2', '#17becf', '#bcbd22', '#7f7f7f'];
const OTHER = '#999999';
/** Layers bottom first, so the top layer is drawn last (on top). */
const ORDER: CopperLayer[] = ['B.Cu', 'In2.Cu', 'In1.Cu', 'F.Cu'];

const n = (v: number) => String(Math.round(v * 1000) / 1000);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** An element to draw: its SVG text, its rank in drawing order, and its priority under the cap (lower first). */
interface El {
  svg: string;
  z: number;
  keep: number;
}

/**
 * The SVG of `area` (x0, y0, x1, y1 mm) of board `b`: on `layer`, or on every copper layer of the
 * board when it is undefined. `copper`: its tracks and vias (drawn, or the router's) with their ids.
 */
export function regionSvg(
  b: BoardView,
  copper: { tracks: [Track, string][]; vias: [Via, string | undefined][] },
  area: [number, number, number, number],
  layer: CopperLayer | undefined,
  name: (netId: string) => string,
) {
  const [x0, y0, x1, y1] = area;
  const layers = layer ? [layer] : b.layers;
  const on = (ls: CopperLayer[]) => ls.some((l) => layers.includes(l));
  const inView = (shapes: Shape[]) => shapes.some((s) => {
    const [a, c, d, e] = box(s);
    return a <= x1 && d >= x0 && c <= y1 && e >= y0;
  });
  const z = (l: CopperLayer) => ORDER.indexOf(l);
  const colours = new Map<string, string>();
  const colour = (netId: string) => {
    let c = colours.get(netId);
    if (!c) colours.set(netId, (c = PALETTE[colours.size] ?? OTHER));
    return c;
  };
  const net = (netId: string | undefined) => (netId ? ` data-net="${esc(name(netId))}"` : '');
  const els: El[] = [];

  // pads: rect, circle or oval (a rect with fully round corners) as the footprint says
  for (const p of b.parts) {
    for (const pad of p.pads) {
      if (pad.npth) {
        if (!inView([padShape(pad)])) continue;
        els.push({ svg: `<circle class="hole" data-ref="${esc(`${p.refdes}.${pad.number}`)}" cx="${n(pad.x)}" cy="${n(pad.y)}" r="${n(Math.min(pad.w, pad.h) / 2)}" fill="none" stroke="#000" stroke-width="0.05"/>`, z: 9, keep: 0 });
        continue;
      }
      if (!on(pad.layers) || !inView([padShape(pad)])) continue;
      const c = pad.netId ? colour(pad.netId) : OTHER;
      const through = pad.layers.length > 1;
      const attrs = `class="pad" data-ref="${esc(`${p.refdes}.${pad.number}`)}"${net(pad.netId)} data-layer="${through ? 'through' : pad.layers[0]}"${pad.drill ? ` data-drill="${n(pad.drill)}"` : ''} fill="${c}"`;
      const z = through ? 9 : ORDER.indexOf(pad.layers[0]!) * 2 + 1;
      if (pad.shape === 'round' && Math.abs(pad.w - pad.h) < 1e-9) els.push({ svg: `<circle ${attrs} cx="${n(pad.x)}" cy="${n(pad.y)}" r="${n(pad.w / 2)}"/>`, z, keep: 0 });
      else {
        const rr = pad.shape === 'round' ? ` rx="${n(Math.min(pad.w, pad.h) / 2)}"` : '';
        els.push({ svg: `<rect ${attrs} x="${n(pad.x - pad.w / 2)}" y="${n(pad.y - pad.h / 2)}" width="${n(pad.w)}" height="${n(pad.h)}"${rr}/>`, z, keep: 0 });
      }
    }
  }
  // vias: through every layer, drawn on top
  for (const [v, id] of copper.vias) {
    if (!inView([{ pts: [v.x, v.y], r: v.pad / 2 }])) continue;
    els.push({ svg: `<circle class="via"${id ? ` data-id="${esc(id)}"` : ''}${net(v.netId)} data-drill="${n(v.drill)}" cx="${n(v.x)}" cy="${n(v.y)}" r="${n(v.pad / 2)}" fill="${colour(v.netId)}" stroke="#000" stroke-width="0.02"/>`, z: 10, keep: 0 });
  }
  // tracks: stroked polylines as wide as the track; a square end is cut off at its point (butt), a
  // round end a half circle round it; one of each: butt, and a disc at the round end
  for (const [t, id] of copper.tracks) {
    if (!layers.includes(t.layer) || !inView(trackShapes(t))) continue;
    const [c0, c1] = [t.caps?.[0] ?? 'round', t.caps?.[1] ?? 'round'];
    const cap = c0 === 'round' && c1 === 'round' ? 'round' : 'butt';
    const pts = t.pts.length === 2 ? [...t.pts, ...t.pts] : t.pts;
    const pairs: string[] = [];
    for (let i = 0; i + 1 < pts.length; i += 2) pairs.push(`${n(pts[i]!)},${n(pts[i + 1]!)}`);
    const c = colour(t.netId);
    const attrs = `data-id="${esc(id)}"${net(t.netId)} data-layer="${t.layer}"`;
    // a filled polygon (draw_polygon): its area
    let svg = t.fill ? `<polygon class="polygon" ${attrs} points="${pairs.slice(0, -1).join(' ')}" fill="${c}"/>` : `<polyline class="track" ${attrs} data-caps="${c0},${c1}" points="${pairs.join(' ')}" fill="none" stroke="${c}" stroke-width="${n(t.width)}" stroke-linecap="${cap}" stroke-linejoin="round"/>`;
    if (cap === 'butt' && !t.fill) {
      const ends: [number, number][] = [];
      if (c0 === 'round') ends.push([pts[0]!, pts[1]!]);
      if (c1 === 'round') ends.push([pts.at(-2)!, pts.at(-1)!]);
      for (const [x, y] of ends) svg += `<circle class="track-end" ${attrs} cx="${n(x)}" cy="${n(y)}" r="${n(t.width / 2)}" fill="${c}"/>`;
    }
    els.push({ svg, z: z(t.layer) * 2, keep: 1 });
  }
  // pours: one path of a zone's filled rectangles that reach the region
  for (const zn of b.zones) {
    if (!layers.includes(zn.layer)) continue;
    let d = '';
    const rects = zoneRects(zn);
    for (let i = 0; i + 3 < rects.length; i += 4) {
      const [rx, ry, rw, rh] = [rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!];
      if (rx > x1 || ry > y1 || rx + rw < x0 || ry + rh < y0) continue;
      d += `M${n(rx)} ${n(ry)}h${n(rw)}v${n(rh)}h${n(-rw)}z`;
    }
    if (d) els.push({ svg: `<path class="pour"${net(zn.netId)} data-layer="${zn.layer}" d="${d}" fill="${colour(zn.netId)}" fill-opacity="0.25"/>`, z: z(zn.layer) * 2 - 1, keep: 3 });
  }
  // courtyards of the parts on the sides shown, keep-outs: dashed outlines
  const sides = new Set(layers.flatMap((l) => (l === 'F.Cu' ? ['top'] : l === 'B.Cu' ? ['bottom'] : [])));
  for (const p of b.parts) {
    const cy = p.courtyard;
    if (!sides.has(p.side) || !inView([{ pts: rect(cy.x, cy.y, cy.w, cy.h), r: 0 }])) continue;
    els.push({ svg: `<rect class="courtyard" data-ref="${esc(p.refdes)}" data-side="${p.side}" x="${n(cy.x)}" y="${n(cy.y)}" width="${n(cy.w)}" height="${n(cy.h)}" fill="none" stroke="#666" stroke-width="0.05" stroke-dasharray="0.2 0.1"/>`, z: 11, keep: 2 });
  }
  for (const k of b.keepouts) {
    if (!on(k.layers) || !inView([{ pts: k.poly, r: 0 }])) continue;
    const pts: string[] = [];
    for (let i = 0; i + 1 < k.poly.length; i += 2) pts.push(`${n(k.poly[i]!)},${n(k.poly[i + 1]!)}`);
    els.push({ svg: `<polygon class="keepout" data-id="${esc(k.id)}" data-layers="${k.layers.join(',')}" data-forbid="${k.forbid.join(',')}" points="${pts.join(' ')}" fill="none" stroke="#c00" stroke-width="0.05" stroke-dasharray="0.3 0.15"/>`, z: 12, keep: 2 });
  }
  // the board outline where it runs through the region
  const outline = b.shape ?? rect(0, 0, b.outline.w, b.outline.h);
  let edge = false;
  for (let i = 0; i < outline.length && !edge; i += 2) {
    const [ax, ay, bx, by] = [outline[i]!, outline[i + 1]!, outline[(i + 2) % outline.length]!, outline[(i + 3) % outline.length]!];
    edge = Math.min(ax, bx) <= x1 && Math.max(ax, bx) >= x0 && Math.min(ay, by) <= y1 && Math.max(ay, by) >= y0;
  }
  if (edge) {
    const svg = b.shape
      ? `<polygon class="outline" points="${outline.reduce((s, v, i) => s + (i % 2 ? ',' : i ? ' ' : '') + n(v), '')}" fill="none" stroke="#000" stroke-width="0.1"/>`
      : `<rect class="outline" x="0" y="0" width="${n(b.outline.w)}" height="${n(b.outline.h)}"${b.cornerRadius ? ` rx="${n(b.cornerRadius)}"` : ''} fill="none" stroke="#000" stroke-width="0.1"/>`;
    els.push({ svg, z: 13, keep: 0 });
  }

  // under the cap: pads, vias and the outline first, then tracks, outlines, pours; drawn bottom up
  const kept = els.map((e, i) => ({ e, i })).sort((a, b) => a.e.keep - b.e.keep || a.i - b.i);
  const left = Math.max(0, kept.length - REGION_SVG_CAP);
  const drawn = kept.slice(0, REGION_SVG_CAP).sort((a, b) => a.e.z - b.e.z || a.i - b.i);
  const [w, h] = [x1 - x0, y1 - y0];
  const legend = [...colours].map(([id, c]) => `${c} ${name(id)}`);
  const note = left ? `${left} more elements not drawn (at most ${REGION_SVG_CAP}; pours are left out first, then courtyards and keep-outs, then tracks): a smaller region or one layer shows them` : undefined;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(x0)} ${n(y0)} ${n(w)} ${n(h)}" width="${n(w)}mm" height="${n(h)}mm">`,
    `<!-- board mm, y down; layers ${layers.join(', ')} -->`,
    ...(legend.length ? [`<!-- nets: ${esc(legend.join('; ')).replace(/--/g, '- -')} -->`] : []),
    `<defs><clipPath id="region"><rect x="${n(x0)}" y="${n(y0)}" width="${n(w)}" height="${n(h)}"/></clipPath></defs>`,
    `<g clip-path="url(#region)">`,
    ...drawn.map((d) => d.e.svg),
    `</g>`,
    ...(note ? [`<!-- ${note} -->`] : []),
    `</svg>`,
  ].join('\n');
  return {
    rect_mm: area.map(n).map(Number),
    layers,
    elements: drawn.length,
    ...(note ? { note } : {}),
    svg,
  };
}
