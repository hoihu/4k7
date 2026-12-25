/** The part of opentype.js 4k7 uses (its own .mjs build: the package has no types and no exports map): the script's text(), and the font a PDF embeds. */
declare module 'opentype.js/dist/opentype.mjs' {
  interface PathCommand {
    type: string;
    x?: number;
    y?: number;
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
  }
  interface Glyph {
    advanceWidth?: number;
    getPath(x: number, y: number, fontSize: number): { commands: PathCommand[] };
  }
  interface Font {
    unitsPerEm: number;
    ascender: number;
    descender: number;
    names: { postScriptName?: Record<string, string> };
    tables: { os2?: { sCapHeight?: number }; head: { xMin: number; yMin: number; xMax: number; yMax: number }; post?: { italicAngle?: number } };
    glyphs: { get(index: number): Glyph };
    charToGlyphIndex(char: string): number;
    stringToGlyphs(text: string): Glyph[];
    getKerningValue(left: Glyph, right: Glyph): number;
  }
  export function parse(data: ArrayBuffer): Font;
}
