import { describe, expect, it } from 'vitest';
import { EndType, FillRule, JoinType, areaD, differenceD, inflatePathsD, unionD } from 'clipper2-ts';
import { zoneContains, type BoardPad, type BoardPart, type BoardRules, type BoardView, type Track, type Zone } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { POUR_MIN_WIDTH, fillPours } from '../src/pours.ts';
import { buck, twoBoards } from './fixtures.ts';

// A pour's copper is nowhere narrower than its minimum width (0.25 mm, or the fab's narrowest track
// where that is more): a finger between the clearances of two pads, a strip between two tracks, a
// neck. What lies behind a neck that went is a piece of its own: it stays where it touches copper
// of the net. See docs/design/layout.md §20.
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = k.transact({ summary: 'pour width', ops: o as never });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
};

/**
 * The copper a pour would lose were it opened by a disc `w` wide (what of it is narrower than w):
 * the area of the biggest piece lost, mm². A square corner loses 0.003 mm² to a 0.24 mm disc.
 */
function narrower(z: Zone, w: number): number {
  const whole = unionD(z.polys.map((p) => Array.from({ length: p.length / 2 }, (_, i) => ({ x: p[2 * i]!, y: p[2 * i + 1]! }))), [], FillRule.EvenOdd, 4);
  const grow = (d: number, of: typeof whole) => inflatePathsD(of, d, JoinType.Round, EndType.Polygon, 2, 4, 0.0005);
  const lost = differenceD(whole, grow(w / 2, grow(-w / 2, whole)), FillRule.NonZero, 4);
  return Math.max(0, ...lost.map((p) => Math.abs(areaD(p))));
}

const RULES: BoardRules = { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 };
const gndPad = (x: number, y: number): BoardPart => ({ componentId: `G${x}`, refdes: `G${x}`, x: 0, y: 0, rot: 0, pads: [{ number: '1', x, y, w: 1, h: 1, shape: 'rect', layers: ['F.Cu'], netId: 'GND' } satisfies BoardPad], courtyard: { x: 0, y: 0, w: 1, h: 1 } }) as unknown as BoardPart;
const track = (netId: string, pts: number[]): Track => ({ netId, layer: 'F.Cu', width: 0.25, pts });
/** A GND pour on F.Cu of a 10 mm square board, its pad at the left (and at the right, with `right`), round the tracks given. */
const pour = (tracks: Track[], more: { right?: boolean; pourMinWidth?: number } = {}) =>
  fillPours({ outline: { w: 10, h: 10 }, layers: ['F.Cu'], rules: RULES, parts: [gndPad(2, 5), ...(more.right ? [gndPad(8, 5)] : [])], planes: [{ netId: 'GND', layer: 'F.Cu' }], ...(more.pourMinWidth ? { pourMinWidth: more.pourMinWidth } : {}) }, tracks, []).zones[0]!;
// a track's cut reaches 0.125 + 0.2 mm (and the filler's 4 µm) from its middle
const CUT = 0.329;
/** A track of net A bent round a finger of the pour `w` wide along y = 5, open at x 4 and shut at x 8. */
const finger = (w: number) => [track('A', [4, 5 - w / 2 - CUT, 8 + w / 2 + CUT, 5 - w / 2 - CUT, 8 + w / 2 + CUT, 5 + w / 2 + CUT, 4, 5 + w / 2 + CUT])];
/** Two tracks from the top and the bottom edge that leave a neck of the pour `w` wide at (6, 5), between their round ends. */
const neck = (w: number) => [track('A', [6, 0, 6, 5 - w / 2 - CUT]), track('B', [6, 5 + w / 2 + CUT, 6, 10])];

describe('a pour is left no narrower than its minimum width', () => {
  it('takes out a 0.2 mm dead-end finger and leaves the pour beside it; a 0.3 mm one stays', () => {
    const z = pour(finger(0.2));
    for (const x of [4.2, 5, 7, 7.9]) expect(zoneContains(z, x, 5), `x ${x}`).toBe(false);
    // copper up to the finger's mouth, and on both sides of the track
    for (const [x, y] of [[3.4, 5], [3.4, 4.5], [3.4, 5.5], [6, 4], [6, 6], [9, 5]] as const) expect(zoneContains(z, x, y), `${x}, ${y}`).toBe(true);
    expect(narrower(z, 0.24)).toBeLessThan(0.005);
    const wide = pour(finger(0.3));
    for (const x of [4.2, 5, 7, 7.9]) expect(zoneContains(wide, x, 5), `x ${x}`).toBe(true);
    expect(narrower(wide, 0.24)).toBeLessThan(0.005);
    // (the opening is a measure: it finds the finger were it left in)
    expect(narrower(wide, 0.34)).toBeGreaterThan(0.5);
  });

  it('takes out a 0.2 mm neck: the pour behind it stays with a pad of its net in it, and is left out with none', () => {
    const joined = pour(neck(0.2), { right: true });
    expect(zoneContains(joined, 6, 5)).toBe(false);
    expect(narrower(joined, 0.24)).toBeLessThan(0.005);
    expect(zoneContains(joined, 3, 2)).toBe(true);
    expect(zoneContains(joined, 9, 2)).toBe(true);
    expect(joined.removed).toBeUndefined();
    const dead = pour(neck(0.2));
    expect(zoneContains(dead, 3, 2)).toBe(true);
    expect(zoneContains(dead, 9, 2)).toBe(false);
    expect(dead.removed).toMatchObject({ islands: 1 });
    expect(dead.removed!.at.x).toBeGreaterThan(6);
    // a neck of 0.3 mm carries the pour through
    const through = pour(neck(0.3));
    for (const [x, y] of [[6, 5], [9, 2], [3, 2]] as const) expect(zoneContains(through, x, y), `${x}, ${y}`).toBe(true);
    expect(through.removed).toBeUndefined();
  });

  it('holds the fab\'s narrowest track where that is more than 0.25 mm', () => {
    expect(POUR_MIN_WIDTH).toBe(0.25);
    expect(zoneContains(pour(neck(0.3), { pourMinWidth: 0.4 }), 6, 5)).toBe(false);
    expect(zoneContains(pour(neck(0.45), { pourMinWidth: 0.4 }), 6, 5)).toBe(true);
    // (a fab that makes narrower tracks changes nothing)
    expect(zoneContains(pour(neck(0.2), { pourMinWidth: 0.1 }), 6, 5)).toBe(false);
    expect(zoneContains(pour(neck(0.3), { pourMinWidth: 0.1 }), 6, 5)).toBe(true);
  });
});

describe('on a board', () => {
  /** Four 0603 resistors side by side, their pads' clearances 0.18 mm apart, in a GND pour on F.Cu at 0.2 mm. */
  const row = () => {
    const k = new Kernel();
    const ops: unknown[] = [];
    for (let i = 1; i <= 4; i++) ops.push({ op: 'add_part', part: 'generic:R', refdes: `R${i}`, params: { resistance: '1k', package: '0603' } }, { op: 'connect', pins: [`R${i}.1`], net: `A${i}` }, { op: 'connect', pins: [`R${i}.2`], net: `B${i}` });
    ops.push({ op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '100nF', voltage: '16V', package: '0603' } }, { op: 'connect', pins: ['C1.1', 'C1.2'], net: 'GND' });
    ops.push({ op: 'set_board', width_mm: 20, height_mm: 14, clearance_mm: 0.2, track_mm: 0.15 });
    ok(k, ...ops);
    const pad = k.board().parts.find((p) => p.refdes === 'R1')!.pads[0]!;
    const pitch = Math.max(pad.w, pad.h) + 0.4 + 0.18;
    ok(k, ...[1, 2, 3, 4].map((i) => ({ op: 'place', ref: `R${i}`, x_mm: 6 + i * pitch, y_mm: 8, rot: 90, lock: true })), { op: 'place', ref: 'C1', x_mm: 15, y_mm: 11, rot: 0, lock: true }, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'set_plane', layer: 'F.Cu', net: 'GND' });
    return k;
  };

  it('the 0.18 mm fingers of pour between the pads of a row are gone, the pour round the row and its relief spokes are not', () => {
    const b = row().board();
    const z = b.zones.find((q) => q.layer === 'F.Cu')!;
    const pads = [1, 2, 3, 4].map((i) => b.parts.find((p) => p.refdes === `R${i}`)!.pads);
    for (let i = 0; i + 1 < 4; i++) {
      for (const n of [0, 1]) {
        const [p, q] = [pads[i]![n]!, pads[i + 1]![n]!];
        expect(Math.abs(q.x - p.x - p.w - 0.58)).toBeLessThan(0.002);
        expect(zoneContains(z, (p.x + q.x) / 2, p.y), `between R${i + 1} and R${i + 2}`).toBe(false);
      }
    }
    const [first, last] = [pads[0]![0]!, pads[3]![0]!];
    expect(zoneContains(z, first.x - first.w / 2 - 0.5, first.y)).toBe(true);
    expect(zoneContains(z, last.x + last.w / 2 + 0.5, last.y)).toBe(true);
    expect(zoneContains(z, first.x, 8)).toBe(true); // between the two rows of pads
    expect(z.spokes.length).toBe(8);
    expect(narrower(z, 0.24)).toBeLessThan(0.005);
    expect(b.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    // the board built again gives the same pour
    const again = row().board().zones.find((q) => q.layer === 'F.Cu')!;
    expect(again.polys).toEqual(z.polys);
  });

  /**
   * A track of `net` (0.25 wide, 0.2 clearance: its cut from y − 0.329) along y, and a GND pour on F.Cu
   * whose top edge is `strip` above y − 0.325: a strip of pour that wide (less 4 µm) is left above the
   * track. The pour is 3 mm deep, so its bottom edge stays clear of the buck's pads.
   */
  const trackUnderPourEdge = (net: string, x0: number, x1: number, y: number, strip: number, board?: string) => {
    const on = board ? { board } : {};
    return [
      { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
      { op: 'erase_copper', all: true, ...on },
      { op: 'draw_track', net, from: [x0, y], to: [x1, y], width_mm: 0.25, ...on },
      { op: 'set_plane', layer: 'F.Cu', net: 'GND', rect: { x_mm: x0 - 1, y_mm: y - 0.325 - strip, width_mm: x1 - x0 + 2, height_mm: 3 }, ...on },
    ];
  };
  const gndPour = (b: BoardView) => b.zones.find((z) => b.netNames[z.netId] === 'GND' && z.layer === 'F.Cu')!;
  /** Whether the pour has copper in the middle of that strip, at x, and below the track. */
  const strip = (b: BoardView, x: number, y: number, wide: number) => [zoneContains(gndPour(b), x, y - 0.327 - wide / 2), zoneContains(gndPour(b), x, y + 1)];

  it('a 0.1 mm strip of the GND pour above another net\'s track is gone with or without a fab profile, a 0.4 mm one stays (issue #465)', () => {
    const [k, bare] = [buck(), buck()];
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.1));
    for (const b of [k.board(), bare.board()]) {
      expect(strip(b, 6, 5, 0.1)).toEqual([false, true]);
      // nothing of the pour above the track along all its length, and nothing narrow left where the strip met the pour round the track's ends
      for (let x = 2.05; x < 10; x += 0.1) expect(zoneContains(gndPour(b), x, 4.625), `x ${x}`).toBe(false);
      expect(narrower(gndPour(b), 0.24)).toBeLessThan(0.005);
    }
    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    ok(bare, ...trackUnderPourEdge('SS', 2, 10, 5, 0.4));
    expect(strip(k.board(), 6, 5, 0.4)).toEqual([true, true]);
    expect(narrower(gndPour(k.board()), 0.24)).toBeLessThan(0.005);
    expect(gndPour(k.board()).polys).toEqual(gndPour(bare.board()).polys);
  });

  it('a 0.3 mm strip stays, and goes where the fab makes no track under 0.4 mm', () => {
    const [k, coarse] = [buck(), buck()];
    ok(coarse, { op: 'set_fab_profile', house: 'Acme', tier: 'heavy copper', source_url: 'https://acme.example/capabilities', limits: { track_mm: 0.4, clearance_mm: 0.2 }, keep_rules: true });
    ok(k, ...trackUnderPourEdge('SS', 2, 10, 5, 0.3));
    ok(coarse, ...trackUnderPourEdge('SS', 2, 10, 5, 0.3));
    expect(strip(k.board(), 6, 5, 0.3)).toEqual([true, true]);
    expect(strip(coarse.board(), 6, 5, 0.3)).toEqual([false, true]);
    expect(narrower(gndPour(coarse.board()), 0.39)).toBeLessThan(0.01);
  });

  it('holds on the second board of a design: the LED board\'s pour', () => {
    const k = twoBoards();
    ok(k, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }, ...trackUnderPourEdge('LED_A', 3, 8, 4, 0.1, 'LED board'));
    const led = k.board({}, resolveBoard(k.draftDesign(), 'LED board').id);
    expect(strip(led, 5.5, 4, 0.1)).toEqual([false, true]);
    expect(narrower(gndPour(led), 0.24)).toBeLessThan(0.005);
  });

  it('the routed buck has no pour copper narrower than 0.25 mm, on 2 or 4 layers, with a fab profile or none', () => {
    for (const ops of [[{ op: 'set_board', layers: 2 }], [{ op: 'set_board', layers: 4 }], [{ op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz' }], [{ op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'eurocircuits/4C' }]]) {
      const k = buck();
      ok(k, ...ops, { op: 'route' });
      const b = k.board();
      expect(b.zones.length).toBeGreaterThan(0);
      for (const z of b.zones) expect(narrower(z, 0.24), `${JSON.stringify(ops)}: ${b.netNames[z.netId]} on ${z.layer}`).toBeLessThan(0.005);
    }
  }, 30_000);
});
