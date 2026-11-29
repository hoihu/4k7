import { describe, expect, it } from 'vitest';
import { DEFAULT_BOARD, DEFAULT_RULES } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { resolveBoard } from '../src/boards.ts';
import { buck, twoBoards } from './fixtures.ts';

// A via's pad must be at least its drill + 0.1 mm (the add_vias / draw_via rule), for the board's via rules too.
const set = (k: Kernel, o: Record<string, unknown>) => k.transact({ summary: 'rules', ops: [{ op: 'set_board', ...o } as never] });
const ring = (k: Kernel, board?: string) => k.board({}, board && resolveBoard(k.draftDesign(), board).id).diagnostics.filter((x) => x.code === 'DRC.VIA_RULE_RING');

describe('the board\'s via rules keep a copper ring', () => {
  it('set_board refuses a pad not 0.1 mm wider than the drill, naming both and the minimum', () => {
    const k = buck();
    const r = set(k, { via_drill_mm: 0.6, via_pad_mm: 0.6 });
    expect(r.status).toBe('rejected');
    expect(r.rejection?.message).toMatch(/0\.6 mm via pad.*0\.6 mm drill.*via_pad_mm at least 0\.7 mm/);
    expect(set(k, { via_drill_mm: 0.6, via_pad_mm: 0.4 }).status).toBe('rejected');
    expect(k.board().rules).toMatchObject({ viaDrill: DEFAULT_RULES.viaDrill, viaPad: DEFAULT_RULES.viaPad });
  });

  it('checks the resulting rules when only one field changes', () => {
    const k = buck();
    expect(set(k, { via_drill_mm: 0.5, via_pad_mm: 0.6 }).status).toBe('ok'); // exactly drill + 0.1
    expect(set(k, { via_drill_mm: 0.6 }).status).toBe('rejected');
    expect(set(k, { via_pad_mm: 0.5 }).status).toBe('rejected');
    expect(set(k, { via_drill_mm: 0.2, via_pad_mm: 0.3 }).status).toBe('ok');
  });

  it('reports a loaded design with such rules as an error, and none for the defaults', () => {
    const k = buck();
    expect(ring(k)).toEqual([]);
    const d = k.draftDesign();
    const m = new Kernel();
    const b = d.board ?? DEFAULT_BOARD;
    m.load({ ...d, board: { ...b, rules: { ...b.rules, viaDrill: 0.6, viaPad: 0.6 } } });
    const [x] = ring(m);
    expect(x).toMatchObject({ severity: 'error' });
    expect(x!.message).toMatch(/0\.6 mm via pad.*0\.6 mm drill.*0\.7 mm/);
  });

  it('holds on the second board of a design', () => {
    const k = twoBoards();
    expect(set(k, { board: 'LED board', via_drill_mm: 0.6, via_pad_mm: 0.6 }).status).toBe('rejected');
    const d = k.draftDesign();
    const b2 = d.boards!.b_2!;
    const m = new Kernel();
    m.load({ ...d, boards: { ...d.boards, b_2: { ...b2, settings: { ...(b2.settings ?? DEFAULT_BOARD), rules: { ...(b2.settings ?? DEFAULT_BOARD).rules, viaDrill: 0.6, viaPad: 0.4 } } } } });
    expect(ring(m, 'Main')).toEqual([]);
    const [x] = ring(m, 'LED board');
    expect(x).toMatchObject({ severity: 'error', entities: ['LED board'] });
    expect(x!.message).toMatch(/LED board/);
  });
});
