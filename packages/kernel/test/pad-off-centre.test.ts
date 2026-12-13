import { describe, expect, it } from 'vitest';
import type { BoardView, Transaction } from '@4k7/schema';
import { resolveBoard } from '../src/boards.ts';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * A power track that ends on a pad but comes into it off the pad's centre axis (a buck's SW link
 * into the inductor's 4.2 × 1.6 mm pad, 0.5 mm to the side) is named DRC.PAD_OFF_CENTRE, a soft
 * warning on drawn copper (issue #455, docs/design/layout.md, drawn copper).
 */
const ok = (k: Kernel, ops: Transaction['ops']) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const offCentre = (b: BoardView) => b.diagnostics.filter((x) => x.code === 'DRC.PAD_OFF_CENTRE');

/** L9 (IND-4x4, turned so its pads are 4.2 mm wide along x) on net SW, then a 0.8 mm track drawn up into L9.1, `dx` off its centre. */
function design(k: Kernel, o: { dx: number; power?: boolean; width?: number; board?: string }) {
  const on = o.board ? { board: o.board } : {};
  const sheet = o.board ? { sheet: 'LED' } : {};
  ok(k, [
    { op: 'set_board', ...on, width_mm: 30, height_mm: 20, layers: 2 },
    { op: 'add_part', part: 'generic:L', refdes: 'L9', params: { inductance: '10uH', package: 'IND-4x4' }, ...sheet },
    { op: 'add_part', part: 'generic:C', refdes: 'C9', params: { capacitance: '10uF', package: '1206' }, ...sheet },
    { op: 'connect', pins: ['L9.1', 'C9.1'], net: 'SWX' },
    ...(o.power ?? true ? [{ op: 'set_net', net: 'SWX', max_current: 2 } as Transaction['ops'][number]] : []),
    { op: 'place', ref: 'L9', x_mm: 15, y_mm: 8, rot: 90, ...on },
    ...(o.board ? ([['J3', 4, 4], ['R4', 26, 4], ['D2', 26, 17]] as const).map(([r, x, y]) => ({ op: 'place', ref: r, x_mm: x, y_mm: y, rot: 0, board: o.board }) as Transaction['ops'][number]) : []),
    { op: 'set_copper_mode', mode: 'drawn', keep: false, ...on },
  ]);
  const id = o.board ? resolveBoard(k.draftDesign(), o.board).id : undefined;
  const pad = k.board({}, id).parts.find((p) => p.refdes === 'L9')!.pads.find((p) => p.number === '1')!;
  expect([pad.w, pad.h]).toEqual([4.2, 1.6]);
  const x = pad.x + o.dx;
  const r = ok(k, [{ op: 'draw_track', from: [x, pad.y + 6], to: [x, pad.y], net: 'SWX', width_mm: o.width ?? 0.8, ...on }]);
  return { b: k.board({}, id), effect: r.results.at(-1)!.effect };
}

describe('a power track into a pad off its centre (issue #455)', () => {
  it('names the track, the pad and the offset, in the draw_track that made it too', () => {
    const k = new Kernel();
    const { b, effect } = design(k, { dx: 0.5 });
    expect(offCentre(b).map((x) => [x.severity, x.entities])).toEqual([['warning', ['t1']]]);
    expect(offCentre(b)[0]!.message).toMatch(/^Track t1 \(SWX, F\.Cu, 0\.8 mm\) comes into L9\.1 \(4\.2 × 1\.6 mm\) 0\.50 mm off its centre.*draw_track to "L9\.1"/);
    expect(effect).toMatch(/DRC\.PAD_OFF_CENTRE/);
    ok(k, [{ op: 'add_waiver', code: 'DRC.PAD_OFF_CENTRE', entities: ['t1'], reason: 'the user wants it here' }]);
    expect(offCentre(k.board()).map((x) => !!x.waivedBy)).toEqual([true]);
  });

  it('is silent for the track centred, a signal track, a track as wide as the pad', () => {
    expect(offCentre(design(new Kernel(), { dx: 0 }).b)).toEqual([]);
    expect(offCentre(design(new Kernel(), { dx: 0.3 }).b)).toEqual([]); // within 10 % of 4.2 mm
    expect(offCentre(design(new Kernel(), { dx: 0.5, power: false }).b)).toEqual([]);
    expect(offCentre(design(new Kernel(), { dx: 0.5, width: 4.2 }).b)).toEqual([]);
  });

  it('the same on the second board of a design', () => {
    const { b } = design(twoBoards(), { dx: 0.5, board: 'LED board' });
    expect(offCentre(b).map((x) => x.entities)).toEqual([['t1']]);
    expect(offCentre(design(twoBoards(), { dx: 0, board: 'LED board' }).b)).toEqual([]);
  });
});
