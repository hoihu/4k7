import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

/** place says when a two-pin part's signal pad faces away from the pin it connects to (issue #404; docs/design/layout.md §18). */

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const part = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!;
const padOn = (b: BoardView, ref: string, net: string) => part(b, ref).pads.find((p) => b.netNames[p.netId!] === net)!;
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

/** Places `ref` 3 mm left of the pin at each of 0/90/180/270 and gives the effect and whether its pad on `net` is the nearer one. */
function turns(k: Kernel, ref: string, net: string, host: string, board?: string) {
  const view = () => k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
  const pin = padOn(view(), host, net);
  return [0, 90, 180, 270].map((rot) => {
    const effect = ok(k, [{ op: 'place', ref, x_mm: pin.x - 3, y_mm: pin.y, rot, ...(board ? { board } : {}) }]).results[0]!.effect;
    const b = view();
    const mine = padOn(b, ref, net);
    const other = part(b, ref).pads.find((p) => p !== mine)!;
    return { rot, effect, away: dist(mine, pin) - dist(other, pin) > 0.5, pin: `${host}.${pin.number}`, at: dist(mine, pin) };
  });
}

describe('place: a two-pin pad facing away from its pin', () => {
  it('drawn copper: the turn facing the pin says nothing, the turn away names pad, net, pin, distance and a better turn', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    const all = turns(k, 'C3', 'SS', 'U1');
    const away = all.filter((t) => t.away);
    expect(away.length).toBe(1);
    for (const t of all.filter((t) => !t.away)) expect(t.effect).not.toMatch(/faces away/);
    const [t] = away;
    const facing = all.reduce((a, b) => (b.at < a.at ? b : a));
    expect(t!.effect).toContain(`pad 1 (SS) faces away from ${t!.pin}, ${t!.at.toFixed(1)} mm; rot ${facing.rot} turns it toward the pin`);
    // the part stays where it was put
    const pin = padOn(k.board(), 'U1', 'SS');
    ok(k, [{ op: 'place', ref: 'C3', x_mm: pin.x - 3, y_mm: pin.y, rot: t!.rot }]);
    expect(part(k.board(), 'C3').rot).toBe(t!.rot);
  });

  it('router copper: says so exactly when the part ends up facing away', () => {
    const k = buck();
    const all = turns(k, 'C3', 'SS', 'U1');
    expect(all.some((t) => t.away)).toBe(true);
    for (const t of all) expect(/faces away/.test(t.effect)).toBe(t.away);
  });

  it('a part only on supply nets, one with no pin of its net near, and a part of more pads say nothing', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    for (const t of turns(k, 'C1', '+12V', 'J1')) expect(t.effect).not.toMatch(/faces away/);
    const b = k.board();
    const ss = padOn(b, 'U1', 'SS');
    const far = ok(k, [{ op: 'place', ref: 'C3', x_mm: ss.x + (ss.x > b.outline.w / 2 ? -25 : 25), y_mm: ss.y, rot: 0 }, { op: 'place', ref: 'C3', x_mm: ss.x + (ss.x > b.outline.w / 2 ? -25 : 25), y_mm: ss.y, rot: 180 }]);
    for (const r of far.results) expect(r.effect).not.toMatch(/faces away/);
    for (const rot of [0, 90, 180, 270]) expect(ok(k, [{ op: 'place', ref: 'U1', x_mm: 20, y_mm: 20, rot }]).results[0]!.effect).not.toMatch(/faces away/);
  });

  it('on the LED board of two: R4 beside D2', () => {
    const k = twoBoards();
    const board = 'LED board';
    ok(k, [{ op: 'set_copper_mode', board, mode: 'drawn', keep: false }]);
    const all = turns(k, 'R4', 'LED_A', 'D2', board);
    expect(all.filter((t) => t.away).length).toBe(1);
    for (const t of all) expect(/pad \d \(LED_A\) faces away from D2\.\w+/.test(t.effect)).toBe(t.away);
  });
});
