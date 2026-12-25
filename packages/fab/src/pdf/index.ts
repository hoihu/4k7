/**
 * A multi-page vector PDF of drawings made as SVG (the schematic: one page per schematic page, in
 * sheet order). Shapes become PDF paths; text stays text (searchable, copyable) in one embedded
 * font, Liberation Sans Bold (SIL Open Font License, fonts/LICENSE-LiberationSans), which has the
 * characters schematics use (Ω, µ, ±, ≤, °, arrows, umlauts). Characters the font lacks are named
 * in the result, not dropped silently. No dependency beyond opentype.js for reading the font.
 * See docs/design/schematic-drawing.md §9.
 */
/// <reference path="../csg/opentype.d.ts" />
import { parse, type Font } from 'opentype.js/dist/opentype.mjs';
import { drawSvg, fmt, parseCss, parseSvg, type PdfFont, type Rect } from './svg.ts';

export { parseSvg, parseCss, drawSvg, parsePath, parseTransform, type El, type PdfFont, type Rect } from './svg.ts';

export interface SvgPdfInput {
  /** Each sheet's drawing (SVG content in sheet coordinates) and the frames of its pages, in order. */
  sheets: { svg: string; pages: { rect: Rect }[] }[];
  /** The paper in mm, as the page is laid (w × h: landscape when w > h). */
  paper: { w: number; h: number };
  /** The stylesheet the drawing is styled with, and the class of the root it is written for (`.sch-p …`). */
  css: string;
  rootClass?: string;
  /** The font every text is set in (a TrueType file). */
  font: ArrayBuffer;
  title?: string;
}

export interface SvgPdf {
  bytes: Uint8Array;
  pages: number;
  /** Characters the font has no glyph for (drawn as its empty box). */
  missing: string[];
}

const PT_PER_MM = 72 / 25.4;

/** The PDF: one page per frame, the frame scaled to fit the paper and centred (as printing does), clipped to it. */
export async function svgPdf(input: SvgPdfInput): Promise<SvgPdf> {
  const font = new EmbeddedFont(input.font);
  const rules = parseCss(input.css);
  const W = input.paper.w * PT_PER_MM;
  const H = input.paper.h * PT_PER_MM;
  const contents: string[] = [];
  for (const sheet of input.sheets) {
    const root = parseSvg(sheet.svg, input.rootClass ?? '');
    for (const { rect: r } of sheet.pages) {
      const s = Math.min(W / r.w, H / r.h);
      const ox = (W - r.w * s) / 2;
      const oy = (H - r.h * s) / 2;
      // sheet coordinates (y down) onto the page (y up)
      const ops = [`q ${fmt(s)} 0 0 ${fmt(-s)} ${fmt(ox - s * r.x)} ${fmt(H - oy + s * r.y)} cm`, `${fmt(r.x)} ${fmt(r.y)} ${fmt(r.w)} ${fmt(r.h)} re W n`, ...drawSvg(root, r, rules, font), 'Q'];
      contents.push(ops.join('\n'));
    }
  }

  const pdf = new PdfWriter();
  const catalog = pdf.reserve();
  const pagesId = pdf.reserve();
  const fontId = await font.objects(pdf);
  const kids: number[] = [];
  for (const c of contents) {
    const data = await deflate(ascii(c));
    const content = pdf.add(`<< /Length ${data.length} /Filter /FlateDecode >>`, data);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${fmt(W)} ${fmt(H)}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  pdf.set(pagesId, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  pdf.set(catalog, `<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const info = pdf.add(`<< ${input.title ? `/Title ${textString(input.title)} ` : ''}/Producer (4k7) >>`);
  return { bytes: pdf.bytes(catalog, info), pages: kids.length, missing: [...font.missing] };
}

/* ---------------------------------- font --------------------------------- */

/** The TrueType font, embedded whole as a CID font (glyph ids as codes), with the map back to Unicode that keeps the text searchable. */
class EmbeddedFont implements PdfFont {
  private readonly font: Font;
  private readonly glyphs = new Map<string, { gid: number; adv: number }>();
  /** Glyph id → the character it was used for (the text it stands for when the PDF is read). */
  private readonly used = new Map<number, string>();
  readonly missing = new Set<string>();

  constructor(private readonly data: ArrayBuffer) {
    this.font = parse(data);
  }

  private glyph(ch: string): { gid: number; adv: number } {
    let g = this.glyphs.get(ch);
    if (!g) {
      const gid = this.font.charToGlyphIndex(ch);
      g = { gid, adv: (this.font.glyphs.get(gid).advanceWidth ?? 0) / this.font.unitsPerEm };
      this.glyphs.set(ch, g);
    }
    return g;
  }

  advance(text: string): number {
    let w = 0;
    for (const ch of text) w += this.glyph(ch).adv;
    return w;
  }

  encode(text: string): string {
    let hex = '';
    for (const ch of text) {
      const { gid } = this.glyph(ch);
      if (gid === 0) this.missing.add(ch);
      else if (!this.used.has(gid)) this.used.set(gid, ch);
      hex += gid.toString(16).padStart(4, '0');
    }
    return `<${hex}>`;
  }

  /** The font's objects; the id of the one pages use. */
  async objects(pdf: PdfWriter): Promise<number> {
    const f = this.font;
    const k = 1000 / f.unitsPerEm;
    const name = (f.names.postScriptName?.en ?? 'LiberationSans-Bold').replace(/[^\w-]/g, '');
    const raw = new Uint8Array(this.data);
    const packed = await deflate(raw);
    const file = pdf.add(`<< /Length ${packed.length} /Length1 ${raw.length} /Filter /FlateDecode >>`, packed);
    const h = f.tables.head;
    const descriptor = pdf.add(
      `<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [${[h.xMin, h.yMin, h.xMax, h.yMax].map((v) => Math.round(v * k)).join(' ')}] ` +
        `/ItalicAngle ${f.tables.post?.italicAngle ?? 0} /Ascent ${Math.round(f.ascender * k)} /Descent ${Math.round(f.descender * k)} ` +
        `/CapHeight ${Math.round((f.tables.os2?.sCapHeight ?? f.ascender) * k)} /StemV 120 /FontFile2 ${file} 0 R >>`,
    );
    const gids = [...this.used.keys()].sort((a, b) => a - b);
    const widths = gids.map((g) => `${g} [${Math.round((f.glyphs.get(g).advanceWidth ?? 0) * k)}]`).join(' ');
    const cid = pdf.add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
        `/FontDescriptor ${descriptor} 0 R /DW 0 /W [${widths}] /CIDToGIDMap /Identity >>`,
    );
    const cmap = ascii(toUnicode([...this.used].sort((a, b) => a[0] - b[0])));
    const unicode = pdf.add(`<< /Length ${cmap.length} >>`, cmap);
    return pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${unicode} 0 R >>`);
  }
}

const utf16 = (s: string) => [...s].map((c) => {
  const cp = c.codePointAt(0)!;
  if (cp < 0x10000) return cp.toString(16).padStart(4, '0');
  const v = cp - 0x10000;
  return ((0xd800 | (v >> 10)).toString(16) + (0xdc00 | (v & 0x3ff)).toString(16)).padStart(8, '0');
}).join('');

function toUnicode(map: [number, string][]): string {
  const lines = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
  ];
  for (let i = 0; i < map.length; i += 100) {
    const part = map.slice(i, i + 100);
    lines.push(`${part.length} beginbfchar`, ...part.map(([g, c]) => `<${g.toString(16).padStart(4, '0')}> <${utf16(c)}>`), 'endbfchar');
  }
  lines.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
  return lines.join('\n');
}

/** A PDF text string: UTF-16 with its byte order mark. */
const textString = (s: string) => `<feff${utf16(s)}>`;

/* --------------------------------- writer -------------------------------- */

const ascii = (s: string) => new TextEncoder().encode(s);

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Numbered objects, then the cross-reference table and the trailer. */
class PdfWriter {
  private readonly objs: (Uint8Array | null)[] = [];

  reserve(): number {
    this.objs.push(null);
    return this.objs.length;
  }

  set(id: number, dict: string, stream?: Uint8Array): void {
    const head = ascii(`${id} 0 obj\n${dict}\n`);
    const tail = ascii(stream ? '\nendstream\nendobj\n' : 'endobj\n');
    const parts = stream ? [head, ascii('stream\n'), stream, tail] : [head, tail];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    this.objs[id - 1] = out;
  }

  add(dict: string, stream?: Uint8Array): number {
    const id = this.reserve();
    this.set(id, dict, stream);
    return id;
  }

  bytes(root: number, info: number): Uint8Array {
    // (the second line's bytes above 127 say the file is binary)
    const header = new Uint8Array([...ascii('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
    const offsets: number[] = [];
    let at = header.length;
    for (const o of this.objs) {
      if (!o) throw new Error('PDF: an object was reserved and never written');
      offsets.push(at);
      at += o.length;
    }
    const xref = ascii(
      `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}` +
        `trailer\n<< /Size ${this.objs.length + 1} /Root ${root} 0 R /Info ${info} 0 R >>\nstartxref\n${at}\n%%EOF\n`,
    );
    const out = new Uint8Array(at + xref.length);
    out.set(header, 0);
    let p = header.length;
    for (const o of this.objs) {
      out.set(o!, p);
      p += o!.length;
    }
    out.set(xref, p);
    return out;
  }
}
