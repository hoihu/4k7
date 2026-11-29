import { describe, expect, it } from 'vitest';
import { fabPresets } from '@4k7/schema';
import type { Design } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// The via ring (pad − drill) / 2 against the fab profile's viaRing, on top of the no-profile floor (viaring.test.ts).
const ops = (k: Kernel, ...o: unknown[]) => k.transact({ summary: 'via ring', ops: o as never });
const ringDiags = (k: Kernel, board?: string) => k.board({}, board && resolveBoard(k.draftDesign(), board).id).diagnostics.filter((x) => x.code === 'DRC.FAB_VIA_RING');
// a house stricter than JLCPCB: a via ring of 0.1 mm (pad ≥ drill + 0.2)
const STRICT = { op: 'set_fab_profile', house: 'Acme Boards', tier: 'standard', source_url: 'https://acme.example/capabilities', limits: { track_mm: 0.1, clearance_mm: 0.1, via_drill_mm: 0.2, via_pad_mm: 0.4, via_ring_mm: 0.1 } };
const jlc4 = () => {
  const k = buck();
  expect(ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }).status).toBe('ok');
  return k;
};

describe('the via ring against the fab profile', () => {
  it('JLCPCB presets carry the published numbers', () => {
    // https://jlcpcb.com/capabilities/pcb-capabilities, read 2026-11-29: via diameter 0.1 mm (0.15 preferred) larger
    // than the hole; multilayer 1 oz PTH ring 0.15 absolute minimum, 0.20 recommended; 4-layer max 663 × 593 mm
    const p = (id: string) => fabPresets().find((x) => x.id === id)!;
    for (const id of ['jlcpcb/2l-1oz', 'jlcpcb/2l-2oz', 'jlcpcb/4l-1oz', 'jlcpcb/4l-2oz']) expect(p(id).limits.viaRing, id).toBe(0.05);
    expect(p('jlcpcb/4l-1oz').limits).toMatchObject({ annularRing: 0.15, maxBoard: [663, 593] });
    expect(p('jlcpcb/2l-1oz').limits).toMatchObject({ annularRing: 0.18, maxBoard: [670, 600] });
    expect(p('jlcpcb/4l-2oz').limits).toMatchObject({ annularRing: 0.254, maxBoard: [663, 593] });
    expect(p('jlcpcb/4l-1oz').source.checked).toBe('2026-11-29');
  });

  it('flags every via of a 4-layer JLCPCB board whose ring is too thin, naming via and net, measured and required', () => {
    // the bug's 0.5 / 0.55 via: refused when drawn since #286, so it comes in with a design saved before
    const k = jlc4();
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
    expect(ringDiags(k)).toEqual([]);
    const d = k.draftDesign();
    const m = new Kernel();
    const b = d.board!;
    m.load({ ...d, board: { ...b, drawn: { ...b.drawn!, vias: b.drawn!.vias.map((v) => ({ ...v, drill: 0.5, pad: 0.55 })) } } } as Design);
    const [x, ...rest] = ringDiags(m);
    expect(rest).toEqual([]);
    expect(x).toMatchObject({ severity: 'error', entities: ['v1'] });
    expect(x!.message).toMatch(/v1 \(\+3V3\).*0\.025 mm.*JLCPCB.*0\.05 mm/);
  });

  it('set_board refuses via rules below a profile\'s ring, and takes them without a profile', () => {
    const k = buck();
    expect(ops(k, STRICT).status).toBe('ok');
    // 0.3 / 0.45 passes the 0.1 mm floor but leaves a 0.075 mm ring
    const r = ops(k, { op: 'set_board', via_drill_mm: 0.3, via_pad_mm: 0.45 });
    expect(r.status).toBe('rejected');
    expect(r.rejection).toMatchObject({ code: 'FAB_LIMIT' });
    expect(r.rejection!.message).toMatch(/0\.075 mm.*Acme Boards.*0\.1 mm.*via_pad_mm at least 0\.5 mm/);
    expect(ops(k, { op: 'set_board', via_drill_mm: 0.3, via_pad_mm: 0.5 }).status).toBe('ok');
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3', drill_mm: 0.3, size_mm: 0.45 }).status).toBe('rejected');
    expect(ops(k, { op: 'add_vias', kind: 'points', net: '+3V3', at: [[21.8, 3]], drill_mm: 0.3, size_mm: 0.45 }).status).toBe('rejected');
    const n = buck();
    expect(ops(n, { op: 'set_board', via_drill_mm: 0.3, via_pad_mm: 0.45 }).status).toBe('ok');
    expect(ops(n, { op: 'set_board', via_pad_mm: 0.35 }).status).toBe('rejected'); // the floor still holds
  });

  it('gives no finding for the default rules on a routed 4-layer JLCPCB board', () => {
    const k = jlc4();
    expect(ops(k, { op: 'route' }).status).toBe('ok');
    expect(k.board().vias.length).toBeGreaterThan(0);
    expect(ringDiags(k)).toEqual([]);
  });

  it('holds per board: the second board\'s own profile', () => {
    const k = twoBoards();
    expect(ops(k, { ...STRICT, board: 'LED board' }).status).toBe('ok');
    expect(ops(k, { op: 'set_board', board: 'LED board', via_drill_mm: 0.3, via_pad_mm: 0.45 }).status).toBe('rejected');
    expect(ops(k, { op: 'set_board', board: 'Main', via_drill_mm: 0.3, via_pad_mm: 0.45 }).status).toBe('ok');
    expect(ops(k, { op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }, { op: 'draw_via', board: 'LED board', at: [3, 3], net: 'GND', drill_mm: 0.3, size_mm: 0.5 })).toMatchObject({ status: 'ok' });
    const d = k.draftDesign();
    const id = resolveBoard(d, 'LED board').id;
    const b2 = d.boards![id]!;
    const s = b2.settings!;
    const m = new Kernel();
    m.load({ ...d, boards: { ...d.boards, [id]: { ...b2, settings: { ...s, drawn: { ...s.drawn!, vias: s.drawn!.vias.map((v) => ({ ...v, pad: 0.45 })) } } } } } as Design);
    expect(ringDiags(m, 'Main')).toEqual([]);
    const [x] = ringDiags(m, 'LED board');
    expect(x!.message).toMatch(/\(GND\).*0\.075 mm.*Acme Boards.*0\.1 mm/);
  });
});
