import { afterAll, describe, expect, it } from 'vitest';
import type { BoardPad, BoardView, Track, Transaction } from '@4k7/schema';
import { draftToCard, registerUserParts, unregisterUserPart } from '@4k7/parts';
import { resolveBoard } from '../src/boards.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A track wider than the pad it ends on necks to the pad's width just before the pad's edge, by any
 * amount (issues #497, #498): the RP2040's QFN-56, 0.4 mm pitch, 0.2 mm pads, +3V3 at 0.3 mm. Before,
 * the neck came only where the pad was narrower by more than 0.1 mm a side, and the full 0.3 mm went
 * into the pad, 0.05 mm over each side toward the next pins. See docs/design/layout.md (drawn copper, §5.7).
 */
const { card } = draftToCard({
  mpn: 'NECKQFN56',
  manufacturer: 'Test',
  description: 'test chip in a QFN-56, 0.4 mm pitch',
  // (0.1 mm leads: 0.2 mm pads, as the RP2040's land pattern)
  package: { name: 'QFN-56', family: 'QFN', pins: 56, pitch_mm: 0.4, body_mm: [7, 7], lead_width_mm: 0.1, exposed_pad_mm: [3.2, 3.2] },
  pins: Array.from({ length: 57 }, (_, i) => ({ number: String(i + 1), name: i === 56 ? 'EP' : `P${i + 1}`, type: 'passive' as const })),
});
registerUserParts([card!]);
afterAll(() => unregisterUserPart(card!.id));

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as Transaction['ops'] });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const overhang = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.PAD_OVERHANG');
const pad = (b: BoardView, ref: string, n: string) => b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
/** Inside the pad, not on its edge (where a wide track stops square before its neck). */
const inBox = (p: BoardPad, x: number, y: number) => Math.abs(x - p.x) < p.w / 2 - 1e-6 && Math.abs(y - p.y) < p.h / 2 - 1e-6;
/** The tracks with an end in pad p. */
const into = (tracks: Track[], p: BoardPad) => tracks.filter((t) => !t.fill && (inBox(p, t.pts[0]!, t.pts[1]!) || inBox(p, t.pts.at(-2)!, t.pts.at(-1)!)));
/** No copper of the tracks ending on p lies beside it (over its sides, toward the next pins): checked every 0.01 mm along each piece in the pad's row band. */
function besidePad(tracks: Track[], p: BoardPad): number {
  let worst = 0;
  for (const t of into(tracks, p)) {
    for (let q = 0; q + 3 < t.pts.length; q += 2) {
      const [ax, ay, bx, by] = t.pts.slice(q, q + 4) as [number, number, number, number];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.01));
      for (let i = 0; i <= n; i++) {
        const [x, y] = [ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n];
        // (only where the centre line is inside the pad, past its edge)
        if (Math.abs(x - p.x) >= p.w / 2 - 1e-6 || Math.abs(y - p.y) >= p.h / 2 - 1e-6) continue;
        const across = Math.abs(bx - ax) > Math.abs(by - ay) ? Math.abs(y - p.y) + t.width / 2 - p.h / 2 : Math.abs(x - p.x) + t.width / 2 - p.w / 2;
        worst = Math.max(worst, across);
      }
    }
  }
  return worst;
}

/**
 * U1 (the QFN-56 at 15, 15; pin 10 on its left side, a 0.75 × 0.2 mm pad) and C1 (0603)
 * to its left on +3V3, set to 0.3 mm; SIG from U1.12 to R1 at the signal width (0.25 mm), then `then`.
 */
function design(k: Kernel, then: unknown[], o: { board?: string; drawn?: boolean } = {}) {
  const on = o.board ? { board: o.board } : {};
  const sheet = o.board ? { sheet: 'LED' } : {};
  const ref = (ops: unknown[]): unknown[] => (o.board ? JSON.parse(JSON.stringify(ops).replace(/\b([UCR])1\b/g, (_, c: string) => `${c}9`)) : ops);
  const r = ok(k, ref([
    { op: 'set_board', ...on, width_mm: 30, height_mm: 30, layers: 2 },
    { op: 'add_part', part: card!.id, refdes: 'U1', ...sheet },
    { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '100nF', package: '0603' }, ...sheet },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k', package: '0603' }, ...sheet },
    { op: 'connect', pins: ['U1.10', 'C1.1'], net: '+3V3' },
    { op: 'connect', pins: ['C1.2', 'U1.57'], net: 'GND' },
    { op: 'connect', pins: ['U1.12', 'R1.1'], net: 'SIG' },
    { op: 'set_net', net: '+3V3', track_mm: 0.3 },
    { op: 'place', ref: 'U1', x_mm: 15, y_mm: 15, rot: 0, ...on },
    { op: 'place', ref: 'C1', x_mm: 7, y_mm: 16, rot: 180, ...on },
    { op: 'place', ref: 'R1', x_mm: 7, y_mm: 22, rot: 180, ...on },
    ...(o.board ? ([['J3', 4, 4], ['R4', 26, 4], ['D2', 26, 26]] as const).map(([r, x, y]) => ({ op: 'place', ref: r, x_mm: x, y_mm: y, rot: 0, board: o.board })) : []),
    ...(o.drawn === false ? [] : [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...on }]),
    ...then.map((x) => ({ ...(x as object), ...on })),
  ]));
  const b = k.board({}, o.board ? resolveBoard(k.draftDesign(), o.board).id : undefined);
  return { b, effect: r.results.at(-1)!.effect, u: o.board ? 'U9' : 'U1' };
}

describe('a track wider than the pad it enters necks to the pad\'s width (issues #497, #498)', () => {
  it('draw_track: 0.3 mm into a 0.2 mm QFN pad stops square at the pad\'s end and necks in at 0.2 mm', () => {
    const { b, effect } = design(new Kernel(), [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: 0.3 }]);
    const p = pad(b, 'U1', '10');
    expect([p.w, p.h]).toEqual([0.75, 0.2]);
    const tracks = b.drawn!.tracks;
    const wide = tracks.find((t) => t.width === 0.3)!;
    const neck = tracks.find((t) => t.width === 0.2)!;
    // the wide track ends square at the pad's outer end, the neck goes on to its centre
    expect(wide.pts.slice(-2)).toEqual([p.x - p.w / 2, p.y]);
    expect(wide.caps?.[1]).toBe('square');
    expect(neck.pts).toEqual([p.x - p.w / 2, p.y, p.x, p.y]);
    expect(effect).toMatch(/into U1\.10 \(0\.2 mm across.*goes on as t\d, 0\.2 mm, to the pad's centre/);
    expect(besidePad(tracks, p)).toBeLessThanOrEqual(1e-6);
    expect(overhang(b)).toEqual([]);
    // C1's 0603 pad is wider than 0.3 mm: the track goes into it as it is
    expect(into(tracks, pad(b, 'C1', '1')).map((t) => t.width)).toEqual([0.3]);
    expect(b.diagnostics.filter((x) => x.code.startsWith('DRAW.') || x.code === 'DRC.ACID_TRAP' || x.code === 'DRC.NECK').map((x) => x.message)).toEqual([]);
  });

  it('a track as wide as the pad (or wider by the µm of rounding) goes in as it is; 0.01 mm wider necks', () => {
    for (const w of [0.2, 0.201]) {
      const { b } = design(new Kernel(), [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: w }]);
      const p = pad(b, 'U1', '10');
      expect(b.drawn!.tracks.map((t) => [t.width, t.pts.slice(-2)])).toEqual([[w, [p.x, p.y]]]);
      expect(overhang(b)).toEqual([]);
    }
    const { b } = design(new Kernel(), [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: 0.21 }]);
    expect(b.drawn!.tracks.map((t) => t.width).sort()).toEqual([0.2, 0.21]);
  });

  it('DRC.PAD_OVERHANG names a track 0.05 mm a side wider than the pad, and says how to fix it', () => {
    // (cap round: to the centre as given, as a track drawn before this change lies)
    const k = new Kernel();
    const { b } = design(k, [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: 0.3, cap: 'round' }]);
    const p = pad(b, 'U1', '10');
    expect(b.drawn!.tracks.map((t) => t.pts.slice(-2))).toEqual([[p.x, p.y]]);
    expect(overhang(b).map((x) => [x.severity, x.entities])).toEqual([['warning', ['t1']]]);
    expect(overhang(b)[0]!.message).toMatch(/^Track t1 \(\+3V3, F\.Cu, 0\.3 mm\) ends on U1\.10 \(0\.2 mm across\) and its copper sticks out 0\.05 mm beyond the pad/);
    expect(overhang(b)[0]!.message).toMatch(/draw it again to "U1\.10" \(draw_track/);
  });

  it('the route helper necks its 0.3 mm track into the 0.2 mm pad, and its 0.25 mm signal track too', () => {
    const { b } = design(new Kernel(), [{ op: 'route', nets: ['+3V3', 'SIG'] }]);
    const tracks = b.drawn!.tracks;
    for (const n of ['10', '12']) {
      const p = pad(b, 'U1', n);
      expect(into(tracks, p).length).toBeGreaterThan(0);
      expect(Math.max(...into(tracks, p).map((t) => t.width))).toBeLessThanOrEqual(0.2);
      expect(besidePad(tracks, p)).toBeLessThanOrEqual(1e-6);
      // only the piece into the pad: the rest of the net as wide as it was laid (+3V3's 0.3 mm does
      // not get out between pins 0.4 mm apart, so the helper lays it at the signal width, as before)
      const net = tracks.filter((t) => t.netId === p.netId);
      expect(net.map((t) => t.width).sort()).toEqual([0.2, 0.25]);
      expect(net.find((t) => t.width === 0.25)!.caps?.[0]).toBe('square');
    }
    expect(overhang(b)).toEqual([]);
    // (GND was not asked for)
    expect(b.diagnostics.filter((x) => x.code === 'DRC.UNROUTED').map((x) => x.message)).toEqual([expect.stringMatching(/GND/)]);
  });

  it('the router (router copper) necks into the pad too', () => {
    const { b } = design(new Kernel(), [{ op: 'route' }], { drawn: false });
    for (const n of ['10', '12']) {
      const p = pad(b, 'U1', n);
      expect(into(b.tracks, p).length).toBeGreaterThan(0);
      expect(Math.max(...into(b.tracks, p).map((t) => t.width))).toBeLessThanOrEqual(0.2);
      expect(besidePad(b.tracks, p)).toBeLessThanOrEqual(1e-6);
    }
    expect(b.stats.unrouted).toBe(0);
  });

  it('the neck goes along when the part moves', () => {
    const k = new Kernel();
    design(k, [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: 0.3 }]);
    ok(k, [{ op: 'place', ref: 'U1', x_mm: 15, y_mm: 14, rot: 0 }]);
    const b = k.board();
    const p = pad(b, 'U1', '10');
    expect(b.drawn!.tracks.find((t) => t.width === 0.2)!.pts).toEqual([p.x - p.w / 2, p.y, p.x, p.y]);
    expect(b.drawn!.tracks.find((t) => t.width === 0.3)!.pts.slice(-2)).toEqual([p.x - p.w / 2, p.y]);
    expect(overhang(b)).toEqual([]);
  });

  it('a wide power track into a big pad is unchanged', () => {
    // 0.6 mm into C1's 0603 pad (about 0.95 mm across that way) and into the 3.2 mm exposed pad
    const { b } = design(new Kernel(), [{ op: 'draw_track', from: 'C1.2', to: 'U1.57', width_mm: 0.6 }]);
    expect(b.drawn!.tracks.map((t) => t.width)).toEqual([0.6]);
    expect(overhang(b)).toEqual([]);
  });

  it('the same on the second board of a design', () => {
    const { b, u } = design(twoBoards(), [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: 0.3 }], { board: 'LED board' });
    const p = pad(b, u, '10');
    expect(b.drawn!.tracks.find((t) => t.width === 0.2)!.pts).toEqual([p.x - p.w / 2, p.y, p.x, p.y]);
    expect(overhang(b)).toEqual([]);
    const r = design(twoBoards(), [{ op: 'route', nets: ['+3V3', 'SIG'] }], { board: 'LED board' });
    for (const n of ['10', '12']) expect(Math.max(...into(r.b.drawn!.tracks, pad(r.b, r.u, n)).map((t) => t.width))).toBeLessThanOrEqual(0.2);
    expect(overhang(r.b)).toEqual([]);
    const old = design(twoBoards(), [{ op: 'draw_track', from: 'C1.1', to: 'U1.10', width_mm: 0.3, cap: 'round' }], { board: 'LED board' });
    expect(overhang(old.b).map((x) => x.message)).toEqual([expect.stringMatching(/U9\.10/)]);
  }, 30_000);
});
