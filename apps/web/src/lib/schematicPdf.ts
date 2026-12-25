/**
 * The whole schematic as one vector PDF: one page per schematic page (every sheet, every board, in
 * sheet order), on the design's paper, drawn as print draws it (the same canvas and SCHEMATIC_STYLE),
 * text kept as text. The PDF itself is written by @4k7/fab/pdf. See docs/design/schematic-drawing.md §9.
 */
import fontUrl from '@4k7/fab/fonts/LiberationSans-Bold.ttf?url';
import { svgPdf, type SvgPdf } from '@4k7/fab/pdf';
import { PAPERS, type SchematicView } from '@4k7/schema';
import { drawSheets, SCHEMATIC_STYLE } from './print.ts';

export interface SchematicPdf extends SvgPdf {
  /** Each page's number (through the design) and name, in order. */
  pageList: { number: number; name: string; sheet: string }[];
}

/** The PDF from the sheets' drawings (sheet id → the canvas's SVG content) and the font's bytes. */
export async function schematicPdfOf(view: SchematicView, drawn: Map<string, string>, font: ArrayBuffer, designName: string): Promise<SchematicPdf> {
  const pdf = await svgPdf({
    sheets: view.sheets.map((s) => ({ svg: drawn.get(s.id) ?? '', pages: s.pages })),
    paper: PAPERS[view.paper].mm,
    css: SCHEMATIC_STYLE,
    rootClass: 'sch-p',
    font,
    title: `${designName} · schematic`,
  });
  return { ...pdf, pageList: view.sheets.flatMap((s) => s.pages.map((p) => ({ number: p.number, name: p.name, sheet: s.name }))) };
}

let font: Promise<ArrayBuffer> | null = null;

/** Draw every sheet with the real canvas (off screen) and write the PDF. */
export async function schematicPdf(view: SchematicView, designName: string): Promise<SchematicPdf> {
  font ??= fetch(fontUrl).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`the font did not load (HTTP ${r.status})`))));
  const [drawn, data] = await Promise.all([drawSheets(view, designName), font.catch((e: Error) => ((font = null), Promise.reject(e)))]);
  return schematicPdfOf(view, drawn, data, designName);
}
