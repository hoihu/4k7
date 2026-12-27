import { describe, expect, it } from 'vitest';
import type { PartCard } from '@4k7/schema';
import { Kernel, kicadFootprintVerdict, type ImportSources } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { card, ok, SOIC8, soic8, withOpamp } from './kicad-fixture.ts';
import { twoBoards } from './fixtures.ts';

/**
 * use_kicad_footprint: a KiCad footprint file onto a part card, held against its pins and the
 * datasheet's package. See docs/design/kicad-import.md §3 (step 3a).
 */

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

describe('kicadFootprintVerdict (kicad_library show against)', () => {
  it('says a matching SOIC-8 is taken, on both boards, and changes nothing', () => {
    const k = withOpamp();
    const d = k.draftDesign();
    const before = JSON.stringify(d);
    expect(kicadFootprintVerdict(d, 'U7', SOIC8)).toEqual({ part: card.id, used_by: 'U7 (Main), U8 (LED board)', checked_against: 'SOIC-8', errors: [], warnings: [], take: 'yes', verdict: 'use_kicad_footprint takes it' });
    expect(kicadFootprintVerdict(d, card.id, SOIC8)).toMatchObject({ part: card.id, errors: [] });
    expect(JSON.stringify(d)).toBe(before);
  });

  it('names a moved pad, and a pin error, as the op would refuse them', () => {
    const d = withOpamp().draftDesign();
    const moved = kicadFootprintVerdict(d, 'U8', SOIC8.replace('(at -2.5 0.635)', '(at -3.0 0.635)'));
    expect(moved).toMatchObject({ errors: [expect.stringMatching(/^Pad 3: KiCad has its centre at/)], take: 'with_reason', verdict: expect.stringMatching(/unless accept/) });
    const wrong = kicadFootprintVerdict(d, 'U7', SOIC8.replace('(pad "8"', '(pad "9"'));
    expect(wrong).toMatchObject({ errors: expect.arrayContaining([expect.stringMatching(/no pad for pin\(s\) 8/)]), take: 'no', verdict: expect.stringMatching(/pin error/) });
  });

  it('says why for an unknown component or a file that is not a footprint', () => {
    const d = withOpamp().draftDesign();
    expect(kicadFootprintVerdict(d, 'U99', SOIC8)).toEqual({ error: expect.stringMatching(/U99/), candidates: expect.any(Array) });
    expect(kicadFootprintVerdict(d, 'U7', '(symbol "x")')).toEqual({ error: expect.stringMatching(/^kicad_library show for acme:OPA8: /) });
  });
});
