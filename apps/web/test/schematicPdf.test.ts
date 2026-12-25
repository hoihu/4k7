/**
 * The schematic PDF end to end without a browser: every sheet drawn by the app's own canvas
 * (rendered on the server side here, the tab mounts it off screen), written as PDF, read back by pdf.js.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { SchematicView } from '@4k7/schema';
import { Kernel } from '../../../packages/kernel/src/index.ts';
import { buck, twoBoards } from '../../../packages/kernel/test/fixtures.ts';
import SchematicCanvas from '../src/lib/components/SchematicCanvas.svelte';
import { schematicPdfFileName } from '../src/lib/docfile.ts';
import { schematicPdfOf } from '../src/lib/schematicPdf.ts';
import { validExportName } from '../../../tools/server/src/storage.ts';

const fontFile = readFileSync(new URL('../../../packages/fab/fonts/LiberationSans-Bold.ttf', import.meta.url));
const font = fontFile.buffer.slice(fontFile.byteOffset, fontFile.byteOffset + fontFile.byteLength) as ArrayBuffer;

/** What drawSheets gives in the tab: each sheet's canvas content, drawn with the same props. */
function drawSheets(view: SchematicView, designName: string): Map<string, string> {
  const total = view.sheets.reduce((n, s) => n + s.pages.length, 0);
  const out = new Map<string, string>();
  for (const sheet of view.sheets) {
    const html = render(SchematicCanvas, { props: { sheet, designName, pageCount: total, paper: view.paper, showDiff: false, compact: true } }).body;
    out.set(sheet.id, /<svg[^>]*\bclass="sch\b[^"]*"[^>]*>([\s\S]*)<\/svg>/.exec(html)![1]!);
  }
  return out;
}

async function pdfOf(k: Kernel, name = 'Test design') {
  const view = k.state().view;
  return { view, pdf: await schematicPdfOf(view, drawSheets(view, name), font, name) };
}

type PdfJs = {
  OPS: Record<string, number>;
  getDocument(src: { data: Uint8Array; isEvalSupported?: boolean; verbosity?: number; disableFontFace?: boolean }): {
    promise: Promise<{ numPages: number; getPage(n: number): Promise<{ view: number[]; getTextContent(): Promise<{ items: { str?: string }[] }>; getOperatorList(): Promise<{ fnArray: number[] }> }> }>;
  };
};
const pdfjs = (async () => (await import(pathToFileURL(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs')).href)) as PdfJs)();

/** Each page as pdf.js reads it: its size in pt, its text, and whether it strokes or fills paths. */
async function readBack(bytes: Uint8Array) {
  const lib = await pdfjs;
  const doc = await lib.getDocument({ data: bytes.slice(), isEvalSupported: false, verbosity: 0, disableFontFace: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const text = (await page.getTextContent()).items.map((t) => t.str ?? '').filter(Boolean);
    const ops = (await page.getOperatorList()).fnArray;
    const drawn = [lib.OPS.stroke, lib.OPS.fill, lib.OPS.fillStroke, lib.OPS.constructPath].some((o) => ops.includes(o!));
    pages.push({ size: [page.view[2]!, page.view[3]!], text, drawn, shows: ops.includes(lib.OPS.showText!) });
  }
  return pages;
}

const A4 = [841.89, 595.28];
const A3 = [1190.55, 841.89];

describe('schematic PDF', () => {
  it('is a well-formed PDF: header, objects where the cross-reference table says, trailer, %%EOF', async () => {
    const { pdf } = await pdfOf(buck());
    const text = new TextDecoder('latin1').decode(pdf.bytes);
    expect(text.startsWith('%PDF-1.7\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 5)).toBe('xref\n');
    const [, first, count] = /^xref\n(\d+) (\d+)\n/.exec(text.slice(startxref))!;
    expect(Number(first)).toBe(0);
    const entries = text.slice(startxref).split('\n').slice(2, 2 + Number(count));
    expect(entries[0]).toBe('0000000000 65535 f ');
    entries.slice(1).forEach((e, i) => {
      expect(e).toMatch(/^\d{10} 00000 n $/);
      expect(text.slice(Number(e.slice(0, 10))).startsWith(`${i + 1} 0 obj\n`)).toBe(true);
    });
    expect(text).toMatch(new RegExp(`trailer\\n<< /Size ${count} /Root \\d+ 0 R /Info \\d+ 0 R >>`));
    expect(pdf.missing).toEqual([]);
  });

  it('has one page per schematic page of every sheet of both boards, in order, each drawn with its text', async () => {
    const { view, pdf } = await pdfOf(twoBoards());
    const sheetPages = view.sheets.flatMap((s) => s.pages.map((p) => ({ ...p, sheet: s })));
    expect(view.sheets.length).toBe(2);
    expect(pdf.pages).toBe(sheetPages.length);
    expect(pdf.pageList.map((p) => p.number)).toEqual(sheetPages.map((_, i) => i + 1));
    const pages = await readBack(pdf.bytes);
    expect(pages).toHaveLength(sheetPages.length);
    const all = pages.flatMap((p) => p.text);
    // parts of the main board and of the LED board
    for (const ref of ['U1', 'L1', 'J1', 'J2', 'J3', 'R4', 'D2']) expect(all, ref).toContain(ref);
    pages.forEach((p, i) => {
      const sp = sheetPages[i]!;
      expect(p.size[0]).toBeCloseTo(A4[0]!, 1);
      expect(p.size[1]).toBeCloseTo(A4[1]!, 1);
      expect(p.drawn && p.shows, `page ${i + 1} draws`).toBe(true);
      // its own title block: the page's name and number, of the sheet it is on
      expect(p.text).toContain('TITLE');
      expect(p.text).toContain(sp.name);
      expect(p.text).toContain(`${sp.number}/${sheetPages.length}`);
      // the parts drawn on this page (their middle inside it) and no part of another sheet
      const on = sp.sheet.symbols.filter((s) => {
        const [cx, cy] = [s.bbox.x + s.bbox.w / 2, s.bbox.y + s.bbox.h / 2];
        return cx > sp.rect.x && cx < sp.rect.x + sp.rect.w && cy > sp.rect.y && cy < sp.rect.y + sp.rect.h;
      });
      expect(on.length, `parts on page ${i + 1}`).toBeGreaterThan(0);
      for (const s of on) expect(p.text, `${s.refdes} on page ${i + 1}`).toContain(s.refdes);
      const elsewhere = view.sheets.filter((s) => s !== sp.sheet).flatMap((s) => s.symbols.map((x) => x.refdes));
      for (const r of elsewhere) expect(p.text, `${r} is not on page ${i + 1}`).not.toContain(r);
    });
  });

  it('covers several sheets on A3 and keeps Ω and µ as text', async () => {
    const k = buck();
    const r = k.transact({
      summary: 'sense',
      ops: [
        // the main sheet over two pages: a part on a page of its own
        { op: 'add_part', part: 'generic:R', refdes: 'R12', params: { resistance: '1MΩ' } },
        { op: 'place_symbol', ref: 'R12', page: 2, x: 5000, y: 3000, orient: 'upright' },
        { op: 'add_sheet', name: 'Sense' },
        { op: 'add_sheet', name: 'Filter' },
        { op: 'add_part', part: 'generic:R', refdes: 'R10', params: { resistance: '4.7kΩ' }, sheet: 'Sense' },
        { op: 'add_part', part: 'generic:C', refdes: 'C10', params: { capacitance: '4.7µF', voltage: '16V' }, sheet: 'Sense' },
        { op: 'add_part', part: 'generic:R', refdes: 'R11', params: { resistance: '100Ω' }, sheet: 'Filter' },
        { op: 'connect', pins: ['R10.1', 'C10.1'], net: 'SENSE' },
        { op: 'connect', pins: ['R10.2', 'C10.2', 'R11.2'], net: 'GND' },
        { op: 'set_paper', size: 'A3' },
      ],
    });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.accept();
    const { view, pdf } = await pdfOf(k, 'Gerät – Prüfung ±5 °C ≤ 3 → 4 — ok');
    expect(view.paper).toBe('A3');
    expect(view.sheets.map((s) => s.name)).toEqual(['Main', 'Sense', 'Filter']);
    expect(view.sheets.map((s) => s.pages.length)).toEqual([2, 1, 1]);
    expect(pdf.pageList.map((p) => `${p.number} ${p.sheet}`)).toEqual(['1 Main', '2 Main', '3 Sense', '4 Filter']);
    const pages = await readBack(pdf.bytes);
    expect(pages).toHaveLength(4);
    expect(pages[1]!.text).toContain('R12');
    expect(pages[0]!.text).not.toContain('R12');
    for (const p of pages) {
      expect(p.size[0]).toBeCloseTo(A3[0]!, 1);
      expect(p.size[1]).toBeCloseTo(A3[1]!, 1);
      expect(p.drawn && p.shows).toBe(true);
    }
    // (pdf.js hands text out NFKC-normalised: the micro sign U+00B5 the PDF holds comes back as Greek mu U+03BC)
    const all = pages.flatMap((p) => p.text).join(' ');
    for (const s of ['4.7kΩ', '4.7µF', '100Ω', '1MΩ', 'R10', 'C10', 'R11', 'U1', 'Gerät – Prüfung ±5 °C ≤ 3 → 4 — ok']) expect(all, s).toContain(s.normalize('NFKC'));
    expect(pdf.missing).toEqual([]);
  });

  it('scales an oversized page down onto the paper', async () => {
    const view = buck().state().view;
    const sheet = view.sheets[0]!;
    // a page twice the paper's size, as the layout makes for a block larger than the paper
    const big = { ...sheet, pages: [{ ...sheet.pages[0]!, rect: { ...sheet.pages[0]!.rect, w: sheet.pages[0]!.rect.w * 2, h: sheet.pages[0]!.rect.h * 2 }, oversized: true }] };
    const v = { ...view, sheets: [big] };
    const pdf = await schematicPdfOf(v, drawSheets(v, 'Big'), font, 'Big');
    const [page] = await readBack(pdf.bytes);
    expect(page!.size[0]).toBeCloseTo(A4[0]!, 1);
    expect(page!.text).toContain('U1');
  });

  it('is named after the project, a name the server takes', () => {
    expect(schematicPdfFileName('LED driver')).toBe('LED_driver-schematic.pdf');
    expect(schematicPdfFileName('../..')).toBe('untitled-schematic.pdf');
    expect(schematicPdfFileName('a..b')).toBe('a.b-schematic.pdf');
    expect(schematicPdfFileName('nul.x')).toBe('nul_.x-schematic.pdf');
    // every name it makes is one the server's exports take, however long the project id (up to 80 characters, and longer)
    for (const name of ['LED driver', 'a'.repeat(66), 'a'.repeat(67), 'b'.repeat(80), 'c'.repeat(120), 'x'.repeat(300), 'NUL', 'nul.x', 'Com1.board', '../..', 'a..b', ' .hidden ']) {
      expect(validExportName(schematicPdfFileName(name)), name).toBe(true);
    }
  });
});
