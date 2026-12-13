import { describe, expect, it } from 'vitest';
import type { PackageInfo, PartDraft } from '@4k7/schema';
import { compareDrafts, draftToCard, footprintFor } from '../src/index.ts';

// A two-pad part's recommended land pattern (hoihu/4k7#449): Sunlord's SWPA4030S table gives
// a = 1.90 (gap between the pads), b = 1.10 and c = 3.70 (the pad, along and across); read as
// pads 1.9 × 1.1 mm the import put them 2.6 mm apart and "both passes agree" let it through.

const swpa = (pkg: Partial<PackageInfo> = {}): PartDraft => ({
  mpn: 'SWPA4030S1R0NT',
  manufacturer: 'Sunlord',
  description: 'Power inductor 1 uH, 4×4×3 mm',
  category: 'inductor',
  package: { name: 'SWPA4030', family: 'CHIP', pins: 2, body_mm: [4, 4], height_mm: 3, page: 4, ...pkg },
  pins: [
    { number: '1', name: '1', type: 'passive', page: 1 },
    { number: '2', name: '2', type: 'passive', page: 1 },
  ],
});
const landWarning = (d: PartDraft) => draftToCard(d).issues.filter((i) => /land/i.test(i.message));

describe('a two-pad land pattern', () => {
  it('reads the gap and the pad along and across the pads into pads 1.1 × 3.7 mm at ±1.5 mm', () => {
    const { card, issues } = draftToCard(swpa({ land_mm: { gap: 1.9, along: 1.1, across: 3.7 } }));
    expect(issues).toEqual([]);
    const fp = footprintFor(card!.packageInfo!, ['1', '2']);
    expect(fp.ok && fp.footprint.pads).toEqual([
      { number: '1', x: -1.5, y: 0, w: 1.1, h: 3.7, shape: 'rect' },
      { number: '2', x: 1.5, y: 0, w: 1.1, h: 3.7, shape: 'rect' },
    ]);
    expect(fp.ok && fp.footprint.courtyard.w).toBeGreaterThanOrEqual(4.1);
  });

  it('flags a land that does not fit the body, read either way', () => {
    // the issue's reading: pads 1.9 × 1.1 mm, 2.6 mm apart
    const wrong = swpa({ family: 'other', pads_view: 'top', pads: [
      { number: '1', x: -1.3, y: 0, w: 1.9, h: 1.1 },
      { number: '2', x: 1.3, y: 0, w: 1.9, h: 1.1 },
    ] });
    expect(landWarning(wrong)).toHaveLength(1);
    expect(landWarning(wrong)[0]!.message).toMatch(/4 × 4 mm body: pads 1\.9 × 1\.1 mm/);
    // gap 1.9, pads 3.7 long along the axis: 9.3 mm end to end on a 4 mm body
    expect(landWarning(swpa({ land_mm: { gap: 1.9, along: 3.7, across: 1.1 } }))).toHaveLength(1);
  });

  it('leaves a chip resistor\'s land as it was, and accepts its recommended pattern', () => {
    const r0603: PackageInfo = { name: '0603', family: 'CHIP', pins: 2, body_mm: [1.6, 0.8] };
    const fp = footprintFor(r0603, ['1', '2']);
    expect(fp.ok && fp.footprint.pads).toEqual([
      { number: '1', x: -0.729, y: 0, w: 0.598, h: 0.95, shape: 'rect' },
      { number: '2', x: 0.729, y: 0, w: 0.598, h: 0.95, shape: 'rect' },
    ]);
    const res = (pkg: PackageInfo): PartDraft => ({ ...swpa(), mpn: 'RC0603', category: 'other', description: 'Resistor 10k 0603', package: pkg });
    expect(draftToCard(res(r0603)).issues).toEqual([]);
    expect(draftToCard(res({ ...r0603, land_mm: { gap: 0.7, along: 0.9, across: 0.95 } })).issues).toEqual([]);
  });

  it('is compared between the two passes', () => {
    const a = swpa({ land_mm: { gap: 1.9, along: 1.1, across: 3.7 } });
    const b = swpa({ land_mm: { gap: 1.9, along: 3.7, across: 1.1 } });
    expect(compareDrafts(a, b).map((d) => d.key)).toEqual(['package:land_mm']);
    expect(compareDrafts(a, swpa({ land_mm: { gap: 1.9, along: 1.1, across: 3.7 } }))).toEqual([]);
    const pads = (w: number): PartDraft => swpa({ family: 'other', pads_view: 'top', pads: [{ number: '1', x: -1.5, y: 0, w, h: 3.7 }, { number: '2', x: 1.5, y: 0, w, h: 3.7 }] });
    expect(compareDrafts(pads(1.1), pads(1.9)).map((d) => d.key)).toEqual(['package:pads']);
    expect(compareDrafts(pads(1.1), pads(1.1))).toEqual([]);
  });
});
