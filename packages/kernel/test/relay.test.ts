/**
 * Drawn copper after a move (docs/design/layout.md §9): what the route helper laid and the move
 * broke is laid again, shorts count as errors of the transaction, and the helper works on part of a
 * net, cleans up after itself and sizes its tracks for the net's current.
 */
import { describe, expect, it } from 'vitest';
import { boardSummary, trackWidthFor, type BoardView, type Diagnostic, type RouteHelperResult } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { buck } from './fixtures.ts';

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
/** The buck with every connection laid by the route helper (all of it the helper's). */
const helped = () => {
  const k = buck();
  ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'route' }]);
  return k;
};
const part = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!;
const netId = (k: Kernel, name: string) => Object.values(k.draftDesign().nets).find((n) => n.name === name)!.id;
const ids = (b: BoardView) => [...b.drawn!.tracks, ...b.drawn!.vias].map((x) => x.id);
const shorts = (list: Diagnostic[]) => list.filter((x) => x.code === 'DRC.SHORT' || x.code === 'DRC.CLEARANCE');
/** A move of the buck that drags the helper's copper into other copper: C1, 3 mm to the right. */
const move = (k: Kernel, more: object = {}) => {
  const c1 = part(k.board(), 'C1');
  return { op: 'place', ref: 'C1', x_mm: c1.x + 3, y_mm: c1.y, ...more };
};

describe('a move on drawn copper', () => {
  it('counts the shorts it makes: in the result\'s errors and introduced, as get_diagnostics lists them', () => {
    const k = helped();
    const before = k.transact({ summary: 'nothing', dry_run: true, ops: [{ op: 'set_net', net: 'SS', class: 'signal' }] }).counts.errors;
    const r = ok(k, [move(k, { reroute: false })]);
    expect(r.results[0]!.effect).toMatch(/check: \d+ error\(s\)/);
    const made = shorts(r.introduced);
    expect(made.length).toBeGreaterThan(0);
    expect(r.counts.errors).toBe(before + r.introduced.filter((x) => x.severity === 'error').length);
    // the same findings get_diagnostics has
    const listed = shorts(k.diagnostics()).map((x) => `${x.code} ${x.entities.join(',')}`);
    for (const x of made) expect(listed).toContain(`${x.code} ${x.entities.join(',')}`);
    // the copper in them erased, they are resolved
    const culprits = [...new Set(made.flatMap((x) => x.entities.filter((e) => /^[tv]\d+$/.test(e))))];
    const fixed = ok(k, [{ op: 'erase_copper', ids: culprits }]);
    expect(shorts(fixed.resolved).length).toBe(made.length);
    expect(fixed.counts.errors).toBe(before);
  });

  it('lays the helper\'s copper it broke again: no short left, every connection made, the rest untouched', () => {
    const k = helped();
    const b0 = k.board();
    const r = ok(k, [move(k)]);
    expect(r.results[0]!.effect).toMatch(/the helper's copper the move left shorted or too close.* is laid again: \d+ of its tracks and vias taken up \(t\d+.*\), then route helper \(.*\): \d+ track\(s\) and \d+ via\(s\) laid as drawn copper/);
    expect(shorts(r.introduced)).toEqual([]);
    const b = k.board();
    expect(b.unrouted).toEqual([]);
    expect(shorts(b.diagnostics)).toEqual([]);
    // what the move did not touch lies as it lay (by id, point for point)
    const taken = new Set(/taken up \(([^)]*)\)/.exec(r.results[0]!.effect)![1]!.split(', '));
    const moved = new Set([...b0.drawn!.tracks.filter((t) => t.from?.componentId === part(b0, 'C1').componentId || t.to?.componentId === part(b0, 'C1').componentId).map((t) => t.id)]);
    for (const t of b0.drawn!.tracks) {
      if (taken.has(t.id) || moved.has(t.id)) continue;
      expect(b.drawn!.tracks.find((x) => x.id === t.id)?.pts, t.id).toEqual(t.pts);
    }
    // and the new copper is the helper's
    const fresh = b.drawn!.tracks.filter((t) => !ids(b0).includes(t.id));
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every((t) => t.by === 'helper')).toBe(true);
  });

  it('takes up every track stretched into the same spot, not only the one the check names', () => {
    // R2 moved 5 mm diagonally: two FB tracks end on its pad and stretch along one way past C2;
    // the check has one finding per pair of nets at a spot, so it names only one of them
    const k = helped();
    const r2 = part(k.board(), 'R2');
    const off = helped();
    const made = shorts(ok(off, [{ op: 'place', ref: 'R2', x_mm: r2.x + 5, y_mm: r2.y + 5, reroute: false }]).introduced);
    expect(made.length).toBeGreaterThan(0);
    const r = ok(k, [{ op: 'place', ref: 'R2', x_mm: r2.x + 5, y_mm: r2.y + 5 }]);
    expect(r.results[0]!.effect).toMatch(/is laid again: \d+ of its tracks and vias taken up \(t1, t2,/);
    expect(shorts(r.introduced)).toEqual([]);
    expect(shorts(k.board().diagnostics)).toEqual([]);
  });

  it('never takes up your own copper: it follows, and the check names what is wrong with it', () => {
    const k = helped();
    // every track made your own (an edit does that)
    ok(k, [{ op: 'edit_copper', ids: k.board().drawn!.tracks.map((t) => t.id), width_mm: 0.25 }]);
    const all = ids(k.board());
    const r = ok(k, [move(k)]);
    expect(r.results[0]!.effect).not.toMatch(/laid again/);
    expect(r.results[0]!.effect).toMatch(/check: \d+ error\(s\)/);
    expect(ids(k.board())).toEqual(all);
    expect(shorts(r.introduced).length).toBeGreaterThan(0);
  });

  it('names the parts the move put on top of each other', () => {
    const k = helped();
    const b = k.board();
    const [c3, c5] = [part(b, 'C3'), part(b, 'C5')];
    const r = ok(k, [{ op: 'place', ref: 'C5', x_mm: c3.x + 0.4, y_mm: c3.y }]);
    expect(r.results[0]!.effect).toMatch(/placement: error DRC\.COURTYARD_OVERLAP: C3 and C5 overlap \(courtyards\)\..*nothing gives way while the copper is drawn/);
    // (and back: nothing to say)
    const back = ok(k, [{ op: 'place', ref: 'C5', x_mm: c5.x, y_mm: c5.y }]);
    expect(back.results[0]!.effect).not.toMatch(/placement:/);
  });

  it('with the app\'s helper worker: refused where it would search (HELPER_NEEDED), then laid from the worker\'s results', () => {
    const k = helped();
    const tx = { summary: 'move', ops: [move(k)] };
    const deferred = k.transact(tx, 'user', { defer: true });
    expect(deferred.rejection?.code).toBe('HELPER_NEEDED');
    expect(k.hasPending()).toBe(true); // (only the set-up: the move was not applied)
    const c1 = part(k.board(), 'C1');
    expect(tx.ops[0]).toMatchObject({ x_mm: c1.x + 3 });
    // the worker: the same transaction on a copy, its results by route op (after the transaction's own ops)
    const { design, rev } = k.draftSnapshot();
    const results: Record<number, RouteHelperResult> = {};
    const there = new Kernel(design).transact(tx, 'user', { onDone: (i, r) => (results[i] = r) });
    expect(Object.keys(results).map(Number).every((i) => i >= tx.ops.length)).toBe(true);
    const r = k.transact(tx, 'user', { results, rev });
    expect(r.status).toBe('ok');
    expect(r.results[0]!.effect).toBe(there.results[0]!.effect);
    // a move that breaks nothing of the helper's needs no worker
    const j1 = part(k.board(), 'J1');
    expect(k.transact({ summary: 'nudge', ops: [{ op: 'place', ref: 'J1', x_mm: j1.x, y_mm: j1.y }] }, 'user', { defer: true }).status).toBe('ok');
  });

  it('a stop while it searched leaves the broken copper as it lies', () => {
    const k = helped();
    const all = ids(k.board()).length;
    const r = k.transact({ summary: 'move', ops: [move(k)] }, 'user', { results: { 1: { tracks: [], vias: [], open: [], passes: 0, stopped: true } } });
    expect(r.status).toBe('ok');
    expect(r.results[0]!.effect).toMatch(/stopped by the user: what the move broke \(.*\) stays as it lies/);
    expect(ids(k.board()).length).toBe(all);
  });
});

describe('the route helper on part of a net', () => {
  it('fresh with parts takes up only the helper\'s copper at those parts and lays it again', () => {
    const k = helped();
    const b0 = k.board();
    const gnd = netId(k, 'GND');
    const c3 = part(b0, 'C3').componentId;
    const atC3 = b0.drawn!.tracks.filter((t) => t.from?.componentId === c3 || t.to?.componentId === c3);
    expect(atC3.length).toBeGreaterThan(0);
    const r = ok(k, [{ op: 'route', fresh: true, parts: ['C3'] }]);
    expect(r.results[0]!.effect).toMatch(/route helper \(.*, fresh at C3: \d+ of its own tracks and vias taken up first\)/);
    const b = k.board();
    expect(b.unrouted).toEqual([]);
    for (const t of atC3) expect(ids(b)).not.toContain(t.id);
    // the rest of the board's ground stays as it lay: not the whole net again
    const kept = b0.drawn!.tracks.filter((t) => t.netId === gnd && !atC3.includes(t));
    expect(kept.length).toBeGreaterThan(2);
    const still = kept.filter((t) => ids(b).includes(t.id));
    expect(still.length).toBeGreaterThanOrEqual(kept.length - 1);
  });

  it('fresh with rect takes up what runs through the rectangle, back to its next pad or junction', () => {
    const k = helped();
    const b0 = k.board();
    const t = b0.drawn!.tracks.find((x) => b0.netNames[x.netId] === 'SS')!;
    const [mx, my] = [(t.pts[0]! + t.pts[2]!) / 2, (t.pts[1]! + t.pts[3]!) / 2];
    const r = ok(k, [{ op: 'route', fresh: true, nets: ['SS'], rect: { x_mm: mx - 0.05, y_mm: my - 0.05, width_mm: 0.1, height_mm: 0.1 } }]);
    expect(r.results[0]!.effect).toMatch(/route helper \(SS, fresh in .* mm: [1-9]\d* of its own tracks and vias taken up first\)/);
    const b = k.board();
    expect(ids(b)).not.toContain(t.id);
    expect(b.unrouted).toEqual([]);
    // nothing of the other nets moved
    for (const o of b0.drawn!.tracks) if (b0.netNames[o.netId] !== 'SS') expect(b.drawn!.tracks.find((x) => x.id === o.id)?.pts).toEqual(o.pts);
    // an area with none of its copper: said so, nothing changed
    const none = ok(k, [{ op: 'route', fresh: true, rect: { x_mm: 0.2, y_mm: 0.2, width_mm: 0.1, height_mm: 0.1 } }]);
    expect(none.results[0]!.effect).toMatch(/none of the helper's copper is there, nothing changed/);
  });

  it('rect and parts need fresh, and are not for one connection', () => {
    const k = helped();
    const r = k.transact({ summary: 'x', ops: [{ op: 'route', nets: ['SS'], parts: ['C3'] }] });
    expect(r.rejection?.code).toBe('INVALID_OP');
    expect(r.rejection?.message).toMatch(/give fresh: true/);
    expect(k.transact({ summary: 'x', ops: [{ op: 'route', from: 'U1.SS', to: 'C3.1', fresh: true, parts: ['C3'] }] }).rejection?.code).toBe('INVALID_OP');
  });

  it('takes up its own loose pieces on the nets it routes, never yours', () => {
    const k = helped();
    const b0 = k.board();
    // a ground pad's drop: its stub and its via; the via erased leaves the stub loose
    const gnd = netId(k, 'GND');
    const via = b0.drawn!.vias.find((v) => v.netId === gnd)!;
    const stub = b0.drawn!.tracks.find((t) => t.netId === gnd && [[t.pts[0]!, t.pts[1]!], [t.pts.at(-2)!, t.pts.at(-1)!]].some(([x, y]) => Math.hypot(x! - via.x, y! - via.y) < 0.01))!;
    ok(k, [{ op: 'erase_copper', ids: [via.id] }]);
    expect(k.board().diagnostics.some((x) => x.code === 'DRAW.DANGLING' && x.entities.includes(stub.id))).toBe(true);
    const r = ok(k, [{ op: 'route', nets: ['GND'] }]);
    expect(r.results[0]!.effect).toMatch(new RegExp(`1 loose piece\\(s\\) of its own taken up first \\(${stub.id}\\)`));
    const b = k.board();
    expect(ids(b)).not.toContain(stub.id);
    expect(b.unrouted).toEqual([]);
    expect(b.diagnostics.filter((x) => x.code === 'DRAW.DANGLING')).toEqual([]);
    // a loose track of your own on the net stays where you drew it
    const p = part(b, 'C5').pads.find((q) => q.netId === gnd)!;
    const own = ok(k, [{ op: 'draw_track', net: 'GND', from: [p.x, p.y], to: [p.x, p.y + 1.2] }]).results[0]!.ids!.find((x) => /^t\d+$/.test(x))!;
    ok(k, [{ op: 'route', nets: ['GND'] }]);
    expect(ids(k.board())).toContain(own);
  });

  it('asked again for a poured net that is complete, it lays nothing (no track beside each drop)', () => {
    const k = helped();
    const n = ids(k.board()).length;
    const r = ok(k, [{ op: 'route', nets: ['GND'] }]);
    expect(r.results[0]!.effect).toMatch(/0 track\(s\) and 0 via\(s\) laid/);
    expect(ids(k.board()).length).toBe(n);
  });
});

describe('the route helper and a net\'s current', () => {
  it('lays a net with max_current and no width of its own as wide as the current needs', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'set_net', net: 'SW', max_current: 2 }]);
    const need = trackWidthFor(2, 10, 35);
    expect(need).toBeGreaterThan(0.5);
    const r = ok(k, [{ op: 'route', nets: ['SW'] }]);
    expect(r.results[0]!.effect).toContain(`SW ${need} mm wide for its 2 A`);
    const sw = netId(k, 'SW');
    const widths = k.board().drawn!.tracks.filter((t) => t.netId === sw).map((t) => t.width);
    expect(Math.max(...widths)).toBe(need);
    // a width of its own wins (set_net track_mm), and so does width_mm on the op
    ok(k, [{ op: 'set_net', net: 'SW', track_mm: 0.6 }, { op: 'route', nets: ['SW'], fresh: true }]);
    expect(Math.max(...k.board().drawn!.tracks.filter((t) => t.netId === sw).map((t) => t.width))).toBe(0.6);
  });

  it('a rail of many pads keeps its width: what its branches carry is not known', () => {
    const k = buck();
    // +3V3 (2 A) with two more loads on it: five pads
    ok(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R8', params: { resistance: '1k' } },
      { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } },
      { op: 'connect', pins: ['R8.1', 'R9.1'], net: '+3V3' },
      { op: 'connect', pins: ['R8.2', 'R9.2'], net: 'GND' },
      { op: 'set_copper_mode', mode: 'drawn', keep: false },
    ]);
    const r = ok(k, [{ op: 'route', nets: ['+3V3'] }]);
    expect(r.results[0]!.effect).not.toMatch(/mm wide for its/);
    const b = k.board();
    const v33 = netId(k, '+3V3');
    expect(Math.max(...b.drawn!.tracks.filter((t) => t.netId === v33).map((t) => t.width))).toBe(b.rules.powerTrack);
  });

  it('a signal net without a current keeps the signal width', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }]);
    const r = ok(k, [{ op: 'route', nets: ['FB'] }]);
    expect(r.results[0]!.effect).not.toMatch(/mm wide for its/);
    const b = k.board();
    expect(b.drawn!.tracks.every((t) => t.width === b.rules.track)).toBe(true);
  });
});

describe('get_board for a check', () => {
  it('brief: the findings and the routing, without the parts and the rest', () => {
    const k = helped();
    const full = k.query({ op: 'get_board' }) as Record<string, unknown>;
    const brief = k.query({ op: 'get_board', brief: true }) as Record<string, unknown>;
    expect(Object.keys(brief).sort()).toEqual(['brief', 'drc', 'layers', 'outline_mm', 'placement_measures', 'routing']);
    expect(brief.drc).toEqual(full.drc);
    expect(brief.routing).toEqual(full.routing);
    // (the findings are in both: compared without them)
    expect(JSON.stringify({ ...brief, drc: [] }).length).toBeLessThan(JSON.stringify({ ...full, drc: [] }).length / 3);
    // the drc filter still applies
    expect((k.query({ op: 'get_board', brief: true, drc: { code: 'DRC.NOPE' } }) as { drc: string[] }).drc).toEqual([]);
  });

  it('lists a guessed parent only for a part that would follow it', () => {
    const k = buck();
    const b = k.board();
    const guessed = b.parts.filter((p) => p.follows && !p.belongsDeclared && !p.intent && !p.locked);
    expect(guessed.length).toBeGreaterThan(0);
    const before = boardSummary(b).parts;
    for (const p of guessed) expect(before.find((x) => x.refdes === p.refdes)!.belongs_to).toMatch(/\(guessed\)$/);
    // placed on purpose, it stays where it was put when its parent moves: no guess to show
    const c3 = part(b, 'C3');
    ok(k, [{ op: 'place', ref: 'C3', x_mm: c3.x, y_mm: c3.y + 0.5 }]);
    const after = boardSummary(k.board()).parts;
    expect(after.find((x) => x.refdes === 'C3')!.belongs_to).toBeUndefined();
    // declared with attach, it is listed whatever its placement
    ok(k, [{ op: 'attach', ref: 'C3', to: 'U1' }]);
    expect(boardSummary(k.board()).parts.find((x) => x.refdes === 'C3')!.belongs_to).toMatch(/^U1/);
  });
});
