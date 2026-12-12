import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { buck } from './fixtures.ts';

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const part = (b: BoardView, ref: string) => b.parts.find((p) => p.refdes === ref)!;
const pad = (b: BoardView, ref: string, n: string) => part(b, ref).pads.find((p) => p.number === n)!;

const BLOCKS = [
  { title: 'Input', refs: ['J1', 'C1'] },
  { title: 'Buck', refs: ['U1', 'C3', 'C4', 'L1', 'D1', 'R3', 'C5'] },
  { title: 'Output and feedback', refs: ['C2', 'R1', 'R2'] },
];

/** The buck with its blocks described, its copper drawn by the agent and empty. */
function blocks(): Kernel {
  const k = buck();
  ok(k, [{ op: 'describe', blocks: BLOCKS }, { op: 'set_copper_mode', mode: 'drawn', keep: false }]);
  return k;
}

describe('layout by blocks (docs/design/layout-blocks.md)', () => {
  it('place_at puts a part by a pad: its pad faces that pad, in line, the courtyards clear', () => {
    const k = blocks();
    const r = ok(k, [{ op: 'place_at', ref: 'C3', at: 'U1.SS' }]);
    expect(r.results[0]!.effect).toMatch(/^C3 placed at .*: its pad 1 \(SS\) [\d.]+ mm (to the (left|right) of|above|below) U1\.\d+$/);
    const b = k.board();
    const ss = part(b, 'U1').pads.find((p) => b.netNames[p.netId!] === 'SS')!;
    const c = pad(b, 'C3', '1');
    // in line with the pad it stands by, on one axis
    expect(Math.min(Math.abs(c.x - ss.x), Math.abs(c.y - ss.y))).toBeLessThan(0.01);
    // the pad named is the nearer of the two
    const far = pad(b, 'C3', '2');
    expect(Math.hypot(c.x - ss.x, c.y - ss.y)).toBeLessThan(Math.hypot(far.x - ss.x, far.y - ss.y));
    expect(b.diagnostics.some((x) => x.code === 'DRC.COURTYARD_OVERLAP' && x.entities.includes('C3') && x.entities.includes('U1'))).toBe(false);
  });

  it('place_at takes a direction on the board, a gap and a shift off the line', () => {
    const k = blocks();
    ok(k, [{ op: 'place_at', ref: 'R1', at: 'C2.1', pad: '1', dir: 'right', gap_mm: 1, along_mm: 0.5 }]);
    const b = k.board();
    const host = pad(b, 'C2', '1');
    const mine = pad(b, 'R1', '1');
    expect(mine.x - mine.w / 2 - (host.x + host.w / 2)).toBeCloseTo(1, 2);
    expect(mine.y - host.y).toBeCloseTo(0.5, 2);
  });

  it('place_at asks which pad when the part has none on that net, and refuses its own pad', () => {
    const k = blocks();
    expect(k.transact({ summary: 'x', ops: [{ op: 'place_at', ref: 'R3', at: 'U1.SS' }] }).rejection?.message).toMatch(/no pad on the net of U1\.SS: say which/);
    expect(k.transact({ summary: 'x', ops: [{ op: 'place_at', ref: 'U1', at: 'U1.SS' }] }).rejection?.code).toBe('INVALID_OP');
  });

  it('route block lays only what is open between the block\'s own parts', () => {
    const k = blocks();
    const r = ok(k, [{ op: 'route', block: 'Buck' }]);
    expect(r.results[0]!.effect).toMatch(/^route helper \(block Buck\): /);
    const b = k.board();
    const mine = new Set(BLOCKS[1]!.refs);
    const inBlock = (pin: string) => mine.has(pin.slice(0, pin.lastIndexOf('.')));
    // every track the helper laid ends on the block's own pads
    for (const t of b.drawn!.tracks) for (const end of [t.from, t.to]) if (end) expect(mine.has(part(b, b.parts.find((p) => p.componentId === end.componentId)!.refdes).refdes)).toBe(true);
    // SS and COMP stay inside the block: connected now; FB lies in another block: still open
    const open = (net: string) => b.unrouted.filter((u) => b.netNames[u.netId] === net);
    expect(open('SS')).toEqual([]);
    expect(open('COMP')).toEqual([]);
    expect(open('FB').length).toBeGreaterThan(0);
    expect(b.unrouted.every((u) => !(inBlock(u.from) && inBlock(u.to)) || b.planes.some((pl) => pl.netId === u.netId))).toBe(true);
  });

  it('route block refuses an unknown block and the options of a whole-net route', () => {
    const k = blocks();
    expect(k.transact({ summary: 'x', ops: [{ op: 'route', block: 'Nope' }] }).rejection?.code).toBe('REF_UNKNOWN');
    expect(k.transact({ summary: 'x', ops: [{ op: 'route', block: 'Buck', fresh: true }] }).rejection?.code).toBe('INVALID_OP');
  });

  it('get_block lists the blocks, and one block with its parts, pads and nets', () => {
    const k = blocks();
    const all = k.query({ op: 'get_block' }) as { blocks: { block: string; parts: number; open_inside: number }[] };
    expect(all.blocks.map((b) => b.block)).toEqual(BLOCKS.map((b) => b.title));
    expect(all.blocks[1]!.parts).toBe(7);
    expect(all.blocks[1]!.open_inside).toBeGreaterThan(0);
    const one = k.query({ op: 'get_block', block: 'buck' }) as { block: string; parts: { ref: string; pads: Record<string, unknown[]> }[]; nets: { net: string; kind: string; pins: string[]; elsewhere?: { pin: string; block: string | null }[]; detour?: number; copper_mm?: number }[] };
    expect(one.block).toBe('Buck'); // the title, whatever the case asked with
    expect(one.parts.map((p) => p.ref).sort()).toEqual([...BLOCKS[1]!.refs].sort());
    const u1 = one.parts.find((p) => p.ref === 'U1')!;
    expect(Object.values(u1.pads).some((p) => p[0] === 'SS')).toBe(true);
    const ss = one.nets.find((n) => n.net === 'SS')!;
    expect(ss.kind).toBe('inside');
    expect(ss.copper_mm).toBeUndefined();
    const fb = one.nets.find((n) => n.net === 'FB')!;
    expect(fb.kind).toBe('leaves');
    expect(fb.elsewhere!.some((e) => e.block === 'Output and feedback')).toBe(true);
    // routed, an inside net says how its copper runs against the straight distance
    ok(k, [{ op: 'place_at', ref: 'C3', at: 'U1.SS' }, { op: 'route', block: 'Buck', nets: ['SS'] }]);
    const after = (k.query({ op: 'get_block', block: 'Buck' }) as typeof one).nets.find((n) => n.net === 'SS')!;
    expect(after.copper_mm).toBeGreaterThan(0);
    expect(after.detour).toBeLessThan(1.5);
    expect((k.query({ op: 'get_block', block: 'Nope' }) as { code: string }).code).toBe('REF_UNKNOWN');
  });

  it('get_block lists a finding only with the block whose part it names (C12 is not C1)', () => {
    const k = blocks();
    // C1 is in Input; C2 (Output and feedback) becomes C12 and is put on top of U1 (Buck)
    const u1 = part(k.board(), 'U1');
    ok(k, [{ op: 'rename', ref: 'C2', refdes: 'C12' }, { op: 'place', ref: 'C12', x_mm: u1.x, y_mm: u1.y }]);
    const find = (block: string) => ((k.query({ op: 'get_block', block }) as { findings?: string[] }).findings ?? []).filter((f) => f.includes('C12'));
    expect(find('Buck').length).toBeGreaterThan(0);
    expect(find('Output and feedback').length).toBeGreaterThan(0);
    expect(find('Input')).toEqual([]);
  });

  describe('park: parts off the board at the start of a new layout', () => {
    const lock = (k: Kernel) => {
      const j = part(k.board(), 'J1');
      ok(k, [{ op: 'place', ref: 'J1', x_mm: j.x, y_mm: j.y, lock: true }]);
    };

    it('takes every part that is not locked off the board, into rows below it that do not overlap', () => {
      const k = blocks();
      lock(k);
      const before = part(k.board(), 'J1');
      const r = ok(k, [{ op: 'park' }]);
      expect(r.results[0]!.effect).toMatch(/^\d+ parts off the board, in rows below it/);
      const b = k.board();
      const off = b.parts.filter((p) => p.parked);
      expect(off.map((p) => p.refdes)).not.toContain('J1');
      expect(off.length).toBe(b.parts.length - 1);
      expect(part(b, 'J1')).toMatchObject({ x: before.x, y: before.y, rot: before.rot });
      for (const p of off) expect(p.courtyard.y).toBeGreaterThanOrEqual(b.outline.h);
      // one finding for all of them, and nothing else about a parked part
      const codes = b.diagnostics.filter((x) => x.code !== 'DRC.UNROUTED').filter((x) => x.entities.some((e) => off.some((p) => p.refdes === e)));
      expect(codes.map((x) => x.code)).toEqual(['DRC.NOT_PLACED']);
      expect(codes[0]!.severity).toBe('error');
      for (const a of off) for (const z of off) if (a.refdes < z.refdes) expect(a.courtyard.x + a.courtyard.w <= z.courtyard.x + 1e-6 || z.courtyard.x + z.courtyard.w <= a.courtyard.x + 1e-6 || a.courtyard.y + a.courtyard.h <= z.courtyard.y + 1e-6 || z.courtyard.y + z.courtyard.h <= a.courtyard.y + 1e-6).toBe(true);
      // a block's parts stand together: the Buck block's in one run of the rows
      const view = k.query({ op: 'get_block' }) as { blocks: { block: string; placed_by: Record<string, number>; box_mm: number[] | null }[] };
      expect(view.blocks.find((x) => x.block === 'Buck')).toMatchObject({ placed_by: { 'not placed': 7 }, box_mm: null });
    });

    it('a part comes onto the board when it is placed, alone: its small parts wait for their own placement', () => {
      const k = blocks();
      ok(k, [{ op: 'park' }]);
      const parkedAt = Object.fromEntries(k.board().parts.map((p) => [p.refdes, [p.x, p.y]]));
      ok(k, [{ op: 'place', ref: 'U1', x_mm: 12, y_mm: 10 }]);
      let b = k.board();
      expect(part(b, 'U1')).toMatchObject({ x: 12, y: 10 });
      expect(part(b, 'U1').parked).toBeUndefined();
      for (const p of b.parts) if (p.refdes !== 'U1') expect([p.refdes, p.x, p.y, p.parked]).toEqual([p.refdes, ...parkedAt[p.refdes]!, true]);
      ok(k, [{ op: 'place_at', ref: 'C3', at: 'U1.SS' }]);
      b = k.board();
      expect(part(b, 'C3').parked).toBeUndefined();
      expect(b.diagnostics.find((x) => x.code === 'DRC.NOT_PLACED')!.entities).not.toContain('C3');
      // the block view: placed parts with coordinates, the others without
      const blk = k.query({ op: 'get_block', block: 'Buck' }) as { box_mm: number[]; parts: { ref: string; at?: number[]; placed: string; pads: Record<string, unknown[]> }[] };
      expect(blk.parts.find((p) => p.ref === 'U1')).toMatchObject({ at: [12, 10], placed: 'agent' });
      const l1 = blk.parts.find((p) => p.ref === 'L1')!;
      expect(l1.placed).toBe('not placed');
      expect(l1.at).toBeUndefined();
      expect(Object.values(l1.pads).every((v) => v.length === 1)).toBe(true);
      expect(blk.box_mm[3]).toBeLessThanOrEqual(b.outline.h);
    });

    it('the route helper leaves parked parts out and says so', () => {
      const k = blocks();
      ok(k, [{ op: 'park' }, { op: 'place', ref: 'U1', x_mm: 12, y_mm: 10 }, { op: 'place_at', ref: 'C3', at: 'U1.SS' }]);
      const r = ok(k, [{ op: 'route', block: 'Buck' }]);
      expect(r.results[0]!.effect).toMatch(/not routed to 5 parts not placed yet \(C4, C5, D1, L1, R3\)/);
      const b = k.board();
      expect(b.unrouted.filter((u) => b.netNames[u.netId] === 'SS')).toEqual([]);
      for (const t of b.tracks) for (let i = 1; i < t.pts.length; i += 2) expect(t.pts[i]).toBeLessThanOrEqual(b.outline.h);
      // one connection to a part still beside the board is refused
      const waits = b.unrouted.find((u) => u.from.startsWith('U1.') !== u.to.startsWith('U1.') && part(b, (u.from.startsWith('U1.') ? u.to : u.from).split('.')[0]!).parked)!;
      expect(k.transact({ summary: 'x', ops: [{ op: 'route', from: waits.from, to: waits.to }] }).rejection?.message).toMatch(/is not placed yet \(parked beside the board\): place it first/);
    });

    it('named parts go off again with the tracks on their pads; a locked part stays', () => {
      const k = blocks();
      lock(k);
      ok(k, [{ op: 'place_at', ref: 'C3', at: 'U1.SS' }, { op: 'route', block: 'Buck', nets: ['SS'] }]);
      expect(k.board().drawn!.tracks.length).toBeGreaterThan(0);
      const r = ok(k, [{ op: 'park', refs: ['C3', 'J1'] }]);
      expect(r.results[0]!.effect).toMatch(/^1 part off the board.*C3.*track.*erased.*J1 is locked and stays/);
      const b = k.board();
      expect(part(b, 'C3').parked).toBe(true);
      expect(part(b, 'J1').parked).toBeUndefined();
      expect(b.drawn!.tracks.filter((t) => b.netNames[t.netId] === 'SS')).toEqual([]);
    });

    it('a part placed while the part it belongs with is still beside the board stays where it was put', () => {
      const k = blocks();
      ok(k, [{ op: 'attach', ref: 'C3', to: 'U1' }, { op: 'park' }, { op: 'place', ref: 'C3', x_mm: 20, y_mm: 6 }]);
      ok(k, [{ op: 'place', ref: 'U1', x_mm: 12, y_mm: 10 }]);
      expect(part(k.board(), 'C3')).toMatchObject({ x: 20, y: 6 });
    });

    it('a new layout keeps only what is locked: parts the user placed go too, and the drawn copper', () => {
      const k = blocks();
      lock(k);
      const u = part(k.board(), 'U1');
      ok(k, [{ op: 'place', ref: 'U1', x_mm: u.x, y_mm: u.y, quote: 'put the regulator here' }, { op: 'route', block: 'Buck' }]);
      expect(part(k.board(), 'U1').by).toBe('user');
      expect(k.board().drawn!.tracks.length).toBeGreaterThan(0);
      const r = ok(k, [{ op: 'park' }]);
      expect(r.results[0]!.effect).toMatch(/all drawn copper erased \(\d+ tracks and vias\).*locked, so still on the board: J1/);
      const b = k.board();
      expect(b.parts.filter((p) => !p.parked).map((p) => p.refdes)).toEqual(['J1']);
      expect([b.drawn!.tracks.length, b.drawn!.vias.length]).toEqual([0, 0]);
    });

    it('needs drawn copper', () => {
      const k = buck();
      expect(k.transact({ summary: 'x', ops: [{ op: 'park' }] }).rejection).toMatchObject({ code: 'BOARD_INVALID', message: expect.stringMatching(/needs drawn copper/) });
    });
  });
});
