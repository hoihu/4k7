import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { registerUserParts, unregisterUserPart } from '@4k7/parts';
import type { Design, PartCard } from '@4k7/schema';
import { Kernel, readModel, type ModelRead } from '../src/index.ts';
import { sha256 } from '../src/spice.ts';
import { buck, twoBoards } from './fixtures.ts';

/** P2 step 5a: the model slot on the card, set_model / remove_model and the reader (docs/design/simulation-netlist.md). */

/** A dual op-amp as a library part: two channels, one supply. */
const dual: PartCard = {
  id: 'acme:DUALOP-TEST',
  mpn: 'DUALOP-TEST',
  description: 'Dual op-amp',
  category: 'ic',
  refPrefix: 'U',
  pins: [
    { number: '1', name: 'OUTA', type: 'out' },
    { number: '2', name: 'INA-', type: 'in' },
    { number: '3', name: 'INA+', type: 'in' },
    { number: '4', name: 'V-', type: 'pwr_in' },
    { number: '5', name: 'INB+', type: 'in' },
    { number: '6', name: 'INB-', type: 'in' },
    { number: '7', name: 'OUTB', type: 'out' },
    { number: '8', name: 'V+', type: 'pwr_in' },
  ],
  params: {},
  provenance: { source: 'datasheet' },
};
registerUserParts([dual]);
afterAll(() => unregisterUserPart(dual.id));

/** A model of our own (no vendor text in the repo): a gain stage with a nested output subckt. */
const OPAMP = `* Single-pole op-amp, written for 4k7's tests
.subckt OPA_TEST inp inn vcc vee out
+ params: gain=100k
Rin inp inn 10meg ; input resistance
E1 mid 0 inp inn {gain}
Xo mid out OUTSTAGE
.subckt OUTSTAGE a b
Rout a b 100
.ends OUTSTAGE
.ends OPA_TEST
`;
const ROWS = [['3', '2', '8', '4', '1'], ['INB+', 'INB-', '8', 'V-', '7']];
const FROM = { kind: 'user' as const, file: 'opa_test.lib', licence: 'CC0-1.0' };

const edit = (k: Kernel, ops: unknown[]) => k.transact({ summary: 'model', ops } as never);
const setModel = (ref: string, extra: Record<string, unknown> = {}) => ({ op: 'set_model', ref, text: OPAMP, instances: ROWS, from: FROM, ...extra });
function placed(): Kernel {
  const k = buck();
  expect(edit(k, [{ op: 'add_part', part: dual.id, refdes: 'U5' }]).status).toBe('ok');
  k.accept();
  return k;
}
const refused = (k: Kernel, op: unknown) => {
  const r = edit(k, [op]);
  expect(r.status).toBe('rejected');
  return r.rejection!;
};

describe('readModel', () => {
  it('reads a subckt\'s name and ports across continuations, comments and a nested subckt', () => {
    expect(readModel(OPAMP)).toEqual({ defines: [{ name: 'OPA_TEST', kind: 'subckt', ports: ['inp', 'inn', 'vcc', 'vee', 'out'] }] });
  });

  it('gives a .model line\'s kind and terminals', () => {
    expect(readModel('.model DTEST D(Is=1e-14 N=1.8 Rs=0.5)')).toEqual({ defines: [{ name: 'DTEST', kind: 'D', ports: ['A', 'K'] }] });
    expect((readModel('.model QT npn (bf=200)') as ModelRead).defines[0]).toMatchObject({ kind: 'NPN', ports: ['C', 'B', 'E'] });
  });

  it.each([
    ['.control', '.control\nshell rm -rf ~\n.endc', 1, /script/],
    ['.include', '.include other.lib', 1, /reads a file/],
    ['.lib file', '.lib "models.lib" typ', 1, /reads a file/],
    ['.tran', '.tran 1u 1m', 1, /analysis/],
    ['.op', '.op', 1, /analysis/],
    ['.options', '.options reltol=1e-4', 1, /setting of the deck/],
    ['.end', '.end', 1, /setting of the deck/],
  ])('refuses %s with its line', (_what, line, at, why) => {
    const text = OPAMP.replace('.ends OPA_TEST', `${line}\n.ends OPA_TEST`);
    const lineNo = OPAMP.split('\n').indexOf('.ends OPA_TEST') + at;
    const r = readModel(text) as { error: string };
    expect(r.error).toMatch(new RegExp(`^Line ${lineNo}: `));
    expect(r.error).toMatch(why);
  });

  it('refuses an encrypted model and one past 256 kB', () => {
    expect((readModel(`* header\n$CDNENCSTART\n0a1b2c\n$CDNENCFINISH`) as { error: string }).error).toMatch(/^Line 2: .*encrypted/);
    const big = OPAMP.replace('.ends OPA_TEST', `${'* padding\n'.repeat(30_000)}.ends OPA_TEST`);
    expect((readModel(big) as { error: string }).error).toMatch(/at most 256 kB/);
  });

  it('hashes as SHA-256 does', () => {
    for (const t of ['', 'abc', 'x'.repeat(55), 'y'.repeat(56), 'µΩ'.repeat(500), OPAMP]) expect(sha256(t)).toBe(createHash('sha256').update(t).digest('hex'));
  });
});

describe('set_model and remove_model', () => {
  it('sets a subckt on a dual op-amp with two instances, reads back, undoes and removes', () => {
    const k = placed();
    const r = edit(k, [setModel('U5')]);
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    expect(r.results[0]!.effect).toBe('U5: SPICE model OPA_TEST (subckt, ports inp inn vcc vee out), 2 instances, user from opa_test.lib, under CC0-1.0');
    k.accept();
    const model = k.committedDesign().parts[dual.id]!.model!;
    expect(model).toMatchObject({ text: OPAMP, name: 'OPA_TEST', kind: 'subckt', dialect: 'spice3', instances: [['3', '2', '8', '4', '1'], ['5', '6', '8', '4', '7']] });
    expect(model.from).toMatchObject({ ...FROM, hash: `sha256:${createHash('sha256').update(OPAMP).digest('hex')}` });
    expect(model.from.got).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((k.query({ op: 'get_part', id: dual.id }) as PartCard).model?.name).toBe('OPA_TEST');
    k.undo();
    expect(k.committedDesign().parts[dual.id]!.model).toBeUndefined();
    k.redo();
    expect(edit(k, [{ op: 'remove_model', ref: 'U5' }]).results[0]!.effect).toBe('U5: model OPA_TEST removed');
    k.accept();
    expect(k.committedDesign().parts[dual.id]!.model).toBeUndefined();
  });

  it('refuses an unknown pin, a wrong row length, a signal pin on two ports, a wrong name and a bad text', () => {
    const k = placed();
    expect(refused(k, setModel('U5', { instances: [['3', '2', '8', '4', '9']] }))).toMatchObject({ code: 'PIN_UNKNOWN', message: expect.stringMatching(/no pin "9" for port out/) });
    expect(refused(k, setModel('U5', { instances: [['3', '2', '8', '4']] })).message).toMatch(/Instance 1 gives 4 pins; OPA_TEST has 5 ports/);
    expect(refused(k, setModel('U5', { instances: [ROWS[0], ['5', '6', '8', '4', '3']] })).message).toMatch(/Pin 3 INA\+ is on port inp and on port out/);
    expect(refused(k, setModel('U5', { name: 'OUTSTAGE' })).message).toMatch(/defines no "OUTSTAGE": it defines OPA_TEST \(subckt\)/);
    expect(refused(k, setModel('U5', { text: '.include x.lib' })).message).toMatch(/^The model for U5: Line 1: .include reads a file/);
  });

  it('refuses a generic card shared by parts of other values', () => {
    const k = buck();
    const r = refused(k, { op: 'set_model', ref: 'C2', text: '.model DX D(Is=1e-14)', instances: [['1', '2']], from: FROM });
    expect(r.message).toMatch(/generic part used by .*C2/);
  });

  it('reaches a part\'s components on two boards, and undo restores both', () => {
    const k = twoBoards();
    expect(edit(k, [{ op: 'add_part', part: dual.id, refdes: 'U5' }, { op: 'add_part', part: dual.id, refdes: 'U6', sheet: 'LED' }]).status).toBe('ok');
    k.accept();
    const r = edit(k, [setModel('U6')]);
    expect(r.results[0]!.effect).toMatch(/^U5, U6: SPICE model OPA_TEST/);
    k.accept();
    const d = k.committedDesign();
    expect(Object.keys(d.boards!)).toHaveLength(2);
    expect(d.parts[dual.id]!.model?.name).toBe('OPA_TEST');
    k.undo();
    expect(k.committedDesign().parts[dual.id]!.model).toBeUndefined();
  });

  it('a design saved before loads and round-trips unchanged', () => {
    const saved = JSON.parse(JSON.stringify(placed().committedDesign())) as Design;
    expect(Object.values(saved.parts).some((p) => 'model' in p)).toBe(false);
    const k = new Kernel();
    k.load(saved);
    expect(k.committedDesign()).toEqual(saved);
    expect(edit(k, [setModel('U5')]).status).toBe('ok');
  });
});
