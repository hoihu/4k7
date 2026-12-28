import { expect } from 'vitest';
import type { PackageInfo, PartCard, Transaction } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A SOIC-8 op-amp with its datasheet package and KiCad's footprint for it, for the use_kicad_footprint
 * tests and the kicad_library tool's. See docs/design/kicad-import.md.
 */

export { SOIC8 } from '../../parts/test/fixtures/kicad.ts';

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

