import { afterEach, describe, expect, it } from 'vitest';
import { discoverKicad, readFootprint, readSymbol, searchFootprints, searchSymbols, type KicadHost } from '../../../tools/server/src/kicad.ts';
import { fakeKicad } from '../../../tools/server/test/kicad-fixture.ts';
import { card, ok, SOIC8, withOpamp } from '../../../packages/kernel/test/kicad-fixture.ts';
import { OPA8_SYM } from '../../../packages/parts/test/fixtures/kicad.ts';
import { getBuiltinPart, registerUserParts, unregisterUserPart } from '@4k7/parts';
import type { PartCard } from '@4k7/schema';
import { KICAD_NO_SERVER, KICAD_NO_SERVER_PART, kicadLibraryTool, type KicadLibraryPort } from '../src/lib/kicadLibrary.ts';

/**
 * The kicad_library tool on a fake KiCad in a temp dir, answered by the server's own functions (what
 * /api/kicad gives the tab), against the op-amp on two boards. See docs/design/kicad-import.md §3 (step 3d).
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const NAME = 'SOIC-8_3.9x4.9mm_P1.27mm';
const MOVED = SOIC8.replace('(at -2.5 0.635)', '(at -3.0 0.635)');

/**
 * The tool as the app wires it, with the server's answers taken straight from kicad.ts; with `symbols`, a
 * symbol library Mine holding them. Parts added go to `library` and are registered as the app registers them.
 */
function setup(symbols?: string) {
  const { host } = fakeKicad(cleanups, { [`${NAME}.kicad_mod`]: SOIC8, 'SOIC-8_Moved.kicad_mod': MOVED }, symbols);
  const k = withOpamp();
  const library: PartCard[] = [];
  const port = (h: KicadHost = host): KicadLibraryPort => ({
    connected: () => true,
    libraries: async () => discoverKicad(h),
    search: async (text, limit, kind) => (kind === 'symbol' ? searchSymbols(h, text, limit) : searchFootprints(h, text, limit)),
    footprint: async (id) => readFootprint(h, id),
    symbol: async (id) => readSymbol(h, id),
    design: async () => k.draftDesign(),
    hasPart: (id) => !!getBuiltinPart(id) || library.some((p) => p.id === id),
    addPart: async (c) => {
      library.push(c);
      registerUserParts([c]);
      cleanups.push(() => unregisterUserPart(c.id));
    },
  });
  return { k, library, port: port() };
}

describe('kicad_library', () => {
  it('lists the footprint libraries found', async () => {
    const out = await kicadLibraryTool({ action: 'libraries' }, setup().port);
    expect(out.isError).toBe(false);
    expect(out.content).toContain('KiCad 9.0');
    expect(out.content).toMatch(/- Lib \(mine\) · .*Lib\.pretty · from .*fp-lib-table/);
    expect(out.detail).toBe('1 footprint library');
  });

  it("searches the libraries and gives the footprints' lib ids", async () => {
    const { port } = setup();
    const out = await kicadLibraryTool({ action: 'search', text: 'soic-8 3.9x4.9' }, port);
    expect(out.isError).toBe(false);
    expect(out.content).toContain(`- Lib:${NAME}`);
    expect(out.content).not.toContain('R_0603');
    expect((await kicadLibraryTool({ action: 'search', text: 'SOIC', limit: 1 }, port)).content).toMatch(/2 match; the first 1 here/);
    expect((await kicadLibraryTool({ action: 'search', text: 'QFN-48' }, port)).content).toMatch(/^No footprint/);
    expect((await kicadLibraryTool({ action: 'search', text: ' ' }, port)).isError).toBe(true);
  });

  it('searches the symbol libraries with kind symbol, and a lib id found works in add_part', async () => {
    const { port, library } = setup(OPA8_SYM);
    const out = await kicadLibraryTool({ action: 'search', kind: 'symbol', text: 'opa8' }, port);
    expect(out.isError).toBe(false);
    expect(out.label).toBe('kicad · search symbols "opa8"');
    expect(out.content).toContain('2 KiCad symbol(s) for "opa8"');
    expect(out.content).toContain('- Mine:OPA8\n- Mine:OPA8X');
    expect(out.content).not.toMatch(/OPA8_1_1|BUF9|SOIC/);
    expect((await kicadLibraryTool({ action: 'search', kind: 'symbol', text: 'NE555' }, port)).content).toMatch(/^No symbol of the 1 KiCad symbol library/);
    // the default is still footprints
    expect((await kicadLibraryTool({ action: 'search', text: 'opa8' }, port)).content).toMatch(/^No footprint/);
    const id = /- (Mine:\S+)/.exec(out.content)![1]!;
    const added = await kicadLibraryTool({ action: 'add_part', symbol: id }, port);
    expect(added.isError, added.content).toBe(false);
    expect(library.map((c) => c.id)).toEqual(['kicad:OPA8']);
  });

  it('says to update an older server that answers a symbol search with footprints', async () => {
    const { port } = setup(OPA8_SYM);
    const old = { ...port, search: async (text: string, limit: number) => searchFootprints(fakeKicad(cleanups).host, text, limit) };
    expect((await kicadLibraryTool({ action: 'search', kind: 'symbol', text: 'R_0603' }, old)).content).toMatch(/update it/);
  });

  it("shows a footprint's pads", async () => {
    const out = await kicadLibraryTool({ action: 'show', footprint: `Lib:${NAME}` }, setup().port);
    expect(out.isError).toBe(false);
    expect(out.content).toContain('(SMD)');
    expect(out.content).toMatch(/8 pads, closest centres 1\.27 mm apart; 7 × 1\.6 × 0\.55 mm rect; 1 × 1\.6 × 0\.55 mm round\./);
    expect(out.content).toContain('- 1 at (-2.5, -1.905) 1.6 × 0.55 rect');
    expect(out.content).not.toContain('Against');
    expect(out.detail).toBe('8 pads');
  });

  it('checks a footprint against a part on two boards without changing the design', async () => {
    const { k, port } = setup();
    const before = JSON.stringify(k.draftDesign());
    const clean = await kicadLibraryTool({ action: 'show', footprint: `Lib:${NAME}`, against: 'U7' }, port);
    expect(clean.isError).toBe(false);
    expect(clean.content).toContain(`Against ${card.id} (U7 (Main), U8 (LED board)), its datasheet package SOIC-8:`);
    expect(clean.content).toContain('Every pin has its pad and every pad is where the datasheet puts it.');
    expect(clean.content).toContain('So use_kicad_footprint takes it. The design is unchanged.');
    expect(clean.detail).toBe('fits');

    const moved = await kicadLibraryTool({ action: 'show', footprint: 'Lib:SOIC-8_Moved', against: card.id }, port);
    expect(moved.content).toMatch(/Errors:\n- Pad 3: KiCad has its centre at \(−3, 0\.635\) mm/);
    expect(moved.content).toMatch(/refuses it unless accept gives the reason/);
    expect(moved.detail).toBe('1 error(s)');
    expect(JSON.stringify(k.draftDesign())).toBe(before);
    expect(k.draftDesign().parts[card.id]!.kicad).toBeUndefined();
  });

  it('says why for an unknown footprint or component', async () => {
    const { port } = setup();
    const unknown = await kicadLibraryTool({ action: 'show', footprint: 'Lib:SOIC-9' }, port);
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toMatch(/has no footprint "SOIC-9"\. Closest: /);
    const nobody = await kicadLibraryTool({ action: 'show', footprint: `Lib:${NAME}`, against: 'U99' }, port);
    expect(nobody.isError).toBe(true);
    expect(nobody.content).toMatch(/Not checked: .*U99/);
  });

  it('says to connect the server where there is none, and to update an older one', async () => {
    const { port } = setup();
    const off = await kicadLibraryTool({ action: 'search', text: 'SOIC' }, { ...port, connected: () => false });
    expect(off).toMatchObject({ isError: true, content: KICAD_NO_SERVER });
    expect(KICAD_NO_SERVER).toMatch(/4k7 server, which is not connected/);
    const old = await kicadLibraryTool({ action: 'libraries' }, { ...port, libraries: async () => null });
    expect(old.content).toMatch(/update it/);
  });
  describe('add_part', () => {
    it('adds a part from a KiCad symbol with the footprint it names, usable on a design of two boards', async () => {
      const { k, library, port } = setup(OPA8_SYM);
      const out = await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA8' }, port);
      expect(out.isError, out.content).toBe(false);
      expect(out.content).toMatch(/^Added kicad:OPA8 to the library: Dual op-amp, "rail to rail"; 8 pins in 3 units \(A: Unit A, B: Unit B, C: Unit C\), footprint Lib:SOIC-8_3\.9x4\.9mm_P1\.27mm \(8 pads\), every pin with its pad\./);
      expect(out.content).toContain('1 OUTA (out), 2 INA- (in)');
      expect(out.content).toContain('design_edit add_part part: "kicad:OPA8"');
      expect(out.detail).toBe('kicad:OPA8, 8 pins');
      expect(library).toHaveLength(1);
      expect(library[0]!.kicad).toMatchObject({ symbol: { from: 'Mine:OPA8' }, footprint: { from: `Lib:${NAME}` } });
      expect(library[0]!.provenance.source).toBe('kicad');

      // placed on both boards, its pins connected; each board has its pads
      ok(k, [
        { op: 'add_part', part: 'kicad:OPA8', refdes: 'U9' },
        { op: 'add_part', part: 'kicad:OPA8', refdes: 'U10', sheet: 'LED' },
        { op: 'connect', pins: ['U10.1', 'U10.2'], net: 'FB' },
      ]);
      const d = k.draftDesign();
      expect(d.parts['kicad:OPA8']!.packageInfo?.pads).toHaveLength(8);
      for (const b of k.boardList()) {
        const refs = k.boardPlacement(b.id).parts.filter((x) => x.refdes === 'U9' || x.refdes === 'U10');
        expect(refs, b.name).toHaveLength(1);
        expect(refs[0]!.pads.map((x) => x.number).sort(), b.name).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
      }

      // once in the library, not again
      const again = await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA8' }, port);
      expect(again).toMatchObject({ isError: true, content: expect.stringMatching(/kicad:OPA8 is in the library already/) });
    });

    it('takes a footprint given by lib id or as a file, and a symbol given as a file', async () => {
      const { library, port } = setup(OPA8_SYM);
      expect((await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA8X', footprint: `Lib:${NAME}` }, port)).isError).toBe(false);
      const file = await kicadLibraryTool({ action: 'add_part', text: OPA8_SYM, name: 'OPA8', footprint_text: SOIC8 }, port);
      expect(file.isError, file.content).toBe(false);
      expect(library.map((c) => [c.id, c.kicad?.symbol?.from, c.kicad?.footprint?.from])).toEqual([
        ['kicad:OPA8X', 'Mine:OPA8X', `Lib:${NAME}`],
        ['kicad:OPA8', 'OPA8.kicad_sym', `${NAME}.kicad_mod`],
      ]);
    });

    it('refuses a symbol and footprint that disagree, naming the pins, and adds nothing', async () => {
      const { library, port } = setup(OPA8_SYM);
      const out = await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:BUF9', footprint: `Lib:${NAME}` }, port);
      expect(out.isError).toBe(true);
      expect(out.content).toMatch(/KiCad symbol BUF9 and footprint SOIC-8_3\.9x4\.9mm_P1\.27mm disagree: .*no pad for pin\(s\) 9\./);
      expect(library).toEqual([]);
    });

    it('says why for an unknown symbol, a footprint the symbol names that is not there, and bad input', async () => {
      const { port } = setup(OPA8_SYM);
      expect((await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA9' }, port)).content).toMatch(/KiCad symbol Mine:OPA9: KiCad library "Mine": no symbol "OPA9"\. Closest: OPA8/);
      const { port: p2 } = setup(OPA8_SYM.replace('Lib:SOIC-8_3.9x4.9mm_P1.27mm', 'Lib:SOIC-8_Wide'));
      expect((await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA8' }, p2)).content).toMatch(/KiCad footprint Lib:SOIC-8_Wide \(the symbol's Footprint property\): .*Give another with footprint\./);
      expect((await kicadLibraryTool({ action: 'add_part' }, port)).content).toMatch(/needs symbol .* or text/);
      expect((await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA8', footprint: 'Lib:x', footprint_text: SOIC8 }, port)).content).toMatch(/not both/);
    });

    it('says the server is needed where it is not connected', async () => {
      const { library, port } = setup(OPA8_SYM);
      const off = await kicadLibraryTool({ action: 'add_part', text: OPA8_SYM, name: 'OPA8', footprint_text: SOIC8 }, { ...port, connected: () => false });
      expect(off).toMatchObject({ isError: true, content: KICAD_NO_SERVER_PART });
      expect(library).toEqual([]);
    });

    it('lists the symbol libraries with the footprint libraries', async () => {
      const out = await kicadLibraryTool({ action: 'libraries' }, setup(OPA8_SYM).port);
      expect(out.content).toMatch(/1 symbol library \(for add_part symbol: "<Library>:<Symbol>"\):\n- Mine \(my symbols\) · .*Mine\.kicad_sym/);
      expect(out.detail).toBe('1 footprint library, 1 symbol library');
    });
  });
});
