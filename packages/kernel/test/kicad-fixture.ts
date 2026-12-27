import { expect } from 'vitest';
import type { PackageInfo, PartCard, Transaction } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A SOIC-8 op-amp with its datasheet package and KiCad's footprint for it, for the use_kicad_footprint
 * tests and the kicad_library tool's. See docs/design/kicad-import.md.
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

/** The datasheet's package as the import read it. */
export const soic8: PackageInfo = { name: 'SOIC-8', family: 'SOIC', pins: 8, pitch_mm: 1.27, body_mm: [3.9, 4.9], span_mm: [6, 4.9], lead_length_mm: 0.835, lead_width_mm: 0.41, height_mm: 1.75 };

export const card: PartCard = {
  id: 'acme:OPA8',
  mpn: 'OPA8',
  manufacturer: 'Acme',
  description: 'Dual op-amp',
  category: 'ic',
  refPrefix: 'U',
  package: 'SOIC-8',
  packageInfo: soic8,
  pins: ['OUTA', 'INA-', 'INA+', 'V-', 'INB+', 'INB-', 'OUTB', 'V+'].map((name, i) => ({ number: String(i + 1), name, type: 'passive' as const })),
  params: {},
  provenance: { source: 'datasheet' },
};

export function ok(k: Kernel, ops: Transaction['ops']) {
  const r = k.transact({ summary: 'x', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
}

/** twoBoards with the op-amp U7 on the main board and U8 (same part) on the LED board. */
export function withOpamp(): Kernel {
  const k = twoBoards();
  const d = k.committedDesign();
  d.parts[card.id] = structuredClone(card);
  k.load(d);
  ok(k, [
    { op: 'add_part', part: card.id, refdes: 'U7' },
    { op: 'add_part', part: card.id, refdes: 'U8', sheet: 'LED' },
  ]);
  k.accept();
  return k;
}

