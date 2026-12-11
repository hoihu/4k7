import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { canonicalJson } from '../src/canonical.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * Loads that never draw at the same time (hoihu/4k7#376): VBUS feeds either a bypass switch (3 A)
 * or a buck (1.2 A). With each load in its scenario (set_net loads scenario) the current check
 * takes each copper piece's worst scenario, not the sum. See docs/design/layout.md §14.
 */
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
};

type Load = { pin: string; amps: number; scenario?: string };

/** VBUS comes in at J9.1; a 1.5 mm trunk to a junction, branches on to R8.1 (the bypass, up), R9.1 (the buck, down) and R7.1 (straight on). */
function board(k: Kernel, loads: Load[], board?: string) {
  const on = board ? { board } : {};
  const sheet = board ? { sheet: 'LED' } : {};
  ok(k, [
    ...(board ? [] : [{ op: 'set_board', width_mm: 50, height_mm: 40 } as const]),
    { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J9', ...sheet },
    ...['R7', 'R8', 'R9'].map((refdes) => ({ op: 'add_part', part: 'generic:R', refdes, params: { resistance: '1', package: '2512' }, ...sheet }) as const),
    { op: 'connect', pins: ['J9.1', 'R7.1', 'R8.1', 'R9.1'], net: 'VBUS' },
    { op: 'connect', pins: ['J9.2', 'R7.2', 'R8.2', 'R9.2'], net: 'PGND' },
    { op: 'set_net', net: 'VBUS', external: true, voltage: 5, loads },
    { op: 'place', ...on, ref: 'J9', x_mm: 6, y_mm: 20, rot: 0 },
    { op: 'place', ...on, ref: 'R8', x_mm: 36, y_mm: 8, rot: 0 },
    { op: 'place', ...on, ref: 'R9', x_mm: 36, y_mm: 32, rot: 0 },
    { op: 'place', ...on, ref: 'R7', x_mm: 36, y_mm: 18.7, rot: 0 },
    { op: 'set_copper_mode', ...on, mode: 'drawn', keep: false },
  ] as Transaction['ops']);
  const boardId = resolveBoard(k.draftDesign(), board ?? 'Main').id;
  const b = k.board({}, boardId);
  const pad = (ref: string) => b.parts.find((p) => p.refdes === ref)!.pads.find((p) => p.number === '1')!;
  const j = { x: pad('J9').x + 8, y: pad('J9').y };
  ok(k, [
    { op: 'draw_track', ...on, from: 'J9.1', to: [j.x, j.y], width_mm: 1.5 },
    ...['R7', 'R8', 'R9'].map((r) => ({ op: 'draw_track', ...on, net: 'VBUS', from: [j.x, j.y], to: `${r}.1`, width_mm: 1.5, ...(Math.abs(pad(r).y - j.y) > 0.01 ? { via: [[j.x, pad(r).y]] } : {}) }) as const),
  ] as Transaction['ops']);
  return { k, boardId };
}

const vbus = (b: BoardView) => Object.entries(b.netNames).find(([, n]) => n === 'VBUS')![0];
const trunk = (b: BoardView) => b.current!.tracks.find((t) => t.netId === vbus(b) && t.from === 'J9.1')!;
const branch = (b: BoardView, ref: string) => b.current!.tracks.find((t) => t.netId === vbus(b) && t.to === `${ref}.1`)!;

const exclusive: Load[] = [
  { pin: 'R8.1', amps: 3, scenario: '5V in' },
  { pin: 'R9.1', amps: 1.2, scenario: '15V in' },
];

function cases(make: (loads: Load[]) => { k: Kernel; boardId: string }) {
  it('two loads in two scenarios: the shared trunk carries the worst (3 A), not the sum (4.2 A)', () => {
    const { k, boardId } = make(exclusive);
    const b = k.board({}, boardId);
    expect(trunk(b)).toMatchObject({ basis: 'split', status: 'ok', scenario: '5V in' });
    expect(trunk(b).amps).toBeCloseTo(3, 6);
    expect(branch(b, 'R8').amps).toBeCloseTo(3, 6);
    expect(branch(b, 'R9')).toMatchObject({ scenario: '15V in' });
    expect(branch(b, 'R9').amps).toBeCloseTo(1.2, 6);
    expect(b.current!.nets.find((n) => n.netId === vbus(b))).toMatchObject({ basis: 'split', amps: 3, loads: 3, scenario: '5V in' });
    expect(b.diagnostics.filter((d) => d.code === 'DRC.TRACK_CURRENT')).toEqual([]);
    const map = k.query({ op: 'get_current_map', include_ok: true, worst: 50, board: boardId } as never) as { hotspots: { kind: string; net: string; scenario?: string }[]; nets: { net: string; scenario?: string }[] };
    expect(map.nets.find((n) => n.net === 'VBUS')!.scenario).toBe('5V in');
    expect(map.hotspots.filter((h) => h.net === 'VBUS').map((h) => h.scenario)).toContain('15V in');
  });

  it('without scenarios the loads add up: the trunk carries 4.2 A and is too narrow (DRC.TRACK_CURRENT)', () => {
    const { k, boardId } = make(exclusive.map(({ pin, amps }) => ({ pin, amps })));
    const b = k.board({}, boardId);
    expect(trunk(b).amps).toBeCloseTo(4.2, 6);
    expect(trunk(b).scenario).toBeUndefined();
    expect(trunk(b).status).toBe('over');
    const [f] = b.diagnostics.filter((d) => d.code === 'DRC.TRACK_CURRENT');
    expect(f?.message).not.toMatch(/scenario/);
  });

  it('a load without a scenario draws in every one; a too narrow trunk is named with its worst scenario', () => {
    const { k, boardId } = make([...exclusive, { pin: 'R7.1', amps: 0.5 }]);
    const b = k.board({}, boardId);
    expect(trunk(b).amps).toBeCloseTo(3.5, 6);
    expect(trunk(b)).toMatchObject({ scenario: '5V in', status: 'over' });
    expect(branch(b, 'R7').amps).toBeCloseTo(0.5, 6);
    const [f] = b.diagnostics.filter((d) => d.code === 'DRC.TRACK_CURRENT');
    expect(f?.message).toMatch(/3\.5 A in scenario 5V in/);
  });
}

describe('loads in scenarios (set_net loads scenario)', () => {
  cases((loads) => board(new Kernel(), loads));

  describe('on the second board of twoBoards()', () => {
    cases((loads) => {
      const k = twoBoards();
      ok(k, [{ op: 'set_board', board: 'LED board', width_mm: 50, height_mm: 40 }]);
      return board(k, loads, 'LED board');
    });
  });

  it('the scenario is saved with the design and read back; the power tree counts the heaviest scenario', () => {
    const { k, boardId } = board(new Kernel(), [...exclusive, { pin: 'R7.1', amps: 0.5 }]);
    const text = canonicalJson(k.draftDesign());
    const again = new Kernel(JSON.parse(text));
    const net = Object.values(again.draftDesign().nets).find((n) => n.name === 'VBUS')!;
    expect(net.attrs.loads!.map((l) => l.scenario)).toEqual(['5V in', '15V in', undefined]);
    expect(trunk(again.board({}, boardId)).amps).toBeCloseTo(3.5, 6);
    const tree = again.query({ op: 'get_power_tree' }) as { rails: { net: string; current: { loads_a?: number }; loads?: { pin: string; scenario?: string }[] }[] };
    const rail = tree.rails.find((r) => r.net === 'VBUS')!;
    expect(rail.current.loads_a).toBeCloseTo(3.5, 6);
    expect(rail.loads!.find((l) => l.pin === 'R9.1')?.scenario).toBe('15V in');
  });
});
