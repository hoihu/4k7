import { describe, expect, it } from 'vitest';
import type { PackageInfo, PartCard, PartDraft } from '@4k7/schema';
import { bgaRowName, draftToCard, footprintFor, planUnits, symbolFor, unitOfPin, withGivenPinText } from '../src/index.ts';

const lqfp100: PackageInfo = { name: 'LQFP100', family: 'QFP', pins: 100, pitch_mm: 0.5, body_mm: [14, 14], span_mm: [16, 16], lead_length_mm: 0.6, lead_width_mm: 0.22 };

/** A plausible 100-pin MCU draft: 5 ports of 16 + supplies, grounds and system pins. */
function mcuDraft(overrides: Partial<PartDraft> = {}): PartDraft {
  const pins: PartDraft['pins'] = [];
  const special: Record<number, [string, PartDraft['pins'][number]['type']]> = {
    6: ['VBAT', 'pwr_in'], 10: ['VSS', 'pwr_in'], 11: ['VDD', 'pwr_in'], 14: ['NRST', 'in'], 19: ['VSSA', 'pwr_in'], 20: ['VREF+', 'pwr_in'],
    21: ['VDDA', 'pwr_in'], 27: ['VSS', 'pwr_in'], 28: ['VDD', 'pwr_in'], 49: ['VCAP1', 'passive'], 50: ['VDD', 'pwr_in'], 73: ['VCAP2', 'passive'],
    74: ['VSS', 'pwr_in'], 75: ['VDD', 'pwr_in'], 94: ['BOOT0', 'in'], 99: ['VSS', 'pwr_in'], 100: ['VDD', 'pwr_in'],
  };
  const ports = ['A', 'B', 'C', 'D', 'E'];
  let io = 0;
  for (let n = 1; n <= 100; n++) {
    const s = special[n];
    if (s) pins.push({ number: String(n), name: s[0], type: s[1] });
    else {
      pins.push({ number: String(n), name: `P${ports[Math.floor(io / 17) % 5]}${io % 17}`, type: 'bidir' });
      io++;
    }
  }
  return { mpn: 'TESTMCU100', manufacturer: 'Test Semi', description: 'Test MCU, LQFP100', category: 'ic', package: lqfp100, pins, ...overrides };
}

describe('footprints', () => {
  it('numbers an LQFP100 counter-clockwise from the top of the left side', () => {
    const r = footprintFor(lqfp100);
    if (!r.ok) throw new Error(r.reason);
    const pad = (n: number) => r.footprint.pads.find((p) => p.number === String(n))!;
    expect(r.footprint.pads).toHaveLength(100);
    expect(pad(1).x).toBeLessThan(0); // left side
    expect(pad(1).y).toBeLessThan(pad(25).y); // top → bottom
    expect(pad(26).y).toBeGreaterThan(0); // bottom side
    expect(pad(26).x).toBeLessThan(pad(50).x); // left → right
    expect(pad(51).x).toBeGreaterThan(0); // right side, bottom → top
    expect(pad(76).y).toBeLessThan(0); // top side
    expect(pad(76).x).toBeGreaterThan(pad(100).x); // right → left
    // pitch and a pad that sits across the lead foot
    expect(Math.abs(pad(2).y - pad(1).y)).toBeCloseTo(0.5, 6);
    expect(pad(1).x - pad(1).w / 2).toBeLessThan(-8); // reaches past the lead tips (span 16)
    expect(pad(1).x + pad(1).w / 2).toBeGreaterThan(-7.5); // and in under the foot
  });

  it('builds SOIC-8 and a QFN with its exposed pad', () => {
    const so = footprintFor({ name: 'SOIC-8', family: 'SOIC', pins: 8, pitch_mm: 1.27, body_mm: [3.9, 4.9], span_mm: [6, 4.9] });
    expect(so.ok && so.footprint.pads.map((p) => p.number)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    const qfn = footprintFor({ name: 'UFQFPN48', family: 'QFN', pins: 48, pitch_mm: 0.5, body_mm: [7, 7], exposed_pad_mm: [5.6, 5.6] }, [...Array.from({ length: 48 }, (_, i) => String(i + 1)), '49']);
    expect(qfn.ok && qfn.footprint.pads).toHaveLength(49);
    expect(qfn.ok && qfn.footprint.pads.at(-1)).toMatchObject({ number: '49', x: 0, y: 0, w: 5.6 });
  });

  it('names BGA rows the JEDEC way and only places listed balls', () => {
    // A B C D E F G H J K L M N P R T U V W Y, then AA …
    expect([0, 7, 8, 11, 12, 13, 19, 20].map(bgaRowName)).toEqual(['A', 'H', 'J', 'M', 'N', 'P', 'Y', 'AA']);
    const r = footprintFor({ name: 'TFBGA100', family: 'BGA', pins: 3, pitch_mm: 0.8, grid: { rows: 10, cols: 10 } }, ['A1', 'J10', 'K5']);
    expect(r.ok && r.footprint.pads.map((p) => p.number)).toEqual(['A1', 'J10', 'K5']);
  });

  it('explains what is missing', () => {
    const r = footprintFor({ name: 'LQFP64', family: 'QFP', pins: 64 });
    expect(r).toEqual({ ok: false, reason: 'needs pitch_mm, body_mm from the package drawing' });
  });
});

describe('draft → part card', () => {
  it('accepts a consistent draft and lays out the symbol like an MCU', () => {
    const { card, issues } = draftToCard(mcuDraft());
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(card?.id).toBe('test:TESTMCU100');
    const layout = card!.symbolLayout!;
    // repeated supplies are stacked into one position each
    expect(layout.top).toEqual([]); // supplies on the side keep the body narrow
    expect(layout.left[0]).toEqual(['6']); // VBAT first
    expect(layout.left.find((s) => s && s.length === 5)).toBeTruthy(); // VDD ×5
    expect(layout.bottom.find((s) => s && s.length === 4)).toBeTruthy(); // VSS ×4
    const sym = symbolFor(card!);
    expect(sym.pins).toHaveLength(100); // every pin exists, stacked ones share a position
    const vdd = sym.pins.filter((p) => p.name === 'VDD');
    expect(new Set(vdd.map((p) => `${p.x},${p.y}`)).size).toBe(1);
    expect(vdd.filter((p) => p.showName)).toHaveLength(1);
    // ports grouped, with gaps between groups on a side
    expect(layout.left.includes(null) || layout.right.includes(null)).toBe(true);
    expect(card!.packageInfo?.name).toBe('LQFP100');
  });

  it('keeps the MCU body narrow: no pins on top, the width comes from the side names', () => {
    const { card } = draftToCard(mcuDraft());
    const sym = symbolFor(card!);
    expect(sym.pins.some((p) => p.side === 'top')).toBe(false);
    expect(sym.bbox.w - 400).toBeLessThanOrEqual(700); // body; was 2100 with the supplies on top
  });

  it('splits a big IC into units that cover every pin once', () => {
    const { card } = draftToCard(mcuDraft());
    const units = planUnits(card!.pins);
    expect(units.map((u) => u.title)).toEqual(['Power, system', 'PA, PB', 'PC, PD', 'PE']);
    const split = { ...card!, units };
    const all = units.flatMap((_, i) => symbolFor(split, false, { unit: i }).pins.map((p) => p.number));
    expect(all.sort()).toEqual(card!.pins.map((p) => p.number).sort());
    expect(new Set(all).size).toBe(100);
    const pa0 = card!.pins.find((p) => p.name === 'PA0')!.number;
    expect(unitOfPin(split, pa0)).toBe(1);
    expect(unitOfPin(split, '11')).toBe(0); // VDD
    const power = symbolFor(split, false, { unit: 0 });
    expect(power.pins.filter((p) => p.side === 'bottom').every((p) => /VSS/.test(p.name))).toBe(true);
  });

  it('reports missing and duplicate pins instead of producing a card', () => {
    const d = mcuDraft();
    d.pins = d.pins.filter((p) => p.number !== '37' && p.number !== '38');
    d.pins.push({ number: '5', name: 'PX1', type: 'bidir' });
    const { card, issues } = draftToCard(d);
    expect(card).toBeNull();
    const text = issues.map((i) => i.message).join('\n');
    expect(text).toContain('Duplicate pin numbers: 5');
    expect(text).toContain('Missing pin numbers: 37–38');
    expect(text).toContain('has 100 pins but the draft lists 99');
  });

  it('rejects impossible BGA ball names', () => {
    const d = mcuDraft({ package: { name: 'TFBGA100', family: 'BGA', pins: 100, pitch_mm: 0.8, grid: { rows: 10, cols: 10 } } });
    d.pins = d.pins.map((p, i) => ({ ...p, number: `${'ABCDEFGHJK'[Math.floor(i / 10)]}${(i % 10) + 1}` }));
    d.pins[0] = { ...d.pins[0]!, number: 'I1' };
    const { issues } = draftToCard(d);
    expect(issues.find((i) => i.message.includes('Ball names not valid'))?.message).toContain('I1');
  });

  it('turns schema problems into readable issues', () => {
    const { card, issues } = draftToCard({ mpn: 'X', pins: [] });
    expect(card).toBeNull();
    expect(issues.length).toBeGreaterThan(0);
  });
});

describe('a connector\'s contact rating', () => {
  /** A 2×3 pin header, rated `contact_a` per contact; pin 1 has its own `max_ma`. */
  const header = (overrides: Partial<PartDraft> = {}): PartDraft => ({
    mpn: 'HDR-2X3',
    manufacturer: 'Acme',
    description: '2×3 pin header, 2.54 mm',
    category: 'connector',
    package: { name: 'HDR_2x3', family: 'HEADER', pins: 6, pitch_mm: 2.54, body_mm: [5.08, 7.62], span_mm: [2.54, 7.62] },
    pins: [1, 2, 3, 4, 5, 6].map((n) => ({ number: String(n), name: String(n), type: 'passive' as const, page: 1 })),
    ...overrides,
  });
  const ratingWarnings = (d: PartDraft) => draftToCard(d).issues.filter((i) => /contact rating/.test(i.message));

  it('gives every pin the rating per contact, a pin\'s own max_ma first', () => {
    const d = header({ contact_a: 3 });
    d.pins[0] = { ...d.pins[0]!, max_ma: 500 };
    const { card, issues } = draftToCard(d);
    expect(issues).toEqual([]);
    expect(card!.pins.map((p) => p.maxCurrent)).toEqual([0.5, 3, 3, 3, 3, 3]);
  });

  it('warns, and still makes the card, where a connector has none', () => {
    const { card } = draftToCard(header());
    expect(card).not.toBeNull();
    expect(card!.pins.every((p) => p.maxCurrent === undefined)).toBe(true);
    const w = ratingWarnings(header());
    expect(w).toHaveLength(1);
    expect(w[0]!.severity).toBe('warning');
    expect(w[0]!.message).toMatch(/mate current/);
    expect(ratingWarnings(mcuDraft())).toEqual([]);
  });

  it('is compared between the two passes, and B\'s taken when chosen', async () => {
    const { compareDrafts, mergeDrafts } = await import('../src/index.ts');
    const a = header({ contact_a: 3 });
    const b = header({ contact_a: 1 });
    expect(compareDrafts(a, b)).toEqual([{ key: 'part:contact_a', label: 'Contact rating (A)', a: '3', b: '1' }]);
    expect(compareDrafts(a, header()).map((d) => d.key)).toEqual(['part:contact_a']);
    expect(compareDrafts(a, header({ contact_a: 3 }))).toEqual([]);
    expect(mergeDrafts(a, b, new Set(['part:contact_a'])).contact_a).toBe(1);
    expect(mergeDrafts(a, b, new Set()).contact_a).toBe(3);
    expect(mergeDrafts(a, header(), new Set(['part:contact_a']))).not.toHaveProperty('contact_a');
  });
});

describe('a pad drawing in bottom view (D19)', () => {
  /** A Cree XP-G3-like LED whose datasheet draws the pads from below: the anode on the left as drawn. */
  const xpg3 = (pads_view?: 'top' | 'bottom'): PartDraft => ({
    mpn: 'XPGDRY-L1-0000-00501', manufacturer: 'Cree LED', description: 'XP-G3 white power LED, 3.45 mm', category: 'led',
    package: {
      name: 'XP-G3', family: 'other', pins: 2, body_mm: [3.45, 3.45], body_chamfer: { mm: 0.3, corners: ['tl'] },
      pads: [{ number: '2', x: -1.4, y: 0, w: 0.5, h: 3.3, shape: 'rect' }, { number: '1', x: 1.4, y: 0, w: 0.5, h: 3.3, shape: 'rect' }],
      ...(pads_view ? { pads_view } : {}),
    },
    pins: [{ number: '1', name: 'K', type: 'passive', page: 3 }, { number: '2', name: 'A', type: 'passive', page: 3 }],
  });

  it('mirrors a bottom-view drawing to the top view once, so the anode lands on the right', () => {
    const { card, issues } = draftToCard(xpg3('bottom'));
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    const pkg = card!.packageInfo!;
    expect(pkg.pads!.find((p) => p.number === '2')!.x).toBe(1.4); // anode, seen from above
    expect(pkg.pads!.find((p) => p.number === '1')!.x).toBe(-1.4);
    expect(pkg.body_chamfer!.corners).toEqual(['tr']);
    expect(pkg.pads_view).toBeUndefined(); // stored pads are top view
    const fp = footprintFor(pkg, ['1', '2']);
    if (!fp.ok) throw new Error(fp.reason);
    expect(fp.footprint.pads.find((p) => p.number === '2')!.x).toBeGreaterThan(0);
  });

  it('keeps a top-view drawing as drawn, and warns when the drawing\'s view is not said', () => {
    expect(draftToCard(xpg3('top')).card!.packageInfo!.pads!.find((p) => p.number === '2')!.x).toBe(-1.4);
    const { issues } = draftToCard(xpg3());
    expect(issues.some((i) => i.severity === 'warning' && /bottom view/.test(i.message))).toBe(true);
  });
});

describe('two-pass reconciliation', () => {
  it('finds pin and package disagreements and merges the chosen values', async () => {
    const { compareDrafts, mergeDrafts } = await import('../src/index.ts');
    const a = mcuDraft();
    const b = structuredClone(a);
    b.pins[14] = { ...b.pins[14]!, name: 'PC1' }; // pin 15 read differently
    b.pins[1] = { ...b.pins[1]!, name: b.pins[1]!.name.toLowerCase() }; // same name, other case: agrees
    b.package = { ...b.package, pitch_mm: 0.5004, lead_width_mm: 0.27 };
    b.pins[2] = { ...b.pins[2]!, name: `${b.pins[2]!.name}-OSC_IN` }; // same pin, longer name: agrees
    const diff = compareDrafts(a, b);
    expect(diff.map((d) => d.key)).toEqual(['pin:15', 'package:lead_width_mm']);
    expect(diff[0]).toMatchObject({ a: `${a.pins[14]!.name} (bidir)`, b: 'PC1 (bidir)' });
    const merged = mergeDrafts(a, b, new Set(['pin:15']));
    expect(merged.pins[14]!.name).toBe('PC1');
    expect(merged.package.lead_width_mm).toBe(0.22);
    expect(compareDrafts(merged, b).map((d) => d.key)).toEqual(['package:lead_width_mm']);
  });

  it('keeps the section pages either pass found, for reading the datasheet later', async () => {
    const { mergeDrafts } = await import('../src/index.ts');
    const a = mcuDraft({ pages: { pinout: [4], application: [24] } });
    const b = mcuDraft({ pages: { pinout: [4, 5], layout: [39, 40] } });
    const { card } = draftToCard(mergeDrafts(a, b, new Set()));
    expect(card?.datasheetPages).toEqual({ pinout: [4, 5], application: [24], layout: [39, 40] });
    expect(card?.provenance.page).toBe(4);
    expect(draftToCard(mcuDraft({ pages: { design: [30, 25, 25, 0] } })).card?.datasheetPages).toEqual({ design: [25, 30] });
    expect(draftToCard(mcuDraft({ pages: {} })).card).not.toHaveProperty('datasheetPages');
  });

  it('merges the app\'s reactive drafts, which cannot be structured-cloned', async () => {
    // the app's drafts are Svelte $state proxies; structuredClone throws on them ("The object can
    // not be cloned"), which broke saving a part once a pass-2 value was picked
    const { mergeDrafts } = await import('../src/index.ts');
    const a = mcuDraft();
    const b = structuredClone(a);
    b.pins[11] = { ...b.pins[11]!, type: 'in' };
    const proxy = <T extends object>(o: T): T => new Proxy(o, {});
    expect(() => structuredClone(proxy(a))).toThrow();
    const merged = mergeDrafts(proxy(a), proxy(b), new Set(['pin:12']));
    expect(merged.pins[11]!.type).toBe('in');
    expect(() => structuredClone(merged)).not.toThrow();
  });
});

describe('pin descriptions given in a design', () => {
  const part: PartCard = {
    id: 'acme:X',
    description: 'test part',
    category: 'ic',
    refPrefix: 'U',
    pins: [
      { number: '1', name: 'VIN', type: 'pwr_in', description: 'Library text', page: 3 },
      { number: '2', name: 'EN', type: 'in', page: 4 },
      { number: '3', name: 'FB', type: 'in' },
    ],
    params: {},
    provenance: { source: 'datasheet' },
  };
  const copy = (texts: (string | undefined)[], extra: Partial<PartCard> = { customPinText: true }): PartCard => ({
    ...part,
    ...extra,
    pins: part.pins.map((p, i) => {
      const { description: _, ...rest } = p;
      return { ...rest, ...(texts[i] ? { description: texts[i] } : {}) };
    }),
  });

  it('go to the library part, which stays unmarked, pin by pin', () => {
    const next = withGivenPinText(part, copy(['New text', 'Enable', undefined]));
    expect(next.pins.map((p) => p.description)).toEqual(['New text', 'Enable', undefined]);
    expect(next.pins[1]).toEqual({ number: '2', name: 'EN', type: 'in', page: 4, description: 'Enable' });
    expect(next.customPinText).toBeUndefined();
  });
  it('a copy that has no text for a pin takes nothing away', () => {
    const next = withGivenPinText(part, copy([undefined, 'Enable', undefined]));
    expect(next.pins[0]!.description).toBe('Library text');
    expect(next.pins[1]!.description).toBe('Enable');
  });
  it('a copy nobody gave text to changes nothing, even when its text differs: it may be the older one', () => {
    expect(withGivenPinText(part, copy(['Old text', undefined, undefined], {}))).toBe(part);
    expect(withGivenPinText(part, undefined)).toBe(part);
  });
  it('the same text is no change, so nothing is saved', () => {
    expect(withGivenPinText(part, copy(['Library text', undefined, undefined]))).toBe(part);
  });
  it('a pin only the copy has is left out', () => {
    const own = { ...copy([undefined, undefined, undefined]), pins: [...part.pins, { number: '4', name: 'NEW', type: 'in' as const, description: 'Extra' }] };
    const next = withGivenPinText(part, own);
    expect(next).toBe(part);
  });
});

describe('3D bodies', () => {
  it('builds an LQFP100 with 100 gull-wing leads reaching the lead span', async () => {
    const { body3dFor } = await import('../src/index.ts');
    const r = body3dFor({ ...lqfp100, height_mm: 1.6 });
    if (!r.ok) throw new Error(r.reason);
    const leads = r.body.boxes.filter((b) => b.mat === 'lead');
    expect(leads).toHaveLength(300); // shoulder, bend, foot per lead
    const maxX = Math.max(...leads.map((b) => b.max[0]));
    expect(maxX).toBeCloseTo(8, 3); // span 16 mm
    expect(Math.min(...leads.map((b) => b.min[2]))).toBe(0); // feet on the board
    expect(r.body.height).toBe(1.6);
  });

  it('puts BGA balls only where the pin list has them', async () => {
    const { body3dFor } = await import('../src/index.ts');
    const r = body3dFor({ name: 'TFBGA100', family: 'BGA', pins: 3, pitch_mm: 0.8, grid: { rows: 10, cols: 10 }, ball_mm: 0.4 }, ['A1', 'K10', 'E5']);
    expect(r.ok && r.body.balls).toHaveLength(3);
    expect(body3dFor({ name: 'X', family: 'QFP', pins: 64 })).toEqual({ ok: false, reason: 'needs pitch_mm, body_mm from the package drawing' });
  });
});

describe('a regulator\'s pins by role (hoihu/4k7#457)', () => {
  type Pin = PartDraft['pins'][number];
  const regulator = (pins: [string, Pin['type']][], mpn = 'BUCK1'): PartDraft => ({
    mpn,
    manufacturer: 'Acme',
    description: 'Step-down converter',
    category: 'ic',
    package: { name: `QFN${pins.length}`, family: 'QFN', pins: pins.length, pitch_mm: 0.5, body_mm: [3, 3], span_mm: [3, 3] },
    pins: pins.map(([name, type], i) => ({ number: String(i + 1), name, type })),
  });
  const sides = (card: PartCard) => {
    const sym = symbolFor(card);
    const on = (side: string) => [...new Set(sym.pins.filter((p) => p.side === side).sort((a, b) => a.y - b.y || a.x - b.x).map((p) => p.name))];
    return { left: on('left'), right: on('right'), top: on('top'), bottom: on('bottom') };
  };

  it('puts the inputs and enable left, switch node, output, feedback, power-good and soft-start right, ground below', () => {
    const { card } = draftToCard(regulator([['AVIN', 'pwr_in'], ['PVIN', 'pwr_in'], ['EN', 'in'], ['SW', 'pwr_out'], ['VOS', 'in'], ['FB', 'in'], ['PG', 'oc'], ['SS', 'passive'], ['GND', 'pwr_in']]));
    expect(sides(card!)).toEqual({ left: ['AVIN', 'PVIN', 'EN'], right: ['SW', 'VOS', 'FB', 'PG', 'SS'], top: [], bottom: ['GND'] });
  });

  it('does so for a TLV62095-like part of 16 pins too, its repeated pins stacked', () => {
    const { card } = draftToCard(regulator([['PVIN', 'pwr_in'], ['PVIN', 'pwr_in'], ['AVIN', 'pwr_in'], ['EN', 'in'], ['DEF', 'in'], ['CP', 'passive'], ['CN', 'passive'], ['SS', 'passive'], ['FB', 'in'], ['VOS', 'in'], ['PG', 'oc'], ['SW', 'pwr_out'], ['SW', 'pwr_out'], ['PGND', 'pwr_in'], ['PGND', 'pwr_in'], ['AGND', 'pwr_in']], 'TLV62095'));
    expect(sides(card!)).toEqual({ left: ['AVIN', 'PVIN', 'EN', 'CN', 'CP', 'DEF'], right: ['SW', 'VOS', 'FB', 'PG', 'SS'], top: [], bottom: ['AGND', 'PGND'] });
  });

  it('leaves a part without such pins as it was', () => {
    const { card } = draftToCard(regulator([['VCC', 'pwr_in'], ['A', 'in'], ['B', 'in'], ['Y', 'out'], ['GND', 'pwr_in']], 'GATE1'));
    expect(card!.symbolLayout).toBeUndefined();
    expect(draftToCard(mcuDraft()).card!.symbolLayout!.right.length).toBeGreaterThan(0); // an MCU keeps its ports
  });
});

describe('a package the datasheet names but does not draw (hoihu/4k7#491)', () => {
  /** An XC6206-like LDO: the datasheet says SOT-23 and links to the maker's site for the outline. */
  const ldo = (pkg: Partial<PackageInfo> = {}, pins = 3): PartDraft => ({
    mpn: 'XC6206P332MR-G', manufacturer: 'Torex', description: '3.3 V 200 mA LDO regulator', category: 'ic',
    package: { name: 'SOT-23', family: 'SOT', pins, page: 13, ...pkg },
    pins: [
      { number: '1', name: 'VSS', type: 'pwr_in', page: 4 },
      { number: '2', name: 'VOUT', type: 'pwr_out', page: 4 },
      { number: '3', name: 'VIN', type: 'pwr_in', page: 4 },
      ...Array.from({ length: pins - 3 }, (_, i) => ({ number: String(i + 4), name: `NC${i + 1}`, type: 'nc' as const, page: 4 })),
    ],
  });
  const standardNote = (issues: { message: string }[]) => issues.filter((i) => /standard .* land pattern/.test(i.message));

  it('takes the standard SOT-23 land pattern on its own, and says it is not from the datasheet', () => {
    const { card, issues } = draftToCard(ldo());
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(issues.some((i) => /Footprint not generated/.test(i.message))).toBe(false);
    const note = standardNote(issues);
    expect(note).toHaveLength(1);
    expect(note[0]).toMatchObject({ severity: 'warning' });
    expect(note[0]!.message).toMatch(/SOT-23/);
    expect(note[0]!.message).toMatch(/not read from the datasheet/);
    const pkg = card!.packageInfo!;
    expect(pkg).toMatchObject({ name: 'SOT-23', family: 'SOT', pins: 3, pitch_mm: 0.95, standard: 'SOT-23', page: 13 });
    const fp = footprintFor(pkg, ['1', '2', '3']);
    if (!fp.ok) throw new Error(fp.reason);
    expect(fp.footprint.pads.map((p) => p.number).sort()).toEqual(['1', '2', '3']);
  });

  it('takes a standard package named in package.standard where the datasheet calls it its own way', () => {
    const { card, issues } = draftToCard(ldo({ name: 'DBV', standard: 'SOT-23-5' }, 5));
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(standardNote(issues)).toHaveLength(1);
    expect(card!.package).toBe('DBV');
    expect(card!.packageInfo).toMatchObject({ name: 'SOT-23-5', pins: 5, standard: 'SOT-23-5' });
    expect(footprintFor(card!.packageInfo!, ['1', '2', '3', '4', '5']).ok).toBe(true);
  });

  it('refuses a named standard package with another pin count, or one it does not know', () => {
    const wrong = draftToCard(ldo({ name: 'SOT-23-5', standard: 'SOT-23' }, 5));
    expect(wrong.card).toBeNull();
    expect(wrong.issues.find((i) => i.severity === 'error')!.message).toMatch(/SOT-23 has 3 pins.*5/);
    const unknown = draftToCard(ldo({ standard: 'SOT-999' }));
    expect(unknown.card).toBeNull();
    expect(unknown.issues.find((i) => i.severity === 'error')!.message).toMatch(/SOT-999.*SOT-23/);
  });

  it('does not take it on its own when the pins do not match: it says which standard package to name', () => {
    // makers call the 5-pin package "SOT-23" too; the 3-pin land would leave two pins without a pad
    const { card, issues } = draftToCard(ldo({}, 5));
    expect(card!.packageInfo!.standard).toBeUndefined();
    const w = issues.find((i) => /Footprint not generated/.test(i.message))!;
    expect(w.severity).toBe('warning');
    expect(w.message).toMatch(/SOT-23 has 3 pins/);
    expect(w.message).toMatch(/package\.standard/);
    expect(w.message).toMatch(/SOT-23-5/);
  });

  it('does not take it where the given dimensions say otherwise, nor over the datasheet\'s own drawing', () => {
    const sc70 = draftToCard(ldo({ pitch_mm: 0.65 }));
    expect(sc70.card!.packageInfo!.standard).toBeUndefined();
    expect(sc70.issues.some((i) => /Footprint not generated/.test(i.message) && /pitch/.test(i.message))).toBe(true);
    const drawn = draftToCard(ldo({ pitch_mm: 0.95, body_mm: [2.9, 1.6], span_mm: [2.9, 2.8] }));
    expect(drawn.card!.packageInfo!.standard).toBeUndefined();
    expect(standardNote(drawn.issues)).toEqual([]);
    const both = draftToCard(ldo({ pitch_mm: 0.95, body_mm: [2.9, 1.6], span_mm: [2.9, 2.8], standard: 'SOT-23' }));
    expect(both.card).toBeNull();
    expect(both.issues.find((i) => i.severity === 'error')!.message).toMatch(/standard/);
  });

  it('is compared between the two passes', async () => {
    const { compareDrafts } = await import('../src/index.ts');
    expect(compareDrafts(ldo({ name: 'DBV', standard: 'SOT-23-5' }, 5), ldo({ name: 'DBV', standard: 'SOT-23-6' }, 5)).map((d) => d.key)).toEqual(['package:standard']);
  });
});
