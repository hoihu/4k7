import { afterEach, describe, expect, it } from 'vitest';
import { readFootprint, readSymbol, searchSymbols, type KicadHost } from '../../../tools/server/src/kicad.ts';
import { fakeKicad } from '../../../tools/server/test/kicad-fixture.ts';
import { ok, SOIC8, withOpamp } from '../../../packages/kernel/test/kicad-fixture.ts';
import { OPA8_SYM } from '../../../packages/parts/test/fixtures/kicad.ts';
import { getBuiltinPart, registerUserParts, unregisterUserPart } from '@4k7/parts';
import type { PartCard } from '@4k7/schema';
import { kicadLibraryTool, type KicadLibraryPort } from '../src/lib/kicadLibrary.ts';
import {
  addFromDialog,
  canAdd,
  errorLine,
  footprintFile,
  libIdError,
  NO_SERVER_PART_LINE,
  partRequest,
  previewKicadPart,
  suggestSymbols,
  symbolOnEnter,
  symbolsInFile,
  type FootprintChoice,
  type KicadPartPort,
} from '../src/lib/kicadPartDialog.ts';

/**
 * The Parts view's "From KiCad" dialog without the Svelte: a fake KiCad in a temp dir (symbol library Mine
 * with OPA8, OPA8X and BUF9; footprint library Lib with the SOIC-8) answered by the server's own functions,
 * and the part library as the app keeps it. See docs/design/kicad-import.md §3 (step 3f-2).
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const NAME = 'SOIC-8_3.9x4.9mm_P1.27mm';
const SYMBOL: FootprintChoice = { kind: 'symbol' };

function setup() {
  const { host } = fakeKicad(cleanups, { [`${NAME}.kicad_mod`]: SOIC8 }, OPA8_SYM);
  const k = withOpamp();
  const library: PartCard[] = [];
  const searches: string[] = [];
  const port = (h: KicadHost = host, connected = true): KicadLibraryPort & KicadPartPort => ({
    connected: () => connected,
    libraries: async () => null,
    search: async (text, limit, kind) => (searches.push(`${kind}:${text}`), kind === 'symbol' ? searchSymbols(h, text, limit) : null),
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
  return { k, library, searches, port: port(), offline: port(host, false) };
}

describe('the From KiCad dialog: input', () => {
  it('takes a lib id, and says how one is written otherwise', () => {
    expect(libIdError('Mine:OPA8')).toBeNull();
    expect(libIdError('')).toBeNull();
    expect(libIdError('OPA8')).toMatch(/<Library>:<Name>, e\.g\. Amplifier_Operational:LM358/);
    expect(libIdError('Lib:', 'footprint')).toMatch(/Package_SO:SOIC-8/);
  });

  it('lists the part symbols of a dropped .kicad_sym, without power symbols', () => {
    expect(symbolsInFile('mine.kicad_sym', OPA8_SYM)).toEqual({ file: 'mine.kicad_sym', text: OPA8_SYM, names: ['OPA8', 'OPA8X', 'BUF9'] });
    expect(symbolsInFile('a.kicad_mod', OPA8_SYM)).toEqual({ error: 'a.kicad_mod is not a KiCad symbol library (.kicad_sym).' });
    expect(symbolsInFile('x.kicad_sym', '(footprint "x")')).toMatchObject({ error: expect.stringMatching(/^x\.kicad_sym: /) });
    expect(footprintFile('a.kicad_sym', SOIC8)).toMatchObject({ error: expect.stringMatching(/not a KiCad footprint/) });
  });

  it('makes add_part input of the choices', () => {
    expect(partRequest({ symbol: ' Mine:OPA8 ' }, SYMBOL)).toEqual({ symbol: 'Mine:OPA8' });
    expect(partRequest({ symbol: 'Mine:OPA8' }, { kind: 'lib', id: `Lib:${NAME}` })).toEqual({ symbol: 'Mine:OPA8', footprint: `Lib:${NAME}` });
    expect(partRequest({ file: 'm.kicad_sym', text: OPA8_SYM, name: 'BUF9' }, { kind: 'file', file: 'f.kicad_mod', text: SOIC8 })).toEqual({ text: OPA8_SYM, name: 'BUF9', footprint_text: SOIC8 });
  });
});

describe('the From KiCad dialog: preview', () => {
  it('shows the pins with their units and the footprint the symbol names, and can add', async () => {
    const { port } = setup();
    const p = await previewKicadPart(port, { symbol: 'Mine:OPA8' }, SYMBOL);
    expect(p).toMatchObject({ state: 'add', symbol: 'OPA8', footprintProperty: `Lib:${NAME}`, footprint: `Lib:${NAME}`, error: '' });
    expect(p.pins.map((x) => `${x.number} ${x.name} ${x.type} ${x.unit}${x.noPad ? ' nopad' : ''}`)).toEqual([
      '1 OUTA out A', '2 INA- in A', '3 INA+ in A', '4 V- pwr_in C', '5 INB+ in B', '6 INB- in B', '7 OUTB out B', '8 V+ pwr_in C',
    ]);
    expect(p.card?.id).toBe('kicad:OPA8');
    expect(canAdd(p, true)).toBe(true);
    expect(canAdd(p, false)).toBe(false);
  });

  it('refuses a footprint that does not fit the symbol, naming the pins, and marks the pin without a pad', async () => {
    const { port } = setup();
    const p = await previewKicadPart(port, { symbol: 'Mine:BUF9' }, SYMBOL);
    expect(p.state).toBe('refused');
    expect(p.error).toMatch(/KiCad symbol BUF9 and footprint SOIC-8_3\.9x4\.9mm_P1\.27mm disagree: .*no pad for pin\(s\) 9\./);
    expect(p.pins.filter((x) => x.noPad).map((x) => x.number)).toEqual(['9']);
    expect(p.footprint).toBe(`Lib:${NAME}`);
    expect(canAdd(p, true)).toBe(false);
  });

  it('takes a symbol from a dropped file with a footprint by lib id or a dropped .kicad_mod', async () => {
    const { port } = setup();
    const file = { file: 'mine.kicad_sym', text: OPA8_SYM, name: 'OPA8X' };
    const byId = await previewKicadPart(port, file, { kind: 'lib', id: `Lib:${NAME}` });
    expect(byId).toMatchObject({ state: 'add', symbol: 'OPA8X', footprint: `Lib:${NAME}` });
    const dropped = footprintFile('SOIC.kicad_mod', SOIC8);
    if ('error' in dropped) throw new Error(dropped.error);
    const byFile = await previewKicadPart(port, file, dropped);
    expect(byFile).toMatchObject({ state: 'add', footprint: `${NAME}.kicad_mod` });
    expect(byFile.card?.kicad?.symbol?.from).toBe('OPA8X.kicad_sym');
  });

  it('says why for an unknown symbol or footprint, a part already in the library, and no server', async () => {
    const { port, offline, library } = setup();
    expect((await previewKicadPart(port, { symbol: 'Mine:OPA9' }, SYMBOL)).error).toMatch(/no symbol "OPA9"\. Closest: OPA8/);
    const fp = await previewKicadPart(port, { symbol: 'Mine:OPA8' }, { kind: 'lib', id: 'Lib:SOIC-9' });
    expect(fp).toMatchObject({ state: 'refused', symbol: 'OPA8', footprint: 'Lib:SOIC-9' });
    expect(fp.pins).toHaveLength(8);
    expect('card' in (await addFromDialog(port, { symbol: 'Mine:OPA8' }, SYMBOL))).toBe(true);
    const again = await previewKicadPart(port, { symbol: 'Mine:OPA8' }, SYMBOL);
    expect(again).toMatchObject({ state: 'refused', error: expect.stringMatching(/^kicad:OPA8 is in the library already/) });
    expect(again.pins).toHaveLength(8);

    const off = await previewKicadPart(offline, { file: 'mine.kicad_sym', text: OPA8_SYM, name: 'OPA8' }, SYMBOL);
    expect(off.state).toBe('refused');
    expect(errorLine(off)).toBe(NO_SERVER_PART_LINE);
    expect(off.pins).toHaveLength(8);
    expect(library).toHaveLength(1);
  });
});

describe('the From KiCad dialog: symbol suggestions', () => {
  it('offers the symbols holding every word typed, by lib id', async () => {
    const { port, searches } = setup();
    expect(await suggestSymbols(port, 'opa')).toEqual({ ids: ['Mine:OPA8', 'Mine:OPA8X'], note: '' });
    expect(await suggestSymbols(port, 'mine 9')).toEqual({ ids: ['Mine:BUF9'], note: '' });
    expect(await suggestSymbols(port, 'Mine', 1)).toEqual({ ids: ['Mine:BUF9'], note: '3 match; the first 1 shown. Add words to narrow them.' });
    expect(await suggestSymbols(port, 'LM358')).toEqual({ ids: [], note: expect.stringMatching(/^No symbol of your 1 KiCad symbol library holds every word/) });
    expect(searches).toEqual(['symbol:opa', 'symbol:mine 9', 'symbol:Mine', 'symbol:LM358']);
  });

  it('gives the same preview and card for a suggestion chosen as for the lib id typed', async () => {
    const { port } = setup();
    const r = await suggestSymbols(port, 'OPA8');
    if ('error' in r) throw new Error(r.error);
    const chosen = r.ids[0]!;
    expect(chosen).toBe('Mine:OPA8');
    const viaHit = await previewKicadPart(port, { symbol: chosen }, SYMBOL);
    expect(viaHit).toEqual(await previewKicadPart(port, { symbol: 'Mine:OPA8' }, SYMBOL));
    expect(viaHit.card?.id).toBe('kicad:OPA8');
  });

  it('takes on Enter the hit the text names, else the first hit, else the text', () => {
    expect(symbolOnEnter('opa', ['Mine:OPA8', 'Mine:OPA8X'])).toBe('Mine:OPA8');
    expect(symbolOnEnter(' mine:opa8x ', ['Mine:OPA8', 'Mine:OPA8X'])).toBe('Mine:OPA8X');
    expect(symbolOnEnter('Mine:OPA9', [])).toBe('Mine:OPA9');
  });

  it('asks nothing for an empty query or without the server, and says when the server is too old', async () => {
    const { port, offline, searches } = setup();
    expect(await suggestSymbols(port, '  ')).toEqual({ ids: [], note: '' });
    expect(await suggestSymbols(offline, 'OPA')).toEqual({ ids: [], note: '' });
    expect(searches).toEqual([]);
    const old = { ...port, search: async () => ({ query: 'OPA', footprints: [], total: 0, libraries: 1 }) };
    expect(await suggestSymbols(old, 'OPA')).toEqual({ error: expect.stringMatching(/does not search KiCad symbols: update it/) });
  });
});

describe('the From KiCad dialog: Add', () => {
  it("adds the same card as kicad_library add_part, placeable on a design of two boards", async () => {
    const viaTool = setup();
    expect((await kicadLibraryTool({ action: 'add_part', symbol: 'Mine:OPA8' }, viaTool.port)).isError).toBe(false);
    for (const c of cleanups.splice(0).reverse()) c();

    const { k, library, port } = setup();
    const added = await addFromDialog(port, { symbol: 'Mine:OPA8' }, SYMBOL);
    if ('error' in added) throw new Error(added.error);
    expect(library).toEqual([added.card]);
    expect(added.card).toEqual(viaTool.library[0]);

    ok(k, [
      { op: 'add_part', part: 'kicad:OPA8', refdes: 'U9' },
      { op: 'add_part', part: 'kicad:OPA8', refdes: 'U10', sheet: 'LED' },
    ]);
    for (const b of k.boardList()) {
      const refs = k.boardPlacement(b.id).parts.filter((x) => x.refdes === 'U9' || x.refdes === 'U10');
      expect(refs, b.name).toHaveLength(1);
      expect(refs[0]!.pads).toHaveLength(8);
    }
  });

  it('cannot add a mismatched footprint, nor without the server', async () => {
    const { library, port, offline } = setup();
    expect(await addFromDialog(port, { symbol: 'Mine:BUF9' }, SYMBOL)).toMatchObject({ error: expect.stringMatching(/disagree/) });
    expect(await addFromDialog(offline, { symbol: 'Mine:OPA8' }, SYMBOL)).toMatchObject({ error: expect.stringMatching(/not connected/) });
    expect(library).toEqual([]);
  });
});
