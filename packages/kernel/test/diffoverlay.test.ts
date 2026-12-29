import { describe, expect, it } from 'vitest';
import { diffDesigns, type Design, type DrawnTrack } from '@4k7/schema';
import { boardList, diffOverlay, Kernel, type DiffOverlay, type OverlayItem, type Side } from '../src/index.ts';
import { viewOf } from '../src/drawing.ts';
import { buck, twoBoards } from './fixtures.ts';

/** The diff overlay: the items the canvases draw over b, from a DesignDiff and the two sides' views (docs/design/diff-overlay.md). */

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};
/** One side as Kernel.compare will build it: the sheets as drawn, and a Look of each board (no routing). */
const side = (k: Kernel, d: Design): Side => ({ design: d, sheets: viewOf(d).sheets, boards: new Map(boardList(d).map(({ id }) => [id, k['lookAt'](d, id)])) });
const committed = (k: Kernel): Design => k['committed'];
const draft = (k: Kernel): Design => k['draft'];
/** The overlay of the kernel's pending change: committed against the working copy. */
const pending = (k: Kernel): DiffOverlay => diffOverlay(diffDesigns(committed(k), draft(k)), side(k, committed(k)), side(k, draft(k)));
const of = (o: DiffOverlay, row: string) => o.items.filter((i) => i.row === row);
const shapes = (items: OverlayItem[]) => items.map((i) => `${i.view} ${i.mark} ${i.shape.t}`).sort();
const partOf = (d: Design, k: Kernel, ref: string, board = 'b_1') => k['lookAt'](d, board).b.parts.find((p) => p.refdes === ref)!;
const symbol = (d: Design, ref: string) => viewOf(d).sheets.flatMap((s) => s.symbols.map((sym) => ({ sheet: s.id, sym }))).find((x) => x.sym.refdes === ref)!;

describe('diffOverlay', () => {
  it('gives no items for an empty diff', () => {
    const k = buck();
    const o = pending(k);
    expect(o).toEqual({ items: [], copperUnknown: [], collapsed: [] });
  });

  it('frames a part added, ghosts a part removed where it stood in a, and labels a value changed', () => {
    const k = buck();
    const a = committed(k);
    ok(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } },
      { op: 'remove', ref: 'D1' },
    ]);
    const b = draft(k);
    const o = pending(k);

    const added = of(o, 'parts:R9');
    expect(shapes(added)).toEqual(['board added frame', 'schematic added frame']);
    expect(added.find((i) => i.view === 'schematic')).toMatchObject({ sheet: symbol(b, 'R9').sheet, shape: { t: 'frame', rect: symbol(b, 'R9').sym.bbox } });
    expect(added.find((i) => i.view === 'board')).toMatchObject({ board: 'b_1', shape: { t: 'frame', rect: partOf(b, k, 'R9').courtyard } });

    const removed = of(o, 'parts:D1');
    expect(shapes(removed)).toEqual(['board removed ghost', 'schematic removed ghost']);
    // from a's views: the symbol's old frame, the old courtyard
    expect(removed.find((i) => i.view === 'schematic')!.shape).toEqual({ t: 'ghost', rect: symbol(a, 'D1').sym.bbox });
    expect(removed.find((i) => i.view === 'board')!.shape).toEqual({ t: 'ghost', rect: partOf(a, k, 'D1').courtyard });
    // the placer laid the rest out again round them: those moves are drawn too, under the parts' rows
    expect(o.items.filter((i) => i.mark === 'moved').every((i) => i.view === 'board' && i.row.startsWith('parts:'))).toBe(true);
  });

  it('frames a part whose value changed, with the change as its label', () => {
    const k = buck();
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]);
    const b = draft(k);
    const o = pending(k);
    expect(o.items).toEqual([
      { row: 'parts:R1', mark: 'changed', view: 'schematic', sheet: symbol(b, 'R1').sheet, shape: { t: 'frame', rect: symbol(b, 'R1').sym.bbox }, label: '31.6k → 33k' },
      { row: 'parts:R1', mark: 'changed', view: 'board', board: 'b_1', shape: { t: 'frame', rect: partOf(b, k, 'R1').courtyard }, label: '31.6k → 33k' },
    ]);
    expect(o.copperUnknown).toEqual(['b_1']);
  });

  it('marks a part moved, turned and flipped on the board: frame, ghost, arrow; not on the schematic', () => {
    const k = buck();
    const a = committed(k);
    const r3 = partOf(a, k, 'R3');
    const c3 = partOf(a, k, 'C3');
    const r2 = partOf(a, k, 'R2');
    ok(k, [
      { op: 'place', ref: 'R3', x_mm: r3.x + 2, y_mm: r3.y },
      { op: 'place', ref: 'C3', x_mm: c3.x, y_mm: c3.y, rot: (c3.rot + 90) % 360 },
      { op: 'place', ref: 'R2', x_mm: r2.x, y_mm: r2.y, side: 'bottom' },
    ]);
    const b = draft(k);
    const o = pending(k);

    const moved = of(o, 'parts:R3');
    expect(shapes(moved)).toEqual(['board moved arrow', 'board moved frame', 'board moved ghost']);
    expect(moved.find((i) => i.shape.t === 'frame')).toMatchObject({ label: 'moved 2 mm', shape: { rect: partOf(b, k, 'R3').courtyard } });
    expect(moved.find((i) => i.shape.t === 'ghost')!.shape).toEqual({ t: 'ghost', rect: r3.courtyard });
    expect(moved.find((i) => i.shape.t === 'arrow')!.shape).toEqual({ t: 'arrow', from: { x: r3.x, y: r3.y }, to: { x: r3.x + 2, y: r3.y } });

    // turned or flipped in place: the frame and the ghost, no arrow
    const turned = of(o, 'parts:C3');
    expect(shapes(turned)).toEqual(['board moved frame', 'board moved ghost']);
    expect(turned[0]!.label).toBe(`turned ${c3.rot}° → ${(c3.rot + 90) % 360}°`);
    expect(turned.find((i) => i.shape.t === 'frame')!.shape).toEqual({ t: 'frame', rect: partOf(b, k, 'C3').courtyard });
    const flipped = of(o, 'parts:R2');
    expect(shapes(flipped)).toEqual(['board moved frame', 'board moved ghost']);
    expect(flipped[0]!.label).toBe('flipped to the bottom');
  });

  it('lights a net that gained and lost a pin, with pin marks at b’s pin positions', () => {
    const k = buck();
    ok(k, [
      { op: 'disconnect', pins: ['C3.1'] },
      { op: 'connect', pins: ['C3.1', 'R3.1'], net: 'COMP' },
    ]);
    const b = draft(k);
    const o = pending(k);
    const pin = symbol(b, 'C3').sym.pins.find((p) => p.number === '1')!;
    const pad = partOf(b, k, 'C3').pads.find((p) => p.number === '1')!;
    const comp = Object.values(b.nets).find((n) => n.name === 'COMP')!.id;
    const ss = Object.values(b.nets).find((n) => n.name === 'SS')!.id;

    const joined = of(o, 'nets:COMP');
    expect(joined).toContainEqual({ row: 'nets:COMP', mark: 'changed', view: 'schematic', shape: { t: 'net', netId: comp } });
    expect(joined).toContainEqual({ row: 'nets:COMP', mark: 'changed', view: 'board', board: 'b_1', shape: { t: 'net', netId: comp } });
    expect(joined).toContainEqual({ row: 'nets:COMP', mark: 'added', view: 'schematic', sheet: symbol(b, 'C3').sheet, shape: { t: 'pin', at: { x: pin.x, y: pin.y }, joined: true } });
    expect(joined).toContainEqual({ row: 'nets:COMP', mark: 'added', view: 'board', board: 'b_1', shape: { t: 'pin', at: { x: pad.x, y: pad.y }, joined: true } });

    const left = of(o, 'nets:SS');
    expect(left).toContainEqual({ row: 'nets:SS', mark: 'removed', view: 'schematic', sheet: symbol(b, 'C3').sheet, shape: { t: 'pin', at: { x: pin.x, y: pin.y }, joined: false } });
    expect(left).toContainEqual({ row: 'nets:SS', mark: 'removed', view: 'board', board: 'b_1', shape: { t: 'pin', at: { x: pad.x, y: pad.y }, joined: false } });
    expect(left).toContainEqual({ row: 'nets:SS', mark: 'changed', view: 'schematic', shape: { t: 'net', netId: ss } });
  });

  it('draws drawn tracks and vias added and removed', () => {
    const k = buck();
    ok(k, [
      { op: 'set_copper_mode', mode: 'drawn', keep: false },
      { op: 'draw_track', from: 'U1.SS', to: 'C3.1', via: [[11.2, 14.8]] },
    ]);
    k.accept();
    const old = committed(k).board!.drawn!.tracks[0]!;
    ok(k, [
      { op: 'erase_copper', ids: [old.id] },
      { op: 'draw_track', from: 'U1.COMP', to: 'R3.1' },
      { op: 'draw_via', at: [5, 5], net: 'GND' },
    ]);
    const b = draft(k);
    const o = pending(k);
    expect(o.copperUnknown).toEqual([]);
    const copper = of(o, 'copper:b_1');
    expect(shapes(copper)).toEqual(['board added track', 'board added via', 'board removed track']);
    expect(copper.find((i) => i.mark === 'removed')!.shape).toEqual({ t: 'track', pts: old.pts, width: old.width, layer: old.layer });
    const now = b.board!.drawn!.tracks[0]!;
    expect(copper.find((i) => i.mark === 'added' && i.shape.t === 'track')!.shape).toEqual({ t: 'track', pts: now.pts, width: now.width, layer: now.layer });
    const via = b.board!.drawn!.vias[0]!;
    expect(copper.find((i) => i.shape.t === 'via')!.shape).toEqual({ t: 'via', x: 5, y: 5, d: via.pad });
  });

  it('puts a board whose copper is not known on one side in copperUnknown, and draws none of it', () => {
    const k = buck();
    ok(k, [
      { op: 'set_copper_mode', mode: 'drawn', keep: false },
      { op: 'draw_track', from: 'U1.SS', to: 'C3.1' },
    ]);
    k.accept();
    // back to the router's copper, never routed for this placement: not known in b
    ok(k, [{ op: 'set_copper_mode', mode: 'router' }]);
    const o = pending(k);
    expect(k['lookAt'](draft(k), 'b_1').routed).toBe(false);
    expect(o.copperUnknown).toEqual(['b_1']);
    expect(o.items.filter((i) => i.view === 'board' && (i.shape.t === 'track' || i.shape.t === 'via'))).toEqual([]);
  });

  it('collapses a board where every track changed, lighting its nets', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    k.accept();
    const a = structuredClone(committed(k));
    const gnd = Object.values(a.nets).find((n) => n.name === 'GND')!.id;
    const n = 260;
    const tracks: DrawnTrack[] = Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, netId: gnd, layer: 'B.Cu', width: 0.2, pts: [1 + (i % 20), 1 + Math.floor(i / 20) * 0.5, 1.3 + (i % 20), 1 + Math.floor(i / 20) * 0.5] }));
    a.board!.drawn = { tracks, vias: Array.from({ length: n }, (_, i) => ({ id: `v${i + 1}`, netId: gnd, x: 1 + (i % 20), y: 9 + Math.floor(i / 20) * 0.7, drill: 0.3, pad: 0.6 })), next: n + 1 };
    // every track and via laid again a little to the right: each changed, 520 in all
    const b = structuredClone(a);
    for (const t of b.board!.drawn!.tracks) t.pts = t.pts.map((v, i) => (i % 2 ? v : v + 0.1));
    for (const v of b.board!.drawn!.vias) v.x += 0.1;
    const o = diffOverlay(diffDesigns(a, b), side(k, a), side(k, b));
    expect(o.collapsed).toEqual([{ board: 'b_1', tracks: n, vias: n }]);
    expect(of(o, 'copper:b_1')).toEqual([{ row: 'copper:b_1', mark: 'changed', view: 'board', board: 'b_1', shape: { t: 'net', netId: gnd } }]);
    // under the limit: drawn track by track
    const c = structuredClone(a);
    c.board!.drawn!.tracks[0]!.pts = c.board!.drawn!.tracks[0]!.pts.map((v) => v + 0.05);
    const one = diffOverlay(diffDesigns(a, c), side(k, a), side(k, c));
    expect(one.collapsed).toEqual([]);
    expect(shapes(of(one, 'copper:b_1'))).toEqual(['board changed track']);
  });

  describe('a design of several boards', () => {
    it('ghosts a part moved to another board on the old one and frames it on the new, each naming the other', () => {
      const k = twoBoards();
      const a = committed(k);
      ok(k, [{ op: 'assign_board', board: 'Main', refs: ['R4'] }]);
      const b = draft(k);
      const led = boardList(b).find((x) => x.name === 'LED board')!.id;
      const o = pending(k);
      const r4 = of(o, 'parts:R4');
      expect(r4).toEqual([
        { row: 'parts:R4', mark: 'moved', view: 'board', board: led, shape: { t: 'ghost', rect: partOf(a, k, 'R4', led).courtyard }, label: 'moved to Main' },
        { row: 'parts:R4', mark: 'moved', view: 'board', board: 'b_1', shape: { t: 'frame', rect: partOf(b, k, 'R4', 'b_1').courtyard }, label: 'moved from LED board' },
      ]);
    });

    it('frames both connectors of a changed mate, each on its own board', () => {
      const k = twoBoards();
      ok(k, [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }]);
      k.accept();
      const id = Object.keys(committed(k).mates!)[0]!;
      ok(k, [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable', cable: 'reversed' }]);
      const b = draft(k);
      const led = boardList(b).find((x) => x.name === 'LED board')!.id;
      const o = pending(k);
      expect(o.items.filter((i) => i.row.startsWith('mates:'))).toEqual([
        { row: `mates:${id}`, mark: 'changed', view: 'board', board: 'b_1', shape: { t: 'frame', rect: partOf(b, k, 'J2', 'b_1').courtyard } },
        { row: `mates:${id}`, mark: 'changed', view: 'board', board: led, shape: { t: 'frame', rect: partOf(b, k, 'J3', led).courtyard } },
      ]);
    });
  });
});
