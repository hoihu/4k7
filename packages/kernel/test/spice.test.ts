import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design, Transaction } from '@4k7/schema';
import { Kernel, diodeIs, spiceNetlist, spiceNodeName, spiceValue, type SpiceNetlist, type SpiceSelection } from '../src/index.ts';
import { buck, twoBoards } from './fixtures.ts';
import { valueTolerance } from '../src/tolerance.ts';

/** P2 steps 1 and 2: the SPICE netlist writer and its generic models (docs/design/simulation-netlist.md §3, §4). */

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
const net = (d: Design, sel: SpiceSelection, values?: Record<string, number>) => {
  const a = spiceNetlist(d, sel, values && { values });
  if ('error' in a) throw new Error(a.error);
  return a;
};

const VALUE = /^-?\d+(\.\d+)?(e-?\d+)?(t|g|meg|k|m|u|n|p|f)?$/;
const TERMINALS: Record<string, number> = { R: 2, C: 2, L: 2, D: 2, V: 2 };
/** A trailing comment: the tolerance, an override's nominal, or both. */
const COMMENT = / ; (set, nominal (none|\S+)( \+\/-[\d.]+ % (stated|series|default))?|\+\/-[\d.]+ % (stated|series|default))$/;
const MODEL = /^\.model (dm_[a-z0-9_]+) D \(IS=\d\.\d{4}e-\d+ N=(2|1\.8|1\.05)\)$/;

/** The structural lint of §4: our own reading of the SPICE subset the writer means to write. */
function lint(a: SpiceNetlist): string[] {
  const bad: string[] = [];
  const lines = a.text!.trimEnd().split('\n');
  if (/[^\x20-\x7e\n]/.test(a.text!)) bad.push('not ASCII');
  if (!lines[0]!.startsWith('*')) bad.push('line 1 is not a comment (the title)');
  if (lines[lines.length - 1] !== '.end') bad.push('the last line is not .end');
  const names = new Set<string>();
  const uses = new Map<string, number>();
  const models = new Set<string>();
  const used = new Set<string>();
  for (const l of lines.slice(1, -1)) {
    if (l.startsWith('*') || l === '.options rshunt=1e12') continue;
    const m = MODEL.exec(l);
    if (m) { if (models.has(m[1]!)) bad.push(`model twice: ${m[1]}`); models.add(m[1]!); continue; }
    const at = l.indexOf(' ;');
    if (at >= 0 && !COMMENT.test(l.slice(at))) bad.push(`not a comment we write: ${l}`);
    const t = (at >= 0 ? l.slice(0, at) : l).split(' ');
    const n = TERMINALS[t[0]![0]!];
    if (!n) { bad.push(`unknown line: ${l}`); continue; }
    if (names.has(t[0]!.toLowerCase())) bad.push(`name twice: ${t[0]}`);
    names.add(t[0]!.toLowerCase());
    const value = t[0]![0] === 'V' ? (t[n + 1] === 'DC' ? t[n + 2] : undefined) : t[n + 1];
    if (t.length !== n + (t[0]![0] === 'V' ? 3 : 2)) bad.push(`not ${n} nodes and a value: ${l}`);
    if (t[0]![0] === 'D') {
      if (!models.has(value!)) bad.push(`model not defined before its use: ${l}`);
      used.add(value!);
    } else if (!value || !VALUE.test(value)) bad.push(`not a SPICE value: ${l}`);
    for (const node of t.slice(1, n + 1)) {
      if (!/^[a-z0-9_]+$/.test(node)) bad.push(`node ${node} is not [a-z0-9_]`);
      uses.set(node, (uses.get(node) ?? 0) + 1);
    }
  }
  const ports = new Set(a.ports.map((p) => p.node));
  for (const [node, k] of uses) if (k < 2 && node !== '0' && !ports.has(node) && !node.startsWith('nc_')) bad.push(`node ${node} on one terminal`);
  for (const n of a.nodes) if (!uses.has(n.node)) bad.push(`node ${n.node} (${n.net}) reached by no element`);
  for (const m of models) if (!used.has(m)) bad.push(`model ${m} used by no element`);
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
    expect(el.map((l) => l.replace(/ ;.*/, ''))).toEqual(['C1 a 0 100n', 'L1 a 0 4.7u', 'R1 a 0 4.7k', 'R2 a 0 4.7k', 'R3 a 0 4.7k', 'R4 a 0 1meg', 'R5 a 0 1meg', 'RN1_1 a 0 10k', 'RN1_2 a 0 10k', 'RN1_3 a 0 10k', 'RN1_4 a 0 10k']);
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
    expect(a.text).toContain('R9 fb nc_r9_2 1k ; +/-5 % series\n');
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
    // the LED without vf is unmodelled; with it, R4 and D2 are one deck across the mate
    expect(net(d, { refs: ['R4', 'D2'] }).unmodelled).toEqual([{ ref: 'D2', part: 'generic:LED', why: 'no vf (forward voltage at current)' }]);
    edit(k, [{ op: 'set_param', ref: 'D2', params: { vf: '2V', current: '20mA' } }]);
    const led = net({ ...k.committedDesign(), name: 'two-boards' }, { refs: ['R4', 'D2', 'J3'] });
    expect(lint(led)).toEqual([]);
    expect(led.text).toContain('D2 led_a 0 dm_d2\n');
    expect(led.elements.map((e) => [e.ref, e.board])).toEqual([['D2', 'LED board'], ['R4', 'LED board']]);
    expect(led.sources[0]!.crosses).toEqual({ boards: ['Main'], mates: ['J2–J3'] });
  });
});

describe('spiceNetlist generic models (step 2a)', () => {
  it('takes set_param esr, dcr and vf on a design saved before the params existed', () => {
    const saved = JSON.parse(JSON.stringify({ ...buck().committedDesign(), name: 'buck' })) as Design;
    expect(saved.parts['generic:C']!.params.esr).toBeUndefined();
    const before = net(saved, { refs: ['C2'] });
    expect(before.text).toContain('C2 p3v3 0 47u ; +/-20 % default\n');
    expect(before.notes).toContain('C2: ideal, no esr.');
    const k = new Kernel();
    k.load(saved);
    edit(k, [{ op: 'set_param', ref: 'C2', params: { esr: '10m' } }, { op: 'set_param', ref: 'D1', params: { vf: '0.5V' } }]);
    const a = net(k.committedDesign(), { refs: ['C2'] });
    expect(a.text).toContain('C2 p3v3 x_c2_1 47u ; +/-20 % default\nRC2_esr x_c2_1 0 10m\n');
    expect(a.elements[0]!.taken).toBe('capacitor 47µF with esr 10mΩ');
    expect(a.notes).not.toContain('C2: ideal, no esr.');
    expect(lint(a)).toEqual([]);
  });

  it("the buck's output filter with esr and dcr", async () => {
    const k = buck();
    edit(k, [{ op: 'set_param', ref: 'C2', params: { esr: '5mΩ' } }, { op: 'set_param', ref: 'L1', params: { dcr: '0.03' } }]);
    const a = net({ ...k.committedDesign(), name: 'buck' }, { refs: ['L1', 'C2'] });
    await expect(a.text).toMatchFileSnapshot('./spice/__snapshots__/buck-output-filter.cir');
    expect(lint(a)).toEqual([]);
    expect(a.elements.map((e) => [e.ref, e.names, e.taken])).toEqual([
      ['C2', ['C2', 'RC2_esr'], 'capacitor 47µF with esr 5mΩ'],
      ['L1', ['L1', 'RL1_dcr'], 'inductor 10µH with dcr 30mΩ'],
    ]);
    expect(a.notes).toContain("Not modelled: a ceramic capacitor's loss under DC bias, an inductor's saturation, temperature coefficients.");
    expect(net(k.committedDesign(), { refs: ['L1', 'C2'] }).text).toBe(a.text!.replace('buck', k.committedDesign().name));
  });

  it('an LED with its resistor: IS fitted to vf at current, N = 2', async () => {
    const k = new Kernel();
    edit(k, [
      { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '68' } },
      { op: 'add_part', part: 'generic:LED', refdes: 'D1', params: { vf: '2V', current: '20mA' } },
      { op: 'connect', pins: ['R1.1'], net: '+3V3' },
      { op: 'set_net', net: '+3V3', voltage: 3.3 },
      { op: 'connect', pins: ['R1.2', 'D1.A'], net: 'LED' },
      { op: 'connect', pins: ['D1.K'], net: 'GND' },
    ]);
    const a = net({ ...k.committedDesign(), name: 'led' }, { refs: ['R1', 'D1'] });
    await expect(a.text).toMatchFileSnapshot('./spice/__snapshots__/led.cir');
    expect(lint(a)).toEqual([]);
    expect(a.text).toContain('D1 led 0 dm_d1\n');
    expect(a.notes).toContain('D1: LED from vf 2V at 20mA, slope not known (N = 2 taken).');
    expect(a.notes.some((n) => n.startsWith('Not modelled'))).toBe(false);
    // IS from the one point, and back: the fitted diode carries 20 mA at 2 V at 25 °C
    const is = Number(/IS=(\S+)/.exec(a.text!)![1]);
    const vt = (1.380649e-23 * 298.15) / 1.602176634e-19;
    expect(is).toBeCloseTo(0.02 / (Math.exp(2 / (2 * vt)) - 1), 22);
    expect(is * Math.expm1(2 / (2 * vt))).toBeCloseTo(0.02, 5);
    expect(diodeIs(0.5, 3, 1.05)).toBeCloseTo(3 / Math.expm1(0.5 / (1.05 * vt)), 12);
  });

  it('a diode by its type: Schottky N = 1.05, standard 1.8; a zener, a TVS, one without vf and a bridge unmodelled', () => {
    const k = buck();
    edit(k, [
      { op: 'set_param', ref: 'D1', params: { vf: '0.5V' } },
      { op: 'add_part', part: 'generic:D', refdes: 'D2', params: { type: 'standard', vf: '1V', current: '1A' } },
      { op: 'add_part', part: 'generic:D', refdes: 'D3', params: { mpn: 'BZX84C5V1', vf: '0.9V', current: '10mA' } },
      { op: 'add_part', part: 'generic:D', refdes: 'D4', params: { type: 'tvs', vf: '0.9V', current: '10mA' } },
      { op: 'add_part', part: 'generic:D', refdes: 'D5', params: { current: '1A' } },
      { op: 'add_part', part: 'generic:BRIDGE', refdes: 'D6' },
      { op: 'connect', pins: ['D2.A', 'D3.A', 'D4.A', 'D5.A'], net: 'SW' },
      { op: 'connect', pins: ['D2.K', 'D3.K', 'D4.K', 'D5.K'], net: 'GND' },
    ]);
    const d = k.committedDesign();
    const ok = net(d, { refs: ['D1', 'D2'] });
    expect(lint(ok)).toEqual([]);
    expect(ok.text).toContain('D1 0 sw dm_d1\n');
    expect(ok.text).toMatch(/^\.model dm_d1 D \(IS=\S+ N=1\.05\)$/m);
    expect(ok.text).toMatch(/^\.model dm_d2 D \(IS=\S+ N=1\.8\)$/m);
    expect(ok.elements.map((e) => e.taken)).toEqual(['Schottky diode from vf 500mV at 3A, slope not known (N = 1.05 taken)', 'standard diode from vf 1V at 1A, slope not known (N = 1.8 taken)']);
    const no = net(d, { refs: ['D3', 'D4', 'D5', 'D6'] });
    expect(no.text).toBeUndefined();
    expect(no.unmodelled.map((u) => `${u.ref}: ${u.why}`)).toEqual([
      'D3: a zener diode: its breakdown is not modelled',
      'D4: a tvs diode: its breakdown is not modelled',
      'D5: no vf (forward voltage at current)',
      'D6: a diode with 4 pins (a bridge)',
    ]);
  });
});

describe('spiceNetlist tolerance comments and values (step 2b)', () => {
  it('the lint allows our trailing comment and still checks the element before it', () => {
    const a = net(buck().committedDesign(), { refs: ['R1', 'R2'] });
    expect(lint(a)).toEqual([]);
    expect(lint({ ...a, text: a.text!.replace('31.6k ;', '31.6M ;') })).toEqual(['not a SPICE value: R1 p3v3 fb 31.6M ; +/-2 % series']);
    expect(lint({ ...a, text: a.text!.replace('+/-2 % series', '±2 % series') })).toContain('not ASCII');
    expect(lint({ ...a, text: a.text!.replace('+/-2 % series', 'whatever') })).toEqual(['not a comment we write: R1 p3v3 fb 31.6k ; whatever']);
  });

  it('a part without a tolerance has no comment; a default one says so; a stated one is stated', () => {
    const k = buck();
    edit(k, [{ op: 'set_param', ref: 'L1', params: { tolerance: '20%' } }]);
    const lines = (d: Design) => net(d, { refs: ['C2', 'L1', 'R3'] }).text!.split('\n').filter((l) => /^[RCL]/.test(l));
    const plain = lines(buck().committedDesign());
    expect(plain[0]).toBe('C2 p3v3 0 47u ; +/-20 % default');
    expect(plain[1]).toBe('L1 sw p3v3 10u');
    expect(plain[2]).toBe('R3 comp n_1 8.2k ; +/-5 % series');
    expect(lines(k.committedDesign())[1]).toBe('L1 sw p3v3 10u ; +/-20 % stated');
  });

  it("the buck divider with R1 at its P1 band's hi: the line says it was set, the same opts give the same text", () => {
    const d = { ...buck().committedDesign(), name: 'buck' };
    const r1 = Object.values(d.components).find((c) => c.refdes === 'R1')!;
    const hi = valueTolerance(r1, 'resistor')!.hi;
    expect(hi).toBeCloseTo(32232, 6); // 31.6k is in E48: series, 2 %
    const a = net(d, { refs: ['R1', 'R2'] }, { [r1.id]: hi });
    expect(lint(a)).toEqual([]);
    expect(a.text).toContain('R1 p3v3 fb 32.232k ; set, nominal 31.6k +/-2 % series\nR2 fb 0 10.2k ; +/-1 % series\n');
    expect(a.elements[0]!.taken).toBe('ideal resistor 32.2kΩ');
    expect(a.notes).toContain('R1: resistance set to 32.232k, not its nominal 31.6k (Ω).');
    expect(a.notes).toContain('Nominal values, except those set above. .options rshunt=1e12 puts 1 TΩ from every node to ground, so a node only a capacitor holds still has a DC path.');
    expect(net(structuredClone(d), { refs: ['R1', 'R2'] }, { [r1.id]: hi }).text).toBe(a.text);
  });

  it('refuses an override outside the deck, on a part with no value, or not a number above 0', () => {
    const d = buck().committedDesign();
    const id = (ref: string) => Object.values(d.components).find((c) => c.refdes === ref)!.id;
    const values = (v: Record<string, number>) => spiceNetlist(d, { refs: ['R1', 'D1'] }, { values: v });
    expect(values({ [id('R2')]: 1 })).toMatchObject({ code: 'REF_UNKNOWN', error: 'values: R2 is not in the deck.' });
    expect(values({ nope: 1 })).toMatchObject({ code: 'REF_UNKNOWN' });
    expect(values({ [id('D1')]: 1 })).toMatchObject({ code: 'INVALID_OP' });
    expect(values({ [id('R1')]: NaN })).toMatchObject({ code: 'INVALID_OP' });
    expect(values({ [id('R1')]: -1 })).toMatchObject({ code: 'INVALID_OP' });
  });

  it('an array takes one value for all its resistors', () => {
    const k = new Kernel();
    edit(k, [
      { op: 'add_part', part: 'generic:R_ARRAY_4', refdes: 'RN1', params: { resistance: '10k', tolerance: '1%' } },
      { op: 'connect', pins: ['RN1.1', 'RN1.2', 'RN1.3', 'RN1.4'], net: 'A' },
      { op: 'connect', pins: ['RN1.5', 'RN1.6', 'RN1.7', 'RN1.8'], net: 'GND' },
    ]);
    const d = k.committedDesign();
    const a = net(d, { refs: ['RN1'] }, { [Object.keys(d.components)[0]!]: 10100 });
    expect(lint(a)).toEqual([]);
    expect(a.text!.split('\n').filter((l) => l.startsWith('RN1'))).toEqual([1, 2, 3, 4].map((i) => `RN1_${i} a 0 10.1k ; set, nominal 10k +/-1 % stated`));
  });

  it('two boards: an override on a part of the second board', () => {
    const k = twoBoards();
    edit(k, [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }]);
    const d = k.committedDesign();
    const r4 = Object.values(d.components).find((c) => c.refdes === 'R4')!;
    const a = net(d, { refs: ['R4', 'J3'] }, { [r4.id]: 1050 });
    expect(lint(a)).toEqual([]);
    expect(a.text).toContain('R4 p3v3 led_a 1.05k ; set, nominal 1k +/-5 % series\n');
    expect(a.elements[0]).toMatchObject({ ref: 'R4', board: 'LED board', taken: 'ideal resistor 1.05kΩ' });
  });
});

describe('design_query get_netlist (step 3)', () => {
  const query = (k: Kernel, q: Record<string, unknown>) => k.query({ op: 'get_netlist', ...q } as never) as SpiceNetlist & { error?: string; code?: string; candidates?: string[] };

  it("answers as spiceNetlist, by block and by refs, on the buck's divider", () => {
    const k = buck();
    edit(k, [{ op: 'describe', blocks: [{ title: 'Regulator', refs: ['J1', 'C1', 'U1', 'C3', 'C4', 'R3', 'C5', 'D1', 'L1', 'C2'] }, { title: 'Feedback', refs: ['R1', 'R2'] }] }]);
    const d = k.committedDesign();
    expect(query(k, { block: 'Feedback' })).toEqual(net(d, { block: 'Feedback' }));
    expect(query(k, { refs: ['R1', 'R2'] })).toEqual(net(d, { refs: ['R1', 'R2'] }));
    expect(lint(query(k, { refs: ['R1', 'R2'] }))).toEqual([]);
  });

  it('refuses both or neither, an unknown title or refdes, each with candidates', () => {
    const k = buck();
    edit(k, [{ op: 'describe', blocks: [{ title: 'Feedback', refs: ['R1', 'R2'] }] }]);
    expect(query(k, {})).toMatchObject({ code: 'INVALID_OP' });
    expect(query(k, { block: 'Feedback', refs: ['R1'] })).toMatchObject({ code: 'INVALID_OP' });
    expect(query(k, { block: 'Feedbak' })).toMatchObject({ code: 'INVALID_OP', candidates: ['Feedback'] });
    expect(query(k, { refs: ['R1', 'R11'] })).toMatchObject({ code: 'REF_UNKNOWN', candidates: expect.arrayContaining(['R1']) });
  });

  it('two boards (story 4): board filters a block, the mate named in its sources and ports; refs take no board', () => {
    const k = twoBoards();
    edit(k, [
      { op: 'mate', a: 'J2', b: 'J3', kind: 'cable' },
      { op: 'set_param', ref: 'D2', params: { vf: '2V', current: '20mA' } },
      { op: 'describe', blocks: [{ title: 'Regulator', refs: ['J1', 'C1', 'U1', 'C3', 'C4', 'R3', 'C5', 'D1', 'L1', 'C2'] }, { title: 'Feedback and LED', refs: ['R1', 'R2', 'J3', 'R4', 'D2'] }] },
    ]);
    const both = query(k, { block: 'Feedback and LED' });
    expect(both.elements.map((e) => [e.ref, e.board])).toEqual([['D2', 'LED board'], ['R1', 'Main'], ['R2', 'Main'], ['R4', 'LED board']]);
    const led = query(k, { block: 'Feedback and LED', board: 'LED board' });
    expect(lint(led)).toEqual([]);
    const { text, ...rest } = net(k.committedDesign(), { refs: ['J3', 'R4', 'D2'] });
    expect(led).toEqual({ ...rest, text: text!.replace('parts (', 'block "Feedback and LED" on board "LED board" (') });
    expect(led.elements.map((e) => e.ref)).toEqual(['D2', 'R4']);
    expect(led.sources).toEqual([{ node: 'p3v3', net: '+3V3', volts: 3.3, from: 'declared', crosses: { boards: ['Main'], mates: ['J2–J3'] } }]);
    // without its declared voltage, +3V3 is a port driven by nothing, and says which mate it crossed
    edit(k, [{ op: 'set_net', net: '+3V3', voltage: null }]);
    const port = query(k, { block: 'Feedback and LED', board: 'LED board' }).ports.find((p) => p.net === '+3V3')!;
    expect(port.crosses).toEqual({ boards: ['Main'], mates: ['J2–J3'] });
    expect(query(k, { block: 'Feedback and LED', board: 'LED bord' })).toMatchObject({ code: 'BOARD_UNKNOWN', candidates: expect.arrayContaining(['LED board']) });
    expect(query(k, { block: 'Regulator', board: 'LED board' })).toMatchObject({ code: 'BOARD_UNKNOWN', candidates: ['Main'] });
    expect(query(k, { refs: ['R4'], board: 'LED board' })).toMatchObject({ code: 'INVALID_OP' });
  });
});
