import { describe, expect, it } from 'vitest';
import { draftToCard } from '@4k7/parts';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

// A power inductor imported with the datasheet's recommended land (hoihu/4k7#449): gap 1.9 mm,
// pads 1.1 mm along and 3.7 mm across, so 1.1 × 3.7 mm at ±1.5 mm, on whichever board it goes.

function withInductor(k: Kernel): Kernel {
  const { card } = draftToCard({
    mpn: 'SWPA4030S1R0NT',
    manufacturer: 'Sunlord',
    description: 'Power inductor 1 uH, 4×4×3 mm',
    category: 'inductor',
    package: { name: 'SWPA4030', family: 'CHIP', pins: 2, body_mm: [4, 4], height_mm: 3, land_mm: { gap: 1.9, along: 1.1, across: 3.7 } },
    pins: [
      { number: '1', name: '1', type: 'passive', page: 1 },
      { number: '2', name: '2', type: 'passive', page: 1 },
    ],
  });
  const d = k.committedDesign();
  d.parts[card!.id] = card!;
  k.load(d);
  return k;
}

const padsOf = (k: Kernel, board: string, ref: string) => {
  const p = k.boardPlacement(resolveBoard(k.draftDesign(), board).id).parts.find((x) => x.refdes === ref)!;
  return p.pads.map((q) => ({ number: q.number, dx: Math.round((q.x - p.x) * 1000) / 1000, dy: Math.round((q.y - p.y) * 1000) / 1000, w: q.w, h: q.h })).sort((a, b) => a.number.localeCompare(b.number));
};

describe('an imported inductor with its recommended land', () => {
  it('has pads 1.1 × 3.7 mm at ±1.5 mm on the second board of a two-board design', () => {
    const k = withInductor(twoBoards());
    const r = k.transact({ summary: 'L9', ops: [
      { op: 'add_part', part: 'sunlord:SWPA4030S1R0NT', refdes: 'L9', sheet: 'LED' },
      { op: 'connect', pins: ['L9.1', 'R4.1'], net: '+3V3' },
      { op: 'connect', pins: ['L9.2', 'R4.2'], net: 'LED_A' },
    ] } as never);
    expect(r.status).toBe('ok');
    const pads = padsOf(k, 'LED board', 'L9');
    // turned by the placer or not, the pads are 1.1 × 3.7 mm, 3 mm apart centre to centre
    expect(pads.map((p) => [p.w, p.h].sort())).toEqual([[1.1, 3.7], [1.1, 3.7]]);
    expect(Math.hypot(pads[0]!.dx - pads[1]!.dx, pads[0]!.dy - pads[1]!.dy)).toBeCloseTo(3, 3);
  });
});
