/**
 * merge_nets (issue #492): a regulator taken out, its output net joins its input's with everything
 * that hangs on it: pins, drawn copper, drop vias, planes, labels, attributes, references. See
 * docs/design/ops-api.md (merge_nets).
 */
import { describe, expect, it } from 'vitest';
import { FIRST_BOARD, type BoardSettings, type Design, type Transaction } from '@4k7/schema';
import type { Kernel } from '../src/index.ts';
import { settingsOf } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  return r;
};
const idOf = (d: Design, name: string) => Object.values(d.nets).find((n) => n.name === name)?.id;

/** Every net id the board settings name: copper, via groups, planes, holes, impedance rules, laid and locked copper. */
function netIdsOn(s: BoardSettings | undefined): Set<string> {
  const ids = new Set<string>();
  if (!s) return ids;
  for (const t of s.drawn?.tracks ?? []) ids.add(t.netId);
  for (const v of s.drawn?.vias ?? []) ids.add(v.netId);
  for (const g of s.vias ?? []) (ids.add(g.netId), g.along && ids.add(g.along));
  for (const p of s.planes ?? []) ids.add(p.netId);
  for (const h of s.holes ?? []) if (h.netId) ids.add(h.netId);
  for (const r of s.impedance ?? []) for (const n of r.nets) ids.add(n);
  for (const t of s.laid ?? []) ids.add(t.netId);
  for (const l of s.locked ?? []) ids.add(l.netId);
  return ids;
}

/** Drop vias beside a pad, clear of it (as board.test.ts places them). */
function beside(k: Kernel, ref: string, num: string, n: number) {
  const b = k.board();
  const part = b.parts.find((p) => p.refdes === ref)!;
  const pad = part.pads.find((q) => q.number === num)!;
  const off = b.rules.viaPad / 2 + b.rules.clearance + 0.05;
  const q = b.rules.viaPad + b.rules.clearance + 0.1;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return Array.from({ length: n }, (_, i) => {
    const along = (i - (n - 1) / 2) * q;
    return pad.w > pad.h
      ? { x_mm: r2(pad.x + along), y_mm: r2(pad.y + Math.sign(pad.y - part.y) * (pad.h / 2 + off)) }
      : { x_mm: r2(pad.x + Math.sign(pad.x - part.x) * (pad.w / 2 + off)), y_mm: r2(pad.y + along) };
  });
}

/**
 * The buck on 4 layers with the copper drawn: +3V3 (its output) fills In2.Cu and drops onto it from
 * C2.1 through drop vias, +12V (its input) has an area plane on In2.Cu under J1, and both carry
 * attributes, a waiver and a spec item of their own.
 */
function laidOut(): Kernel {
  const k = buck();
  ok(k, [
    { op: 'set_board', layers: 4 },
    { op: 'set_plane', layer: 'In1.Cu', net: 'GND' },
    { op: 'set_plane', layer: 'In2.Cu', net: '+3V3' },
    { op: 'set_plane', layer: 'In2.Cu', net: '+12V', under: ['J1'] },
    { op: 'set_net', net: '+3V3', track_mm: 0.6, loads: [{ pin: 'C2.1', amps: 1 }] },
    { op: 'set_net', net: '+12V', max_current: 1.5 },
  ]);
  // (the first spot beside L1.2 or C2.1 the drop's checks take)
  const tries = [beside(k, 'C2', '1', 2), beside(k, 'C2', '1', 1), beside(k, 'L1', '2', 2), beside(k, 'L1', '2', 1)];
  const drop = tries.map((at) => [{ op: 'add_vias' as const, kind: 'drop' as const, ref: at === tries[2] || at === tries[3] ? 'L1' : 'C2', pad: at === tries[2] || at === tries[3] ? '2' : '1', at }]);
  if (!drop.some((ops) => k.transact({ summary: 'drop', ops }).status === 'ok')) throw new Error('no drop vias fit');
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
  ok(k, [{ op: 'route' }]);
  ok(k, [
    // (the sheet's drawing becomes a stored one, labels and supply symbols with it)
    { op: 'place_symbol', ref: 'U1', page: 1, x: 4000, y: 4000 },
    { op: 'add_waiver', code: 'SEM.TEST', entities: ['net:+3V3'], reason: 'a waiver naming the net' },
    { op: 'specify', text: 'The output is 3.3 V', quote: 'a 3.3 V rail', verify: [{ kind: 'measure', of: 'net.voltage', net: '+3V3', min: 3.2, max: 3.4 }] },
  ]);
  k.accept();
  return k;
}

describe('merge_nets', () => {
  it('takes a regulator\'s output net into its input net with its copper, drop vias, plane and labels; undoes as one step', () => {
    const k = laidOut();
    const before = k.draftDesign();
    const out = idOf(before, '+3V3')!;
    const vin = idOf(before, '+12V')!;
    const s0 = settingsOf(before, FIRST_BOARD)!;
    expect(s0.drawn!.tracks.some((t) => t.netId === out)).toBe(true);
    expect(s0.vias!.some((g) => g.netId === out && g.kind === 'drop')).toBe(true);
    const outTracks = s0.drawn!.tracks.filter((t) => t.netId === out).length;

    const r = ok(k, [
      { op: 'remove', ref: 'U1' },
      { op: 'merge_nets', from: '+3V3', into: '+12V' },
    ]);
    const effect = r.results.find((x) => x.op === 'merge_nets')!.effect;
    expect(effect).toContain('merged +3V3 into +12V');
    expect(effect).toMatch(/\d+ pins/);
    expect(effect).toContain(`${outTracks} track`);
    expect(effect).toContain('1 via group');
    // In2.Cu: +3V3's full plane stays, as +12V's; +12V's area plane under J1 is inside it now
    expect(effect).toContain("In2.Cu: +3V3's full plane kept as +12V's, +12V's area plane there dropped");
    // the attributes that differed, +12V's kept, and the loads that came along
    expect(effect).toContain('track_mm unset (+3V3: 0.6 mm)');
    expect(effect).toContain('max_current 1.5 A (+3V3: 2 A)');
    expect(effect).toContain('voltage 12 V (+3V3: 3.3 V)');
    expect(effect).toContain("1 load of +3V3 now +12V's");
    expect(effect).toContain('1 waiver');
    expect(effect).toContain('1 spec item');

    const d = k.draftDesign();
    expect(idOf(d, '+3V3')).toBeUndefined();
    const s = settingsOf(d, FIRST_BOARD)!;
    // nothing left on the net that went
    expect(netIdsOn(s).has(out)).toBe(false);
    expect(s.drawn!.tracks.filter((t) => t.netId === vin).length).toBeGreaterThanOrEqual(outTracks);
    expect(s.planes).toEqual(expect.arrayContaining([{ netId: vin, layer: 'In2.Cu' }]));
    expect(s.planes!.filter((p) => p.layer === 'In2.Cu')).toHaveLength(1);
    expect(s.vias!.find((g) => g.kind === 'drop')!.netId).toBe(vin);
    expect(d.nets[vin]!.attrs).toMatchObject({ maxCurrent: 1.5, external: true, voltage: 12 });
    expect(d.nets[vin]!.attrs.trackWidth).toBeUndefined();
    expect(d.nets[vin]!.attrs.loads).toEqual([expect.objectContaining({ amps: 1 })]);
    expect(Object.values(d.components).flatMap((c) => Object.values(c.pins))).not.toContain(out);
    expect(Object.values(d.waivers).flatMap((w) => w.entities)).toContain('net:+12V');
    const verify = Object.values(d.spec!)[0]!.verify[0]!;
    expect(verify).toMatchObject({ kind: 'measure', net: vin });

    // the board: no short between the two (they are one net), nothing on a net that is gone
    const b = k.board();
    expect(Object.values(b.netNames)).not.toContain('+3V3');
    expect(b.diagnostics.filter((x) => x.code === 'DRC.SHORT')).toEqual([]);
    expect(r.introduced.filter((x) => x.code === 'DRC.SHORT')).toEqual([]);
    expect(k.diagnostics().filter((x) => x.message.includes('+3V3') || x.entities.includes('net:+3V3'))).toEqual([]);
    // the stored drawing shows +12V where +3V3 was
    const drawn = Object.values(before.drawing!).flatMap((sd) => sd.labels.filter((l) => l.netId === out)).length;
    expect(drawn).toBeGreaterThan(0);
    expect(effect).toContain(`${drawn} schematic label`);
    expect(Object.values(d.drawing!).flatMap((sd) => [...sd.labels, ...sd.wires].map((x) => x.netId))).not.toContain(out);
    const texts = k.state().view.sheets.flatMap((sh) => sh.labels.map((l) => l.text));
    expect(texts).not.toContain('+3V3');
    expect(texts).toContain('+12V');

    // one step back
    k.accept();
    k.undo();
    const back = k.draftDesign();
    expect(back.nets).toEqual(before.nets);
    expect(settingsOf(back, FIRST_BOARD)).toEqual(s0);
    expect(back.components).toEqual(before.components);
  });

  it('says the router\'s copper needs routing again', () => {
    const k = buck();
    ok(k, [{ op: 'route' }]);
    const r = ok(k, [{ op: 'merge_nets', from: 'SS', into: 'COMP' }]);
    expect(r.results[0]!.effect).toContain("the router's copper was routed for the nets before: route again");
  });

  it('an automatic net that connect joins into a named one takes its drawn copper along', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    ok(k, [{ op: 'route' }]);
    const d0 = k.draftDesign();
    const auto = Object.values(d0.nets).find((n) => /^N\$/.test(n.name))!;
    expect(settingsOf(d0, FIRST_BOARD)!.drawn!.tracks.some((t) => t.netId === auto.id)).toBe(true);
    ok(k, [{ op: 'connect', pins: ['C5.1'], net: 'COMP' }]);
    const d = k.draftDesign();
    expect(d.nets[auto.id]).toBeUndefined();
    expect(netIdsOn(settingsOf(d, FIRST_BOARD)).has(auto.id)).toBe(false);
  });

  it('refuses the same net twice and an unknown net, with the names it has', () => {
    const k = buck();
    const same = k.transact({ summary: 'x', ops: [{ op: 'merge_nets', from: '+3V3', into: '+3v3' }] });
    expect(same.status).toBe('rejected');
    expect(same.rejection).toMatchObject({ code: 'INVALID_OP' });
    const unknown = k.transact({ summary: 'x', ops: [{ op: 'merge_nets', from: '+3V0', into: '+12V' }] });
    expect(unknown.rejection).toMatchObject({ code: 'NET_UNKNOWN' });
    expect(unknown.rejection!.candidates).toContain('+3V3');
    const into = k.transact({ summary: 'x', ops: [{ op: 'merge_nets', from: '+3V3', into: 'VBUS' }] });
    expect(into.rejection).toMatchObject({ code: 'NET_UNKNOWN' });
  });

  it('connect and set_net rename point at it where a named net is taken', () => {
    const k = buck();
    const c = k.transact({ summary: 'x', ops: [{ op: 'connect', pins: ['C2.1'], net: '+12V' }] });
    expect(c.rejection).toMatchObject({ code: 'PIN_ALREADY_CONNECTED' });
    expect(c.rejection!.message).toContain('merge_nets { from: "+3V3", into: "+12V" }');
    expect(c.rejection!.fixHints).toContainEqual({ op: 'merge_nets', from: '+3V3', into: '+12V' });
    const n = k.transact({ summary: 'x', ops: [{ op: 'set_net', net: '+3V3', rename: '+12V' }] });
    expect(n.rejection).toMatchObject({ code: 'NET_NAME_TAKEN' });
    expect(n.rejection!.fixHints).toEqual([{ op: 'merge_nets', from: '+3V3', into: '+12V' }]);
  });

  it('drops an impedance rule that would pair a net with itself and keeps the target\'s own', () => {
    const k = buck();
    ok(k, [
      { op: 'set_board', layers: 4 },
      { op: 'set_impedance', nets: ['SS', 'COMP'], ohms: 90 },
      { op: 'set_impedance', nets: ['FB'], ohms: 50 },
      { op: 'set_impedance', nets: ['BOOT'], ohms: 50 },
    ]);
    const r = ok(k, [{ op: 'merge_nets', from: 'SS', into: 'COMP' }, { op: 'merge_nets', from: 'BOOT', into: 'FB' }]);
    const [a, b] = r.results.map((x) => x.effect);
    expect(a).toMatch(/Z\d+ \(the pair SS \/ COMP\) dropped: a pair of one net/);
    expect(b).toMatch(/Z\d+ of BOOT dropped: FB keeps its own Z\d+/);
    const d = k.draftDesign();
    expect(settingsOf(d, FIRST_BOARD)!.impedance!.map((z) => z.nets)).toEqual([[idOf(d, 'FB')]]);
  });

  it('on several boards: copper on each board follows, and a net now on two boards is said', () => {
    const k = twoBoards();
    const ledBoard = k.boardList().find((b) => b.name === 'LED board')!.id;
    ok(k, [{ op: 'set_copper_mode', board: 'LED board', mode: 'drawn', keep: false }]);
    ok(k, [{ op: 'route', board: 'LED board' }]);
    const before = k.draftDesign();
    const ledA = idOf(before, 'LED_A')!;
    expect(settingsOf(before, ledBoard)!.drawn!.tracks.some((t) => t.netId === ledA)).toBe(true);
    // LED_A (LED board only) into SW (main board only)
    const r = ok(k, [{ op: 'merge_nets', from: 'LED_A', into: 'SW' }]);
    const effect = r.results[0]!.effect;
    expect(effect).toContain('merged LED_A into SW');
    expect(effect).toContain('SW is now on boards "Main" and "LED board"');
    expect(r.introduced.map((x) => x.code)).toContain('ERC.BOARD_CROSSING');
    const d = k.draftDesign();
    for (const { id } of k.boardList()) expect(netIdsOn(settingsOf(d, id)).has(ledA)).toBe(false);
    expect(settingsOf(d, ledBoard)!.drawn!.tracks.some((t) => t.netId === idOf(d, 'SW'))).toBe(true);
  });
});
