import { afterEach, describe, expect, it } from 'vitest';
import { discoverKicad, readFootprint, searchFootprints, type KicadHost } from '../../../tools/server/src/kicad.ts';
import { fakeKicad } from '../../../tools/server/test/kicad-fixture.ts';
import { card, SOIC8, withOpamp } from '../../../packages/kernel/test/kicad-fixture.ts';
import { KICAD_NO_SERVER, kicadLibraryTool, type KicadLibraryPort } from '../src/lib/kicadLibrary.ts';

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

/** The tool as the app wires it, with the server's answers taken straight from kicad.ts. */
function setup() {
  const { host } = fakeKicad(cleanups, { [`${NAME}.kicad_mod`]: SOIC8, 'SOIC-8_Moved.kicad_mod': MOVED });
  const k = withOpamp();
  const port = (h: KicadHost = host): KicadLibraryPort => ({
    connected: () => true,
    libraries: async () => discoverKicad(h),
    search: async (text, limit) => searchFootprints(h, text, limit),
    footprint: async (id) => readFootprint(h, id),
    design: async () => k.draftDesign(),
  });
  return { k, port: port() };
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
});
