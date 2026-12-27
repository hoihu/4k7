import { describe, expect, it } from 'vitest';
import type { PackageInfo, PartCard, Transaction } from '@4k7/schema';
import { Kernel, type ImportSources } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

/**
 * use_kicad_footprint: a KiCad footprint file onto a part card, held against its pins and the
 * datasheet's package. See docs/design/kicad-import.md §3 (step 3a).
 */

/** A SOIC-8 as KiCad 8 writes it (as in packages/parts/test/kicad-mod.test.ts). */
const SOIC8 = `(footprint "SOIC-8_3.9x4.9mm_P1.27mm"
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
const soic8: PackageInfo = { name: 'SOIC-8', family: 'SOIC', pins: 8, pitch_mm: 1.27, body_mm: [3.9, 4.9], span_mm: [6, 4.9], lead_length_mm: 0.835, lead_width_mm: 0.41, height_mm: 1.75 };

const card: PartCard = {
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

function ok(k: Kernel, ops: Transaction['ops']) {
  const r = k.transact({ summary: 'x', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
}

/** twoBoards with the op-amp U7 on the main board and U8 (same part) on the LED board. */
function withOpamp(): Kernel {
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

const own = (k: Kernel) => k.draftDesign().parts[card.id]!;
const use = (k: Kernel, extra: Record<string, unknown>) => k.transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', text: SOIC8, ...extra } as never] });

describe('use_kicad_footprint', () => {
  it('takes a SOIC-8 that matches the datasheet and records where it came from', () => {
    const k = withOpamp();
    const r = ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: SOIC8 }]);
    expect(r.results[0]!.effect).toMatch(/U7 \(Main\), U8 \(LED board\)/);
    const c = own(k);
    expect(c.package).toBe('SOIC-8_3.9x4.9mm_P1.27mm');
    expect(c.packageInfo!.pads).toHaveLength(8);
    expect(c.packageInfo!.height_mm).toBe(1.75);
    expect(c.kicad?.footprint).toMatchObject({ from: 'SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod', issues: [], was: soic8 });
    expect(c.kicad!.footprint!.hash).toMatch(/^fnv1a:[0-9a-f]{8}$/);
    expect(c.kicad!.footprint!.accepted).toBeUndefined();
  });

  it('takes it by part id', () => {
    const k = withOpamp();
    ok(k, [{ op: 'use_kicad_footprint', part: card.id, text: SOIC8 }]);
    expect(own(k).package).toBe('SOIC-8_3.9x4.9mm_P1.27mm');
  });

  it('refuses a pad off the datasheet and names it; takes it with a reason and records the reason', () => {
    const k = withOpamp();
    const moved = SOIC8.replace('(at -2.5 0.635)', '(at -3.0 0.635)');
    const r = k.transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', ref: 'U7', text: moved }] });
    expect(r.status).toBe('rejected');
    expect(r.rejection?.code).toBe('KICAD_MISMATCH');
    expect(r.rejection?.message).toMatch(/Pad 3: KiCad has its centre/);
    expect(r.rejection?.message).toMatch(/accept/);
    expect(r.rejection?.candidates).toEqual(['3']);
    expect(own(k).package).toBe('SOIC-8');

    const reason = 'datasheet p. 31 land pattern is KiCad\'s';
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: moved, accept: reason }]);
    const src = own(k).kicad!.footprint!;
    expect(src.accepted).toBe(reason);
    expect(src.issues).toEqual([expect.objectContaining({ severity: 'error', message: expect.stringMatching(/^Pad 3:/) })]);
    expect(own(k).packageInfo!.pads!.find((p) => p.number === '3')!.x).toBeCloseTo(-3.0, 2);
  });

  it('checks again against the datasheet package it replaced', () => {
    const k = withOpamp();
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: SOIC8 }]);
    const moved = SOIC8.replace('(at -2.5 0.635)', '(at -3.0 0.635)');
    expect(k.transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', ref: 'U7', text: moved }] }).rejection?.code).toBe('KICAD_MISMATCH');
  });

  it('applies warnings and lists them in the effect', () => {
    const k = withOpamp();
    const wide = SOIC8.replace('(at -2.5 -1.905) (size 1.6 0.55)', '(at -2.5 -1.905) (size 2.2 0.55)');
    const r = ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: wide }]);
    expect(r.results[0]!.effect).toMatch(/Pad 1: KiCad's pad is 2\.2 × 0\.55 mm/);
    expect(own(k).kicad!.footprint!.issues).toEqual([expect.objectContaining({ severity: 'warning' })]);
  });

  it('refuses a pin error even with accept', () => {
    const k = withOpamp();
    const wrong = SOIC8.replace('(pad "8"', '(pad "9"');
    for (const accept of [undefined, 'KiCad is right']) {
      const r = k.transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', ref: 'U7', text: wrong, ...(accept ? { accept } : {}) }] });
      expect(r.status).toBe('rejected');
      expect(r.rejection?.code).toBe('KICAD_MISMATCH');
      expect(r.rejection?.message).toMatch(/no pad for pin\(s\) 8/);
      expect(r.rejection?.message).toMatch(/fix the part's pins or pick another footprint/);
    }
    expect(own(k).package).toBe('SOIC-8');
  });

  it('refuses a file that is not a footprint', () => {
    const k = withOpamp();
    const r = use(k, { ref: 'U7', text: '(kicad_symbol_lib (version 1))' });
    expect(r.rejection?.code).toBe('KICAD_INVALID');
  });

  it('undo restores the card as it was', () => {
    const k = withOpamp();
    const before = structuredClone(own(k));
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: SOIC8 }]);
    k.accept();
    expect(own(k).kicad).toBeDefined();
    k.undo();
    expect(own(k)).toEqual(before);
  });

  it('changes the part on both boards', () => {
    const k = withOpamp();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    const pad3 = (board: string | undefined, ref: string) => (board ? k.board({}, board) : k.board()).parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === '3')!;
    const r = ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: SOIC8.replace('(size 1.6 0.55)', '(size 1.6 0.6)').replace('(at -2.5 0.635) (size 1.6 0.55)', '(at -2.5 0.635) (size 1.6 0.6)') }]);
    expect(r.results[0]!.effect).toMatch(/LED board/);
    expect(pad3(led, 'U8').h).toBeCloseTo(0.6, 3);
    expect(pad3(undefined, 'U7').h).toBeCloseTo(0.6, 3);
  });

  it('refuses a generic part shared by components', () => {
    const k = twoBoards();
    const r = use(k, { ref: 'J2' });
    expect(r.status).toBe('rejected');
    expect(r.rejection?.code).toBe('FOOTPRINT_INVALID');
    expect(r.rejection?.message).toMatch(/generic part/);
  });

  it('needs ref or part, not both', () => {
    const k = withOpamp();
    expect(use(k, {}).rejection?.code).toBe('INVALID_OP');
    expect(use(k, { ref: 'U7', part: card.id }).rejection?.code).toBe('INVALID_OP');
    expect(use(k, { part: 'acme:NOPE' }).rejection?.code).toBe('PART_UNKNOWN');
  });
});

/** The flag an accepted mismatch leaves (step 3b). See docs/design/kicad-import.md §3, The finding. */
describe('LIB.KICAD_FOOTPRINT', () => {
  const moved = SOIC8.replace('(at -2.5 0.635)', '(at -3.0 0.635)');
  const reason = 'datasheet p. 31 land pattern is KiCad\'s';
  const found = (k: Kernel) => k.diagnostics().filter((x) => x.code === 'LIB.KICAD_FOOTPRINT');

  it('flags a footprint taken with accept: the part, its components with their boards, the pad and the reason', () => {
    const k = withOpamp();
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: moved, accept: reason }]);
    const [f, ...rest] = found(k);
    expect(rest).toEqual([]);
    expect(f!.severity).toBe('info');
    expect(f!.entities).toEqual(['U7', 'U8']);
    expect(f!.message).toMatch(/acme:OPA8/);
    expect(f!.message).toMatch(/U7 \(Main\), U8 \(LED board\)/);
    expect(f!.message).toMatch(/SOIC-8_3\.9x4\.9mm_P1\.27mm\.kicad_mod/);
    expect(f!.message).toMatch(/Pad 3: KiCad has its centre/);
    expect(f!.message).toContain(`Accepted: ${reason}`);
  });

  it('names the components alone on a design of one board', () => {
    const k = withOpamp();
    const d = k.committedDesign();
    delete d.components[Object.values(d.components).find((c) => c.refdes === 'U8')!.id];
    for (const b of Object.keys(d.boards ?? {}).slice(1)) delete d.boards![b];
    k.load(d);
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: moved, accept: reason }]);
    const [f] = found(k);
    expect(f!.entities).toEqual(['U7']);
    expect(f!.message).not.toMatch(/\(Main\)/);
  });

  it('is not there after a clean footprint', () => {
    const k = withOpamp();
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: SOIC8 }]);
    expect(found(k)).toEqual([]);
  });

  it('goes with undo', () => {
    const k = withOpamp();
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: moved, accept: reason }]);
    k.accept();
    expect(found(k)).toHaveLength(1);
    k.undo();
    expect(found(k)).toEqual([]);
  });

  it('get_part shows where the footprint came from, the issues and the reason', () => {
    const k = withOpamp();
    ok(k, [{ op: 'use_kicad_footprint', ref: 'U7', text: moved, accept: reason }]);
    const p = k.query({ op: 'get_part', id: card.id }) as PartCard;
    expect(p.kicad?.footprint).toMatchObject({
      from: 'SOIC-8_3.9x4.9mm_P1.27mm.kicad_mod',
      accepted: reason,
      issues: [expect.objectContaining({ message: expect.stringMatching(/^Pad 3:/) })],
    });
  });
});

/**
 * use_kicad_footprint with a lib id (step 3c-2): the app reads the footprint through the 4k7 server into the
 * transaction's sources before it runs. See docs/design/kicad-import.md §3.
 */
describe('use_kicad_footprint by lib id', () => {
  const ID = 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm';
  const read = (kicad: NonNullable<ImportSources['kicad']>): ImportSources => ({ projects: [], files: {}, kicad });
  const byId = (k: Kernel, extra: Record<string, unknown>, sources?: ImportSources) =>
    k.transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', ref: 'U7', footprint: ID, ...extra } as never] }, 'agent', undefined, sources);

  it('gives what the same text gives, with the lib id as where it came from, on both boards', () => {
    const k1 = withOpamp();
    const k2 = withOpamp();
    const r1 = ok(k1, [{ op: 'use_kicad_footprint', ref: 'U7', text: SOIC8 }]);
    const r2 = byId(k2, {}, read({ [ID]: { text: SOIC8 } }));
    expect(r2.status, JSON.stringify(r2.rejection)).toBe('ok');
    expect(r2.results[0]!.effect).toBe(r1.results[0]!.effect);
    expect(r2.results[0]!.effect).toMatch(/U7 \(Main\), U8 \(LED board\)/);
    const [c1, c2] = [own(k1), own(k2)];
    expect(c2.kicad!.footprint!.from).toBe(ID);
    expect({ ...c2, kicad: { footprint: { ...c2.kicad!.footprint!, from: '' } } }).toEqual({ ...c1, kicad: { footprint: { ...c1.kicad!.footprint!, from: '' } } });
  });

  it('undo restores the card', () => {
    const k = withOpamp();
    const before = structuredClone(own(k));
    expect(byId(k, {}, read({ [ID]: { text: SOIC8 } })).status).toBe('ok');
    k.accept();
    k.undo();
    expect(own(k)).toEqual(before);
  });

  it('needs footprint or text, not both', () => {
    const k = withOpamp();
    const both = byId(k, { text: SOIC8 }, read({ [ID]: { text: SOIC8 } }));
    expect(both.rejection?.code).toBe('INVALID_OP');
    expect(both.rejection?.message).toMatch(/footprint .* or text/);
    const neither = k.transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', ref: 'U7' } as never] });
    expect(neither.rejection?.code).toBe('INVALID_OP');
  });

  it('says to pass the text or connect the server when nothing could read the libraries', () => {
    const r = byId(withOpamp(), {});
    expect(r.rejection?.code).toBe('KICAD_UNKNOWN');
    expect(r.rejection?.message).toMatch(/Pass the \.kicad_mod file as text, or connect the server/);
  });

  it("passes on the server's reason and the closest names for an unknown one", () => {
    const r = byId(withOpamp(), {}, read({ [ID]: { error: 'KiCad library "Package_SO" has no footprint "SOIC-8_3.9x4.9mm_P1.27mm"', candidates: ['SOIC-8_3.9x4.9mm_P1.27mm_EP'] } }));
    expect(r.rejection?.code).toBe('KICAD_UNKNOWN');
    expect(r.rejection?.message).toMatch(/has no footprint/);
    expect(r.rejection?.candidates).toEqual(['SOIC-8_3.9x4.9mm_P1.27mm_EP']);
  });

  it('refuses a lib id that is not <Library>:<Name>', () => {
    const r = withOpamp().transact({ summary: 'kicad', ops: [{ op: 'use_kicad_footprint', ref: 'U7', footprint: 'SOIC-8' } as never] });
    expect(r.status).toBe('rejected');
  });
});
