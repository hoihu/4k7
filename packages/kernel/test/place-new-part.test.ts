import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// Issue #469: in one transaction a part is removed, a new one added, connected and placed at the old
// centre. The placer first puts the new part somewhere; copper of the user's that merely lay on its
// pads there must not follow it to where it is placed. See docs/design/layout.md (Parts and copper).
const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  return r;
};
const part = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!;

interface Case {
  make: () => Kernel;
  board?: string;
  old: string;
  add: { part: string; refdes: string; params?: Record<string, string>; sheet?: string };
  /** The new part's pins, its net each (the old part's). */
  pins: [string, string][];
  /** The net of the track laid on the new part's first-placed pad, and that pin. */
  net: string;
  pin: string;
}

function swapOps(c: Case, at: { x: number; y: number }, place = true): unknown[] {
  const bd = c.board ? { board: c.board } : {};
  return [
    { op: 'remove', ref: c.old },
    { op: 'add_part', ...c.add },
    ...c.pins.map(([pin, net]) => ({ op: 'connect', pins: [`${c.add.refdes}.${pin}`], net })),
    ...(place ? [{ op: 'place', ref: c.add.refdes, x_mm: at.x, y_mm: at.y, lock: true, ...bd }] : []),
  ];
}

function drawnKernel(c: Case): { k: Kernel; id?: string } {
  const k = c.make();
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false, ...(c.board ? { board: c.board } : {}) }]);
  return { k, ...(c.board ? { id: resolveBoard(k.draftDesign(), c.board).id } : {}) };
}

function replaced(c: Case) {
  // where the placer puts the new part (and its pad) when it is only added: the same kernel, run once to see
  const probe = drawnKernel(c);
  const old = part(probe.k.board({}, probe.id), c.old);
  ok(probe.k, swapOps(c, old, false));
  const auto = part(probe.k.board({}, probe.id), c.add.refdes);
  expect(Math.hypot(auto.x - old.x, auto.y - old.y)).toBeGreaterThan(0.1);
  const pad = auto.pads.find((q) => q.number === c.pin)!;
  // a track of the user's, ending on that pad (just off its centre, so not anchored to it)
  const { k, id } = drawnKernel(c);
  const bd = c.board ? { board: c.board } : {};
  ok(k, [{ op: 'draw_track', net: c.net, from: [pad.x + 0.1, pad.y], to: [pad.x + 0.1, pad.y + 4], ...bd }]);
  const t0 = k.board({}, id).drawn!.tracks[0]!;
  const shorts0 = k.board({}, id).diagnostics.filter((x) => x.code === 'DRC.SHORT' && x.entities.includes(t0.id)).length;
  const r = ok(k, swapOps(c, old));
  const b = k.board({}, id);
  return { r, b, t0, t: b.drawn!.tracks.find((t) => t.id === t0.id)!, shorts0, placed: part(b, c.add.refdes), old };
}

const onBuck: Case = {
  make: () => buck(),
  old: 'C3',
  add: { part: 'generic:C', refdes: 'C9', params: { capacitance: '10nF', voltage: '16V' } },
  pins: [['1', 'SS'], ['2', 'GND']],
  net: 'GND',
  pin: '2',
};

describe('a part added and placed in one transaction drags no copper (#469)', () => {
  it('the user\'s track on its first-placed pad stays as drawn, with no new short', () => {
    const { r, t0, t, b, shorts0, placed, old } = replaced(onBuck);
    expect([placed.x, placed.y]).toEqual([old.x, old.y]);
    expect(t.pts).toEqual(t0.pts);
    expect(r.results.at(-1)!.effect).not.toMatch(/followed/);
    expect(b.diagnostics.filter((x) => x.code === 'DRC.SHORT' && x.entities.includes(t.id))).toHaveLength(shorts0);
  });

  it('on the second board of a two-board design too', () => {
    const { t0, t, placed, old } = replaced({
      make: twoBoards,
      board: 'LED board',
      old: 'R4',
      add: { part: 'generic:R', refdes: 'R5', params: { resistance: '1k' }, sheet: 'LED' },
      pins: [['1', '+3V3'], ['2', 'LED_A']],
      net: '+3V3',
      pin: '1',
    });
    expect([placed.x, placed.y]).toEqual([old.x, old.y]);
    expect(t.pts).toEqual(t0.pts);
  });

  it('a part that was on the board before still takes the copper on its pads along', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    const c3 = part(k.board(), 'C3');
    const pad = c3.pads.find((q) => q.number === '2')!;
    ok(k, [{ op: 'draw_track', net: 'GND', from: [pad.x + 0.1, pad.y], to: [pad.x + 0.1, pad.y + 4] }]);
    const t0 = k.board().drawn!.tracks[0]!;
    const r = ok(k, [{ op: 'place', ref: 'C3', x_mm: c3.x + 0.6, y_mm: c3.y, lock: true }]);
    expect(r.results[0]!.effect).toMatch(/drawn copper followed C3/);
    expect(k.board().drawn!.tracks[0]!.pts.slice(0, 2)).toEqual([Math.round((t0.pts[0]! + 0.6) * 1000) / 1000, t0.pts[1]!]);
  });
});
