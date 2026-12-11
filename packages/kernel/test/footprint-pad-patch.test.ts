import { describe, expect, it } from 'vitest';
import type { LandPad, PartCard, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { twoBoards } from './fixtures.ts';

/**
 * edit_pads: change only some pads of a part's explicit land pattern (hoihu/4k7#387).
 * See docs/design/ops-api.md.
 */

/** A USB-C-like connector: 16 SMD signal pads and four drilled shell pads all numbered "17". */
const card = (id: string): PartCard => ({
  id,
  mpn: id,
  manufacturer: 'Acme',
  description: 'USB-C receptacle',
  category: 'connector',
  refPrefix: 'J',
  package: id,
  pins: Array.from({ length: 17 }, (_, i) => ({ number: String(i + 1), name: String(i + 1), type: 'passive' as const })),
  params: {},
  provenance: { source: 'datasheet' },
});

const pads: LandPad[] = [
  ...Array.from({ length: 16 }, (_, i) => ({ number: String(i + 1), x: -3.75 + i * 0.5, y: -3, w: 0.3, h: 1.1 })),
  { number: '17', x: -5.3, y: -2.5, w: 1.0, drill: 0.6 },
  { number: '17', x: 5.3, y: -2.5, w: 1.0, drill: 0.6 },
  { number: '17', x: -5.3, y: 1.5, w: 1.0, h: 2.0, slot: [0.6, 1.4] },
  { number: '17', x: 5.3, y: 1.5, w: 1.0, h: 2.0, slot: [0.6, 1.4] },
];
const mating = { face: 'bottom' as const, plug_mm: [8.4, 2.6] as [number, number] };

function ok(k: Kernel, ops: Transaction['ops']): void {
  const r = k.transact({ summary: 'x', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
}

/** twoBoards with the connector J4 on the main board and J5 (same part) on the LED board, footprint given. */
function withConnector(): Kernel {
  const k = twoBoards();
  const d = k.committedDesign();
  d.parts['acme:USBC'] = card('acme:USBC');
  k.load(d);
  ok(k, [
    { op: 'add_part', part: 'acme:USBC', refdes: 'J4' },
    { op: 'add_part', part: 'acme:USBC', refdes: 'J5', sheet: 'LED' },
    { op: 'set_footprint', ref: 'J4', name: 'USB-C-16P', pads, body_mm: [10.9, 7.3], height_mm: 3.2, mating },
  ]);
  k.accept();
  return k;
}

const info = (k: Kernel) => k.draftDesign().parts['acme:USBC']!.packageInfo!;

describe('edit_pads', () => {
  it('widens every pad of one number and leaves the rest of the footprint as it was', () => {
    const k = withConnector();
    const before = structuredClone(info(k));
    const r = k.transact({ summary: 'shell', ops: [{ op: 'edit_pads', ref: 'J4', pads: [{ number: '17', w: 1.1 }] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    const after = info(k);
    expect(after.pads!.slice(16).map((p) => p.w)).toEqual([1.1, 1.1, 1.1, 1.1]);
    expect(after.pads!.slice(16)).toEqual(before.pads!.slice(16).map((p) => ({ ...p, w: 1.1 })));
    expect(after.pads!.slice(0, 16)).toEqual(before.pads!.slice(0, 16));
    const { pads: _a, ...restAfter } = after;
    const { pads: _b, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore);
    expect(after.mating).toEqual(mating);
    expect(after.body_mm).toEqual([10.9, 7.3]);
  });

  it('changes one pad by its index', () => {
    const k = withConnector();
    const before = structuredClone(info(k));
    ok(k, [{ op: 'edit_pads', ref: 'J4', pads: [{ index: 3, h: 1.3, x: -2.2 }] }]);
    const after = info(k);
    expect(after.pads![3]).toEqual({ ...before.pads![3], h: 1.3, x: -2.2 });
    expect(after.pads!.filter((_, i) => i !== 3)).toEqual(before.pads!.filter((_, i) => i !== 3));
  });

  it('refuses an unknown pad number or index, and a field the pad does not have', () => {
    const k = withConnector();
    const refused = (p: Record<string, unknown>) => k.transact({ summary: 'x', ops: [{ op: 'edit_pads', ref: 'J4', pads: [p as never] }] }).rejection;
    expect(refused({ number: '18', w: 1.1 })).toMatchObject({ code: 'FOOTPRINT_INVALID', message: expect.stringContaining('no pad numbered "18"') });
    expect(refused({ index: 20, w: 1.1 })?.message).toContain('no pad at index 20');
    expect(refused({ number: '1', drill: 0.3 })?.message).toMatch(/has no round drill.*SMD/);
    expect(refused({ number: '17', slot: [0.6, 1.5] })?.message).toMatch(/has no slot/);
    expect(refused({ number: '17', w: 1.1, index: 2 })?.message).toMatch(/number or index/);
    expect(refused({ number: '17' })?.message).toMatch(/no field to change/);
    // validation as set_footprint: a ring smaller than its drill
    expect(refused({ number: '17', w: 0.5 })?.code).toBe('FOOTPRINT_INVALID');
    // a rotation is not a pad field
    expect(k.transact({ summary: 'x', ops: [{ op: 'edit_pads', ref: 'J4', pads: [{ number: '17', rot: 90 } as never] }] }).status).toBe('rejected');
    expect(info(k).pads).toEqual(pads.map((p) => expect.objectContaining(p)));
  });

  it('refuses a part with no explicit pads', () => {
    const k = withConnector();
    expect(k.transact({ summary: 'x', ops: [{ op: 'edit_pads', ref: 'U1', pads: [{ number: '1', w: 1 }] }] }).rejection?.message).toMatch(/no explicit pads/);
  });

  it('undoes and redoes', () => {
    const k = withConnector();
    ok(k, [{ op: 'edit_pads', ref: 'J4', pads: [{ number: '17', w: 1.1 }] }]);
    k.accept();
    expect(info(k).pads![16]!.w).toBe(1.1);
    k.undo();
    expect(info(k).pads![16]!.w).toBe(1.0);
    k.redo();
    expect(info(k).pads![16]!.w).toBe(1.1);
  });

  it('changes the part on the other board too', () => {
    const k = withConnector();
    const led = resolveBoard(k.draftDesign(), 'LED board').id;
    const shell = (board?: string, ref = 'J4') => (board ? k.board({}, board) : k.board()).parts.find((p) => p.refdes === ref)!.pads.filter((p) => p.number === '17');
    expect(shell(led, 'J5').map((p) => Math.min(p.w, p.h))).toEqual([1.0, 1.0, 1.0, 1.0]);
    const r = k.transact({ summary: 'shell', ops: [{ op: 'edit_pads', ref: 'J4', pads: [{ number: '17', w: 1.1 }] }] });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(r.results.map((e) => e.effect).join(' ')).toMatch(/J4, J5: 4 pads/);
    expect(shell(led, 'J5').map((p) => Math.min(p.w, p.h))).toEqual([1.1, 1.1, 1.1, 1.1]);
    expect(shell(undefined, 'J4').map((p) => Math.min(p.w, p.h))).toEqual([1.1, 1.1, 1.1, 1.1]);
  });
});
