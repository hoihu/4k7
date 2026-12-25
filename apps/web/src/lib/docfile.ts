/**
 * The design document as a file to download: the same HTML that is printed, made to stand on its
 * own. The printed document draws its 3D pictures into canvases once it is loaded; a file has no
 * one to draw them, so they go in as images.
 */

/** A project's name as the start of a file name, safe on every system. */
function fileBase(name: string): string {
  const base = name
    .trim()
    .replace(/[^\w.-]+/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '');
  return base || 'untitled';
}

/** The file name for the downloaded design document: `<project>-design.html`, safe on every system. */
export function designDocFileName(name: string): string {
  return `${fileBase(name)}-design.html`;
}

/** The file name for the schematic PDF: `<project>-schematic.pdf`, safe on every system (and a name the server's exports take). */
export function schematicPdfFileName(name: string): string {
  // a Windows device name before a dot ("nul.x") is no file name there: the server refuses it
  const base = fileBase(name).replace(/\.{2,}/g, '.').slice(0, 100).replace(/^(con|prn|aux|nul|com\d|lpt\d)\./i, '$1_.');
  return `${base}-schematic.pdf`;
}

/** The document with each `<canvas data-pic="v">` placeholder replaced by an image of picture `v` (a data URL); placeholders without a picture are left out. */
export function standaloneHtml(html: string, pictures: Record<string, string>): string {
  return html.replace(/<canvas data-pic="([\w-]+)"><\/canvas>/g, (_, v: string) => {
    const src = pictures[v];
    return src ? `<img data-pic="${v}" src="${src.replace(/"/g, '&quot;')}" alt="">` : '';
  });
}
