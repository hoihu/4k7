/**
 * DRC.FAB_MASK_WEB says what it measured (pad sizes and centres, copper gap, mask expansion, web,
 * the house's minimum) and how the pair compares with the part's other neighbouring pads, so a one-off
 * stands out from a footprint whose every pair is too close (hoihu/4k7#386). See docs/design/fab-rules.md.
 */
import { describe, expect, it } from 'vitest';
import { findFabPreset, type BoardPad, type BoardView } from '@4k7/schema';
import { footprintFor, type Footprint } from '@4k7/parts';
import { fabPlacementDrc } from '../src/fabdrc.ts';
import { r3 } from '../src/geom.ts';
import { rotate, swapped } from '../src/placer.ts';

const jlc = (() => {
  const r = findFabPreset('jlcpcb', 2);
  if (!r.ok) throw new Error(r.message);
  return r.profile;
})();

/** The generated QFN-56, 7 × 7 mm, 0.4 mm pitch (the RP2040's package); `lead` the datasheet's lead width. */
function qfn56(lead?: number): Footprint {
  const fp = footprintFor({ family: 'QFN', pins: 56, pitch_mm: 0.4, body_mm: [7, 7], exposed_pad_mm: [3.2, 3.2], ...(lead ? { lead_width_mm: lead } : {}) } as never, Array.from({ length: 57 }, (_, i) => String(i + 1)));
  if (!fp.ok) throw new Error(fp.reason);
  return fp.footprint;
}

/** The footprint placed as the kernel places it (board.ts toPart): turned, moved, rounded to the µm. Every pad on its own net. */
function board(fp: Footprint, rot: number, at: [number, number] = [37.15, 28.33]): BoardView {
  const pads: BoardPad[] = fp.pads.map((p) => {
    const [x, y] = rotate(p.x, p.y, rot);
    return { number: p.number, x: r3(at[0] + x), y: r3(at[1] + y), w: swapped(rot) ? p.h : p.w, h: swapped(rot) ? p.w : p.h, shape: 'rect', layers: ['F.Cu'], netId: `N${p.number}` };
  });
  return { outline: { w: 80, h: 60 }, layers: ['F.Cu', 'B.Cu'], rules: { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.5 }, fab: jlc, parts: [{ refdes: 'U3', pads }], tracks: [], vias: [], zones: [], planes: [], graphics: [], netNames: {} } as unknown as BoardView;
}

const webs = (b: BoardView) => fabPlacementDrc(b, 'Main').filter((d) => d.code === 'DRC.FAB_MASK_WEB');

describe('DRC.FAB_MASK_WEB detail', () => {
  it('names the pads, the copper gap, the mask expansion and the web, and shows a one-off pair against the rest', () => {
    // 0.22 mm pads at 0.4 mm pitch: 0.18 mm gap, 0.08 mm web on every pair. Move pad 41 0.03 mm towards 40.
    const fp = qfn56();
    const closer = { ...fp, pads: fp.pads.map((p) => (p.number === '41' ? { ...p, y: r3(p.y + 0.03) } : p)) };
    const d = webs(board(closer, 180));
    expect(d).toHaveLength(1);
    const m = d[0]!.message;
    expect(m).toContain('U3.40 and U3.41');
    expect(m).toContain('0.15 mm of copper apart'); // 0.4 − 0.03 − 0.22
    expect(m).toContain('the mask opens 0.05 mm past each pad');
    expect(m).toContain('0.05 mm of solder mask'); // 0.15 − 2 × 0.05
    expect(m).toContain('JLCPCB holds 0.1 mm');
    expect(m).toMatch(/0\.75 × 0\.22 mm at [\d.]+, [\d.]+/);
    expect(m).toContain('typically 0.18 mm apart');
    expect(m).toContain('this pair is closer than the rest');
  });

  it('gives a uniform QFN the same one finding at rot 0 and 180, saying every pair is alike', () => {
    // 0.2 mm leads: 0.24 mm pads, 0.16 mm gap, 0.06 mm web on all 52 neighbouring pairs (the RP2040 of #386)
    const fp = qfn56(0.2);
    const [a, b] = [webs(board(fp, 0)), webs(board(fp, 180))];
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(b[0]!.message.replace(/at [\d.]+, [\d.]+/g, 'at …')).toBe(a[0]!.message.replace(/at [\d.]+, [\d.]+/g, 'at …'));
    expect(a[0]!.message).toContain('U3.1 and U3.2');
    expect(a[0]!.message).toContain('0.06 mm of solder mask');
    expect(a[0]!.message).toContain('51 more pairs of U3');
    expect(a[0]!.message).not.toContain('closer than the rest');
  });

  it('lets a footprint whose web holds be, at either rotation', () => {
    // 0.2 mm pads: 0.2 mm gap, exactly the 0.1 mm web
    const fp = qfn56();
    const thin = { ...fp, pads: fp.pads.map((p) => (p.w < p.h ? { ...p, w: 0.2 } : p.h < p.w ? { ...p, h: 0.2 } : p)) };
    expect(webs(board(thin, 0))).toEqual([]);
    expect(webs(board(thin, 180))).toEqual([]);
  });
});
