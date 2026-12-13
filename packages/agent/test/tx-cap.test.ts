import { describe, expect, it } from 'vitest';
import { TOOL_RESULT_CHARS, type Diagnostic, type TransactionResult } from '@4k7/schema';
import { buck } from '../../kernel/test/fixtures.ts';
import { compactTx } from '../src/index.ts';

// A design_edit of 195 ops (48 parts replaced, each move listing what followed and its checks) came
// back as 110k characters, too long to return to the agent (#469): the answer is kept short.
describe('a design_edit result of many ops stays short enough to return', () => {
  it('a real transaction of 160 ops whose effects each carry their checks', () => {
    const k = buck();
    k.transact({ summary: 'drawn', ops: [{ op: 'set_copper_mode', mode: 'drawn', keep: false }] });
    const ops = Array.from({ length: 160 }, (_, i) => ({ op: 'draw_track', net: 'GND', from: [2 + (i % 20), 2 + Math.floor(i / 20) * 3], to: [2 + (i % 20), 3 + Math.floor(i / 20) * 3] }));
    const r = k.transact({ summary: 'many', ops });
    expect(r.status).toBe('ok');
    expect(r.results.reduce((s, x) => s + x.effect.length, 0)).toBeGreaterThan(2 * TOOL_RESULT_CHARS);
    const out = compactTx(r);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(TOOL_RESULT_CHARS);
    // each op still says what it did
    expect(out.effects).toHaveLength(160);
    for (const e of out.effects) expect(e).toMatch(/^track t\d+: GND/);
  });

  it('many introduced findings: the first listed, the rest counted', () => {
    const diag = (i: number): Diagnostic => ({ code: i % 2 ? 'DRC.SHORT' : 'DRC.CLEARANCE', severity: 'error', message: `Track t${i} ${'is too close to other copper '.repeat(20)}`, entities: [`t${i}`, `t${i + 1}`], fixHints: [{ op: 'erase_copper', ids: [`t${i}`] }] as never });
    const r = { status: 'ok', dryRun: false, results: Array.from({ length: 195 }, (_, i) => ({ op: 'place', effect: `D${i} locked at (1, 2) mm; ${'check: error DRC.SHORT: something long. '.repeat(15)}` })), diff: {}, counts: { error: 80, warning: 0, info: 0 }, introduced: Array.from({ length: 80 }, (_, i) => diag(i)), resolved: Array.from({ length: 80 }, (_, i) => diag(i)) } as unknown as TransactionResult;
    const out = compactTx(r);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(TOOL_RESULT_CHARS);
    expect(out.effects[7]).toMatch(/^D7 locked at \(1, 2\) mm/);
    expect(out.introduced.length).toBeGreaterThan(3);
    expect(out.introduced_more).toMatch(/^\d+ more \(DRC\.\w+, DRC\.\w+\): get_board lists them$/);
  });

  it('a short result is left as it was', () => {
    const r = { status: 'ok', dryRun: false, results: [{ op: 'place', effect: 'x'.repeat(3000) }], diff: {}, counts: { error: 0, warning: 0, info: 0 }, introduced: [], resolved: [] } as unknown as TransactionResult;
    expect(compactTx(r).effects[0]).toHaveLength(3000);
    expect(compactTx(r)).not.toHaveProperty('introduced_more');
  });
});
