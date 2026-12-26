import { describe, expect, it } from 'vitest';
import type { PackageInfo } from '@4k7/schema';
import { crossCheckKicadMod, footprintFor, parseKicadMod, parseSexpr, type ParsedKicadMod } from '../src/index.ts';

/** A SOIC-8 as KiCad 8 writes it: the right row given turned 90° (size swapped), fab and courtyard outlines, a paste-only pad. */
const SOIC8 = `(footprint "SOIC-8_3.9x4.9mm_P1.27mm"
  (version 20240108) (generator "pcbnew") (generator_version "8.0")
  (layer "F.Cu")
  (descr "SOIC, 8 Pin (JEDEC MS-012AA), \\"narrow\\" body")
  (tags "SOIC SO")
  (property "Reference" "REF**" (at 0 -3.4 0) (layer "F.SilkS"))
  (attr smd)
  (fp_line (start 0 -2.56) (end 1.95 -2.56) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
  (fp_poly (pts (xy -0.975 -2.45) (xy 1.95 -2.45) (xy 1.95 2.45) (xy -1.95 2.45) (xy -1.95 -1.475))
    (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
  (fp_rect (start -3.7 -2.7) (end 3.7 2.7) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))
  (fp_text user "\${REFERENCE}" (at 0 0 0) (layer "F.Fab"))
  (pad "1" smd roundrect (at -2.5 -1.905) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "2" smd roundrect (at -2.5 -0.635) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "3" smd roundrect (at -2.5 0.635) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "4" smd roundrect (at -2.5 1.905) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "5" smd roundrect (at 2.5 1.905 90) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "6" smd roundrect (at 2.5 0.635 90) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "7" smd roundrect (at 2.5 -0.635 270) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "8" smd oval (at 2.5 -1.905 270) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "" smd roundrect (at 0 0) (size 0.5 0.5) (layers "F.Paste") (roundrect_rratio 0.25))
  (embedded_fonts no)
)`;

/** A QFN-16 with a thermal pad (number 17) split into paste windows, a trapezoid pad and a 45° pad. */
const QFN16 = (() => {
  const pads: string[] = [];
  const p = 0.5;
  for (let i = 0; i < 4; i++) {
    const o = (i - 1.5) * p;
    pads.push(`(pad "${1 + i}" smd roundrect (at -1.475 ${o}) (size 0.7 0.25) (layers "F.Cu" "F.Mask" "F.Paste"))`);
    pads.push(`(pad "${5 + i}" smd roundrect (at ${o} 1.475 90) (size 0.7 0.25) (layers "F.Cu" "F.Mask" "F.Paste"))`);
    pads.push(`(pad "${9 + i}" smd roundrect (at 1.475 ${-o}) (size 0.7 0.25) (layers "F.Cu" "F.Mask" "F.Paste"))`);
    pads.push(`(pad "${13 + i}" smd ${i === 0 ? 'trapezoid' : 'roundrect'} (at ${-o} -1.475 ${i === 1 ? 45 : 90}) (size 0.7 0.25) (layers "F.Cu" "F.Mask" "F.Paste"))`);
  }
  pads.push('(pad "17" smd rect (at 0 0) (size 1.7 1.7) (layers "F.Cu" "F.Mask"))');
  pads.push('(pad "" smd roundrect (at -0.425 -0.425) (size 0.69 0.69) (layers "F.Paste"))');
  pads.push('(pad "" smd roundrect (at 0.425 0.425) (size 0.69 0.69) (layers "F.Paste"))');
  return `(footprint "QFN-16-1EP_3x3mm_P0.5mm" (version 20240108) (layer "F.Cu") (attr smd)
  (fp_rect (start -1.5 -1.5) (end 1.5 1.5) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
  (fp_rect (start -2.1 -2.1) (end 2.1 2.1) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))
  ${pads.join('\n  ')})`;
})();

/** A 1×3 connector with the origin on pin 1, an oval-slot shell leg turned 90°, and two non-plated pegs. */
const CONN = `(footprint "Conn_1x03_P2.54mm" (version 20240108) (layer "F.Cu")
  (descr "Connector, 3 pins") (tags "connector") (attr through_hole)
  (fp_rect (start -1.27 -1.27) (end 6.35 1.27) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
  (fp_rect (start -1.77 -2.27) (end 6.85 2.27) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))
  (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask"))
  (pad "2" thru_hole circle (at 2.54 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask"))
  (pad "3" thru_hole oval (at 5.08 0 90) (size 1.2 2.4) (drill oval 0.6 1.8) (layers "*.Cu" "*.Mask"))
  (pad "" np_thru_hole circle (at 0 -1.8) (size 1.1 1.1) (drill 1.1) (layers "*.Cu" "*.Mask"))
  (pad "" np_thru_hole circle (at 5.08 -1.8) (size 1.1 1.1) (drill 1.1) (layers "*.Cu" "*.Mask"))
)`;

/** KiCad 5's form: module, bare names and numbers, a round body, no attr on a through-hole part, a KiCad 5 arc. */
const MODULE5 = `(module Buzzer_12x9.5RM7.6 (layer F.Cu) (tedit 5A030281)
  (descr "Generic Buzzer, D12mm height 9.5mm with RM7.6mm")
  (tags "buzzer")
  (fp_text reference REF** (at 3.8 -7.2) (layer F.SilkS) (effects (font (size 1 1) (thickness 0.15))))
  (fp_circle (center 3.8 0) (end 9.8 0) (layer F.Fab) (width 0.1))
  (fp_arc (start 3.8 0) (end 3.8 -6.5) (angle 90) (layer F.CrtYd) (width 0.05))
  (fp_circle (center 3.8 0) (end 10.3 0) (layer F.CrtYd) (width 0.05))
  (pad 1 thru_hole rect (at 0 0) (size 2 2) (drill 1) (layers *.Cu *.Mask))
  (pad 2 thru_hole circle (at 7.6 0) (size 2 2) (drill 1) (layers *.Cu *.Mask))
)`;

function parsed(src: string): ParsedKicadMod {
  const r = parseKicadMod(src);
  if (!r.ok) throw new Error(r.reason);
  return r.mod;
}

describe('s-expression reader', () => {
  it('reads strings with escapes, numbers, symbols and nested lists', () => {
    expect(parseSexpr('(a "b \\"c\\" \\\\ \\n" 1.5 -2 .5 1e3 sym (x (y)))')).toEqual([['a', 'b "c" \\ \n', 1.5, -2, 0.5, 1000, 'sym', ['x', ['y']]]]);
  });
  it('names the line of an unclosed list or string and a stray paren', () => {
    expect(() => parseSexpr('(a\n(b c)')).toThrow(/line 1 is never closed/);
    expect(() => parseSexpr('(a\n"b)')).toThrow(/string opened on line 2/);
    expect(() => parseSexpr('(a))')).toThrow(/unexpected "\)" on line 1/);
  });
});

describe('parseKicadMod', () => {
  it('reads an SMD IC: turned pads, shapes, fab body, courtyard', () => {
    const m = parsed(SOIC8);
    expect(m.format).toBe('footprint');
    expect(m.name).toBe('SOIC-8_3.9x4.9mm_P1.27mm');
    expect(m.description).toBe('SOIC, 8 Pin (JEDEC MS-012AA), "narrow" body');
    expect(m.tags).toEqual(['SOIC', 'SO']);
    expect(m.attr).toBe('smd');
    expect(m.originOffset).toEqual({ x: 0, y: 0 });
    const pads = m.packageInfo.pads!;
    expect(pads).toHaveLength(8);
    expect(pads[0]).toEqual({ number: '1', x: -2.5, y: -1.905, w: 1.6, h: 0.55, shape: 'rect' });
    expect(pads[4]).toEqual({ number: '5', x: 2.5, y: 1.905, w: 1.6, h: 0.55, shape: 'rect' });
    expect(pads[7]).toMatchObject({ number: '8', w: 1.6, h: 0.55, shape: 'round' });
    expect(m.packageInfo).toMatchObject({ family: 'other', pins: 8, pads_view: 'top', body_mm: [3.9, 4.9] });
    expect(m.footprint.body).toEqual({ w: 3.9, h: 4.9 });
    expect(m.footprint.courtyard).toEqual({ w: 7.4, h: 5.4 });
    expect(m.notes).toContain('1 pad(s) without copper (paste or mask openings) left out.');
    expect(footprintFor(m.packageInfo).ok).toBe(true);
  });

  it('reads a QFN with its thermal pad, a trapezoid and a non-orthogonal pad', () => {
    const m = parsed(QFN16);
    expect(m.packageInfo.pins).toBe(17);
    const pad = (n: string) => m.footprint.pads.find((p) => p.number === n)!;
    expect(pad('17')).toEqual({ number: '17', x: 0, y: 0, w: 1.7, h: 1.7, shape: 'rect' });
    expect(pad('5')).toMatchObject({ x: -0.75, y: 1.475, w: 0.25, h: 0.7 });
    expect(pad('1')).toMatchObject({ x: -1.475, y: -0.75, w: 0.7, h: 0.25 });
    expect(m.footprint.courtyard).toEqual({ w: 4.2, h: 4.2 });
    expect(m.notes.some((n) => /Pad 14 is turned 45°/.test(n))).toBe(true);
    expect(m.notes.some((n) => /Pad 13: KiCad's trapezoid shape/.test(n))).toBe(true);
    expect(m.notes).toContain('2 pad(s) without copper (paste or mask openings) left out.');
  });

  it('reads a through-hole connector: drills, a turned slot, mounting holes, origin moved to the body centre', () => {
    const m = parsed(CONN);
    expect(m.attr).toBe('through_hole');
    expect(m.originOffset).toEqual({ x: 2.54, y: 0 });
    const pads = m.packageInfo.pads!;
    expect(pads[0]).toEqual({ number: '1', x: -2.54, y: 0, w: 1.7, h: 1.7, shape: 'rect', drill: 1 });
    expect(pads[1]).toEqual({ number: '2', x: 0, y: 0, w: 1.7, h: 1.7, shape: 'round', drill: 1 });
    expect(pads[2]).toEqual({ number: '3', x: 2.54, y: 0, w: 2.4, h: 1.2, shape: 'round', slot: [1.8, 0.6] });
    const fp3 = m.footprint.pads[2]!;
    expect(fp3).toMatchObject({ drill: 0.6, slot: { w: 1.8, h: 0.6 } });
    expect(m.packageInfo.pins).toBe(3);
    expect(m.mountingHoles).toEqual([
      { x: -2.54, y: -1.8, drill: 1.1, plated: false },
      { x: 2.54, y: -1.8, drill: 1.1, plated: false },
    ]);
    expect(m.footprint.body).toEqual({ w: 7.62, h: 2.54 });
    expect(m.footprint.courtyard).toEqual({ w: 8.62, h: 4.54 });
    expect(m.notes.some((n) => /2 non-plated hole/.test(n))).toBe(true);
  });

  it('reads KiCad 5 modules', () => {
    const m = parsed(MODULE5);
    expect(m.format).toBe('module');
    expect(m.name).toBe('Buzzer_12x9.5RM7.6');
    expect(m.attr).toBe('through_hole');
    expect(m.originOffset).toEqual({ x: 3.8, y: 0 });
    expect(m.packageInfo).toMatchObject({ body_mm: [12, 12], body_shape: 'round', pins: 2 });
    expect(m.footprint.body).toEqual({ w: 12, h: 12, round: true });
    expect(m.footprint.pads.map((p) => [p.number, p.x, p.y, p.drill])).toEqual([
      ['1', -3.8, 0, 1],
      ['2', 3.8, 0, 1],
    ]);
    expect(m.footprint.courtyard).toEqual({ w: 13, h: 13 });
  });

  it('merges pads of several pins on one spot, keeps several pads of one pin, and leaves unnumbered copper out', () => {
    const m = parsed(`(footprint "X" (layer "F.Cu")
      (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu"))
      (pad "A1" smd rect (at 1 0) (size 1 1) (layers "F.Cu"))
      (pad "B12" smd rect (at 1 0) (size 1 1) (layers "F.Cu"))
      (pad "1" smd rect (at -1 0) (size 0.5 0.5) (layers "F.Cu"))
      (pad "S" thru_hole circle (at 0 3) (size 2 2) (drill 1.2) (layers "*.Cu"))
      (pad "S" thru_hole circle (at 0 -3) (size 2 2) (drill 1.2) (layers "*.Cu"))
      (pad "" smd circle (at 3 3) (size 1 1) (layers "F.Cu" "F.Mask"))
      (pad "" thru_hole circle (at -3 3) (size 3 3) (drill 2) (layers "*.Cu" "*.Mask")))`);
    expect(m.footprint.pads.map((p) => [p.number, p.also ?? []])).toEqual([
      ['1', []],
      ['A1', ['B12']],
      ['S', []],
      ['S', []],
    ]);
    expect(m.packageInfo.pins).toBe(4);
    expect(m.mountingHoles).toEqual([{ x: -3, y: 3, drill: 2, plated: true }]);
    expect(m.notes.some((n) => /unnumbered copper pad/.test(n))).toBe(true);
    expect(m.notes).toContain('Pin S has 2 pads.');
    expect(m.notes).toContain('No courtyard (F.CrtYd); the default one round the body and pads is used.');
  });

  it('gives a reason for malformed or other files instead of throwing', () => {
    const bad = ['', '(footprint "X"', 'hello', '(kicad_symbol_lib (version 1))', '(footprint "X" (layer "F.Cu"))', '(footprint "X" (pad "1" smd rect (size 1 1)))', '(footprint (layer F.Cu))'];
    for (const src of bad) {
      const r = parseKicadMod(src);
      expect(r.ok, src).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(5);
    }
    const sym = parseKicadMod('(kicad_symbol_lib (version 1))');
    expect(!sym.ok && sym.reason).toMatch(/kicad_symbol_lib/);
  });

  it('is deterministic', () => {
    for (const src of [SOIC8, QFN16, CONN, MODULE5]) expect(JSON.stringify(parseKicadMod(src))).toBe(JSON.stringify(parseKicadMod(src)));
  });
});

describe('crossCheckKicadMod', () => {
  const soic8: PackageInfo = { name: 'SOIC-8', family: 'SOIC', pins: 8, pitch_mm: 1.27, body_mm: [3.9, 4.9], span_mm: [6, 4.9], lead_length_mm: 0.835, lead_width_mm: 0.41 };
  const pins = (n: number) => Array.from({ length: n }, (_, i) => ({ number: String(i + 1) }));

  it('finds nothing where the footprint matches the pins and the datasheet', () => {
    expect(crossCheckKicadMod(parsed(SOIC8), { pins: pins(8), package: soic8 })).toEqual([]);
  });

  it('flags missing and extra pins', () => {
    const m = parsed(SOIC8);
    const missing = crossCheckKicadMod(m, { pins: [...pins(8), { number: '9' }] });
    expect(missing).toEqual([{ severity: 'error', message: 'KiCad footprint SOIC-8_3.9x4.9mm_P1.27mm: no pad for pin(s) 9.' }]);
    const extra = crossCheckKicadMod(m, { pins: pins(7) });
    expect(extra).toHaveLength(1);
    expect(extra[0]!.severity).toBe('error');
    expect(extra[0]!.message).toMatch(/pad\(s\) 8 for pins the part does not have \(8 pads, the part has 7 pins\)/);
    const swapped = crossCheckKicadMod(m, { pins: [...pins(7), { number: 'EP' }] });
    expect(swapped.map((i) => i.severity)).toEqual(['error', 'warning']);
  });

  it('flags a pad whose position, size or drill disagrees, naming the pad', () => {
    const moved = SOIC8.replace('(at -2.5 0.635)', '(at -2.9 0.635)').replace('(at 2.5 1.905 90) (size 0.55 1.6)', '(at 2.5 1.905 90) (size 0.55 2.2)');
    const issues = crossCheckKicadMod(parsed(moved), { pins: pins(8), package: soic8 });
    expect(issues).toHaveLength(2);
    expect(issues[0]).toEqual({ severity: 'error', message: 'Pad 3: KiCad has its centre at (−2.9, 0.635) mm, the datasheet at (−2.583, 0.635) mm (0.317 mm apart).' });
    expect(issues[1]).toEqual({ severity: 'warning', message: 'Pad 5: KiCad\'s pad is 2.2 × 0.55 mm, the datasheet\'s 1.535 × 0.51 mm.' });

    const conn = parsed(CONN);
    const datasheet: PackageInfo = {
      name: 'CONN3',
      family: 'other',
      pins: 3,
      pads_view: 'top',
      pads: [
        { number: '1', x: -2.54, y: 0, w: 1.7, h: 1.7, drill: 1 },
        { number: '2', x: 0, y: 0, w: 1.7, h: 1.7, drill: 0.8 },
        { number: '3', x: 2.54, y: 0, w: 2.4, h: 1.2, slot: [1.8, 0.6] },
      ],
    };
    expect(crossCheckKicadMod(conn, { pins: pins(3), package: datasheet })).toEqual([{ severity: 'error', message: 'Pad 2: KiCad has a 1 mm drill, the datasheet a 0.8 mm drill.' }]);
    const round3 = { ...datasheet, pads: datasheet.pads!.map((p) => (p.number === '3' ? { ...p, slot: undefined, drill: 0.6 } : p)) };
    expect(crossCheckKicadMod(conn, { package: round3 }).map((i) => i.message)).toEqual([
      'Pad 2: KiCad has a 1 mm drill, the datasheet a 0.8 mm drill.',
      'Pad 3: KiCad has a 1.8 × 0.6 mm slot, the datasheet a 0.6 mm drill.',
    ]);
  });

  it('says so where the datasheet package gives no land pattern', () => {
    const issues = crossCheckKicadMod(parsed(SOIC8), { package: { name: 'SOIC-8', family: 'SOIC', pins: 8 } });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe('warning');
  });
});
