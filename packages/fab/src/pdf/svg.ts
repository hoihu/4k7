/**
 * The SVG the schematic canvas draws, as PDF drawing operators: a small reader for the subset it
 * uses (g with transforms, line, rect with rx, circle, polyline, polygon, path, text with
 * text-anchor and tspans), styled by class from a stylesheet (the print style: black on white).
 * Elements the stylesheet hides (display: none) are left out. Text stays text, in the one font
 * the PDF embeds. See docs/design/schematic-drawing.md §9.
 */

export interface El {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
export type Node = El | string;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The font text is set in: widths, and the codes a PDF string of the text holds. */
export interface PdfFont {
  /** The text's advance in em (letter spacing not included). */
  advance(text: string): number;
  /** The text as a hex string of glyph codes (`<…>`). */
  encode(text: string): string;
}

/* ---------------------------------- XML ---------------------------------- */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

/** An SVG fragment (the content of an `<svg>` as the browser serialises it, or a whole one) as a tree under a root of `rootClass`. */
export function parseSvg(src: string, rootClass = ''): El {
  const root: El = { tag: 'svg', attrs: rootClass ? { class: rootClass } : {}, children: [] };
  const stack: El[] = [root];
  const top = () => stack[stack.length - 1]!;
  const attr = /\s*([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const end = lt < 0 ? src.length : lt;
    if (end > i) top().children.push(decodeEntities(src.slice(i, end)));
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      const c = src.indexOf('-->', lt + 4);
      i = c < 0 ? src.length : c + 3;
      continue;
    }
    if (src[lt + 1] === '!' || src[lt + 1] === '?') {
      const c = src.indexOf('>', lt);
      i = c < 0 ? src.length : c + 1;
      continue;
    }
    if (src[lt + 1] === '/') {
      const c = src.indexOf('>', lt);
      const name = src.slice(lt + 2, c < 0 ? src.length : c).trim().toLowerCase();
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.tag === name) {
          stack.length = k;
          break;
        }
      }
      i = c < 0 ? src.length : c + 1;
      continue;
    }
    const name = /^<([A-Za-z][\w:.-]*)/.exec(src.slice(lt, lt + 64))?.[1];
    if (!name) {
      top().children.push('<');
      i = lt + 1;
      continue;
    }
    const el: El = { tag: name.toLowerCase(), attrs: {}, children: [] };
    let j = lt + 1 + name.length;
    for (;;) {
      while (j < src.length && /\s/.test(src[j]!)) j++;
      if (j >= src.length || src[j] === '>' || src.startsWith('/>', j)) break;
      attr.lastIndex = j;
      const m = attr.exec(src);
      if (!m || m[0].length === 0) {
        j++;
        continue;
      }
      el.attrs[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
      j = attr.lastIndex;
    }
    const selfClosing = src.startsWith('/>', j);
    i = selfClosing ? j + 2 : j + 1;
    top().children.push(el);
    if (!selfClosing) stack.push(el);
  }
  return root;
}

/* ---------------------------------- CSS ---------------------------------- */

interface Compound {
  tag?: string;
  classes: string[];
}
export interface Rule {
  sel: Compound[];
  spec: number;
  order: number;
  decls: [string, string][];
}

/** A stylesheet of class and element selectors (descendant combinators only); other selectors are skipped. */
export function parseCss(css: string): Rule[] {
  const rules: Rule[] = [];
  let order = 0;
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const decls = declarations(m[2]!);
    for (const s of m[1]!.split(',')) {
      const parts = s.trim().split(/\s+/);
      const sel: Compound[] = [];
      let ok = parts.length > 0;
      for (const p of parts) {
        const c = /^([a-z][\w-]*|\*)?((?:\.[\w-]+)*)$/i.exec(p);
        if (!c || (!c[1] && !c[2])) {
          ok = false;
          break;
        }
        sel.push({ ...(c[1] && c[1] !== '*' ? { tag: c[1].toLowerCase() } : {}), classes: c[2] ? c[2].slice(1).split('.') : [] });
      }
      if (!ok) continue;
      const spec = sel.reduce((n, c) => n + c.classes.length * 1000 + (c.tag ? 1 : 0), 0);
      rules.push({ sel, spec, order: order++, decls });
    }
  }
  return rules.sort((a, b) => a.spec - b.spec || a.order - b.order);
}

function declarations(s: string): [string, string][] {
  return s
    .split(';')
    .map((d) => {
      const k = d.indexOf(':');
      return k < 0 ? null : ([d.slice(0, k).trim().toLowerCase(), d.slice(k + 1).replace(/!important/i, '').trim()] as [string, string]);
    })
    .filter((d): d is [string, string] => !!d && !!d[0] && !!d[1]);
}

const classesOf = (el: El) => (el.attrs.class ?? '').split(/\s+/).filter(Boolean);
const compoundMatches = (c: Compound, el: El) => (!c.tag || c.tag === el.tag) && c.classes.every((k) => classesOf(el).includes(k));

/** Whether `rule` matches the last element of `chain` (root first). */
function matches(rule: Rule, chain: El[]): boolean {
  const sel = rule.sel;
  if (!compoundMatches(sel[sel.length - 1]!, chain[chain.length - 1]!)) return false;
  let k = sel.length - 2;
  for (let a = chain.length - 2; a >= 0 && k >= 0; a--) if (compoundMatches(sel[k]!, chain[a]!)) k--;
  return k < 0;
}

export type Style = Record<string, string>;

const INHERITED = new Set(['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-miterlimit', 'font-size', 'font-weight', 'font-family', 'letter-spacing', 'text-anchor', 'visibility']);
const PRESENTATION = new Set([...INHERITED, 'display']);

/** The computed style of the last element of `chain`: inherited, then its presentation attributes, the stylesheet, its style attribute. */
export function computeStyle(chain: El[], parent: Style, rules: Rule[]): Style {
  const el = chain[chain.length - 1]!;
  const s: Style = {};
  for (const k in parent) if (INHERITED.has(k)) s[k] = parent[k]!;
  const set = (k: string, v: string) => {
    if (v !== 'inherit') s[k] = v;
  };
  for (const [k, v] of Object.entries(el.attrs)) if (PRESENTATION.has(k)) set(k, v);
  for (const r of rules) if (matches(r, chain)) for (const [k, v] of r.decls) set(k, v);
  if (el.attrs.style) for (const [k, v] of declarations(el.attrs.style)) set(k, v);
  return s;
}

/* ------------------------------- transforms ------------------------------- */

/** An affine matrix as SVG and PDF write it: x' = a x + c y + e, y' = b x + d y + f. */
export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `m` after `n` (n applied first). */
export function mul(m: Matrix, n: Matrix): Matrix {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}

export function parseTransform(s: string): Matrix {
  let m = IDENTITY;
  for (const f of s.matchAll(/([a-zA-Z]+)\s*\(([^)]*)\)/g)) {
    const v = numbers(f[2]!);
    const [a = 0, b, c] = v;
    let t: Matrix = IDENTITY;
    switch (f[1]) {
      case 'matrix':
        if (v.length === 6) t = v as Matrix;
        break;
      case 'translate':
        t = [1, 0, 0, 1, a, b ?? 0];
        break;
      case 'scale':
        t = [a, 0, 0, b ?? a, 0, 0];
        break;
      case 'rotate': {
        const r = (a * Math.PI) / 180;
        const [cos, sin] = [Math.cos(r), Math.sin(r)];
        t = [cos, sin, -sin, cos, 0, 0];
        if (b !== undefined && c !== undefined) t = mul(mul([1, 0, 0, 1, b, c], t), [1, 0, 0, 1, -b, -c]);
        break;
      }
      case 'skewX':
        t = [1, 0, Math.tan((a * Math.PI) / 180), 1, 0, 0];
        break;
      case 'skewY':
        t = [1, Math.tan((a * Math.PI) / 180), 0, 1, 0, 0];
        break;
    }
    m = mul(m, t);
  }
  return m;
}

const numbers = (s: string): number[] => (s.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
const num = (s: string | undefined, d = 0) => {
  const v = s === undefined ? NaN : parseFloat(s);
  return Number.isFinite(v) ? v : d;
};

/* ---------------------------------- paths --------------------------------- */

type Pt = [number, number];
/** A path as absolute moves, lines, cubic curves and closes. */
export type Seg = { op: 'M' | 'L'; p: Pt } | { op: 'C'; c1: Pt; c2: Pt; p: Pt } | { op: 'Z' };

/** SVG path data (every command, relative ones and arcs too) as absolute segments; quadratic curves and arcs become cubic ones. */
export function parsePath(d: string): Seg[] {
  const out: Seg[] = [];
  const toks = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  let i = 0;
  let cmd = '';
  let cur: Pt = [0, 0];
  let start: Pt = [0, 0];
  let lastC: Pt | null = null; // the last cubic's second control point (S)
  let lastQ: Pt | null = null; // the last quadratic's control point (T)
  const isNum = (t: string | undefined) => t !== undefined && !/^[a-zA-Z]$/.test(t);
  const n = () => Number(toks[i++]);
  const quad = (q: Pt, p: Pt) => {
    out.push({ op: 'C', c1: [cur[0] + (2 / 3) * (q[0] - cur[0]), cur[1] + (2 / 3) * (q[1] - cur[1])], c2: [p[0] + (2 / 3) * (q[0] - p[0]), p[1] + (2 / 3) * (q[1] - p[1])], p });
  };
  while (i < toks.length) {
    if (!isNum(toks[i])) cmd = toks[i++]!;
    else if (!cmd) {
      i++;
      continue;
    }
    const rel = cmd === cmd.toLowerCase();
    const o: Pt = rel ? cur : [0, 0];
    const C = cmd.toUpperCase();
    if (C === 'Z') {
      out.push({ op: 'Z' });
      cur = start;
      lastC = lastQ = null;
      continue;
    }
    if (!isNum(toks[i])) continue;
    let nextC: Pt | null = null;
    let nextQ: Pt | null = null;
    if (C === 'M') {
      cur = start = [o[0] + n(), o[1] + n()];
      out.push({ op: 'M', p: cur });
      cmd = rel ? 'l' : 'L'; // further pairs are lines
    } else if (C === 'L') {
      cur = [o[0] + n(), o[1] + n()];
      out.push({ op: 'L', p: cur });
    } else if (C === 'H') {
      cur = [(rel ? cur[0] : 0) + n(), cur[1]];
      out.push({ op: 'L', p: cur });
    } else if (C === 'V') {
      cur = [cur[0], (rel ? cur[1] : 0) + n()];
      out.push({ op: 'L', p: cur });
    } else if (C === 'C' || C === 'S') {
      const c1: Pt = C === 'C' ? [o[0] + n(), o[1] + n()] : lastC ? [2 * cur[0] - lastC[0], 2 * cur[1] - lastC[1]] : cur;
      const c2: Pt = [o[0] + n(), o[1] + n()];
      const p: Pt = [o[0] + n(), o[1] + n()];
      out.push({ op: 'C', c1, c2, p });
      cur = p;
      nextC = c2;
    } else if (C === 'Q' || C === 'T') {
      const q: Pt = C === 'Q' ? [o[0] + n(), o[1] + n()] : lastQ ? [2 * cur[0] - lastQ[0], 2 * cur[1] - lastQ[1]] : cur;
      const p: Pt = [o[0] + n(), o[1] + n()];
      quad(q, p);
      cur = p;
      nextQ = q;
    } else if (C === 'A') {
      const [rx, ry, rot, large, sweep] = [n(), n(), n(), n(), n()];
      const p: Pt = [o[0] + n(), o[1] + n()];
      for (const s of arc(cur, p, rx, ry, rot, !!large, !!sweep)) out.push(s);
      cur = p;
    } else {
      i++; // an unknown command: skip its numbers
      continue;
    }
    lastC = nextC;
    lastQ = nextQ;
  }
  return out;
}

/** An elliptical arc (SVG endpoint form) as cubic curves (SVG 1.1 F.6). */
function arc(p0: Pt, p1: Pt, rx: number, ry: number, rotDeg: number, large: boolean, sweep: boolean): Seg[] {
  if (p0[0] === p1[0] && p0[1] === p1[1]) return [];
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (!rx || !ry) return [{ op: 'L', p: p1 }];
  const phi = (rotDeg * Math.PI) / 180;
  const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
  const dx = (p0[0] - p1[0]) / 2;
  const dy = (p0[1] - p1[1]) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num2 = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num2 / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
  const cx1 = (k * rx * y1) / ry;
  const cy1 = (-k * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (p0[0] + p1[0]) / 2;
  const cy = sin * cx1 + cos * cy1 + (p0[1] + p1[1]) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const parts = Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9);
  const step = dt / parts;
  const kappa = (4 / 3) * Math.tan(step / 4);
  const at = (t: number): Pt => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
  const d = (t: number): Pt => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];
  const out: Seg[] = [];
  for (let s = 0; s < parts; s++) {
    const a = t1 + s * step;
    const b = a + step;
    const [pa, pb, da, db] = [at(a), at(b), d(a), d(b)];
    out.push({ op: 'C', c1: [pa[0] + kappa * da[0], pa[1] + kappa * da[1]], c2: [pb[0] - kappa * db[0], pb[1] - kappa * db[1]], p: s === parts - 1 ? p1 : pb });
  }
  return out;
}

/* -------------------------------- drawing -------------------------------- */

/** A number for the PDF: at most 3 decimals, no trailing zeros. */
export const fmt = (v: number) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

/** A colour as PDF r g b (0..1); null for none. */
export function color(v: string | undefined): [number, number, number] | null {
  const s = (v ?? '').trim().toLowerCase();
  if (!s || s === 'none' || s === 'transparent') return null;
  const named: Record<string, string> = { black: '#000', white: '#fff', gray: '#808080', grey: '#808080', red: '#f00', green: '#008000', blue: '#00f', currentcolor: '#000' };
  const hex = named[s] ?? s;
  let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(hex);
  if (m) return [parseInt(m[1]! + m[1]!, 16) / 255, parseInt(m[2]! + m[2]!, 16) / 255, parseInt(m[3]! + m[3]!, 16) / 255];
  m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(hex);
  if (m) return [parseInt(m[1]!, 16) / 255, parseInt(m[2]!, 16) / 255, parseInt(m[3]!, 16) / 255];
  const rgb = /^rgba?\(([^)]*)\)$/.exec(hex);
  if (rgb) {
    const [r = 0, g = 0, b = 0, a = 1] = numbers(rgb[1]!);
    return a === 0 ? null : [r / 255, g / 255, b / 255];
  }
  return [0, 0, 0];
}

const rgb = (c: [number, number, number]) => c.map((x) => fmt(Math.round(x * 1000) / 1000)).join(' ');

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function boxOf(pts: Pt[], pad = 0): Box {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const [x, y] of pts) {
    b.x0 = Math.min(b.x0, x - pad);
    b.y0 = Math.min(b.y0, y - pad);
    b.x1 = Math.max(b.x1, x + pad);
    b.y1 = Math.max(b.y1, y + pad);
  }
  return b;
}

const apply = (m: Matrix, [x, y]: Pt): Pt => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const transformBox = (m: Matrix, b: Box) =>
  boxOf([
    apply(m, [b.x0, b.y0]),
    apply(m, [b.x1, b.y0]),
    apply(m, [b.x0, b.y1]),
    apply(m, [b.x1, b.y1]),
  ]);

function pathOps(segs: Seg[]): string {
  return segs
    .map((s) => (s.op === 'Z' ? 'h' : s.op === 'C' ? `${fmt(s.c1[0])} ${fmt(s.c1[1])} ${fmt(s.c2[0])} ${fmt(s.c2[1])} ${fmt(s.p[0])} ${fmt(s.p[1])} c` : `${fmt(s.p[0])} ${fmt(s.p[1])} ${s.op === 'M' ? 'm' : 'l'}`))
    .join(' ');
}

const pointsOf = (segs: Seg[]): Pt[] => segs.flatMap((s) => (s.op === 'Z' ? [] : s.op === 'C' ? [s.c1, s.c2, s.p] : [s.p]));

/** Bézier constant for a quarter circle. */
const KAPPA = 0.5522847498;

function ellipse(cx: number, cy: number, rx: number, ry: number): Seg[] {
  const [kx, ky] = [rx * KAPPA, ry * KAPPA];
  return [
    { op: 'M', p: [cx + rx, cy] },
    { op: 'C', c1: [cx + rx, cy + ky], c2: [cx + kx, cy + ry], p: [cx, cy + ry] },
    { op: 'C', c1: [cx - kx, cy + ry], c2: [cx - rx, cy + ky], p: [cx - rx, cy] },
    { op: 'C', c1: [cx - rx, cy - ky], c2: [cx - kx, cy - ry], p: [cx, cy - ry] },
    { op: 'C', c1: [cx + kx, cy - ry], c2: [cx + rx, cy - ky], p: [cx + rx, cy] },
    { op: 'Z' },
  ];
}

function rectSegs(x: number, y: number, w: number, h: number, rx: number, ry: number): Seg[] {
  if (rx <= 0 || ry <= 0) return [{ op: 'M', p: [x, y] }, { op: 'L', p: [x + w, y] }, { op: 'L', p: [x + w, y + h] }, { op: 'L', p: [x, y + h] }, { op: 'Z' }];
  rx = Math.min(rx, w / 2);
  ry = Math.min(ry, h / 2);
  const [kx, ky] = [rx * KAPPA, ry * KAPPA];
  return [
    { op: 'M', p: [x + rx, y] },
    { op: 'L', p: [x + w - rx, y] },
    { op: 'C', c1: [x + w - rx + kx, y], c2: [x + w, y + ry - ky], p: [x + w, y + ry] },
    { op: 'L', p: [x + w, y + h - ry] },
    { op: 'C', c1: [x + w, y + h - ry + ky], c2: [x + w - rx + kx, y + h], p: [x + w - rx, y + h] },
    { op: 'L', p: [x + rx, y + h] },
    { op: 'C', c1: [x + rx - kx, y + h], c2: [x, y + h - ry + ky], p: [x, y + h - ry] },
    { op: 'L', p: [x, y + ry] },
    { op: 'C', c1: [x, y + ry - ky], c2: [x + rx - kx, y], p: [x + rx, y] },
    { op: 'Z' },
  ];
}

function pointList(s: string | undefined): Pt[] {
  const v = numbers(s ?? '');
  const out: Pt[] = [];
  for (let i = 0; i + 1 < v.length; i += 2) out.push([v[i]!, v[i + 1]!]);
  return out;
}

/** The outline of a shape element, or null for elements that draw nothing themselves. */
function shapeOf(el: El): Seg[] | null {
  const a = el.attrs;
  switch (el.tag) {
    case 'line':
      return [{ op: 'M', p: [num(a.x1), num(a.y1)] }, { op: 'L', p: [num(a.x2), num(a.y2)] }];
    case 'rect': {
      const [w, h] = [num(a.width), num(a.height)];
      if (w <= 0 || h <= 0) return null;
      const rx = a.rx !== undefined ? num(a.rx) : num(a.ry);
      const ry = a.ry !== undefined ? num(a.ry) : rx;
      return rectSegs(num(a.x), num(a.y), w, h, rx, ry);
    }
    case 'circle':
      return num(a.r) > 0 ? ellipse(num(a.cx), num(a.cy), num(a.r), num(a.r)) : null;
    case 'ellipse':
      return num(a.rx) > 0 && num(a.ry) > 0 ? ellipse(num(a.cx), num(a.cy), num(a.rx), num(a.ry)) : null;
    case 'polyline':
    case 'polygon': {
      const pts = pointList(a.points);
      if (pts.length < 2) return null;
      const segs: Seg[] = pts.map((p, i) => ({ op: i === 0 ? 'M' : 'L', p }));
      if (el.tag === 'polygon') segs.push({ op: 'Z' });
      return segs;
    }
    case 'path':
      return a.d ? parsePath(a.d) : null;
  }
  return null;
}

const CAP: Record<string, number> = { butt: 0, round: 1, square: 2 };
const JOIN: Record<string, number> = { miter: 0, round: 1, bevel: 2 };

/**
 * The drawing of `root` (sheet coordinates) inside `frame`, as PDF operators in the same
 * coordinates: the caller maps the frame onto the page. Elements wholly outside the frame are
 * left out (a page holds only its own part of the sheet, its text included).
 */
export function drawSvg(root: El, frame: Rect, rules: Rule[], font: PdfFont): string[] {
  const out: string[] = [];
  const fb: Box = { x0: frame.x, y0: frame.y, x1: frame.x + frame.w, y1: frame.y + frame.h };
  const inside = (b: Box) => b.x1 > fb.x0 && b.x0 < fb.x1 && b.y1 > fb.y0 && b.y0 < fb.y1;

  const walk = (chain: El[], parent: Style, ctm: Matrix) => {
    const el = chain[chain.length - 1]!;
    const st = computeStyle(chain, parent, rules);
    if (st.display === 'none') return;
    const own = el.attrs.transform ? parseTransform(el.attrs.transform) : null;
    const m = own ? mul(ctm, own) : ctm;
    const cm = own ? `${own.map(fmt).join(' ')} cm` : '';
    if (el.tag === 'svg' || el.tag === 'g' || el.tag === 'a') {
      const at = out.length;
      for (const c of el.children) if (typeof c !== 'string') walk([...chain, c], st, m);
      if (own && out.length > at) {
        out.splice(at, 0, 'q', cm);
        out.push('Q');
      }
      return;
    }
    if (st.visibility === 'hidden' || st.visibility === 'collapse') return;
    if (el.tag === 'text') {
      drawText(chain, st, m, cm);
      return;
    }
    const segs = shapeOf(el);
    if (!segs) return;
    const fill = el.tag === 'line' ? null : color(st.fill ?? '#000');
    const stroke = color(st.stroke);
    const sw = num(st['stroke-width'], 1);
    const stroked = !!stroke && sw > 0;
    if (!fill && !stroked) return;
    if (!inside(transformBox(m, boxOf(pointsOf(segs), stroked ? sw / 2 : 0)))) return;
    const ops = ['q'];
    if (cm) ops.push(cm);
    if (fill) ops.push(`${rgb(fill)} rg`);
    if (stroked) {
      const dash = numbers(st['stroke-dasharray'] ?? '').filter((d) => d >= 0);
      const dashes = dash.length % 2 ? [...dash, ...dash] : dash;
      ops.push(`${rgb(stroke!)} RG ${fmt(sw)} w ${CAP[st['stroke-linecap'] ?? ''] ?? 0} J ${JOIN[st['stroke-linejoin'] ?? ''] ?? 0} j ${fmt(num(st['stroke-miterlimit'], 4))} M [${dashes.some((d) => d > 0) ? dashes.map(fmt).join(' ') : ''}] 0 d`);
    }
    ops.push(pathOps(segs), fill && stroked ? 'B' : fill ? 'f' : 'S', 'Q');
    out.push(ops.join(' '));
  };

  /** A text element: runs of characters, each placed where SVG puts it (x/y/dx/dy of tspans, text-anchor per chunk). */
  const drawText = (chain: El[], st: Style, m: Matrix, cm: string) => {
    const el = chain[chain.length - 1]!;
    /** A piece of text with its style; `at`: where a tspan puts it (x/y set a new chunk, dx/dy move on). */
    interface Run {
      text: string;
      st: Style;
      at: { x?: number; y?: number; dx: number; dy: number };
      chunk: number;
      x: number;
      y: number;
    }
    const runs: Run[] = [];
    const first = (v: string | undefined) => numbers(v ?? '')[0];
    let chunk = 0;
    let at: Run['at'] = { x: first(el.attrs.x) ?? 0, y: first(el.attrs.y) ?? 0, dx: first(el.attrs.dx) ?? 0, dy: first(el.attrs.dy) ?? 0 };
    const size = (s: Style) => num(s['font-size'], 16);
    const spacing = (s: Style) => (s['letter-spacing'] === 'normal' ? 0 : num(s['letter-spacing']));
    const width = (t: string, s: Style) => font.advance(t) * size(s) + spacing(s) * [...t].length;
    const visit = (node: El, nodeChain: El[], s: Style) => {
      for (const c of node.children) {
        if (typeof c === 'string') {
          runs.push({ text: c.replace(/[\n\r\t]/g, ' '), st: s, at, chunk, x: 0, y: 0 });
          at = { dx: 0, dy: 0 };
          continue;
        }
        if (c.tag !== 'tspan') continue;
        const cc = [...nodeChain, c];
        const cs = computeStyle(cc, s, rules);
        if (cs.display === 'none') continue;
        const [ax, ay] = [first(c.attrs.x), first(c.attrs.y)];
        if (ax !== undefined || ay !== undefined) chunk++;
        // (a position not yet used by any text, e.g. the text element's own, holds unless the tspan sets its own)
        const [px, py] = [ax ?? at.x, ay ?? at.y];
        at = { ...(px !== undefined ? { x: px } : {}), ...(py !== undefined ? { y: py } : {}), dx: at.dx + (first(c.attrs.dx) ?? 0), dy: at.dy + (first(c.attrs.dy) ?? 0) };
        visit(c, cc, cs);
      }
    };
    visit(el, chain, st);
    // white space as SVG collapses it: runs of spaces become one (across tspans too), none at the start or the end
    let prevSpace = true;
    for (const r of runs) {
      r.text = r.text.replace(/ {2,}/g, ' ');
      if (prevSpace && r.text.startsWith(' ')) r.text = r.text.slice(1);
      if (r.text) prevSpace = r.text.endsWith(' ');
    }
    const lastText = runs.findLast((r) => r.text);
    if (lastText) lastText.text = lastText.text.trimEnd();
    // where each run goes: after the one before it, unless its tspan says otherwise
    let x = 0;
    let y = 0;
    for (const r of runs) {
      if (r.at.x !== undefined) x = r.at.x;
      if (r.at.y !== undefined) y = r.at.y;
      x += r.at.dx;
      y += r.at.dy;
      r.x = x;
      r.y = y;
      x += width(r.text, r.st);
    }
    const kept = runs.filter((r) => r.text);
    if (!kept.length) return;
    const chunks = new Map<number, Run[]>();
    for (const r of kept) chunks.set(r.chunk, [...(chunks.get(r.chunk) ?? []), r]);
    const ops: string[] = [];
    for (const rs of chunks.values()) {
      const anchor = rs[0]!.st['text-anchor'] ?? 'start';
      const left = Math.min(...rs.map((r) => r.x));
      const right = Math.max(...rs.map((r) => r.x + width(r.text, r.st)));
      const shift = anchor === 'middle' ? -(right - left) / 2 : anchor === 'end' ? -(right - left) : 0;
      for (const r of rs) {
        if (!r.text) continue;
        const fill = color(r.st.fill ?? '#000');
        if (!fill) continue;
        const fs = size(r.st);
        const rx = r.x + shift;
        if (!inside(transformBox(m, { x0: rx, y0: r.y - fs, x1: rx + width(r.text, r.st), y1: r.y + fs * 0.3 }))) continue;
        ops.push(`BT /F1 ${fmt(fs)} Tf ${fmt(spacing(r.st))} Tc ${rgb(fill)} rg 1 0 0 -1 ${fmt(rx)} ${fmt(r.y)} Tm ${font.encode(r.text)} Tj ET`);
      }
    }
    if (!ops.length) return;
    out.push(['q', ...(cm ? [cm] : []), ...ops, 'Q'].join(' '));
  };

  walk([root], {}, IDENTITY);
  return out;
}
