import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BoardView, PartCard, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// The user's own layout rules (set_rule): assertions held on every board with the DRC, each break a
// RULE.* warning naming the rule and the part. Issue #414 (7), docs/design/layout.md.

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops: ops as never });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const rule = (b: BoardView, code: string, ref?: string) => b.diagnostics.filter((x) => x.code === code && (!ref || x.entities.includes(ref)));
const routed = (k: Kernel, board?: string) => {
  ok(k, [{ op: 'route', ...(board ? { board } : {}) }]);
  return k.board({}, board ? resolveBoard(k.draftDesign(), board).id : undefined);
};
/** n spots in a row beside a pad, on the side away from its part (as in bulk-cap-vias.test.ts). */
const beside = (k: Kernel, ref: string, num: string, n: number) => {
  const b = k.board();
  const part = b.parts.find((p) => p.refdes === ref)!;
  const pad = part.pads.find((q) => q.number === num)!;
  const off = b.rules.viaPad / 2 + b.rules.clearance + 0.05;
  const q = b.rules.viaPad + b.rules.clearance + 0.1;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return Array.from({ length: n }, (_, i) => {
    const along = (i - (n - 1) / 2) * q;
    return Math.abs(pad.y - part.y) > Math.abs(pad.x - part.x)
      ? { x_mm: r2(pad.x + along), y_mm: r2(pad.y + Math.sign(pad.y - part.y) * (pad.h / 2 + off)) }
      : { x_mm: r2(pad.x + Math.sign(pad.x - part.x) * (pad.w / 2 + off)), y_mm: r2(pad.y + along) };
  });
};
const CAP = [{ op: 'add_part', part: 'generic:CP', refdes: 'C11', params: { capacitance: '220uF', voltage: '10V' } }, { op: 'connect', pins: ['C11.1'], net: '+3V3' }, { op: 'connect', pins: ['C11.2'], net: 'GND' }];
const VIAS = { op: 'set_rule', kind: 'min_vias_per_pad', min_capacitance: '10uF', refs: ['C'], net: 'GND', count: 3, quote: 'caps ≥ 10 µF: 3 vias per pad' };

describe('RULE.MIN_VIAS_PER_PAD', () => {
  it('flags a cap ≥ 10 µF whose GND pad drops through one via, clears with three, and goes with the rule', () => {
    const k = buck();
    ok(k, [{ op: 'set_board', layers: 4 }, ...CAP]);
    expect(rule(routed(k), 'RULE.MIN_VIAS_PER_PAD')).toEqual([]);
    const r = ok(k, [VIAS]);
    const id = r.results[0]!.ids![0]!;
    expect(r.results[0]!.effect).toBe(`added rule ${id}: capacitors ≥ 10uF, C, pads on GND: ≥ 3 vias per pad to its plane`);
    expect(k.summary().rules).toEqual([{ id, rule: 'capacitors ≥ 10uF, C, pads on GND: ≥ 3 vias per pad to its plane' }]);
    const b = routed(k);
    const f = rule(b, 'RULE.MIN_VIAS_PER_PAD', 'C11');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'warning', entities: ['C11'] });
    expect(f[0]!.message).toMatch(new RegExp(`^C11\\.2 \\(GND\\) reaches the In1\\.Cu plane through 1 via of its own; rule ${id} \\(.*\\) asks for 3\\.`));
    // the buck's 10 µF C1 and 47 µF C2 too; its 100 nF, 10 nF and 6.8 nF caps are not held by the rule
    expect(rule(b, 'RULE.MIN_VIAS_PER_PAD').map((x) => x.message.split(' ')[0]).sort()).toEqual(['C1.2', 'C11.2', 'C2.2']);
    // three vias beside the pad clear it
    ok(k, [{ op: 'add_vias', kind: 'drop', ref: 'C11', pad: '2', at: beside(k, 'C11', '2', 3) }]);
    expect(rule(routed(k), 'RULE.MIN_VIAS_PER_PAD', 'C11')).toEqual([]);
  });

  it('is waivable, and silent once the rule is removed', () => {
    const k = buck();
    ok(k, [{ op: 'set_board', layers: 4 }, ...CAP]);
    const id = ok(k, [VIAS]).results[0]!.ids![0]!;
    expect(rule(routed(k), 'RULE.MIN_VIAS_PER_PAD', 'C11')).toHaveLength(1);
    ok(k, [{ op: 'add_waiver', code: 'RULE.MIN_VIAS_PER_PAD', entities: ['C11'], reason: 'a test of waiving a user rule' }]);
    expect(rule(k.board(), 'RULE.MIN_VIAS_PER_PAD', 'C11')[0]?.waivedBy).toBeDefined();
    ok(k, [{ op: 'remove_rule', id }]);
    expect(rule(k.board(), 'RULE.MIN_VIAS_PER_PAD')).toEqual([]);
    expect(k.draftDesign().rules).toBeUndefined();
    expect(k.transact({ summary: 'test', ops: [{ op: 'remove_rule', id }] }).status).toBe('rejected');
    expect(k.transact({ summary: 'test', ops: [{ op: 'set_rule', kind: 'min_vias_per_pad' }] }).status).toBe('rejected');
  });

  it('holds on each board of a design of two', () => {
    const k = twoBoards();
    ok(k, [{ op: 'set_board', board: 'LED board', layers: 4 }, ...CAP.map((o) => (o.op === 'add_part' ? { ...o, sheet: 'LED' } : o)), VIAS]);
    const led = routed(k, 'LED board');
    expect(rule(led, 'RULE.MIN_VIAS_PER_PAD', 'C11')).toHaveLength(1);
    // the buck's 47 µF C2 is on the other board: not named on this one
    expect(rule(led, 'RULE.MIN_VIAS_PER_PAD', 'C2')).toEqual([]);
    expect(rule(k.board(), 'RULE.MIN_VIAS_PER_PAD', 'C11')).toEqual([]);
  });
});

/** Q1 (SOIC-8, pin 4 at 15.3, 11.91, pad 1.3 × 0.7: long along x) and R1, drawn copper; a track R1.1 → Q1.4 through `via`. */
const cards = JSON.parse(readFileSync(new URL('./usbc-vbus.json', import.meta.url), 'utf8')) as Record<string, PartCard>;
function entry(via: [number, number][], ops: Transaction['ops'] = [{ op: 'set_rule', kind: 'track_entry_long_axis', refs: ['Q'] }]) {
  const k = new Kernel();
  const d = k.committedDesign();
  d.parts['alpha:AO4407A'] = cards['alpha:AO4407A']!;
  k.load(d);
  ok(k, [
    { op: 'set_board', width_mm: 30, height_mm: 20, layers: 2 },
    { op: 'add_part', part: 'alpha:AO4407A', refdes: 'Q1' },
    { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '10k' } },
    { op: 'connect', pins: ['Q1.4', 'R1.1'], net: 'GATE' },
    { op: 'place', ref: 'Q1', x_mm: 18, y_mm: 10, rot: 0 },
    { op: 'place', ref: 'R1', x_mm: 8, y_mm: 16, rot: 180 },
    { op: 'set_copper_mode', mode: 'drawn', keep: false },
    ...ops,
  ]);
  const r = ok(k, [{ op: 'draw_track', from: 'R1.1', to: 'Q1.4', via }]);
  return { k, b: k.board(), effect: r.results[0]!.effect };
}

describe('RULE.TRACK_ENTRY_LONG_AXIS', () => {
  it('flags a track into a pad through its long side, in the draw\'s check and the DRC; along the long axis is clear', () => {
    const side = entry([[15.3, 16]]);
    const f = rule(side.b, 'RULE.TRACK_ENTRY_LONG_AXIS', 'Q1');
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toMatch(/^Track t\w+ \(GATE, F\.Cu\) comes into Q1\.4 \(1\.3 × 0\.699 mm\) through its long side at 15\.3, 12\.26; rule rule_\w+ \(Q: tracks enter pads along the long axis\)/);
    expect(side.effect).toContain('RULE.TRACK_ENTRY_LONG_AXIS');
    const along = entry([[11, 16], [11, 11.91]]);
    expect(rule(along.b, 'RULE.TRACK_ENTRY_LONG_AXIS')).toEqual([]);
    // R1 is not held by the rule (Q only), and no rule: no finding
    expect(rule(entry([[15.3, 16]], []).b, 'RULE.TRACK_ENTRY_LONG_AXIS')).toEqual([]);
  });

  it('is silent once the rule is removed', () => {
    const { k, b } = entry([[15.3, 16]]);
    const id = k.draftDesign().rules && Object.keys(k.draftDesign().rules!)[0]!;
    expect(rule(b, 'RULE.TRACK_ENTRY_LONG_AXIS')).toHaveLength(1);
    ok(k, [{ op: 'remove_rule', id }]);
    expect(rule(k.board(), 'RULE.TRACK_ENTRY_LONG_AXIS')).toEqual([]);
  });
});
