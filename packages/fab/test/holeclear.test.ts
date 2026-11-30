import { describe, expect, it } from 'vitest';
import { fabPresets, type BoardView } from '@4k7/schema';
import { boardNetDesign, checkHoleClearance, gerbers, panelBoard, readFabFiles, type ClearanceFinding, type FabSet } from '../src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// A plated hole's wall to copper not joined to it, measured in the files. See docs/design/fab-check.md.
const JLC = fabPresets().find((p) => p.id === 'jlcpcb/4l-1oz')!.limits;
const xy = (x: number, y: number) => `X${Math.round(x * 1e6)}Y${Math.round(y * 1e6)}`;
// D10 a 0.4 via pad, D11 a 0.5 and D12 a 0.8 antipad, D13 a 1.3 component pad, D14 a 0.2 track
const copper = (n: number, pos: string, ...body: string[]) => ({
  name: `L${n}.gbr`,
  content: [`%TF.FileFunction,Copper,L${n},${pos}*%`, '%FSLAX46Y46*%', '%MOMM*%', '%ADD10C,0.400000*%', '%ADD11C,0.500000*%', '%ADD12C,0.800000*%', '%ADD13C,1.300000*%', '%ADD14C,0.200000*%', ...body, 'M02*'].join('\n'),
});
const drill = (d: number, x: number, y: number) => ({
  name: 'PTH.drl',
  content: ['M48', '; PLATED holes', 'METRIC,TZ', `T1C${d.toFixed(3)}`, '%', 'G90', 'G05', 'T1', `X${x.toFixed(3)}Y${y.toFixed(3)}`, 'M30'].join('\n'),
});
const plane = ['G36*', `${xy(0, 0)}D02*`, `${xy(10, 0)}D01*`, `${xy(10, 10)}D01*`, `${xy(0, 10)}D01*`, `${xy(0, 0)}D01*`, 'G37*'];
const pad = ['D10*', `${xy(5, 5)}D03*`];
/** A 0.3 via at 5, 5 with its 0.4 pad on every layer, and a plane on In2.Cu cleared round it by `antipad` (D11 or D12). */
const via = (antipad: string) => [
  copper(1, 'Top', ...pad),
  copper(2, 'Inr', ...pad),
  copper(3, 'Inr', ...plane, '%LPC*%', `${antipad}*`, `${xy(5, 5)}D03*`, '%LPD*%', ...pad),
  copper(4, 'Bot', ...pad),
  drill(0.3, 5, 5),
];
const brief = (f: ClearanceFinding[]) => f.map((x) => `${x.code} ${x.layer} ${x.measured.toFixed(3)}/${x.required}`);

it('the JLCPCB tiers ask 0.2 / 0.3 mm on inner layers and 0.2 / 0.28 mm on outer ones (via / component hole)', () => {
  for (const p of fabPresets().filter((p) => p.house === 'JLCPCB'))
    expect(p.limits, p.id).toMatchObject({ holeToCopperInner: 0.2, pthToCopperInner: 0.3, viaHoleToTrack: 0.2, pthHoleToTrack: 0.28 });
});

describe('a plated hole\'s wall to copper not joined to it, read from the files', () => {
  it('flags a plane on In2.Cu 0.10 mm from a via\'s wall: 0.10 against 0.20', () => {
    const f = checkHoleClearance(readFabFiles(via('D11')), JLC);
    expect(f).toMatchObject([{ code: 'HOLE_COPPER', layer: 'In2.Cu', x: 5, y: 5, drill: 0.3, required: 0.2, rule: 'via' }]);
    expect(Math.abs(f[0]!.measured - 0.1)).toBeLessThanOrEqual(0.0051); // one 5 µm cell
  });

  it('passes the plane cleared 0.25 mm from the wall', () => {
    expect(checkHoleClearance(readFabFiles(via('D12')), JLC)).toEqual([]);
  });

  it('passes a plane of the via\'s own net that runs into its pad', () => {
    const files = [copper(1, 'Top', ...pad), copper(2, 'Inr', ...plane, ...pad), drill(0.3, 5, 5)];
    expect(checkHoleClearance(readFabFiles(files), JLC)).toEqual([]);
  });

  it('flags another net\'s track 0.2 mm from a component hole on F.Cu: 0.2 against 0.28', () => {
    // a 1.0 hole in a 1.3 pad; the track's edge 0.7 mm above the hole's centre
    const files = [copper(1, 'Top', 'D13*', `${xy(5, 5)}D03*`, 'D14*', `${xy(3, 5.8)}D02*`, `${xy(7, 5.8)}D01*`), drill(1, 5, 5)];
    const at = { name: 'J1.1', net: 'VIN', x: 5, y: 5, w: 1.3, h: 1.3, shape: 'round' as const, layers: ['F.Cu'], drill: 1 };
    const f = checkHoleClearance(readFabFiles(files), JLC, { pads: [at], vias: [] });
    expect(f).toMatchObject([{ code: 'HOLE_COPPER', layer: 'F.Cu', required: 0.28, rule: 'pth', net: 'VIN', pad: 'J1.1' }]);
    expect(Math.abs(f[0]!.measured - 0.2)).toBeLessThanOrEqual(0.0051);
    // the same track on the hole's own net (a pad of VIN in it) is joined elsewhere: not counted
    const own = { ...at, name: 'J1.2', x: 5.9, y: 5.8, w: 0.2, h: 0.2, layers: ['F.Cu'], drill: undefined };
    expect(checkHoleClearance(readFabFiles(files), JLC, { pads: [at, own], vias: [] })).toEqual([]);
  });

  it('falls back to 0.25 mm where the profile gives no limit', () => {
    expect(brief(checkHoleClearance(readFabFiles(via('D12')), {}))).toEqual([]);
    expect(brief(checkHoleClearance(readFabFiles(via('D11')), {}))).toMatchObject([expect.stringMatching(/^HOLE_COPPER In2.Cu 0.(09[5-9]|10[0-5])\/0.25$/)]);
  });
});

/* the files 4k7 writes */

const filesOf = (b: BoardView) => readFabFiles(gerbers(b, 'x'));
const ops = (k: ReturnType<typeof buck>, ...o: unknown[]) => k.transact({ summary: 'test', ops: o as never });
const run = (set: FabSet, b: BoardView, panel?: BoardView['panel']) => checkHoleClearance(set, JLC, boardNetDesign(b, panel));
const jlc4 = (...rules: unknown[]) => {
  const k = buck();
  expect(ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, ...rules, { op: 'route' }).status).toBe('ok');
  return k.board();
};

describe('the hole clearance in the files 4k7 writes', () => {
  it('passes a routed 4-layer JLCPCB board on the default rules: its planes 0.35 mm from the via walls', () => {
    // 0.6 / 0.3 vias, antipads cut 0.2 mm round the pad: 0.15 + 0.2 from the wall
    const b = jlc4();
    expect(b.vias.length).toBeGreaterThan(0);
    expect(run(filesOf(b), b)).toEqual([]);
  });

  it('shows B3 on tight rules: the other net\'s plane 0.15 mm from the walls of 0.4 / 0.3 vias, against 0.2', () => {
    // the antipad is cut round the pad, not the drill: 0.05 ring + 0.1 clearance. The antipads (V5) mend it.
    const b = jlc4({ op: 'set_board', clearance_mm: 0.1, via_drill_mm: 0.3, via_pad_mm: 0.4 });
    const f = run(filesOf(b), b);
    expect(f.length).toBeGreaterThan(0);
    for (const x of f) {
      expect(x).toMatchObject({ code: 'HOLE_COPPER', rule: 'via', drill: 0.3, required: 0.2 });
      // GND vias through the supply plane on In2.Cu, the supply's through GND on In1.Cu
      expect(x.layer).toBe(x.net === 'GND' ? 'In2.Cu' : 'In1.Cu');
      expect(Math.abs(x.measured - 0.15)).toBeLessThanOrEqual(0.0051);
    }
    expect(new Set(f.map((x) => x.layer))).toEqual(new Set(['In1.Cu', 'In2.Cu']));
  });

  it('passes a routed 2-layer board, both boards of a design of two and a panel', () => {
    const two = buck();
    expect(ops(two, { op: 'route' }).status).toBe('ok');
    expect(run(filesOf(two.board()), two.board())).toEqual([]);
    const k = twoBoards();
    for (const { id, name } of k.boardList()) {
      expect(ops(k, { op: 'route', board: name }).status).toBe('ok');
      const b = k.board({}, id);
      expect(b.vias.length, id).toBeGreaterThan(0);
      expect(run(filesOf(b), b), id).toEqual([]);
    }
    const p = buck();
    expect(ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' }).status).toBe('ok');
    const b = p.board();
    expect(run(readFabFiles(gerbers(panelBoard(b, b.panel!), 'x', b.panel)), b, b.panel)).toEqual([]);
  });
});
