import { describe, expect, it } from 'vitest';
import type { BoardView, Diagnostic } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { holeCopperDrc } from '../src/fabdrc.ts';
import { buck, twoBoards } from './fixtures.ts';

// A plated hole's wall to copper not joined to it, in the board's own DRC (DRC.HOLE_COPPER) and kept by
// the router, as the production-file check (FAB.HOLE_COPPER) measures it. See docs/design/fab-rules.md.
const ops = (k: Kernel, ...o: unknown[]) => k.transact({ summary: 'hole to copper', ops: o as never });
const ok = (k: Kernel, ...o: unknown[]) => {
  const r = ops(k, ...o);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const holeDiags = (b: BoardView): Diagnostic[] => b.diagnostics.filter((x) => x.code === 'DRC.HOLE_COPPER');
// tight rules: a 0.3 / 0.45 via at 0.1 mm clearance keeps only 0.175 mm from its hole to other copper,
// short of the 0.25 mm a fab asks without a profile (0.2 on JLCPCB)
const TIGHT = { op: 'set_board', clearance_mm: 0.1, via_drill_mm: 0.3, via_pad_mm: 0.45 };
/** An SS track on F.Cu along y = 2 (0.25 wide) and an FB via `wall` mm from it, hole wall to copper edge (on the LED board: LED_A and GND). */
const trackAndVia = (wall: number, board?: string) => {
  const led = board === 'LED board';
  const on = board ? { board } : {};
  return [
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
    { op: 'erase_copper', all: true, ...on },
    { op: 'draw_track', net: led ? 'LED_A' : 'SS', from: [led ? 6 : 2, 2], to: [led ? 9 : 10, 2], ...on },
    { op: 'draw_via', net: led ? 'GND' : 'FB', at: [led ? 7.5 : 6, 2 + 0.125 + 0.15 + wall], ...on },
  ];
};

/** The production files' own finding (FAB.HOLE_COPPER) for the same board, by hole and layer. */
async function fileFindings(b: BoardView) {
  const { checkBoardFiles } = await import('@4k7/fab');
  return (checkBoardFiles(b)?.holeCopper ?? []).map((f) => ({ x: f.x, y: Math.round((b.outline.h - f.y) * 1000) / 1000, layer: f.layer, measured: f.measured, required: f.required }));
}

describe('DRC.HOLE_COPPER: a hole\'s wall to other copper', () => {
  it('flags a via 0.24 mm from another net\'s track on F.Cu (0.25 without a profile), not one 0.26 mm away; the files agree', async () => {
    const k = buck();
    ok(k, TIGHT, ...trackAndVia(0.24));
    const b = k.board();
    const [x, ...rest] = holeDiags(b);
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ severity: 'error', at: { x: 6, y: 2.515 }, entities: ['v2', 't1'] });
    expect(x!.message).toMatch(/^via v2 \(FB\) at 6, 2\.515: its 0\.3 mm hole is 0\.24 mm from track t1 \(SS\) on F\.Cu; the fab needs 0\.25 mm/);
    // the copper clearance itself is kept: only the hole is too near
    expect(b.diagnostics.filter((d) => d.code === 'DRC.CLEARANCE' || d.code === 'DRC.SHORT')).toEqual([]);
    const files = await fileFindings(b);
    expect(files).toMatchObject([{ x: 6, y: 2.515, layer: 'F.Cu', required: 0.25 }]);
    expect(Math.abs(files[0]!.measured - 0.24)).toBeLessThanOrEqual(0.0051);

    ok(k, ...trackAndVia(0.26));
    expect(holeDiags(k.board())).toEqual([]);
    expect(await fileFindings(k.board())).toEqual([]);
  });

  it('holds the fab profile\'s own distance: JLCPCB asks 0.2 mm of a via on the outer layers', () => {
    const k = buck();
    ok(k, { op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz' }, TIGHT, ...trackAndVia(0.19));
    expect(holeDiags(k.board()).map((d) => d.message)).toEqual([expect.stringMatching(/0\.19 mm from track t1 \(SS\) on F\.Cu; JLCPCB needs 0\.2 mm/)]);
    ok(k, ...trackAndVia(0.21));
    expect(holeDiags(k.board())).toEqual([]);
  });

  it('flags another net\'s inner plane nearer a via than holeToCopperInner, as the files do', async () => {
    const k = buck();
    ok(k, { ...TIGHT, layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', net: 'FB', at: [6, 2.5] });
    const b = k.board();
    // the pours keep the distance (pours.ts): nothing to find
    expect(holeDiags(b)).toEqual([]);
    expect(await fileFindings(b)).toEqual([]);
    // the In2.Cu plane's hole round the via made too small: its copper 0.12 mm from the 0.3 mm hole (clear of the via's 0.45 mm pad)
    const z = b.zones.find((z) => z.layer === 'In2.Cu')!;
    const plane = b.netNames[z.netId];
    const from = (p: number[]) => Array.from({ length: p.length / 2 }, (_, i) => Math.hypot(p[2 * i]! - 6, p[2 * i + 1]! - 2.5));
    // (its hole there: a ring 0.15 + 0.2 mm round the via, and the filler's 4 µm)
    const at = (p: number[]) => from(p).every((d) => d > 0.35 && d < 0.356);
    expect(z.polys.filter(at)).toHaveLength(1);
    const ring = (r: number) => Array.from({ length: 96 }, (_, i) => [6 + (r / Math.cos(Math.PI / 96)) * Math.cos((i * Math.PI) / 48), 2.5 + (r / Math.cos(Math.PI / 96)) * Math.sin((i * Math.PI) / 48)]).flat();
    const shrunk: BoardView = { ...b, zones: b.zones.map((q) => (q !== z ? q : { ...q, polys: q.polys.map((p) => (at(p) ? ring(0.15 + 0.12) : p)) })) };
    const [x, ...rest] = holeCopperDrc(shrunk);
    expect(rest).toEqual([]);
    expect(x!.message).toMatch(new RegExp(`^via v1 \\(FB\\) at 6, 2\\.5: its 0\\.3 mm hole is 0\\.12 mm from the \\${plane} plane on In2\\.Cu; JLCPCB needs 0\\.2 mm`));
    const files = await fileFindings(shrunk);
    expect(files).toMatchObject([{ x: 6, y: 2.5, layer: 'In2.Cu', required: 0.2 }]);
    expect(Math.abs(files[0]!.measured - 0.12)).toBeLessThanOrEqual(0.0051);
  });

  it('the route helper lays a via again clear of other copper: erase the one too near and route the net', () => {
    const k = buck();
    ok(k, TIGHT, ...trackAndVia(0.2));
    expect(holeDiags(k.board())).toHaveLength(1);
    ok(k, { op: 'erase_copper', all: true }, { op: 'route' });
    const b = k.board();
    expect(b.vias.length).toBeGreaterThan(0);
    expect(holeDiags(b)).toEqual([]);
  });

  it('the router keeps the distance too, on 2 and 4 layers, and its vias agree with the files', async () => {
    for (const layers of [2, 4]) {
      const k = buck();
      ok(k, { ...TIGHT, layers }, { op: 'route' });
      const b = k.board();
      expect(b.vias.length).toBeGreaterThan(0);
      expect(holeDiags(b), `${layers} layers`).toEqual([]);
      // (the files may still flag a via beside a pad of its own net joined further off than they look: not another net's copper)
      const own = new Set(b.vias.map((v) => `${v.x},${v.y}`));
      for (const f of await fileFindings(b)) {
        expect(own.has(`${f.x},${f.y}`)).toBe(true);
        const v = b.vias.find((v) => v.x === f.x && v.y === f.y)!;
        const near = b.parts.flatMap((p) => p.pads).filter((q) => q.layers.includes(f.layer as never) && Math.max(Math.abs(q.x - v.x) - q.w / 2, Math.abs(q.y - v.y) - q.h / 2) < v.drill / 2 + f.required);
        expect(near.every((q) => q.netId === v.netId), `${layers} layers: ${JSON.stringify(f)}`).toBe(true);
      }
    }
  });

  it('holds per board on twoBoards: each board its own copper and profile', () => {
    const k = twoBoards();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    ok(k, { ...TIGHT, board: 'LED board' }, { ...TIGHT, board: 'Main' }, ...trackAndVia(0.22, 'LED board'), ...trackAndVia(0.22, 'Main'));
    // no profile on either: 0.25 mm on both
    expect(holeDiags(k.board({}, led)).map((d) => d.message)).toEqual([expect.stringMatching(/^via v2 \(GND\) at 7\.5, 2\.495: its 0\.3 mm hole is 0\.22 mm from track t1 \(LED_A\)/)]);
    expect(holeDiags(k.board()).map((d) => d.message)).toEqual([expect.stringMatching(/^via v2 \(FB\).*0\.22 mm from track t1 \(SS\)/)]);
    // JLCPCB on the LED board only: 0.2 mm there, the main board still held to 0.25
    ok(k, { op: 'set_fab_profile', preset: 'jlcpcb/2l-1oz', board: 'LED board' });
    expect(holeDiags(k.board({}, led))).toEqual([]);
    expect(holeDiags(k.board())).toHaveLength(1);
  });
});
