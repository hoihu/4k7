import { describe, expect, it } from 'vitest';
import type { PartCard, Transaction } from '@4k7/schema';
import { Kernel } from '../src/index.ts';
import { twoBoards } from './fixtures.ts';

/**
 * ERC.OUTPUT_CONFLICT counts drivers, not pins: pins of one component sharing a name (a buck's SW
 * on pins 1 and 2, a paralleled power stage) are one driver. Different names, or different
 * components, still conflict (hoihu/4k7#452).
 */
const buck: PartCard = {
  id: 'acme:BUCK',
  mpn: 'acme:BUCK',
  description: 'buck converter with SW on two pins',
  category: 'ic',
  refPrefix: 'U',
  pins: [
    { number: '1', name: 'SW', type: 'out' },
    { number: '2', name: 'SW', type: 'out' },
    { number: '3', name: 'VOUT', type: 'pwr_out' },
    { number: '4', name: 'VOUT2', type: 'pwr_out' },
  ],
  params: {},
  provenance: { source: 'datasheet' },
};

const conflicts = (k: Kernel) => k.state().diagnostics.filter((x) => x.code === 'ERC.OUTPUT_CONFLICT' && !x.waivedBy);

function run(k: Kernel, ops: Transaction['ops']) {
  const d = k.committedDesign();
  d.parts[buck.id] = buck;
  k.load(d);
  const r = k.transact({ summary: 'x', ops });
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  k.accept();
  return conflicts(k);
}

const parts = (sheet?: string): Transaction['ops'] => [
  { op: 'add_part', part: 'acme:BUCK', refdes: 'U9', ...(sheet ? { sheet } : {}) },
  { op: 'add_part', part: 'generic:L', refdes: 'L9', params: { inductance: '1uH' }, ...(sheet ? { sheet } : {}) },
];

describe('ERC.OUTPUT_CONFLICT with paralleled pins', () => {
  it('two SW pins of one IC on the SW net with an inductor are one driver', () => {
    expect(run(new Kernel(), [...parts(), { op: 'connect', net: 'SW9', pins: ['U9.SW', 'L9.1'] }])).toEqual([]);
  });

  it('two outputs of one IC with different names still conflict', () => {
    const c = run(new Kernel(), [...parts(), { op: 'connect', net: 'OUT', pins: ['U9.VOUT', 'U9.VOUT2', 'L9.1'] }]);
    expect(c.map((x) => x.entities)).toEqual([['net:OUT']]);
  });

  it('outputs of two components still conflict', () => {
    const c = run(new Kernel(), [
      ...parts(),
      { op: 'add_part', part: 'acme:BUCK', refdes: 'U10' },
      { op: 'connect', net: 'SW9', pins: ['U9.SW', 'U10.SW', 'L9.1'] },
    ]);
    expect(c).toHaveLength(1);
    expect(c[0]!.message).toMatch(/U9\.SW.*U10\.SW/);
  });

  it('holds on the second board of a two-board design', () => {
    const k = twoBoards();
    expect(run(k, [...parts('LED'), { op: 'connect', net: 'SW9', pins: ['U9.SW', 'L9.1'] }])).toEqual([]);
    expect(run(k, [{ op: 'add_part', part: 'acme:BUCK', refdes: 'U10', sheet: 'LED' }, { op: 'connect', net: 'SW9', pins: ['U10.SW'] }])).toHaveLength(1);
  });
});
