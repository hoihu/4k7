/**
 * The design document's hand-assembly page: for whoever populates a board by hand. Each board is
 * drawn as a plain top view (outline, holes, and every part's courtyard, pads, body, polarity mark
 * and reference), next to its BOM lines with a box to tick. In the downloaded file a click on a line
 * lights up its parts on the board (the others fade), a click on a part picks its line, and the
 * ticks are kept in the browser (localStorage, per project). Printed, it is a plain drawing and list.
 * The page is HTML, CSS and a small script of its own: it works opened from disk, offline.
 * See docs/design/assembly.md.
 */
import { bomLines } from '@4k7/fab';
import { bodyOutline, isHole, type BoardPart, type BoardView } from '@4k7/schema';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/** A length in the drawing (mm), short and deterministic. */
const n = (v: number) => String(+v.toFixed(3));

/** A board of the design with its name (the name is shown when the design has several). */
export interface HandBoard {
  name: string;
  board: BoardView | null;
}

/** The widest and tallest the drawing may be on paper (mm), and the largest it is drawn. */
const MAX_W = 170;
const MAX_H = 120;
const MAX_SCALE = 6;

const STYLE = `
.ha-board { margin: 0 0 8mm; }
.ha-fig { margin: 0 0 4mm; border: 0.2mm solid #e2e8f0; border-radius: 2.5mm; background: #fff; padding: 3mm; display: flex; justify-content: center; }
.ha-fig svg { display: block; max-width: 100%; height: auto; }
.ha-svg .ha-edge { fill: #f8fafc; stroke: #000; stroke-width: 0.15; }
.ha-svg .ha-cut, .ha-svg .ha-hole { fill: #fff; stroke: #555; stroke-width: 0.08; }
.ha-svg .hc { fill: none; stroke: #cbd5e1; stroke-width: 0.05; stroke-dasharray: 0.3 0.2; }
.ha-svg .hd { fill: #d4d4d4; }
.ha-svg .hb { fill: rgba(255, 255, 255, 0.55); stroke: #000; stroke-width: 0.12; stroke-linejoin: round; }
.ha-svg .hm { fill: none; stroke: #000; stroke-linecap: round; }
.ha-svg .hmd { fill: #000; }
.ha-svg .hl { fill: #000; font-weight: 700; text-anchor: middle; dominant-baseline: central; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ha-svg .bottom .hd { fill: #bfd3ee; }
.ha-svg .bottom .hb { stroke: #2f6fc6; stroke-dasharray: 0.4 0.25; }
.ha-svg .bottom .hm { stroke: #2f6fc6; }
.ha-svg .bottom .hmd, .ha-svg .bottom .hl { fill: #2f6fc6; }
.ha-svg .dnp { opacity: 0.35; }
.ha td.box { width: 5mm; }
.ha input { margin: 0; width: 3.4mm; height: 3.4mm; vertical-align: middle; }
@media screen {
  .ha-fig { position: sticky; top: 0; z-index: 1; }
  .ha-fig svg { max-height: 50vh; }
  .ha tr[data-refs] { cursor: pointer; scroll-margin-top: 55vh; }
  .ha tr[data-refs]:hover td { background: #eff6ff; }
  .ha tr.on td { background: #fde68a !important; }
  .ha tr.done td:not(.box) { color: #94a3b8; text-decoration: line-through; }
  .ha-svg .hp[data-ref] { cursor: pointer; }
  .ha-svg .hp.done .hb { fill: #bbf7d0; }
  .ha-board.sel .hp { opacity: 0.25; }
  .ha-board.sel .hp.on { opacity: 1; }
  .ha-svg .hp.on .hb { fill: #fbbf24; stroke: #b45309; stroke-width: 0.3; stroke-dasharray: none; }
  .ha-svg .hp.on .hc { stroke: #d97706; stroke-width: 0.2; stroke-dasharray: none; }
  .ha-svg .hp.on .hl { fill: #000; }
}
@media print {
  .ha-hint { display: none; }
  .ha-board + .ha-board { break-before: page; }
}
`;

/*
 * The page's script, the same for every design: it reads the refs from the rows' and parts'
 * attributes (never from the design's text), so nothing of the design is in it. Old-browser plain.
 */
export const HAND_SCRIPT = `(function () {
  var all = document.querySelectorAll('.ha');
  for (var i = 0; i < all.length; i++) init(all[i]);
  function init(ha) {
    if (ha.getAttribute('data-live')) return;
    ha.setAttribute('data-live', '1');
    var key = ha.getAttribute('data-store'), done = {}, current = null;
    try { done = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) { done = {}; }
    function save() { try { localStorage.setItem(key, JSON.stringify(done)); } catch (e) {} }
    function partsOf(row) {
      var refs = row.getAttribute('data-refs').split(' '), ps = row.closest('.ha-board').querySelectorAll('.hp[data-ref]'), out = [];
      for (var j = 0; j < ps.length; j++) if (refs.indexOf(ps[j].getAttribute('data-ref')) >= 0) out.push(ps[j]);
      return out;
    }
    function light(row, on) {
      row.classList.toggle('on', on);
      row.closest('.ha-board').classList.toggle('sel', on);
      var ps = partsOf(row);
      for (var j = 0; j < ps.length; j++) ps[j].classList.toggle('on', on);
      return ps;
    }
    function select(row, from) {
      var again = row === current;
      if (current) light(current, false);
      current = again ? null : row;
      if (!current) return;
      var ps = light(row, true);
      if (from === 'part') row.scrollIntoView({ block: 'nearest' });
      else if (ps[0] && ps[0].scrollIntoView) ps[0].scrollIntoView({ block: 'nearest' });
    }
    function paint(row) {
      var d = !!done[row.getAttribute('data-key')], box = row.querySelector('input');
      row.classList.toggle('done', d);
      if (box) box.checked = d;
      var ps = partsOf(row);
      for (var j = 0; j < ps.length; j++) ps[j].classList.toggle('done', d);
    }
    var rows = ha.querySelectorAll('tr[data-refs]');
    for (var r = 0; r < rows.length; r++) {
      (function (row) {
        paint(row);
        row.addEventListener('click', function (e) { if (!e.target.closest('input')) select(row, 'row'); });
        var box = row.querySelector('input');
        if (box) box.addEventListener('change', function () {
          if (box.checked) done[row.getAttribute('data-key')] = 1; else delete done[row.getAttribute('data-key')];
          save();
          paint(row);
        });
      })(rows[r]);
    }
    ha.addEventListener('click', function (e) {
      var part = e.target.closest && e.target.closest('.hp[data-ref]');
      if (!part) return;
      var ref = part.getAttribute('data-ref'), mine = part.closest('.ha-board').querySelectorAll('tr[data-refs]');
      for (var j = 0; j < mine.length; j++) if (mine[j].getAttribute('data-refs').split(' ').indexOf(ref) >= 0) return select(mine[j], 'part');
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && current) select(current, 'row'); });
  }
})();`;

/** One part: courtyard, pads, body (its chamfer at pin 1), polarity mark and reference, in a group carrying its ref. */
function partSvg(p: BoardPart, board: string | null): string {
  const cls = ['hp', p.side === 'bottom' ? 'bottom' : '', p.dnp ? 'dnp' : ''].filter(Boolean).join(' ');
  const c = p.courtyard;
  const pads = p.pads.map((d) => `<rect class="hd" x="${n(d.x - d.w / 2)}" y="${n(d.y - d.h / 2)}" width="${n(d.w)}" height="${n(d.h)}"${d.shape === 'round' ? ` rx="${n(Math.min(d.w, d.h) / 2)}"` : ''}/>`);
  const body = p.body.w > 0 && p.body.h > 0 ? p.body : c;
  const outline = p.body.round ? `<ellipse class="hb" cx="${n(body.x + body.w / 2)}" cy="${n(body.y + body.h / 2)}" rx="${n(body.w / 2)}" ry="${n(body.h / 2)}"/>` : `<polygon class="hb" points="${bodyOutline(body).map(n).join(' ')}"/>`;
  const mark = [
    ...(p.mark?.strokes ?? []).map((s) => `<polyline class="hm" stroke-width="${n(s.w)}" points="${s.pts.map(n).join(' ')}"/>`),
    ...(p.mark?.dots ?? []).map((d) => `<circle class="hmd" cx="${n(d.x)}" cy="${n(d.y)}" r="${n(d.d / 2)}"/>`),
  ];
  // the reference as large as fits the body, along its longer side
  const text = p.dnp ? `${p.refdes} DNP` : p.refdes;
  const [along, across] = body.h > body.w * 1.3 ? [body.h, body.w] : [body.w, body.h];
  const size = Math.max(0.35, Math.min(2, (along * 0.9) / (0.62 * text.length), across * 0.75));
  const [cx, cy] = [body.x + body.w / 2, body.y + body.h / 2];
  const turn = along === body.h && body.h !== body.w ? ` transform="rotate(-90 ${n(cx)} ${n(cy)})"` : '';
  const title = [p.refdes, p.value, p.pkg, p.side === 'bottom' ? 'bottom side' : '', p.dnp ? 'not fitted' : ''].filter(Boolean).join(' · ');
  const data = p.dnp ? '' : ` data-ref="${esc(p.refdes)}"${board !== null ? ` data-board="${esc(board)}"` : ''}`;
  return (
    `<g class="${cls}"${data}><title>${esc(title)}</title>` +
    `<rect class="hc" x="${n(c.x)}" y="${n(c.y)}" width="${n(c.w)}" height="${n(c.h)}"/>${pads.join('')}${outline}${mark.join('')}` +
    `<text class="hl" x="${n(cx)}" y="${n(cy)}" font-size="${n(size)}"${turn}>${esc(text)}</text></g>`
  );
}

/** The board seen from the top: outline, cutouts, holes, then the bottom side's parts (dashed) under the top side's. */
function boardSvg(b: BoardView, board: string | null): string {
  const placed = b.parts.filter((p) => !isHole(p));
  const boxes = [{ x: 0, y: 0, w: b.outline.w, h: b.outline.h }, ...placed.map((p) => p.courtyard)];
  const air = 1;
  const x0 = Math.min(...boxes.map((r) => r.x)) - air;
  const y0 = Math.min(...boxes.map((r) => r.y)) - air;
  const w = Math.max(...boxes.map((r) => r.x + r.w)) + air - x0;
  const h = Math.max(...boxes.map((r) => r.y + r.h)) + air - y0;
  const scale = Math.min(MAX_W / w, MAX_H / h, MAX_SCALE);
  const edge = b.shape?.length
    ? `<polygon class="ha-edge" points="${b.shape.map(n).join(' ')}"/>`
    : `<rect class="ha-edge" x="0" y="0" width="${n(b.outline.w)}" height="${n(b.outline.h)}"${b.cornerRadius ? ` rx="${n(b.cornerRadius)}"` : ''}/>`;
  const cuts = b.cutouts.map((c) => {
    const turn = c.angle ? ` transform="rotate(${n(c.angle)} ${n(c.x)} ${n(c.y)})"` : '';
    if (c.shape === 'circle') return `<circle class="ha-cut" cx="${n(c.x)}" cy="${n(c.y)}" r="${n(c.w / 2)}"/>`;
    const r = c.shape === 'slot' ? Math.min(c.w, c.h) / 2 : c.r;
    return `<rect class="ha-cut" x="${n(c.x - c.w / 2)}" y="${n(c.y - c.h / 2)}" width="${n(c.w)}" height="${n(c.h)}"${r ? ` rx="${n(r)}"` : ''}${turn}/>`;
  });
  const holes = b.parts.filter(isHole).flatMap((p) => p.pads.map((d) => `<circle class="ha-hole" cx="${n(d.x)}" cy="${n(d.y)}" r="${n((d.drill ?? Math.min(d.w, d.h)) / 2)}"/>`));
  const parts = [...placed.filter((p) => p.side === 'bottom'), ...placed.filter((p) => p.side !== 'bottom')].map((p) => partSvg(p, board));
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" class="ha-svg" viewBox="${n(x0)} ${n(y0)} ${n(w)} ${n(h)}" style="width:${(w * scale).toFixed(1)}mm">` +
    `${edge}${cuts.join('')}${holes.join('')}${parts.join('')}</svg>`
  );
}

/**
 * The hand-assembly page's HTML (its style and script inside), or '' when no board has a part on it
 * (the page is left out). `boards`: every board of the design, first board first; `project` keys the
 * ticks kept in the browser.
 */
export function handAssemblyHtml(boards: HandBoard[] | null, project: string): string {
  const several = (boards?.length ?? 0) > 1;
  const shown = (boards ?? []).filter((x): x is { name: string; board: BoardView } => !!x.board && x.board.parts.some((p) => !isHole(p)));
  if (!shown.length) return '';
  const html = shown.map(({ name, board: b }) => {
    const board = several ? name : null;
    const sideOf = new Map(b.parts.map((p) => [p.refdes, p.side]));
    const lines = bomLines(b);
    const twoSided = lines.some((g) => g.refs.some((r) => sideOf.get(r) === 'bottom'));
    const rows = lines.map((g) => {
      const refs = g.refs.join(' ');
      const sides = [...new Set(g.refs.map((r) => sideOf.get(r) ?? 'top'))].sort().reverse().join(', ');
      return (
        `<tr data-refs="${esc(refs)}" data-key="${esc(`${name}|${refs}`)}"><td class="box"><input type="checkbox" aria-label="${esc(`${refs} placed`)}"></td>` +
        `<td class="n">${g.refs.length}</td><td>${esc(g.value)}${g.mpn && g.mpn !== g.value ? ` <span class="muted mono">${esc(g.mpn)}</span>` : ''}</td><td>${esc(g.pkg)}</td>` +
        `${twoSided ? `<td>${sides}</td>` : ''}<td class="refs">${esc(refs)}</td></tr>`
      );
    });
    const bottom = twoSided ? ' Parts on the bottom side are blue and dashed, seen through the board.' : '';
    return (
      `<div class="ha-board"${board !== null ? ` data-board="${esc(board)}"` : ''}>${board !== null ? `<h3>${esc(board)}</h3>` : ''}` +
      `<div class="ha-fig">${boardSvg(b, board)}</div>` +
      (bottom ? `<p class="muted">Top view.${bottom}</p>` : '') +
      `<table><thead><tr><th>Placed</th><th class="n">Qty</th><th>Value</th><th>Package</th>${twoSided ? '<th>Side</th>' : ''}<th>Designators</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
    );
  });
  return (
    `<style>${STYLE}</style><div class="ha" data-store="${esc(`4k7-hand-assembly:${project}`)}">` +
    `<p class="ha-hint">For populating ${several ? 'the boards' : 'the board'} by hand, line by line. Click a line to light up its parts on the board, or click a part to find its line; Esc clears. Tick a line once its parts are placed: this browser keeps the ticks for this project.</p>` +
    `${html.join('')}<script>${HAND_SCRIPT}</script></div>`
  );
}
