import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import type { BoardView, Design, Diagnostic } from '@4k7/schema';
import { checkBoardFiles, fabDiagnostics, mergeFindings } from '../src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// The plated holes' ring and wall clearance of the board's own files as FAB.* warnings. See docs/design/fab-check.md.
const ops = (k: Kernel, ...o: unknown[]) => k.transact({ summary: 'test', ops: o as never });
const jlc4 = () => {
  const k = buck();
  expect(ops(k, { op: 'set_board', layers: 4 }, { op: 'set_fab_profile', preset: 'jlcpcb/4l-1oz' }, { op: 'set_plane', layer: 'In1.Cu', net: 'GND' }, { op: 'route' }).status).toBe('ok');
  return k;
};
/** A board whose drawn via at (21.8, 3) is 0.5 / 0.55: a 0.025 mm ring (`panel`: in a 2 x 2 panel). */
const thinVia = (panel = false) => {
  const k = jlc4();
  expect(ops(k, ...(panel ? [{ op: 'set_panel' }] : []), { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
  const d = k.draftDesign();
  const bd = d.board!;
  const m = new Kernel();
  m.load({ ...d, board: { ...bd, drawn: { ...bd.drawn!, vias: bd.drawn!.vias.map((v) => (Math.hypot(v.x - 21.8, v.y - 3) < 0.01 ? { ...v, drill: 0.5, pad: 0.55 } : v)) } } } as Design);
  return m.board();
};
/** The layout's checks as the app lists them: the board's with its files' findings. */
const checks = (b: BoardView) => mergeFindings(b.diagnostics, fabDiagnostics(checkBoardFiles(b), b));
const holeDiags = (b: BoardView) => fabDiagnostics(checkBoardFiles(b), b).filter((d) => d.code.startsWith('FAB.HOLE'));

describe('the ring and wall of the plated holes in the board\'s checks', () => {
  it('warns once for a 0.55 / 0.5 via, naming its four layers, where the board has it', () => {
    const k = jlc4();
    expect(ops(k, { op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'draw_via', at: [21.8, 3], net: '+3V3' }).status).toBe('ok');
    const d = k.draftDesign();
    const bd = d.board!;
    const m = new Kernel();
    m.load({ ...d, board: { ...bd, drawn: { ...bd.drawn!, vias: bd.drawn!.vias.map((v) => (Math.hypot(v.x - 21.8, v.y - 3) < 0.01 ? { ...v, drill: 0.5, pad: 0.55 } : v)) } } } as Design);
    const ds = holeDiags(m.board());
    expect(ds).toEqual([
      {
        code: 'FAB.HOLE_RING',
        severity: 'warning',
        message: 'Production files: the via (+3V3): its 0.5 mm hole has a 0.025 mm copper ring on F.Cu, In1.Cu, In2.Cu, B.Cu; JLCPCB needs 0.05 mm.',
        entities: ['net:+3V3'],
        at: { x: 21.8, y: 3 },
        source: expect.any(String),
      },
    ]);
  }, 120_000);

  it('warns where other copper is nearer a via\'s wall than the profile asks, one per via', () => {
    const b = jlc4().board();
    expect(holeDiags(b)).toEqual([]);
    // the planes stand 0.35 mm from the walls of the 0.6 / 0.3 vias; a profile asking 0.5
    const strict = { ...b, fab: { ...b.fab!, limits: { ...b.fab!.limits, holeToCopperInner: 0.5 } } };
    const ds = holeDiags(strict);
    expect(ds.length).toBeGreaterThan(0);
    expect(ds.every((d) => d.code === 'FAB.HOLE_COPPER' && d.severity === 'warning')).toBe(true);
    expect(ds[0]!.message).toMatch(/^Production files: the via \(.+\): its 0\.3 mm hole has other copper 0\.3[45]\d* mm from its wall on In\d\.Cu(, In\d\.Cu)?; JLCPCB needs 0\.5 mm\.$/);
    // each at one of the board's vias (board coordinates, y down)
    expect(ds.every((d) => b.vias.some((v) => Math.hypot(d.at!.x - v.x, d.at!.y - v.y) < 0.01))).toBe(true);
    expect(new Set(ds.map((d) => `${d.at!.x},${d.at!.y}`)).size).toBe(ds.length);
  }, 120_000);

  it('is quiet on a routed 2-layer board, both boards of a design of two and a board in a panel', () => {
    const two = buck();
    expect(ops(two, { op: 'route' }).status).toBe('ok');
    expect(holeDiags(two.board())).toEqual([]);
    const k = twoBoards();
    for (const { id, name } of k.boardList()) {
      expect(ops(k, { op: 'route', board: name }).status).toBe('ok');
      const b = k.board({}, id);
      expect(b.vias.length, id).toBeGreaterThan(0);
      expect(holeDiags(b), id).toEqual([]);
    }
    const p = buck();
    expect(ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' }).status).toBe('ok');
    expect(holeDiags(p.board())).toEqual([]);
  }, 240_000);
});

describe('one message per problem in the layout\'s checks', () => {
  it('lists a via\'s thin ring once, as the DRC finding that names it; a finding of the files alone stays', () => {
    for (const b of [thinVia(), thinVia(true)]) {
      const rings = checks(b).filter((d) => /RING/.test(d.code));
      expect(rings.map((d) => [d.code, d.at, d.entities])).toEqual([['DRC.FAB_VIA_RING', { x: 21.8, y: 3 }, ['v1']]]);
    }
    // copper near a via's wall: the files show it, no DRC check does
    const b = jlc4().board();
    const strict = { ...b, fab: { ...b.fab!, limits: { ...b.fab!.limits, holeToCopperInner: 0.5 } } };
    expect(checks(strict).filter((d) => d.code === 'FAB.HOLE_COPPER')).toEqual(holeDiags(strict));
  }, 240_000);

  it('makes two findings of one code at one hole one', () => {
    const at = { x: 5, y: 5 };
    const f: Diagnostic = { code: 'FAB.HOLE_COPPER', severity: 'warning', message: 'Production files: …', entities: [] };
    expect(mergeFindings([], [{ ...f, at }, { ...f, at: { x: 5.01, y: 5 } }, { ...f, at: { x: 6, y: 5 } }]).map((d) => d.at)).toEqual([at, { x: 6, y: 5 }]);
  });

  it('leaves the checks of clean boards as they are: 4 and 2 layers, a design of two boards, a panel', () => {
    const same = (b: BoardView) => expect(checks(b)).toEqual(b.diagnostics);
    same(jlc4().board());
    const two = buck();
    expect(ops(two, { op: 'route' }).status).toBe('ok');
    same(two.board());
    const k = twoBoards();
    for (const { id, name } of k.boardList()) {
      expect(ops(k, { op: 'route', board: name }).status).toBe('ok');
      same(k.board({}, id));
    }
    const p = buck();
    expect(ops(p, { op: 'set_board', width_mm: 40, height_mm: 30 }, { op: 'set_panel' }, { op: 'route' }).status).toBe('ok');
    same(p.board());
  }, 240_000);
});
