import { describe, expect, it } from 'vitest';
import { cutKicadSymbol, footprintFor, kicadPartCard, parseKicadSym } from '../src/index.ts';
import { OPA8_SYM, SOIC8 } from './fixtures/kicad.ts';

/** A part card from a KiCad symbol and its footprint (kicad_library add_part). See docs/design/kicad-import.md §3 (step 3f). */

const FP = { text: SOIC8, from: 'Lib:SOIC-8_3.9x4.9mm_P1.27mm' };

describe('kicadPartCard', () => {
  it('makes a card from a symbol with its footprint: pins, units, pads, where both came from', () => {
    const r = kicadPartCard({ symbolText: OPA8_SYM, name: 'OPA8', symbolFrom: 'Mine:OPA8', footprint: FP });
    if (!r.ok) throw new Error(r.reason);
    const c = r.card;
    expect(c).toMatchObject({ id: 'kicad:OPA8', mpn: 'OPA8', category: 'ic', refPrefix: 'U', package: 'SOIC-8_3.9x4.9mm_P1.27mm', datasheet: 'https://example.com/opa8.pdf' });
    expect(c.description).toBe('Dual op-amp, "rail to rail"');
    expect(c.provenance).toEqual({ source: 'kicad', note: 'KiCad symbol Mine:OPA8, footprint Lib:SOIC-8_3.9x4.9mm_P1.27mm' });
    expect(c.pins.map((p) => `${p.number} ${p.name} ${p.type}`)).toEqual(['1 OUTA out', '2 INA- in', '3 INA+ in', '4 V- pwr_in', '5 INB+ in', '6 INB- in', '7 OUTB out', '8 V+ pwr_in']);
    // KiCad's units, each pin in one, the arrangement as drawn there (+ above −)
    expect(c.units?.map((u) => [u.name, u.title])).toEqual([['A', 'Unit A'], ['B', 'Unit B'], ['C', 'Unit C']]);
    expect(c.units![0]!.layout).toEqual({ left: [['3'], null, ['2']], right: [null, ['1']], top: [], bottom: [] });
    expect(c.units![2]!.layout).toEqual({ left: [], right: [], top: [['8']], bottom: [['4']] });
    // the pads are KiCad's, and 4k7 makes its footprint from them
    expect(c.packageInfo?.pads?.map((p) => p.number)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    const fp = footprintFor(c.packageInfo!, c.pins.map((p) => p.number));
    expect(fp.ok).toBe(true);
    expect(c.kicad?.symbol).toMatchObject({ from: 'Mine:OPA8', hash: expect.stringMatching(/^fnv1a:[0-9a-f]{8}$/), issues: [] });
    expect(c.kicad?.footprint).toMatchObject({ from: FP.from, issues: [] });
    expect(r.issues).toEqual([]);
  });

  it('puts the pins common to every unit in a unit of their own', () => {
    const r = kicadPartCard({ symbolText: OPA8_SYM.replace('"OPA8_3_1"', '"OPA8_0_1"'), name: 'OPA8', symbolFrom: 'Mine:OPA8', footprint: FP });
    if (!r.ok) throw new Error(r.reason);
    expect(r.card.units?.map((u) => [u.name, u.title, Object.values(u.layout).flat(2)])).toEqual([
      ['A', 'Unit A', ['3', null, '2', null, '1']],
      ['B', 'Unit B', ['5', null, '6', null, '7']],
      ['C', 'Power', ['8', '4']],
    ]);
  });

  it('takes a derived symbol with its parent\'s pins, and the only symbol of a file without a name', () => {
    const d = kicadPartCard({ symbolText: OPA8_SYM, name: 'opa8x', symbolFrom: 'Mine:OPA8X', footprint: FP });
    if (!d.ok) throw new Error(d.reason);
    expect(d.card.id).toBe('kicad:OPA8X');
    expect(d.card.pins).toHaveLength(8);
    const cut = cutKicadSymbol(OPA8_SYM, 'OPA8');
    if ('error' in cut) throw new Error(cut.error);
    // a file given as text: recorded by the symbol's name
    expect(kicadPartCard({ symbolText: cut.text, footprint: FP })).toMatchObject({ ok: true, card: { id: 'kicad:OPA8', kicad: { symbol: { from: 'OPA8.kicad_sym' } } } });
    const many = kicadPartCard({ symbolText: OPA8_SYM, footprint: FP });
    expect(many).toMatchObject({ ok: false, reason: expect.stringMatching(/^KiCad symbol file holds 3 symbols: name the one/), candidates: ['OPA8', 'OPA8X', 'BUF9', 'GND'] });
  });

  it('refuses a symbol and footprint that disagree, naming the pins', () => {
    const r = kicadPartCard({ symbolText: OPA8_SYM, name: 'BUF9', symbolFrom: 'Mine:BUF9', footprint: FP });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/^KiCad symbol BUF9 and footprint SOIC-8_3\.9x4\.9mm_P1\.27mm disagree: KiCad footprint SOIC-8_3\.9x4\.9mm_P1\.27mm: no pad for pin\(s\) 9\./);
    expect(r.candidates).toContain('9 OE');
    // pads for pins the symbol lacks: a 4-pin symbol on the 8-pad footprint
    const four = SOIC8.replace(/\(pad "[5-8]"[^\n]*\n/g, '');
    const fewer = kicadPartCard({ symbolText: OPA8_SYM, name: 'OPA8', symbolFrom: 'Mine:OPA8', footprint: { text: four, from: 'four.kicad_mod' } });
    expect(fewer).toMatchObject({ ok: false, reason: expect.stringMatching(/no pad for pin\(s\) 5, 6, 7, 8/) });
  });

  it('says why for an unknown symbol, a power symbol, no footprint and a file that is not one', () => {
    expect(kicadPartCard({ symbolText: OPA8_SYM, name: 'OPA9', symbolFrom: 'Mine:OPA9', footprint: FP })).toMatchObject({ ok: false, reason: 'KiCad symbol Mine:OPA9 has no symbol "OPA9"', candidates: ['OPA8', 'OPA8X', 'BUF9', 'GND'] });
    expect(kicadPartCard({ symbolText: OPA8_SYM, name: 'GND', symbolFrom: 'Mine:GND', footprint: FP })).toMatchObject({ ok: false, reason: expect.stringMatching(/power symbol/) });
    expect(kicadPartCard({ symbolText: OPA8_SYM, name: 'OPA8', symbolFrom: 'Mine:OPA8' })).toMatchObject({ ok: false, reason: expect.stringMatching(/names no footprint: give one/) });
    expect(kicadPartCard({ symbolText: '(footprint "x")', symbolFrom: 'x.kicad_sym', footprint: FP })).toMatchObject({ ok: false, reason: expect.stringMatching(/^KiCad symbol x\.kicad_sym: not a KiCad symbol library/) });
    expect(kicadPartCard({ symbolText: OPA8_SYM, name: 'OPA8', symbolFrom: 'Mine:OPA8', footprint: { text: '(nope', from: 'bad.kicad_mod' } })).toMatchObject({ ok: false, reason: expect.stringMatching(/^KiCad footprint bad\.kicad_mod: /) });
  });
});

describe('cutKicadSymbol', () => {
  it('cuts one symbol, with the symbols it derives from, into a library of its own', () => {
    const cut = cutKicadSymbol(OPA8_SYM, 'OPA8X');
    if ('error' in cut) throw new Error(cut.error);
    expect(cut.name).toBe('OPA8X');
    const lib = parseKicadSym(cut.text);
    if (!lib.ok) throw new Error(lib.reason);
    expect(lib.lib.version).toBe(20231120);
    expect(lib.lib.symbols.map((s) => s.name)).toEqual(['OPA8', 'OPA8X']);
    expect(lib.lib.symbols[1]!.pins).toHaveLength(8);
    // a quote inside a string does not end it
    const one = cutKicadSymbol(OPA8_SYM, 'opa8');
    expect('text' in one && one.text).toContain('\\"rail to rail\\"');
    expect(cutKicadSymbol(OPA8_SYM, 'OPA9')).toEqual({ error: 'no symbol "OPA9"', names: ['OPA8', 'OPA8X', 'BUF9', 'GND'] });
    expect(cutKicadSymbol('(footprint "x")', 'OPA8')).toEqual({ error: 'not a KiCad symbol library', names: [] });
  });
});
