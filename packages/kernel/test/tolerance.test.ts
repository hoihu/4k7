import { describe, expect, it } from 'vitest';
import { band, dividerBand, ledBand, parseTolerance, pctBand, rcBand } from '../src/index.ts';

// The buck brief's divider (packages/agent/eval/tasks/buck-12v.json): TPS54331, Vref 0.8 V,
// R1 = 52.3k on top, R2 = 10k below, 4.98 V on +5V. See docs/design/tolerances.md.
const vref = pctBand(0.8);
const at = (n: number) => Number(n.toFixed(2));

describe('band', () => {
  it('the buck divider at 5 %, 1 % and mixed', () => {
    const five = dividerBand(vref, pctBand(52.3e3, 5), pctBand(10e3, 5));
    expect(five.typ).toBeCloseTo(4.984, 6);
    expect(five.worst.map(at)).toEqual([4.59, 5.42]);
    // −8 %/+9 % worst case, ±6 % RSS
    expect(five.worst[0] / five.typ - 1).toBeCloseTo(-0.08, 2);
    expect(five.worst[1] / five.typ - 1).toBeCloseTo(0.088, 2);
    expect(five.rss[1] / five.typ - 1).toBeCloseTo(0.06, 2);
    expect(dividerBand(vref, pctBand(52.3e3, 1), pctBand(10e3, 1)).worst.map(at)).toEqual([4.9, 5.07]);
    // R1 52.3k is only in E96 (1 %), R2 10k in E24 (5 %)
    expect(dividerBand(vref, pctBand(52.3e3, 1), pctBand(10e3, 5)).worst.map(at)).toEqual([4.74, 5.25]);
  });

  it('takes an asymmetric input as given', () => {
    const b = dividerBand({ typ: 0.8, lo: 0.788, hi: 0.82 }, pctBand(52.3e3), pctBand(10e3));
    expect(b.worst[0]).toBeCloseTo(0.788 * 6.23, 9);
    expect(b.worst[1]).toBeCloseTo(0.82 * 6.23, 9);
    // RSS takes the half-width (0.016 V = 2 %) about typ, held inside the worst case on the narrow side
    expect(b.rss[0]).toBeCloseTo(0.788 * 6.23, 9);
    expect(b.rss[1]).toBeCloseTo(4.984 * 1.02, 6);
  });

  it('RSS lies inside the worst case', () => {
    for (const b of [
      dividerBand(pctBand(0.8, 1.5), pctBand(52.3e3, 5), pctBand(10e3, 1)),
      ledBand(pctBand(3.3, 5), pctBand(2, 10), pctBand(130, 5)),
      rcBand(pctBand(10e3, 1), pctBand(100e-9, 20)),
      // f = 1/(2πRC): the linear RSS would reach 143.2 Hz, below the lowest corner, 143.3 Hz
      band((r, c) => 1 / (2 * Math.PI * r * c), [pctBand(10e3, 1), pctBand(100e-9, 10)]),
    ]) {
      expect(b.worst[0]).toBeLessThanOrEqual(b.rss[0]);
      expect(b.rss[0]).toBeLessThan(b.typ);
      expect(b.typ).toBeLessThan(b.rss[1]);
      expect(b.rss[1]).toBeLessThanOrEqual(b.worst[1]);
    }
  });

  it('with one input is that input', () => {
    const b = band((x) => x, [{ typ: 10, lo: 9, hi: 11 }]);
    expect(b.typ).toBe(10);
    expect(b.worst).toEqual([9, 11]);
    expect(b.rss[0]).toBeCloseTo(9, 9);
    expect(b.rss[1]).toBeCloseTo(11, 9);
  });

  it('an exact input adds nothing, and a decreasing f turns the band round', () => {
    const b = ledBand(pctBand(5), pctBand(2), pctBand(300, 10));
    expect(b.typ).toBeCloseTo(0.01, 12);
    expect(b.worst[0]).toBeCloseTo(3 / 330, 12);
    expect(b.worst[1]).toBeCloseTo(3 / 270, 12);
    // 1/R is curved: the linear RSS (±10 %, down to 9 mA) is held at the corner, 9.09 mA
    expect(b.rss[0]).toBeCloseTo(3 / 330, 12);
    expect(b.rss[1]).toBeCloseTo(0.011, 9);
  });
});

describe('parseTolerance', () => {
  it('reads a percentage', () => {
    expect(parseTolerance('1%')).toBe(1);
    expect(parseTolerance('±0.5 %')).toBe(0.5);
    expect(parseTolerance('5 %')).toBe(5);
    expect(parseTolerance(' +/-10% ')).toBe(10);
  });

  it('rejects anything else with undefined', () => {
    for (const s of [undefined, '', '5', 'five %', '1% or 5%', '-1%', '0%', '%', '1 ppm', '1%%']) expect(parseTolerance(s)).toBeUndefined();
  });
});
