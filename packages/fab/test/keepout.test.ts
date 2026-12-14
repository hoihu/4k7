import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { fabFiles } from '../src/index.ts';

/** Two resistors on two nets, routed on a 20 × 12 mm board (GND poured on the bottom), with a keep-out or without. */
function files(keepout: boolean) {
  const k = new Kernel();
  const r = k.transact({
    summary: 'pair',
    ops: [
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '1k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R2', params: { resistance: '1k' } },
      { op: 'connect', pins: ['R1.2', 'R2.1'], net: 'A' },
      { op: 'connect', pins: ['R1.1', 'R2.2'], net: 'GND' },
      { op: 'set_board', width_mm: 20, height_mm: 12 },
      ...(keepout ? [{ op: 'add_keepout', name: 'antenna', rect: { x_mm: 14, y_mm: 6, width_mm: 5, height_mm: 5 }, forbid: ['pours', 'tracks'], layers: ['B.Cu'] }] : []),
      { op: 'route' },
    ],
  });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return Object.fromEntries(fabFiles(k.board(), 'pair').map((f) => [f.name.replace('pair-', ''), f.content]));
}

describe('keep-outs in the fab files', () => {
  it('cut the pour in the copper Gerber and appear in no other file as artwork', () => {
    const [free, kept] = [files(false), files(true)];
    // the pour round the corner of the board is cut: one clear-polarity region more, a hole in the pour that is the keep-out's area
    const regions = (g: string) => g.split('\n').filter((l) => l === 'G36*').length;
    expect(regions(kept['B_Cu.gbr']!)).toBe(regions(free['B_Cu.gbr']!) + 1);
    expect(free['B_Cu.gbr']).not.toContain('%LPC*%');
    const cut = kept['B_Cu.gbr']!.split('%LPC*%\n')[1]!.split('%LPD*%')[0]!;
    expect(regions(cut)).toBe(1);
    const pts = [...cut.matchAll(/X(-?\d+)Y(-?\d+)D0[12]\*/g)].map((m) => [Number(m[1]) / 1e6, Number(m[2]) / 1e6] as const);
    // (the area 14 to 19 mm, 6 to 11 mm, y flipped about the board's 12 mm; a corner is cut by a few µm, the pour's polygons being kept to the µm)
    expect([Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])), Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1]))]).toEqual([14, 1, 19, 6]);
    for (const [x, y] of [[14, 1], [19, 1], [19, 6], [14, 6]]) expect(Math.min(...pts.map((q) => Math.hypot(q[0] - x!, q[1] - y!))), `corner ${x}, ${y}`).toBeLessThan(0.005);
    // nothing else of the board changes: the keep-out is no artwork
    for (const name of Object.keys(free)) {
      if (name === 'B_Cu.gbr') continue;
      expect(kept[name], name).toEqual(free[name]);
    }
  });
});
