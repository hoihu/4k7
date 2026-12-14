import { describe, expect, it } from 'vitest';
import { draftToCard } from '@4k7/parts';
import type { PartDraft, SheetView } from '@4k7/schema';
import { twoBoards } from './fixtures.ts';

/** An imported buck converter's symbol sides its pins by role (hoihu/4k7#457). See docs/design/part-ingest.md. */
const pins: [string, PartDraft['pins'][number]['type']][] = [['AVIN', 'pwr_in'], ['PVIN', 'pwr_in'], ['EN', 'in'], ['SW', 'pwr_out'], ['VOS', 'in'], ['FB', 'in'], ['PG', 'oc'], ['SS', 'passive'], ['GND', 'pwr_in']];
const card = draftToCard({
  mpn: 'BUCK9', manufacturer: 'Acme', description: 'Step-down converter', category: 'ic',
  package: { name: 'QFN9', family: 'QFN', pins: 9, pitch_mm: 0.5, body_mm: [3, 3], span_mm: [3, 3] },
  pins: pins.map(([name, type], i) => ({ number: String(i + 1), name, type })),
}).card!;

describe('an imported regulator on a design of two boards', () => {
  const sides = (sheets: SheetView[]) => {
    const s = sheets.flatMap((v) => v.symbols).find((x) => x.refdes === 'U9')!;
    const on = (side: string) => s.pins.filter((p) => p.side === side).map((p) => p.name).sort();
    return { left: on('left'), right: on('right'), bottom: on('bottom') };
  };

  it('draws its inputs left, outputs right, ground below; leaves the other parts and a user layout alone', () => {
    const k = twoBoards();
    const before = k.state().view.sheets.flatMap((v) => v.symbols).map((s) => ({ refdes: s.refdes, pins: s.pins.map((p) => `${p.name}:${p.side}`) }));
    const d = k.committedDesign();
    d.parts[card.id] = card;
    k.load(d);
    const add = k.transact({ summary: 'buck', ops: [{ op: 'add_part', part: card.id, refdes: 'U9', sheet: 'LED' }, { op: 'connect', pins: ['U9.SW'], net: 'SW9' }] } as never);
    expect(add.status, JSON.stringify(add.rejection)).toBe('ok');
    k.accept();
    expect(sides(k.state().view.sheets)).toEqual({ left: ['AVIN', 'EN', 'PVIN'], right: ['FB', 'PG', 'SS', 'SW', 'VOS'], bottom: ['GND'] });
    const after = k.state().view.sheets.flatMap((v) => v.symbols).filter((s) => s.refdes !== 'U9').map((s) => ({ refdes: s.refdes, pins: s.pins.map((p) => `${p.name}:${p.side}`) }));
    expect(after).toEqual(before);
    // a layout the user set stays as they set it
    const set = k.transact({ summary: 'mine', ops: [{ op: 'set_symbol', ref: 'U9', layout: { left: ['SW', 'VOS', 'FB', 'PG', 'SS'], right: ['AVIN', 'PVIN', 'EN'], top: [], bottom: ['GND'] } }] } as never);
    expect(set.status, JSON.stringify(set.rejection)).toBe('ok');
    k.accept();
    expect(sides(k.state().view.sheets)).toEqual({ left: ['FB', 'PG', 'SS', 'SW', 'VOS'], right: ['AVIN', 'EN', 'PVIN'], bottom: ['GND'] });
    // and set_symbol without a layout goes back to the generated one
    expect(k.transact({ summary: 'gen', ops: [{ op: 'set_symbol', ref: 'U9', layout: null }] } as never).status).toBe('ok');
    k.accept();
    expect(sides(k.state().view.sheets)).toEqual({ left: ['AVIN', 'EN', 'PVIN'], right: ['FB', 'PG', 'SS', 'SW', 'VOS'], bottom: ['GND'] });
  });
});
