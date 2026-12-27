import { afterEach, describe, expect, it } from 'vitest';
import type { ImportSources } from '@4k7/kernel';
import { resolveBoard } from '../../../packages/kernel/src/boards.ts';
import { readFootprint, searchFootprints, type KicadHost } from '../../../tools/server/src/kicad.ts';
import { fakeKicad } from '../../../tools/server/test/kicad-fixture.ts';
import { card, ok, SOIC8, withOpamp } from '../../../packages/kernel/test/kicad-fixture.ts';
import { canUse, checkPick, NO_SERVER_LINE, pickFromFile, pickFromLibrary, previewCard, searchKicad, useOp, useSummary, type KicadDialogPort, type KicadPick } from '../src/lib/kicadDialog.ts';

/**
 * The Parts view's KiCad footprint dialog without the Svelte: a fake KiCad in a temp dir answered by the
 * server's own functions, the op-amp acme:OPA8 on two boards (U7 on Main, U8 on the LED board), and the op the
 * Use button runs, transacted as the app does it (the lib id read into sources first, as App.readSources).
 * See docs/design/kicad-import.md §3 (step 3e).
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const NAME = 'SOIC-8_3.9x4.9mm_P1.27mm';
const ID = `Lib:${NAME}`;
const MOVED = SOIC8.replace('(at -2.5 0.635)', '(at -3.0 0.635)');
const WRONG = SOIC8.replace('(pad "8"', '(pad "9"');

function setup() {
  const { host } = fakeKicad(cleanups, { [`${NAME}.kicad_mod`]: SOIC8, 'SOIC-8_Moved.kicad_mod': MOVED });
  const k = withOpamp();
  const port = (h: KicadHost = host, connected = true): KicadDialogPort => ({
    connected: () => connected,
    search: async (text, limit) => searchFootprints(h, text, limit),
    footprint: async (id) => readFootprint(h, id),
    design: async () => k.draftDesign(),
  });
  /** What userEdit does: the lib id read through the server, the transaction by the user, committed. */
  const use = (op: NonNullable<ReturnType<typeof useOp>>) => {
    const sources: ImportSources = { projects: [], files: {}, kicad: op.footprint ? { [op.footprint]: readFootprint(host, op.footprint) } : {} };
    const r = k.transact({ summary: 'use', ops: [op] }, 'user', undefined, sources);
    if (r.status === 'ok') k.accept(undefined, 'user', 'use');
    return r;
  };
  return { k, port: port(), offline: port(host, false), use };
}

const pick = async (port: KicadDialogPort, id: string) => {
  const p = await pickFromLibrary(port, id);
  if ('error' in p) throw new Error(p.error);
  return p;
};

describe('the KiCad footprint dialog', () => {
  it('searches the libraries: query → lib ids, nothing for an empty query', async () => {
    const { port } = setup();
    const r = await searchKicad(port, 'soic-8 3.9x4.9');
    expect(r).toEqual({ ids: [ID], note: '1 match.' });
    const two = await searchKicad(port, 'SOIC', 1);
    expect(two).toMatchObject({ ids: [expect.stringMatching(/^Lib:SOIC-8/)], note: expect.stringMatching(/^2 match; the first 1 shown/) });
    expect(await searchKicad(port, '  ')).toEqual({ ids: [], note: '' });
    expect(await searchKicad(port, 'QFN-48')).toMatchObject({ ids: [], note: expect.stringMatching(/^No footprint of your 1 KiCad library/) });
  });

  it('says to connect the server for a search, and takes a dropped file without it', async () => {
    const { k, offline } = setup();
    expect(await searchKicad(offline, 'SOIC')).toEqual({ error: NO_SERVER_LINE });
    expect(await pickFromLibrary(offline, ID)).toEqual({ error: NO_SERVER_LINE });
    const file = pickFromFile('mine.kicad_mod', SOIC8) as KicadPick;
    expect(checkPick(k.draftDesign(), card.id, file).state).toBe('take');
    expect(pickFromFile('mine.kicad_sym', SOIC8)).toEqual({ error: expect.stringMatching(/not a KiCad footprint/) });
  });

  it('names the closest footprints for an unknown lib id', async () => {
    const r = await pickFromLibrary(setup().port, 'Lib:SOIC-9');
    expect(r).toEqual({ error: expect.stringMatching(/has no footprint "SOIC-9"\.\s*Closest: /) });
  });

  it('selection → verdict: a matching footprint is taken, with its preview', async () => {
    const { k, port } = setup();
    const c = checkPick(k.draftDesign(), card.id, await pick(port, ID));
    expect(c).toMatchObject({ state: 'take', errors: [], warnings: [], usedBy: 'U7 (Main), U8 (LED board)', checkedAgainst: 'SOIC-8' });
    expect(canUse(c, '')).toBe(true);
    expect(previewCard(card, c)).toMatchObject({ id: card.id, package: NAME, packageInfo: { pads: expect.any(Array) } });
    expect(previewCard(card, c)!.packageInfo!.pads).toHaveLength(8);
    expect(useOp(card.id, c, '')).toEqual({ op: 'use_kicad_footprint', part: card.id, footprint: ID });
    expect(useSummary(card.id, c)).toBe(`KiCad footprint ${ID} for ${card.id}`);
  });

  it('a moved pad needs a reason, which goes into accept', async () => {
    const { k, port } = setup();
    const c = checkPick(k.draftDesign(), card.id, await pick(port, 'Lib:SOIC-8_Moved'));
    expect(c.state).toBe('reason');
    expect(c.errors).toEqual([expect.stringMatching(/^Pad 3: KiCad has its centre at/)]);
    expect(canUse(c, '')).toBe(false);
    expect(canUse(c, ' ok ')).toBe(false);
    expect(useOp(card.id, c, '')).toBeNull();
    expect(useOp(card.id, c, ' datasheet p. 31 land pattern ')).toEqual({ op: 'use_kicad_footprint', part: card.id, footprint: 'Lib:SOIC-8_Moved', accept: 'datasheet p. 31 land pattern' });
  });

  it('refuses a pin error and a file that is not a footprint, whatever the reason', () => {
    const { k } = setup();
    const wrong = checkPick(k.draftDesign(), card.id, { file: 'w.kicad_mod', text: WRONG });
    expect(wrong.state).toBe('refused');
    expect(wrong.verdict).toMatch(/do not fit the part's pins/);
    expect(useOp(card.id, wrong, 'because I say so')).toBeNull();
    const junk = checkPick(k.draftDesign(), card.id, { file: 'j.kicad_mod', text: '(symbol "x")' });
    expect(junk).toMatchObject({ state: 'refused', mod: null, errors: [expect.stringMatching(/acme:OPA8/)] });
    expect(previewCard(card, junk)).toBeNull();
  });
});

describe('Use, on a design of two boards', () => {
  it('a lib id gives the same card as the op with text, and undo restores it', async () => {
    const { k, port, use } = setup();
    const before = structuredClone(k.draftDesign().parts[card.id]!);
    const op = useOp(card.id, checkPick(await port.design(), card.id, await pick(port, ID)), '')!;
    expect(use(op).status).toBe('ok');
    const byId = k.draftDesign().parts[card.id]!;
    expect(byId.kicad!.footprint!.from).toBe(ID);

    const k2 = withOpamp();
    ok(k2, [{ op: 'use_kicad_footprint', part: card.id, text: SOIC8 }]);
    const byText = k2.draftDesign().parts[card.id]!;
    const sameFrom = (c: typeof byId) => ({ ...c, kicad: { footprint: { ...c.kicad!.footprint!, from: '' } } });
    expect(sameFrom(byId)).toEqual(sameFrom(byText));

    expect(k.undo()).not.toBeNull();
    expect(k.draftDesign().parts[card.id]).toEqual(before);
  });

  it('a moved pad with its reason changes both components, once', async () => {
    const { k, port, use } = setup();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    const pad = (board: string | undefined, ref: string, n: string) => (board ? k.board({}, board) : k.board()).parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === n)!;
    const gap34 = (board: string | undefined, ref: string) => Math.hypot(pad(board, ref, '3').x - pad(board, ref, '4').x, pad(board, ref, '3').y - pad(board, ref, '4').y);
    const c = checkPick(await port.design(), card.id, await pick(port, 'Lib:SOIC-8_Moved'));
    const r = use(useOp(card.id, c, 'KiCad matches the land pattern on p. 31')!);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(r.results).toHaveLength(1);
    expect(r.results[0]!.effect).toMatch(/U7 \(Main\), U8 \(LED board\)/);
    expect(k.draftDesign().parts[card.id]!.kicad!.footprint!.accepted).toBe('KiCad matches the land pattern on p. 31');
    // KiCad's pad 3 is 0.5 mm out from pad 4's column: 1.27 mm down and 0.5 mm across, on both boards
    expect(gap34(undefined, 'U7')).toBeCloseTo(Math.hypot(1.27, 0.5), 3);
    expect(gap34(led, 'U8')).toBeCloseTo(Math.hypot(1.27, 0.5), 3);
  });
});
