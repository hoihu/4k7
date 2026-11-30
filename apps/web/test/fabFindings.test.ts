import { describe, expect, it } from 'vitest';
import type { BoardFilesCheck, CopperCheck } from '@4k7/fab';
import type { BoardView, Diagnostic } from '@4k7/schema';
import { FabWatch, fabRefusal } from '../src/lib/fabFindings.ts';

/** A routed board of one part whose copper is told apart by `x` (where its track ends). */
const board = (x: number, routing: BoardView['routing'] = 'done') =>
  ({
    outline: { x: 0, y: 0, w: 20, h: 10 },
    layers: ['F.Cu', 'B.Cu'],
    parts: [{ refdes: 'J1', pads: [{ number: '1', x: 2, y: 3, w: 1, h: 1, shape: 'rect', netId: 'n1' }] }],
    tracks: [{ layer: 'F.Cu', width: 0.25, pts: [2, 3, x, 3], netId: 'n1' }],
    vias: [],
    zones: [],
    netNames: { n1: 'GND' },
    routing,
  }) as unknown as BoardView;

/** What the files of a board show: a short at (5, 7) in the files' coordinates (y up). */
const short: CopperCheck = {
  findings: [{ kind: 'short', nets: ['+5V', 'GND'], text: 'GND and +5V are joined in the files: J1.1 (GND) touches copper of +5V on In2.Cu', layer: 'In2.Cu', at: { x: 5, y: 7 }, area: [4, 6, 6, 8], pads: ['J1.1'] }],
  found: 1, total: 1, notFound: [], openInDesign: 0, copper: {}, nets: 2, layers: ['F.Cu', 'B.Cu'], holes: 0, resolution: 0.02, ms: 1,
};

function watch() {
  const checked: BoardView[] = [];
  const w = new FabWatch(async (b) => (checked.push(b), short), () => {}, 0);
  return { w, checked };
}

describe('the production files\' findings of the routed board', () => {
  it('shows a short of the files as FAB.SHORT, an error where the board has it', async () => {
    const { w } = watch();
    w.update(board(10), true);
    const ds = await w.settled();
    expect(ds).toEqual([expect.objectContaining({ code: 'FAB.SHORT', severity: 'error', at: { x: 5, y: 3 }, entities: ['J1.1', 'net:+5V', 'net:GND'] })]);
    expect(ds[0]!.message).toMatch(/^Production files: GND and \+5V/);
  });

  it('checks once for edits in a row: the last board', async () => {
    const { w, checked } = watch();
    w.update(board(10), true);
    w.update(board(11), true);
    w.update(board(12), true);
    await w.settled();
    expect(checked.map((b) => b.tracks[0]!.pts[2])).toEqual([12]);
  });

  it('drops the findings when the copper changes, and has them again at once when it comes back', async () => {
    const { w, checked } = watch();
    const a = board(10);
    w.update(a, true);
    expect(await w.settled()).toHaveLength(1);
    // laid again, not routed yet: nothing to show
    w.update(board(11), false);
    expect(w.current()).toEqual([]);
    // routed with other copper: not the first board's findings
    w.update(board(11), true);
    expect(w.current()).toEqual([]);
    expect(await w.settled()).toHaveLength(1);
    // the first copper again (undo): its findings without a new check
    w.update(board(10), true);
    expect(w.current()).toHaveLength(1);
    expect(checked).toHaveLength(2);
  });

  it('does not check a board whose routing is not done, or a board without parts', async () => {
    const { w, checked } = watch();
    w.update(board(10, 'stale'), true);
    w.update({ ...board(10), parts: [] }, true);
    expect(await w.settled()).toEqual([]);
    expect(checked).toEqual([]);
  });

  it('shows a hole\'s thin ring and copper near its wall in the files as FAB.HOLE_RING / FAB.HOLE_COPPER warnings', async () => {
    const hole = { x: 5, y: 7, drill: 0.3, rule: 'via', net: 'GND' } as const;
    const c: BoardFilesCheck = {
      ...short,
      findings: [],
      rings: [{ ...hole, code: 'RING', layer: 'F.Cu', measured: 0.02, required: 0.05 }, { ...hole, code: 'RING', layer: 'B.Cu', measured: 0.03, required: 0.05 }],
      holeCopper: [{ ...hole, code: 'HOLE_COPPER', layer: 'In1.Cu', measured: 0.1, required: 0.2 }],
    };
    const w = new FabWatch(async () => c, () => {}, 0);
    w.update(board(10), true);
    const ds = await w.settled();
    expect(ds.map((d) => [d.code, d.severity, d.message, d.at])).toEqual([
      ['FAB.HOLE_RING', 'warning', 'Production files: the via (GND): its 0.3 mm hole has a 0.02 mm copper ring on F.Cu, B.Cu; the fab needs 0.05 mm.', { x: 5, y: 3 }],
      ['FAB.HOLE_COPPER', 'warning', 'Production files: the via (GND): its 0.3 mm hole has other copper 0.1 mm from its wall on In1.Cu; the fab needs 0.2 mm.', { x: 5, y: 3 }],
    ]);
    // warnings: propose is not refused for them
    expect(fabRefusal(ds)).toBeNull();
  });

  it('shows nothing when the check fails', async () => {
    const w = new FabWatch(() => Promise.reject(new Error('replaced by a newer check')), () => {}, 0);
    w.update(board(10), true);
    expect(await w.settled()).toEqual([]);
  });
});

describe('propose with the production files\' findings open', () => {
  it('is refused while a FAB.* error is open, naming the finding and where it is', async () => {
    const { w } = watch();
    w.update(board(10), true);
    const r = fabRefusal(await w.settled());
    expect(r?.count).toBe(1);
    expect(r?.text).toMatch(/^Refused: the board's production files .* have 1 error\(s\)/);
    expect(r?.text).toContain('- FAB.SHORT at 5.00, 3.00 J1.1,net:+5V,net:GND: Production files: GND and +5V');
  });

  it('is not refused for a warning (FAB.FLOATING) or for other checks\' errors', () => {
    const floating = { code: 'FAB.FLOATING', severity: 'warning', message: 'Production files: copper joined to no pad', entities: [] } as unknown as Diagnostic;
    const drc = { code: 'DRC.CLEARANCE', severity: 'error', message: 'too close', entities: [] } as unknown as Diagnostic;
    expect(fabRefusal([floating, drc])).toBeNull();
    expect(fabRefusal([])).toBeNull();
  });
});
