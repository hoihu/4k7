import { describe, expect, it } from 'vitest';
import { crossCheckKicadSym, kicadSymbol, kicadSymPins, parseKicadSym, type ParsedKicadSymbol, type ParsedKicadSymLib } from '../src/index.ts';

const pin = (type: string, x: number, y: number, angle: number, name: string, number: string, extra = '') =>
  `(pin ${type} line (at ${x} ${y} ${angle}) (length 2.54) ${extra} (name "${name}" (effects (font (size 1.27 1.27)))) (number "${number}" (effects (font (size 1.27 1.27)))))`;

/**
 * A KiCad 8 library: an LDO-ish IC with several pin types, a hidden power pin, an overbarred enable and
 * two GND pins stacked on one spot (the second hidden, passive, as KiCad's libraries draw them); a dual
 * op-amp with its supply in unit 0 and a De Morgan drawing; a symbol derived from the IC; a power symbol.
 */
const LIB = `(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor") (generator_version "8.0")
  (symbol "REG1117" (pin_names (offset 0.254)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 7.62 0) (effects (font (size 1.27 1.27))))
    (property "Value" "REG1117" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (property "Datasheet" "https://example.com/reg1117.pdf" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (property "Description" "1 A low-dropout regulator" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (property "ki_keywords" "LDO regulator" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (property "ki_fp_filters" "SOIC*3.9x4.9mm*" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (symbol "REG1117_0_1" (rectangle (start -5.08 3.81) (end 5.08 -5.08) (stroke (width 0.254) (type default)) (fill (type background))))
    (symbol "REG1117_1_1"
      ${pin('power_in', -7.62, 2.54, 0, 'VIN', '1')}
      ${pin('input', -7.62, 0, 0, '~{SHDN}', '2')}
      ${pin('power_out', 7.62, 2.54, 180, 'VOUT', '3')}
      ${pin('open_collector', 7.62, 0, 180, 'PG', '4')}
      ${pin('power_in', 0, -7.62, 90, 'GND', '5')}
      ${pin('passive', 0, -7.62, 90, 'GND', '6', 'hide')}
      ${pin('power_in', -7.62, -2.54, 0, 'VBIAS', '7', 'hide')}
      ${pin('unspecified', 7.62, -2.54, 180, 'NC', '8')}
    ))
  (symbol "REG1117-33" (extends "REG1117")
    (property "Reference" "U" (at 0 7.62 0) (effects (font (size 1.27 1.27))))
    (property "Value" "REG1117-33" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Description" "1 A LDO, 3.3 V" (at 0 0 0) (effects (font (size 1.27 1.27)) hide)))
  (symbol "DualOpAmp" (pin_names (offset 0.127))
    (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Value" "DualOpAmp" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))
    (symbol "DualOpAmp_1_1"
      ${pin('output', 7.62, 0, 180, '~', '1')}
      ${pin('input', -7.62, -2.54, 0, '-', '2')}
      ${pin('input', -7.62, 2.54, 0, '+', '3')})
    (symbol "DualOpAmp_1_2"
      ${pin('output', 7.62, 0, 180, '~', '1')})
    (symbol "DualOpAmp_2_1"
      ${pin('input', -7.62, 2.54, 0, '+', '5')}
      ${pin('input', -7.62, -2.54, 0, '-', '6')}
      ${pin('output', 7.62, 0, 180, '~', '7')})
    (symbol "DualOpAmp_0_1"
      ${pin('power_in', -2.54, -7.62, 90, 'V-', '4')}
      ${pin('power_in', -2.54, 7.62, 270, 'V+', '8')}))
  (symbol "GND" (power) (pin_names (offset 0)) (in_bom yes) (on_board yes)
    (property "Reference" "#PWR" (at 0 -6.35 0) (effects (font (size 1.27 1.27)) hide))
    (property "Value" "GND" (at 0 -3.81 0) (effects (font (size 1.27 1.27))))
    (symbol "GND_0_1" (polyline (pts (xy 0 0) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none))))
    (symbol "GND_1_1" ${pin('power_in', 0, 0, 270, 'GND', '1', 'hide')}))
)`;

function lib(src = LIB): ParsedKicadSymLib {
  const r = parseKicadSym(src);
  if (!r.ok) throw new Error(r.reason);
  return r.lib;
}

function symbol(name: string, src = LIB): ParsedKicadSymbol {
  const s = kicadSymbol(lib(src), name);
  if (!s) throw new Error(`no ${name}`);
  return s;
}

describe('parseKicadSym', () => {
  it('reads the library and its symbols', () => {
    const l = lib();
    expect(l.version).toBe(20231120);
    expect(l.generator).toBe('kicad_symbol_editor');
    expect(l.symbols.map((s) => s.name)).toEqual(['REG1117', 'REG1117-33', 'DualOpAmp', 'GND']);
  });

  it('reads an IC: properties, pin numbers, names, types, sides, hidden and stacked pins', () => {
    const s = symbol('REG1117');
    expect(s).toMatchObject({
      reference: 'U',
      value: 'REG1117',
      footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm',
      datasheet: 'https://example.com/reg1117.pdf',
      description: '1 A low-dropout regulator',
      keywords: ['LDO', 'regulator'],
      fpFilters: ['SOIC*3.9x4.9mm*'],
      power: false,
      units: 1,
      bodyStyles: 1,
    });
    expect(s.pins.map((p) => [p.number, p.name, p.type, p.unit, p.side, p.hidden])).toEqual([
      ['1', 'VIN', 'pwr_in', 1, 'left', false],
      ['2', '/SHDN', 'in', 1, 'left', false],
      ['3', 'VOUT', 'pwr_out', 1, 'right', false],
      ['4', 'PG', 'oc', 1, 'right', false],
      ['5', 'GND', 'pwr_in', 1, 'bottom', false],
      ['6', 'GND', 'passive', 1, 'bottom', true],
      ['7', 'VBIAS', 'pwr_in', 1, 'left', true],
      ['8', 'NC', 'passive', 1, 'right', false],
    ]);
    expect(s.pins.find((p) => p.number === '2')!.kicadName).toBe('~{SHDN}');
    expect(s.pins.find((p) => p.number === '5')!.stacked).toEqual(['6']);
    expect(s.pins.find((p) => p.number === '6')!.stacked).toEqual(['5']);
    expect(s.notes.join(' ')).toMatch(/Pin\(s\) 8: KiCad's type unspecified .* passive/);
  });

  it('gives card pins, a hidden stacked GND taking the visible pin\'s type', () => {
    const pins = kicadSymPins(symbol('REG1117'));
    expect(pins.find((p) => p.number === '6')).toMatchObject({ name: 'GND', type: 'pwr_in', side: 'bottom' });
    expect(pins.find((p) => p.number === '7')).toMatchObject({ name: 'VBIAS', type: 'pwr_in' });
    expect(pins).toHaveLength(8);
  });

  it('gives each pin of a multi-unit symbol its unit, the shared supply unit 0', () => {
    const s = symbol('DualOpAmp');
    expect(s.units).toBe(2);
    expect(s.bodyStyles).toBe(2);
    expect(s.pins.map((p) => [p.number, p.name, p.unit])).toEqual([
      ['1', '', 1],
      ['2', '-', 1],
      ['3', '+', 1],
      ['4', 'V-', 0],
      ['5', '+', 2],
      ['6', '-', 2],
      ['7', '', 2],
      ['8', 'V+', 0],
    ]);
    // the De Morgan drawing of pin 1 is the same pin, not a second one
    expect(s.pins.find((p) => p.number === '1')!.bodyStyle).toBe(1);
    expect(s.notes).toEqual([]);
  });

  it('gives a derived symbol its parent\'s pins and its own properties', () => {
    const s = symbol('REG1117-33');
    const parent = symbol('REG1117');
    expect(s.extends).toBe('REG1117');
    expect(s.value).toBe('REG1117-33');
    expect(s.description).toBe('1 A LDO, 3.3 V');
    expect(s.footprint).toBe(parent.footprint);
    expect(s.pins).toEqual(parent.pins);
  });

  it('notes a derived symbol whose parent is missing', () => {
    const src = `(kicad_symbol_lib (version 20231120) (symbol "X" (extends "Gone") (property "Reference" "U" (at 0 0 0))))`;
    const s = symbol('X', src);
    expect(s.pins).toEqual([]);
    expect(s.notes.join(' ')).toMatch(/derives from Gone, which is not in the library/);
  });

  it('reads a power symbol', () => {
    const s = symbol('GND');
    expect(s.power).toBe(true);
    expect(s.pins).toMatchObject([{ number: '1', name: 'GND', type: 'pwr_in', hidden: true }]);
  });

  it('finds a symbol ignoring case', () => {
    expect(kicadSymbol(lib(), 'dualopamp')?.name).toBe('DualOpAmp');
    expect(kicadSymbol(lib(), 'nope')).toBeUndefined();
  });

  it('reads KiCad 9 flags, KiCad 10 stacked numbers and alternates', () => {
    const src = `(kicad_symbol_lib (version 20251024) (generator "kicad_symbol_editor")
      (symbol "MCU" (power global)
        (property "Reference" "U" (at 0 0 0))
        (symbol "MCU_1_1" (unit_name "Core")
          (pin bidirectional line (at -10.16 0 0) (length 2.54) (hide yes) (name "PA0") (number "10")
            (alternate "UART_TX" output line) (alternate "~{CS}" input line))
          (pin power_in line (at 0 -10.16 90) (length 2.54) (hide no) (name "GND") (number "[1-3,EP]"))
          (pin free line (at 10.16 0 180) (length 2.54) (name "X") (number "4"))
          (pin open_emitter line (at 10.16 2.54 180) (length 2.54) (name "E") (number "5")))))`;
    const s = symbol('MCU', src);
    expect(s.power).toBe(true);
    expect(s.unitNames).toEqual({ 1: 'Core' });
    expect(s.pins.map((p) => [p.number, p.name, p.type, p.hidden])).toEqual([
      ['1', 'GND', 'pwr_in', false],
      ['2', 'GND', 'pwr_in', false],
      ['3', 'GND', 'pwr_in', false],
      ['4', 'X', 'passive', false],
      ['5', 'E', 'oc', false],
      ['10', 'PA0', 'bidir', true],
      ['EP', 'GND', 'pwr_in', false],
    ]);
    expect(s.pins.find((p) => p.number === '10')!.alternates).toEqual(['UART_TX', '/CS']);
    expect(kicadSymPins(s).find((p) => p.number === '10')!.description).toBe('alt: UART_TX, /CS');
    expect(s.notes.join(' ')).toMatch(/free .* passive/);
    expect(s.notes.join(' ')).toMatch(/open_emitter .* oc/);
  });

  it('rejects malformed and non-library input without throwing', () => {
    const bad = [
      '',
      '(kicad_symbol_lib (symbol "A"',
      '(footprint "R_0603" (layer "F.Cu"))',
      'just some text',
      'EESchema-LIBRARY Version 2.4\n#encoding utf-8\nDEF R R 0 0 N Y 1 F N\nENDDEF\n',
      '(kicad_symbol_lib (symbol "A" (symbol "A_1_1" (pin input line (at 0 0 0) (name "X") (number "1")))))'.replace('input', 'weird'),
      '(kicad_symbol_lib (symbol "A" (symbol "A_1_1" (pin input line (name "X") (number "1")))))',
      '(kicad_symbol_lib (symbol "A" (symbol "A_1_1" (pin input line (at 0 0 0) (name "X")))))',
    ];
    for (const src of bad) {
      const r = parseKicadSym(src);
      expect(r.ok, src).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(5);
    }
    const r = parseKicadSym(bad[4]!);
    expect(!r.ok && r.reason).toMatch(/KiCad 5/);
  });

  it('gives the same result on every call', () => {
    expect(JSON.stringify(parseKicadSym(LIB))).toBe(JSON.stringify(parseKicadSym(LIB)));
  });
});

describe('crossCheckKicadSym', () => {
  const part = [
    { number: '1', name: 'VIN' },
    { number: '2', name: 'SHDN' },
    { number: '3', name: 'VOUT' },
    { number: '4', name: 'PG' },
    { number: '5', name: 'GND' },
    { number: '6', name: 'GND' },
    { number: '7', name: 'VBIAS' },
    { number: '8', name: 'NC' },
  ];

  it('finds nothing on a matching symbol', () => {
    expect(crossCheckKicadSym(symbol('REG1117'), { pins: part })).toEqual([]);
    expect(crossCheckKicadSym(symbol('REG1117'), {})).toEqual([]);
  });

  it('does not flag overbar variants of a name', () => {
    for (const n of ['/SHDN', '~{SHDN}', 'shdn', 'SHDN#', '!SHDN', '~SHDN']) {
      const pins = part.map((p) => (p.number === '2' ? { ...p, name: n } : p));
      expect(crossCheckKicadSym(symbol('REG1117'), { pins }), n).toEqual([]);
    }
  });

  it('flags a missing pin as an error, naming it', () => {
    const issues = crossCheckKicadSym(symbol('REG1117'), { pins: [...part, { number: '9', name: 'FB' }] });
    expect(issues.filter((i) => i.severity === 'error').map((i) => i.message)).toEqual(['KiCad symbol REG1117: no pin 9 (FB), which the part has.']);
    expect(issues.some((i) => i.message.includes('has 8 pins, the part 9'))).toBe(true);
  });

  it('flags an extra pin and the count', () => {
    const issues = crossCheckKicadSym(symbol('REG1117'), { pins: part.filter((p) => p.number !== '8') });
    expect(issues).toEqual([
      { severity: 'warning', message: 'KiCad symbol REG1117: pin 8 (NC) is not one of the part\'s.' },
      { severity: 'warning', message: 'KiCad symbol REG1117 has 8 pins, the part 7.' },
    ]);
  });

  it('flags a renamed pin with both names', () => {
    const pins = part.map((p) => (p.number === '4' ? { ...p, name: 'FB' } : p));
    expect(crossCheckKicadSym(symbol('REG1117'), { pins })).toEqual([{ severity: 'warning', message: 'Pin 4: the KiCad symbol calls it "PG", the part "FB".' }]);
  });

  it('checks a derived symbol by its parent\'s pins', () => {
    expect(crossCheckKicadSym(symbol('REG1117-33'), { pins: part })).toEqual([]);
  });
});
