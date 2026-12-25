import { describe, expect, it } from 'vitest';
import { drawSvg, parseCss, parsePath, parseSvg, parseTransform, type PdfFont } from '../src/pdf/index.ts';

/** Every letter half an em wide; the text shows as itself in the operators. */
const font: PdfFont = { advance: (t) => [...t].length * 0.5, encode: (t) => `(${t})` };
const frame = { x: 0, y: 0, w: 1000, h: 1000 };
const draw = (svg: string, css = '') => drawSvg(parseSvg(svg, 'r'), frame, parseCss(css), font).join('\n');
/** The text placements: [text, x, y] from `1 0 0 -1 x y Tm (text) Tj`. */
const placed = (ops: string) => [...ops.matchAll(/1 0 0 -1 (\S+) (\S+) Tm \(([^)]*)\) Tj/g)].map((m) => [m[3], Number(m[1]), Number(m[2])]);

describe('SVG to PDF operators', () => {
  it('anchors text at its start, middle or end', () => {
    // 4 letters of 0.5 em at 100: 200 wide
    expect(placed(draw('<text x="500" y="300" font-size="100">ABCD</text>'))).toEqual([['ABCD', 500, 300]]);
    expect(placed(draw('<text x="500" y="300" font-size="100" text-anchor="middle">ABCD</text>'))).toEqual([['ABCD', 400, 300]]);
    expect(placed(draw('<text class="t" x="500" y="300">ABCD</text>', '.r .t { font-size: 100px; text-anchor: end; }'))).toEqual([['ABCD', 300, 300]]);
  });

  it('turns rotated text about its point, anchored along the turned line', () => {
    const ops = draw('<text transform="rotate(-90 100 200)" x="100" y="200" font-size="100" text-anchor="end">AB</text>');
    // rotate(-90) about (100, 200): x' = y - 100 ... as a matrix [0 -1 1 0 -100 300]
    expect(ops).toMatch(/^q 0 -1 1 0 -100 300 cm BT /);
    expect(placed(ops)).toEqual([['AB', 0, 200]]);
    expect(parseTransform('rotate(90)').map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, 1, -1, 0, 0, 0]);
  });

  it('puts tspans with x and dy on lines of their own, each anchored', () => {
    const svg = '<text class="val" x="300" y="400" text-anchor="middle">\n  <tspan x="300" dy="0">10k</tspan><tspan x="300" dy="85">1%</tspan>\n</text>';
    expect(placed(draw(svg, '.r .val { font-size: 80px; }'))).toEqual([
      ['10k', 240, 400],
      ['1%', 260, 485],
    ]);
    // as the browser serialises it: no white space before the first tspan
    expect(placed(draw('<text class="val" x="300" y="400" text-anchor="start"><tspan x="300" dy="0">4.7µF</tspan><tspan x="300" dy="85">16V</tspan></text>', '.r .val { font-size: 80px; }'))).toEqual([
      ['4.7µF', 300, 400],
      ['16V', 300, 485],
    ]);
  });

  it('collapses white space as SVG does, and decodes entities', () => {
    expect(placed(draw('<text x="0" y="50" font-size="10">\n   a  &amp;\n b&#937;&lt;   </text>'))).toEqual([['a & bΩ<', 0, 50]]);
  });

  it('leaves out what the stylesheet hides, with the class among others (as Svelte adds its own)', () => {
    const css = '.r .wire { stroke: #000; stroke-width: 14; fill: none; } .r .wire-hit, .r .hit, .r .selbox { display: none; }';
    const ops = draw('<g class="net"><polyline class="wire-hit svelte-x1" points="0,0 100,0"></polyline><polyline class="wire svelte-x1" points="0,10 100,10"></polyline></g><rect class="hit" x="0" y="0" width="50" height="50"></rect><g class="selbox"><circle cx="5" cy="5" r="3"></circle></g>', css);
    expect(ops).toBe('q 0 0 0 RG 14 w 0 J 0 j 4 M [] 0 d 0 10 m 100 10 l S Q');
  });

  it('styles by class: descendant selectors, the more specific rule winning, fills and strokes', () => {
    const css = '.r .sym rect, .r .sym polygon { stroke: #000; stroke-width: 12; fill: none; } .r .sym .filled { fill: #f2f2f2; } .r .sym polygon.filled { fill: #000; }';
    const ops = draw('<g class="sym"><rect x="0" y="0" width="10" height="10"></rect><rect class="filled" x="0" y="0" width="10" height="10"></rect><polygon class="filled" points="0,0 10,0 5,5"></polygon></g>', css);
    const lines = ops.split('\n');
    expect(lines[0]).toMatch(/RG 12 w .* S Q$/);
    expect(lines[0]).not.toMatch(/ rg /);
    expect(lines[1]).toMatch(/^q 0\.949 0\.949 0\.949 rg 0 0 0 RG 12 w .* B Q$/);
    expect(lines[2]).toMatch(/^q 0 0 0 rg 0 0 0 RG .* h B Q$/);
  });

  it('draws dashes, rounded rectangles and circles', () => {
    const ops = draw('<rect class="b" x="100" y="100" width="400" height="200" rx="40"></rect><circle cx="50" cy="50" r="24"></circle>', '.r .b { fill: none; stroke: #888; stroke-width: 10; stroke-dasharray: 60 40; }');
    const [rect, circle] = ops.split('\n');
    expect(rect).toMatch(/0\.533 0\.533 0\.533 RG 10 w 0 J 0 j 4 M \[60 40\] 0 d 140 100 m 460 100 l .* c .* S Q$/);
    expect(circle!.match(/ c/g)).toHaveLength(4);
    expect(circle).toMatch(/ f Q$/);
  });

  it('keeps group transforms and leaves out what lies outside the frame', () => {
    const svg = '<g transform="translate(2000 0)"><line x1="0" y1="0" x2="10" y2="0" stroke="#000"></line></g><g transform="translate(10 20)"><line x1="0" y1="0" x2="10" y2="0" stroke="#000"></line></g><text x="5000" y="50">far</text>';
    const ops = draw(svg);
    expect(ops).toBe('q\n1 0 0 1 10 20 cm\nq 0 0 0 RG 1 w 0 J 0 j 4 M [] 0 d 0 0 m 10 0 l S Q\nQ');
  });

  it('reads path data: relative commands, curves and arcs', () => {
    const segs = parsePath('M-100,0 a25,25 0 0 1 50,0 l10 0 h5 v5 q5 5 10 0 t10 0 c 1 1 2 2 3 3 s 4 4 5 5 z');
    const ends = segs.filter((s) => s.op !== 'Z').map((s) => (s as { p: [number, number] }).p.map((v) => Math.round(v * 1000) / 1000));
    expect(ends[0]).toEqual([-100, 0]);
    // the half circle from -100 to -50, in two quarter curves through its top (y up is negative: sweep 1 goes over the top)
    expect(ends.slice(1, 3)).toEqual([[-75, -25], [-50, 0]]);
    expect(ends.slice(3)).toEqual([[-40, 0], [-35, 0], [-35, 5], [-25, 5], [-15, 5], [-12, 8], [-7, 13]]);
    expect(segs.at(-1)).toEqual({ op: 'Z' });
  });

  it('reads the markup the browser and Svelte write: comments, unquoted and self-closing elements', () => {
    const root = parseSvg('<!--[--><g class="a"><!----><rect x=1 y="2" width=\'3\' height="4"/><text>x</text></g><!--]-->', 'r');
    const g = root.children[0] as { tag: string; children: unknown[] };
    expect(g.tag).toBe('g');
    expect(g.children).toEqual([{ tag: 'rect', attrs: { x: '1', y: '2', width: '3', height: '4' }, children: [] }, { tag: 'text', attrs: {}, children: ['x'] }]);
  });
});
