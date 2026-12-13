import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/index.ts';
import { REGION_SVG_CAP } from '../src/regionsvg.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_region_svg: a small board region as a vector SVG (docs/design/ops-api.md). */
type Answer = { error?: string; code?: string; board?: string; rect_mm: number[]; layers: string[]; elements: number; note?: string; svg: string };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const rs = (k: Kernel, q: object) => k.query({ op: 'get_region_svg', ...q } as never) as Answer;

/** A tiny XML read: every element with its attributes; throws where tags do not nest. */
function parse(svg: string): { tag: string; a: Record<string, string> }[] {
  const out: { tag: string; a: Record<string, string> }[] = [];
  const open: string[] = [];
  const body = svg.replace(/<!--[\s\S]*?-->/g, '');
  for (const m of body.matchAll(/<(\/?)([a-zA-Z]+)((?:\s+[a-zA-Z:-]+="[^"<]*")*)\s*(\/?)>/g)) {
    const [, close, tag, attrs, self] = m;
    if (close) {
      if (open.pop() !== tag) throw new Error(`</${tag}> does not close`);
      continue;
    }
    const a: Record<string, string> = {};
    for (const [, k, v] of attrs!.matchAll(/([a-zA-Z:-]+)="([^"]*)"/g)) a[k!] = v!;
    out.push({ tag: tag!, a });
    if (!self) open.push(tag!);
  }
  expect(open).toEqual([]);
  expect(body.replace(/<[^>]*>/g, '').trim()).toBe('');
  return out;
}

// buck: C3's pad 1 (SS) at (10.6, 14.8); a 0.25 mm SS track from U1.SS at (11.2, 12.91) to it; a GND via at (12.6, 14.8)
const drawn = () => {
  const k = buck();
  ok(k, [
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
    { op: 'draw_track', from: 'U1.SS', to: 'C3.1', cap: 'round' },
    { op: 'draw_via', net: 'GND', at: [12.6, 14.8] },
    { op: 'draw_track', net: 'GND', from: [12.6, 14.8], to: [12.6, 13.6], width_mm: 0.4, cap: 'square' },
  ]);
  return k;
};
const rect = { x_mm: 10, y_mm: 13.5, width_mm: 3.5, height_mm: 2 };

describe('get_region_svg', () => {
  it('draws tracks, vias, pads and courtyards in board mm with their ids and nets', () => {
    const k = drawn();
    const a = rs(k, { rect });
    expect(a.error).toBeUndefined();
    const els = parse(a.svg);
    const svg = els[0]!;
    expect(svg.tag).toBe('svg');
    expect(svg.a.viewBox).toBe('10 13.5 3.5 2');
    expect(a.rect_mm).toEqual([10, 13.5, 13.5, 15.5]);
    expect(a.layers).toEqual(['F.Cu', 'B.Cu']);
    expect(els.find((e) => e.tag === 'clipPath')).toBeDefined();
    const copper = k.query({ op: 'get_copper' }) as { tracks: { id: string; net: string; pts: number[][] }[]; vias: { id: string; net: string }[] };
    const ss = copper.tracks.find((t) => t.net === 'SS')!;
    const gnd = copper.tracks.find((t) => t.net === 'GND')!;
    // the SS track: its id and net, its points as get_copper has them, round ends
    const t = els.find((e) => e.tag === 'polyline' && e.a['data-id'] === ss.id)!;
    expect(t.a).toMatchObject({ 'data-net': 'SS', 'data-layer': 'F.Cu', 'stroke-width': '0.25', 'stroke-linecap': 'round', 'data-caps': 'round,round' });
    expect(t.a.points).toBe(ss.pts.map((p) => p.join(',')).join(' '));
    expect(t.a.points).toBe('11.2,12.91 10.6,14.8');
    // the GND track: square ends cut off at the points
    const g = els.find((e) => e.tag === 'polyline' && e.a['data-id'] === gnd.id)!;
    expect(g.a).toMatchObject({ 'data-net': 'GND', 'stroke-width': '0.4', 'stroke-linecap': 'butt', 'data-caps': 'square,square', points: '12.6,14.8 12.6,13.6' });
    // the via: a circle at its centre, 0.6 mm across
    const v = els.find((e) => e.tag === 'circle' && e.a.class === 'via')!;
    expect(v.a).toMatchObject({ 'data-id': copper.vias[0]!.id, 'data-net': 'GND', cx: '12.6', cy: '14.8', r: '0.3' });
    // C3's pads and courtyard
    const pad = els.find((e) => e.a['data-ref'] === 'C3.1' && e.a.class === 'pad')!;
    expect(pad.a['data-net']).toBe('SS');
    const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((f) => Number(pad.a[f]));
    expect(x! + w! / 2).toBeCloseTo(10.6, 3);
    expect(y! + h! / 2).toBeCloseTo(14.8, 3);
    const court = els.find((e) => e.a.class === 'courtyard' && e.a['data-ref'] === 'C3')!;
    expect(court.a['stroke-dasharray']).toBeDefined();
    // a net has one colour, named in the legend comment
    expect(pad.a.fill).toBe(t.a.stroke);
    expect(a.svg).toContain(`<!-- nets: `);
    expect(a.svg).toMatch(new RegExp(`${t.a.stroke} SS`));
    // what lies wholly outside is not drawn: U1's pads well north of the region
    expect(els.some((e) => e.a['data-ref']?.startsWith('U1.') && Number(e.a.y) + Number(e.a.height) < 13)).toBe(false);
  });

  it('keeps to the layer asked for, and refuses one the board does not have', () => {
    const k = drawn();
    const bot = parse(rs(k, { rect, layer: 'B.Cu' }).svg);
    expect(bot.some((e) => e.a.class === 'track')).toBe(false);
    expect(bot.some((e) => e.a['data-ref'] === 'C3.1')).toBe(false);
    expect(bot.some((e) => e.a.class === 'via')).toBe(true);
    expect(bot.some((e) => e.a.class === 'pour' && e.a['data-net'] === 'GND')).toBe(true);
    expect(rs(k, { rect, layer: 'In1.Cu' }).error).toMatch(/no layer In1\.Cu/);
    expect(rs(k, { rect: { ...rect, width_mm: 10.5 } }).error).toMatch(/at most 10 × 10 mm/);
  });

  it('takes the region round a part or pad, and draws the board outline where it runs through', () => {
    const k = drawn();
    expect(rs(k, { ref: 'C3.1', r_mm: 1 }).rect_mm).toEqual([9.6, 13.8, 11.6, 15.8]);
    expect(rs(k, { ref: 'C33' })).toMatchObject({ code: 'REF_UNKNOWN' });
    expect(parse(rs(k, { rect }).svg).some((e) => e.a.class === 'outline')).toBe(false);
    expect(parse(rs(k, { rect: { x_mm: -1, y_mm: -1, width_mm: 3, height_mm: 3 } }).svg).some((e) => e.a.class === 'outline')).toBe(true);
  });

  it(`draws at most ${REGION_SVG_CAP} elements, then says how many more`, () => {
    const k = drawn();
    const vias = [];
    for (let i = 0; i < 21; i++) for (let j = 0; j < 20; j++) vias.push({ op: 'draw_via', net: 'GND', at: [40.2 + i * 0.4, 1 + j * 0.4] });
    // many vias in an empty corner (too close for the DRC, which only warns or errs; the query still reads them)
    const r = k.transact({ summary: 'many', ops: vias });
    expect(r.status).toBe('ok');
    const a = rs(k, { rect: { x_mm: 40, y_mm: 0.8, width_mm: 9, height_mm: 9 } });
    expect(a.elements).toBe(REGION_SVG_CAP);
    expect(parse(a.svg).filter((e) => e.a.class === 'via').length).toBeLessThanOrEqual(REGION_SVG_CAP);
    expect(a.note).toMatch(/more elements not drawn/);
    expect(a.svg).toContain(a.note!);
  });

  it('on a design of two boards: draws the board of the part it is round, or the one named', () => {
    const k = twoBoards();
    const led = rs(k, { ref: 'R4.1', r_mm: 1 });
    expect(led.board).toBe('LED board');
    const refs = parse(led.svg).map((e) => e.a['data-ref']).filter(Boolean);
    expect(refs).toContain('R4.1');
    const r = { x_mm: led.rect_mm[0]!, y_mm: led.rect_mm[1]!, width_mm: 2, height_mm: 2 };
    expect(rs(k, { rect: r, board: 'LED board' }).svg).toBe(led.svg);
    const main = rs(k, { rect: r, board: 'Main' });
    expect(main.board).toBe('Main');
    expect(parse(main.svg).map((e) => e.a['data-ref'])).not.toContain('R4.1');
    expect(rs(k, { rect: r })).toMatchObject({ code: 'BOARD_AMBIGUOUS' });
  });
});
