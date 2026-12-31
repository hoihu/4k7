import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design, Transaction } from '@4k7/schema';
import { Kernel, spiceNetlist, spiceNodeName, spiceValue, type SpiceNetlist, type SpiceSelection } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';

/** P2 step 1: the SPICE netlist writer (docs/design/simulation-netlist.md §3, §4). */

const tasks = new URL('../../agent/eval/tasks/', import.meta.url);
/** The op-amp front end brief's design, from its scripted ops. */
function opamp(): Design {
  const task = JSON.parse(readFileSync(new URL('opamp-frontend.json', tasks), 'utf8')) as { script: { type: string; name?: string; input?: Transaction }[][] };
  const k = new Kernel();
  for (const turn of task.script) for (const b of turn) if (b.type === 'tool_use' && b.name === 'design_edit') expect(k.transact(b.input!).status).not.toBe('rejected');
  k.accept();
  return { ...k.committedDesign(), name: 'opamp-frontend' };
}
const edit = (k: Kernel, ops: unknown[]) => {
  const r = k.transact({ summary: 'edit', ops } as never);
  expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
  k.accept();
};
const net = (d: Design, sel: SpiceSelection) => {
  const a = spiceNetlist(d, sel);
  if ('error' in a) throw new Error(a.error);
  return a;
};

const VALUE = /^-?\d+(\.\d+)?(e-?\d+)?(t|g|meg|k|m|u|n|p|f)?$/;
const TERMINALS: Record<string, number> = { R: 2, C: 2, L: 2, V: 2 };

/** The structural lint of §4: our own reading of the SPICE subset the writer means to write. */
function lint(a: SpiceNetlist): string[] {
  const bad: string[] = [];
  const lines = a.text!.trimEnd().split('\n');
  if (/[^\x20-\x7e\n]/.test(a.text!)) bad.push('not ASCII');
  if (!lines[0]!.startsWith('*')) bad.push('line 1 is not a comment (the title)');
  if (lines[lines.length - 1] !== '.end') bad.push('the last line is not .end');
  const names = new Set<string>();
  const uses = new Map<string, number>();
  for (const l of lines.slice(1, -1)) {
    if (l.startsWith('*') || l === '.options rshunt=1e12') continue;
    const t = l.split(' ');
    const n = TERMINALS[t[0]![0]!];
    if (!n) { bad.push(`unknown line: ${l}`); continue; }
    if (names.has(t[0]!.toLowerCase())) bad.push(`name twice: ${t[0]}`);
    names.add(t[0]!.toLowerCase());
    const value = t[0]![0] === 'V' ? (t[n + 1] === 'DC' ? t[n + 2] : undefined) : t[n + 1];
    if (t.length !== n + (t[0]![0] === 'V' ? 3 : 2)) bad.push(`not ${n} nodes and a value: ${l}`);
    if (!value || !VALUE.test(value)) bad.push(`not a SPICE value: ${l}`);
    for (const node of t.slice(1, n + 1)) {
      if (!/^[a-z0-9_]+$/.test(node)) bad.push(`node ${node} is not [a-z0-9_]`);
      uses.set(node, (uses.get(node) ?? 0) + 1);
    }
  }
  const ports = new Set(a.ports.map((p) => p.node));
  for (const [node, k] of uses) if (k < 2 && node !== '0' && !ports.has(node) && !node.startsWith('nc_')) bad.push(`node ${node} on one terminal`);
  for (const n of a.nodes) if (!uses.has(n.node)) bad.push(`node ${n.node} (${n.net}) reached by no element`);
  return bad;
}

describe('spiceNetlist goldens', () => {
  it('the anti-alias filter of the op-amp front end, by block and by refs', async () => {
    const d = opamp();
    const a = net(d, { block: 'Anti-alias filter' });
    await expect(a.text).toMatchFileSnapshot('./spice/__snapshots__/anti-alias.cir');
    expect(lint(a)).toEqual([]);
    expect(a.ports.map((p) => p.net)).toEqual(['AMP_OUT', 'ADC_IN']);
    expect(a.sources).toEqual([]);
    expect(a.elements.map((e) => `${e.ref}: ${e.taken}`)).toEqual(['C5: ideal capacitor 10nF (no esr)', 'R6: ideal resistor 1kΩ']);
    const r = net(d, { refs: ['R6', 'C5'] });
    expect(r.text!.split('\n').slice(1)).toEqual(a.text!.split('\n').slice(1));
    expect(lint(r)).toEqual([]);
  });

  it("the buck fixture's feedback divider by refs: +3V3 an ideal source, FB internal, the regulator's pin outside", async () => {
    const d = { ...buck().committedDesign(), name: 'buck' };
    const a = net(d, { refs: ['R1', 'R2'] });
    await expect(a.text).toMatchFileSnapshot('./spice/__snapshots__/buck-divider.cir');
    expect(lint(a)).toEqual([]);
    expect(a.text).toContain('V_p3v3 p3v3 0 DC 3.3\n');
    expect(a.sources).toEqual([{ node: 'p3v3', net: '+3V3', volts: 3.3, from: 'declared' }]);
    expect(a.ports).toEqual([{ node: 'fb', net: 'FB', outside: ['U1.VSNS'] }]);
    // the same parts as a block
    const k = buck();
    edit(k, [{ op: 'describe', blocks: [{ title: 'Regulator', refs: ['J1', 'C1', 'U1', 'C3', 'C4', 'R3', 'C5', 'D1', 'L1', 'C2'] }, { title: 'Feedback', refs: ['R1', 'R2'] }] }]);
    const b = net(k.committedDesign(), { block: 'feedback' });
    expect(b.text!.split('\n').slice(1)).toEqual(a.text!.split('\n').slice(1));
    expect(b.text!.split('\n')[0]).toBe('* 4k7: ' + k.committedDesign().name + ', block "Feedback" (R1 R2)');
  });

  it('is the same text for the same design', () => {
    const d = opamp();
    expect(net(structuredClone(d), { block: 'Anti-alias filter' }).text).toBe(net(d, { block: 'Anti-alias filter' }).text);
  });
});

describe('spiceNetlist nodes and values', () => {
  it('names nodes: +3V3 → p3v3, D- → dn, 0 and gnd get n_, a ground net is 0', () => {
    expect(spiceNodeName('+3V3')).toBe('p3v3');
    expect(spiceNodeName('D-')).toBe('dn');
    expect(spiceNodeName('/SDA')).toBe('_sda');
    expect(spiceNodeName('0')).toBe('n_0');
    expect(spiceNodeName('gnd')).toBe('n_gnd');
    expect(spiceNodeName('nc_1')).toBe('n_nc_1');
    expect(net(buck().committedDesign(), { refs: ['R2'] }).nodes.find((n) => n.net === 'GND')!.node).toBe('0');
  });

  it('gives Vout and VOUT their own nodes, a second ground net named gnd a port n_gnd, a net named 0 n_0', () => {
    const k = new Kernel();
    edit(k, [
      ...['R1', 'R2', 'R3', 'R4'].map((refdes) => ({ op: 'add_part', part: 'generic:R', refdes, params: { resistance: '1k' } })),
      { op: 'connect', pins: ['R1.1'], net: 'Vout' },
      { op: 'connect', pins: ['R1.2', 'R2.1'], net: 'GND' },
      { op: 'connect', pins: ['R2.2', 'R3.1'], net: 'X' },
      { op: 'connect', pins: ['R3.2'], net: 'Y' },
      { op: 'connect', pins: ['R4.1'], net: 'Vout' },
      { op: 'connect', pins: ['R4.2'], net: 'Y' },
    ]);
    const d = k.committedDesign();
    const ids = Object.values(d.nets).sort((a, b) => (a.id < b.id ? -1 : 1));
    // names the ops would merge (connect finds a net whatever its case), set on the document
    const byName = (n: string) => ids.find((x) => x.name === n)!;
    byName('X').name = 'VOUT';
    byName('Y').name = '0';
    const a = net(d, { refs: ['R1', 'R2', 'R3', 'R4'] });
    expect(a.nodes.map((n) => `${n.net}=${n.node}`)).toEqual(['Vout=vout', 'GND=0', 'VOUT=vout_2', '0=n_0']);
    expect(lint(a)).toEqual([]);
    byName('0').name = 'gnd';
    const g = net(d, { refs: ['R1', 'R2', 'R3', 'R4'] });
    expect(g.nodes.find((n) => n.net === 'gnd')!.node).toBe('n_gnd');
    expect(g.ports.map((p) => p.net)).toContain('gnd');
    expect(g.notes[0]).toBe('Several grounds: GND is node 0, gnd a port.');
  });

  it('writes 4k7, 4.7k and 4700 as 4.7k; 1 MΩ as 1meg; 100 nF as 100n; never M or µ', () => {
    const k = new Kernel();
    const vals = ['4k7', '4.7k', '4700', '1M', '1MΩ'];
    edit(k, [
      ...vals.map((resistance, i) => ({ op: 'add_part', part: 'generic:R', refdes: `R${i + 1}`, params: { resistance } })),
      { op: 'add_part', part: 'generic:C', refdes: 'C1', params: { capacitance: '100nF' } },
      { op: 'add_part', part: 'generic:L', refdes: 'L1', params: { inductance: '4.7uH' } },
      { op: 'add_part', part: 'generic:R_ARRAY_4', refdes: 'RN1', params: { resistance: '10k' } },
      { op: 'connect', pins: ['R1.1', 'R2.1', 'R3.1', 'R4.1', 'R5.1', 'C1.1', 'L1.1', 'RN1.1', 'RN1.2', 'RN1.3', 'RN1.4'], net: 'A' },
      { op: 'connect', pins: ['R1.2', 'R2.2', 'R3.2', 'R4.2', 'R5.2', 'C1.2', 'L1.2', 'RN1.5', 'RN1.6', 'RN1.7', 'RN1.8'], net: 'GND' },
    ]);
    const a = net(k.committedDesign(), { refs: ['R1', 'R2', 'R3', 'R4', 'R5', 'C1', 'L1', 'RN1'] });
    const el = a.text!.split('\n').filter((l) => /^[RCL]/.test(l));
    expect(el).toEqual(['C1 a 0 100n', 'L1 a 0 4.7u', 'R1 a 0 4.7k', 'R2 a 0 4.7k', 'R3 a 0 4.7k', 'R4 a 0 1meg', 'R5 a 0 1meg', 'RN1_1 a 0 10k', 'RN1_2 a 0 10k', 'RN1_3 a 0 10k', 'RN1_4 a 0 10k']);
    expect(lint(a)).toEqual([]);
    expect([spiceValue(1e-7), spiceValue(2.2e-12), spiceValue(3.3), spiceValue(0.5), spiceValue(1e12)]).toEqual(['100n', '2.2p', '3.3', '500m', '1t']);
  });
});

describe('spiceNetlist selection and boundary', () => {
  it('leaves a DNP part out, and gives an unconnected pin a node of its own', () => {
    const k = buck();
    edit(k, [{ op: 'set_dnp', refs: ['R2'], dnp: true }, { op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' } }, { op: 'connect', pins: ['R9.1'], net: 'FB' }]);
    const a = net(k.committedDesign(), { refs: ['R1', 'R2', 'R9'] });
    expect(a.elements.map((e) => e.ref)).toEqual(['R1', 'R9']);
    expect(a.text).not.toContain('R2 ');
    expect(a.text).toContain('R9 fb nc_r9_2 1k\n');
    expect(a.notes[0]).toBe('Left out, not fitted (dnp): R2.');
    expect(lint(a)).toEqual([]);
  });

  it('a net leaving the selection is a port driven by nothing', () => {
    const a = net(buck().committedDesign(), { refs: ['R3', 'C5'] });
    expect(a.ports.map((p) => [p.net, p.outside])).toEqual([['COMP', ['U1.COMP']]]);
    expect(a.text).not.toMatch(/^V/m);
    expect(lint(a)).toEqual([]);
  });

  it('an IC in the block makes it unmodelled, with no text', () => {
    const a = net(opamp(), { block: 'Mid-rail bias and gain stage' });
    expect(a.text).toBeUndefined();
    expect(a.unmodelled).toEqual([{ ref: 'U1', part: 'ti:LM358DR', why: 'ic: no model on its card (set_model comes in a later step)' }]);
    expect(a.notes.at(-1)).toMatch(/^Not written: 1 part is not modelled/);
  });

  it('refuses both or neither, an unknown title or refdes, with candidates', () => {
    const d = opamp();
    expect(spiceNetlist(d, {})).toMatchObject({ code: 'INVALID_OP' });
    expect(spiceNetlist(d, { block: 'Supply', refs: ['R1'] })).toMatchObject({ code: 'INVALID_OP' });
    expect(spiceNetlist(d, { block: 'Anti alias' })).toMatchObject({ candidates: expect.arrayContaining(['Anti-alias filter']) });
    expect(spiceNetlist(d, { refs: ['R66'] })).toMatchObject({ code: 'REF_UNKNOWN' });
  });

  it('two boards: one deck, the connector no element, the supply and port say they crossed the mate', async () => {
    const k = twoBoards();
    edit(k, [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }]);
    const d = { ...k.committedDesign(), name: 'two-boards' };
    const a = net(d, { refs: ['R4', 'J3'] });
    await expect(a.text).toMatchFileSnapshot('./spice/__snapshots__/two-board.cir');
    expect(lint(a)).toEqual([]);
    expect(a.elements).toEqual([{ ref: 'R4', part: 'generic:R', board: 'LED board', model: 'params', names: ['R4'], taken: 'ideal resistor 1kΩ' }]);
    expect(a.sources).toEqual([{ node: 'p3v3', net: '+3V3', volts: 3.3, from: 'declared', crosses: { boards: ['Main'], mates: ['J2–J3'] } }]);
    expect(a.ports).toEqual([{ node: 'led_a', net: 'LED_A', outside: ['D2.A'] }]);
    // with the LED the block is unmodelled (its model from vf comes in step 2)
    expect(net(d, { refs: ['R4', 'D2'] }).unmodelled.map((u) => u.ref)).toEqual(['D2']);
  });
});
