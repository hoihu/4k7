/**
 * KiCad files shared by the tests of KiCad parts (packages/parts, the kernel's use_kicad_footprint, the
 * kicad_library tool): a SOIC-8 footprint and a dual op-amp symbol made for it. See docs/design/kicad-import.md.
 */

/** A SOIC-8 as KiCad 8 writes it (as in packages/parts/test/kicad-mod.test.ts). */
export const SOIC8 = `(footprint "SOIC-8_3.9x4.9mm_P1.27mm"
  (version 20240108) (generator "pcbnew") (generator_version "8.0")
  (layer "F.Cu")
  (attr smd)
  (fp_poly (pts (xy -0.975 -2.45) (xy 1.95 -2.45) (xy 1.95 2.45) (xy -1.95 2.45) (xy -1.95 -1.475))
    (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
  (fp_rect (start -3.7 -2.7) (end 3.7 2.7) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))
  (pad "1" smd roundrect (at -2.5 -1.905) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "2" smd roundrect (at -2.5 -0.635) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "3" smd roundrect (at -2.5 0.635) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "4" smd roundrect (at -2.5 1.905) (size 1.6 0.55) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "5" smd roundrect (at 2.5 1.905 90) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "6" smd roundrect (at 2.5 0.635 90) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "7" smd roundrect (at 2.5 -0.635 270) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "8" smd oval (at 2.5 -1.905 270) (size 0.55 1.6) (layers "F.Cu" "F.Paste" "F.Mask"))
)`;

/**
 * A KiCad 8 symbol library with OPA8, a dual op-amp in three units (A, B, and its supply in unit 3) whose
 * Footprint property names the SOIC-8 in a library "Lib", and OPA8X, the same derived with a 9th pin; and a power symbol.
 */
export const OPA8_SYM = `(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor") (generator_version "8.0")
  (symbol "OPA8" (pin_names (offset 0.127)) (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Value" "OPA8" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "Lib:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (property "Datasheet" "https://example.com/opa8.pdf" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (property "Description" "Dual op-amp, \\"rail to rail\\"" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (symbol "OPA8_1_1"
      (pin output line (at 7.62 0 180) (length 2.54) (name "OUTA" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
      (pin input line (at -7.62 -2.54 0) (length 2.54) (name "INA-" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      (pin input line (at -7.62 2.54 0) (length 2.54) (name "INA+" (effects (font (size 1.27 1.27)))) (number "3" (effects (font (size 1.27 1.27))))))
    (symbol "OPA8_2_1"
      (pin input line (at -7.62 2.54 0) (length 2.54) (name "INB+" (effects (font (size 1.27 1.27)))) (number "5" (effects (font (size 1.27 1.27)))))
      (pin input line (at -7.62 -2.54 0) (length 2.54) (name "INB-" (effects (font (size 1.27 1.27)))) (number "6" (effects (font (size 1.27 1.27)))))
      (pin output line (at 7.62 0 180) (length 2.54) (name "OUTB" (effects (font (size 1.27 1.27)))) (number "7" (effects (font (size 1.27 1.27))))))
    (symbol "OPA8_3_1"
      (pin power_in line (at -2.54 -7.62 90) (length 2.54) (name "V-" (effects (font (size 1.27 1.27)))) (number "4" (effects (font (size 1.27 1.27)))))
      (pin power_in line (at -2.54 7.62 270) (length 2.54) (name "V+" (effects (font (size 1.27 1.27)))) (number "8" (effects (font (size 1.27 1.27)))))))
  (symbol "OPA8X" (extends "OPA8")
    (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Value" "OPA8X" (at 0 -5.08 0) (effects (font (size 1.27 1.27)))))
  (symbol "BUF9" (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Value" "BUF9" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "Lib:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (symbol "BUF9_1_1"
      (pin input line (at -7.62 5.08 0) (length 2.54) (name "A" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
      (pin input line (at -7.62 2.54 0) (length 2.54) (name "B" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      (pin input line (at -7.62 0 0) (length 2.54) (name "C" (effects (font (size 1.27 1.27)))) (number "3" (effects (font (size 1.27 1.27)))))
      (pin power_in line (at 0 -7.62 90) (length 2.54) (name "GND" (effects (font (size 1.27 1.27)))) (number "4" (effects (font (size 1.27 1.27)))))
      (pin output line (at 7.62 5.08 180) (length 2.54) (name "Y" (effects (font (size 1.27 1.27)))) (number "5" (effects (font (size 1.27 1.27)))))
      (pin output line (at 7.62 2.54 180) (length 2.54) (name "Z" (effects (font (size 1.27 1.27)))) (number "6" (effects (font (size 1.27 1.27)))))
      (pin output line (at 7.62 -5.08 180) (length 2.54) (name "W" (effects (font (size 1.27 1.27)))) (number "7" (effects (font (size 1.27 1.27)))))
      (pin power_in line (at 0 7.62 270) (length 2.54) (name "VCC" (effects (font (size 1.27 1.27)))) (number "8" (effects (font (size 1.27 1.27)))))
      (pin input line (at -7.62 -2.54 0) (length 2.54) (name "OE" (effects (font (size 1.27 1.27)))) (number "9" (effects (font (size 1.27 1.27)))))))
  (symbol "GND" (power) (in_bom yes) (on_board yes)
    (property "Reference" "#PWR" (at 0 -6.35 0) (effects (font (size 1.27 1.27)) hide))
    (property "Value" "GND" (at 0 -3.81 0) (effects (font (size 1.27 1.27))))
    (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 2.54) (name "GND" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))))
)
`;
