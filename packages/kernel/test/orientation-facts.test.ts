import { describe, expect, it } from 'vitest';
import type { BoardView } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

/** get_component and get_block say which way a placed part faces (issue #414; docs/design/layout.md §18). */

type Orientation = { facing?: { pad: string; net: string; pin: string; faces: boolean; angle_deg: number }[]; mark?: { kind: string; pad: string; dir: string } };

const ok = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'test', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  return r;
};
const BOARD = 'LED board';
const view = (k: Kernel) => k.board({}, resolveBoard(k.draftDesign(), BOARD).id);
const padOn = (b: BoardView, ref: string, net: string) => {
  const p = b.parts.find((x) => x.refdes === ref)!;
  return p.pads.find((x) => b.netNames[x.netId!] === net)!;
};
const orientation = (k: Kernel, ref: string) => (k.query({ op: 'get_component', ref }) as { orientation?: Orientation }).orientation;

/** The LED board of twoBoards with D2 placed at rot `rot` and R4 3 mm left of D2's anode at `r4rot`. */
function led(rot: number, r4rot: number): Kernel {
  const k = twoBoards();
  ok(k, [{ op: 'set_copper_mode', board: BOARD, mode: 'drawn', keep: false }, { op: 'place', board: BOARD, ref: 'D2', x_mm: 5, y_mm: 7, rot }]);
  const a = padOn(view(k), 'D2', 'LED_A');
  ok(k, [{ op: 'place', board: BOARD, ref: 'R4', x_mm: a.x - 3, y_mm: a.y, rot: r4rot }]);
  return k;
}

describe('orientation facts', () => {
  it('a resistor facing its pin and one facing away: faces yes/no and the angle', () => {
    // R4 left of D2's anode: at rot 0 its pad 2 (LED_A) is on its right, towards the pin; at 180 on its left
    const toward = orientation(led(90, 0), 'R4')!;
    expect(toward.facing).toEqual([{ pad: '2', net: 'LED_A', pin: 'D2.2', faces: true, angle_deg: expect.any(Number) }]);
    expect(toward.facing![0]!.angle_deg).toBeLessThan(10);
    const away = orientation(led(90, 180), 'R4')!;
    expect(away.facing).toEqual([{ pad: '2', net: 'LED_A', pin: 'D2.2', faces: false, angle_deg: expect.any(Number) }]);
    expect(away.facing![0]!.angle_deg).toBeGreaterThan(170);
    // a resistor has no polarity mark
    expect(away.mark).toBeUndefined();
  });

  it("an LED's cathode in board directions at rot 0 and 90 (y down: rot 90 turns the left pad to the top)", () => {
    expect(orientation(led(0, 0), 'D2')!.mark).toEqual({ kind: 'cathode', pad: '1', dir: 'W' });
    expect(orientation(led(90, 0), 'D2')!.mark).toEqual({ kind: 'cathode', pad: '1', dir: 'N' });
  });

  it('get_block lists them per part, on the board of the block', () => {
    const k = led(90, 180);
    ok(k, [{ op: 'describe', blocks: [{ title: 'LED', refs: ['J3', 'R4', 'D2'] }] }]);
    const b = k.query({ op: 'get_block', board: BOARD, block: 'LED' }) as { parts: { ref: string; orientation?: Orientation }[] };
    const of = (ref: string) => b.parts.find((p) => p.ref === ref)!.orientation;
    expect(of('R4')!.facing![0]).toMatchObject({ pad: '2', pin: 'D2.2', faces: false });
    expect(of('D2')!.mark).toEqual({ kind: 'cathode', pad: '1', dir: 'N' });
    // a connector: its pin 1
    expect(of('J3')!.mark).toMatchObject({ kind: 'pin1', pad: '1' });
  });

  it('a parked part says nothing; a part with only supply pads and no mark says nothing', () => {
    const k = buck();
    ok(k, [{ op: 'set_copper_mode', mode: 'drawn', keep: false }, { op: 'park', refs: ['R1'] }]);
    expect(orientation(k, 'R1')).toBeUndefined();
    expect(orientation(k, 'C1')).toBeUndefined(); // +12V / GND input capacitor
  });
});
