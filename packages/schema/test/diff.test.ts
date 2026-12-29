import { describe, expect, it } from 'vitest';
import { diffDesigns, diffRows, emptyDesign, formatDesignDiff, type Component, type Design, type DesignDiff } from '../src/index.ts';

const comp = (id: string, refdes: string, part: string, params: Record<string, string>, pins: Record<string, string> = {}, extra: Partial<Component> = {}): Component => ({
  id,
  refdes,
  part,
  sheet: 's_1',
  params,
  pins,
  noConnect: [],
  ...extra,
});

/** A small design: a divider R1/R2 from +3V3 to GND with its middle on ADC, and U1. */
function base(): Design {
  const d = emptyDesign('divider');
  d.nets = {
    n_1: { id: 'n_1', name: '+3V3', attrs: { voltage: 3.3, power: true } },
    n_2: { id: 'n_2', name: 'GND', attrs: { voltage: 0 } },
    n_3: { id: 'n_3', name: 'ADC', attrs: {} },
  };
  d.components = {
    c_1: comp('c_1', 'R1', 'generic:R', { resistance: '10k', package: '0603' }, { '1': 'n_1', '2': 'n_3' }),
    c_2: comp('c_2', 'R2', 'generic:R', { resistance: '10k', package: '0603' }, { '1': 'n_3', '2': 'n_2' }),
    c_3: comp('c_3', 'U1', 'st:STM32G0', {}, { '1': 'n_1', '2': 'n_2', '3': 'n_3' }),
  };
  d.ledger = {
    k_1: { id: 'k_1', kind: 'near', a: 'c_1', b: 'c_3', maxMm: 5, domain: 'placement', strength: 'soft', source: { type: 'user' } },
  };
  d.spec = { q_1: { id: 'q_1', text: 'Runs from 3.3 V', source: { type: 'agent' }, verify: [{ kind: 'measure', of: 'net.voltage', net: 'n_1', min: 3.2, max: 3.4 }] } };
  d.board = { width: 50, height: 30, layers: 2, rules: { clearance: 0.2, track: 0.25, powerTrack: 0.5, viaDrill: 0.3, viaPad: 0.6, edgeClearance: 0.3 } };
  return d;
}

/** The same with a second board, Sensor (b_2), holding U1 by its own `board`. */
function multi(): Design {
  const d = base();
  d.format = 3;
  d.boards = {
    b_1: { id: 'b_1', name: 'Main', order: 0 },
    b_2: { id: 'b_2', name: 'Sensor', order: 1, settings: { width: 20, height: 20, layers: 2, rules: { ...d.board!.rules } } },
  };
  d.components.c_3!.board = 'b_2';
  d.components.c_4 = comp('c_4', 'J1', 'generic:CONN_4', {}, { '1': 'n_1', '2': 'n_2' });
  d.components.c_5 = comp('c_5', 'J2', 'generic:CONN_4', {}, { '1': 'n_1', '2': 'n_2' }, { board: 'b_2' });
  return d;
}

const clone = (d: Design): Design => structuredClone(d);
const entry = (list: DesignDiff['parts'], name: string) => list.find((e) => e.name === name);

describe('diffDesigns', () => {
  it('finds nothing between identical designs', () => {
    const diff = diffDesigns(base(), base());
    expect(diff.empty).toBe(true);
    expect(formatDesignDiff(diff)).toBe('No changes.\n');
    expect(diffDesigns(multi(), multi()).empty).toBe(true);
  });

  it('lists parts added, removed and changed', () => {
    const a = base();
    const b = clone(a);
    delete b.components.c_2;
    b.components.c_4 = comp('c_4', 'C1', 'generic:C', { capacitance: '100nF' }, { '1': 'n_1', '2': 'n_2' });
    b.components.c_1!.params = { resistance: '4k7', package: '0402' };
    b.components.c_3!.dnp = true;
    const diff = diffDesigns(a, b);
    expect(diff.empty).toBe(false);
    expect(entry(diff.parts, 'C1')).toMatchObject({ change: 'added', fields: expect.arrayContaining([{ field: 'capacitance', to: '100nF' }]) });
    expect(entry(diff.parts, 'R2')).toMatchObject({ change: 'removed' });
    expect(entry(diff.parts, 'R1')!.fields).toEqual([
      { field: 'package', from: '0603', to: '0402' },
      { field: 'resistance', from: '10k', to: '4k7' },
    ]);
    expect(entry(diff.parts, 'U1')!.fields).toEqual([{ field: 'dnp', from: 'no', to: 'yes' }]);
    expect(diff.parts.map((e) => e.name)).toEqual(['C1', 'R1', 'R2', 'U1']);
    const text = formatDesignDiff(diff);
    expect(text).toContain('  ~ R1: package 0603 → 0402; resistance 10k → 4k7\n');
    expect(text).toContain('  + C1: part generic:C; capacitance 100nF');
    expect(text).toContain('  - R2: part generic:R');
  });

  it('reports a placed part moved, turned and put on the bottom', () => {
    const a = base();
    a.board!.placement = { outline: { w: 50, h: 30 }, parts: { c_1: { x: 10, y: 5, rot: 0 }, c_2: { x: 20, y: 5, rot: 0 } } };
    const b = clone(a);
    b.board!.placement!.parts.c_1 = { x: 12.5, y: 5, rot: 90 };
    b.ledger.k_2 = { id: 'k_2', kind: 'layer', a: 'c_2', value: 'bottom', domain: 'placement', strength: 'hard', source: { type: 'user' } };
    b.ledger.k_3 = { id: 'k_3', kind: 'position', a: 'c_2', xMm: 30, yMm: 8, rot: 180, domain: 'placement', strength: 'hard', source: { type: 'user' } };
    const diff = diffDesigns(a, b);
    expect(entry(diff.parts, 'R1')!.fields).toEqual([
      { field: 'position', from: '(10, 5) mm', to: '(12.5, 5) mm' },
      { field: 'rotation', from: '0°', to: '90°' },
    ]);
    expect(entry(diff.parts, 'R2')!.fields).toEqual([
      { field: 'side', from: 'top', to: 'bottom' },
      { field: 'fixed', from: 'no', to: 'yes' },
      { field: 'position', from: '(20, 5) mm', to: '(30, 8) mm' },
      { field: 'rotation', from: '0°', to: '180°' },
    ]);
    expect(diff.constraints.map((e) => [e.change, e.name])).toEqual([
      ['added', 'layer R2'],
      ['added', 'position R2'],
    ]);
  });

  it('lists nets added, removed, rewired and with new attributes', () => {
    const a = base();
    const b = clone(a);
    // R1.2 moves from ADC to a new net SENSE; GND loses its voltage, +3V3 gets a width and current
    b.nets.n_4 = { id: 'n_4', name: 'SENSE', attrs: {} };
    b.components.c_1!.pins['2'] = 'n_4';
    b.nets.n_1!.attrs = { voltage: 3.0, power: true, trackWidth: 0.5, maxCurrent: 1.2 };
    delete b.nets.n_2!.attrs.voltage;
    const diff = diffDesigns(a, b);
    expect(entry(diff.nets, 'SENSE')).toEqual({ change: 'added', key: 'SENSE', name: 'SENSE', fields: [], pinsAdded: ['R1.2'] });
    expect(entry(diff.nets, 'ADC')).toEqual({ change: 'changed', key: 'ADC', name: 'ADC', fields: [], pinsRemoved: ['R1.2'] });
    expect(entry(diff.nets, '+3V3')!.fields).toEqual([
      { field: 'max current', to: '1.2 A' },
      { field: 'track width', to: '0.5 mm' },
      { field: 'voltage', from: '3.3 V', to: '3 V' },
    ]);
    expect(entry(diff.nets, 'GND')!.fields).toEqual([{ field: 'voltage', from: '0 V' }]);
    const text = formatDesignDiff(diff);
    expect(text).toContain('  ~ ADC: left: R1.2\n');
    expect(text).toContain('  + SENSE: pins R1.2\n');
    expect(text).toContain('  ~ GND: voltage 0 V → (none)\n');

    // a net removed, and one renamed (same id)
    const c = clone(a);
    delete c.nets.n_3;
    delete c.components.c_1!.pins['2'];
    delete c.components.c_2!.pins['1'];
    delete c.components.c_3!.pins['3'];
    c.nets.n_1!.name = 'VDD';
    const d2 = diffDesigns(a, c);
    expect(entry(d2.nets, 'ADC')).toMatchObject({ change: 'removed', pinsRemoved: ['R1.2', 'R2.1', 'U1.3'] });
    expect(entry(d2.nets, 'VDD')).toMatchObject({ change: 'changed', fields: [{ field: 'name', from: '+3V3', to: 'VDD' }] });
  });

  it('lists constraints and spec items added, removed and changed', () => {
    const a = base();
    const b = clone(a);
    b.ledger.k_1!.maxMm = 3;
    b.ledger.k_2 = { id: 'k_2', kind: 'note', text: 'keep the divider short', domain: 'electrical', strength: 'soft', source: { type: 'agent' } };
    b.spec!.q_1!.source = { type: 'user' };
    b.spec!.q_2 = { id: 'q_2', text: 'Fits a 50 × 30 mm case', source: { type: 'user' }, verify: [{ kind: 'measure', of: 'board.width_mm', max: 50 }] };
    const diff = diffDesigns(a, b);
    expect(diff.constraints).toEqual([
      { change: 'changed', key: 'k_1', name: 'near R1 – U1', fields: [{ field: 'maxMm', from: '5', to: '3' }] },
      expect.objectContaining({ change: 'added', key: 'k_2', name: 'note', fields: expect.arrayContaining([{ field: 'text', to: 'keep the divider short' }]) }),
    ]);
    expect(diff.spec[0]).toEqual({ change: 'changed', key: 'q_1', name: 'q_1', fields: [{ field: 'said by', from: 'the agent (assumption)', to: 'the user (confirmed)' }] });
    expect(diff.spec[1]).toMatchObject({ change: 'added', name: 'q_2', fields: expect.arrayContaining([{ field: 'verified', to: 'board.width_mm ≤ 50' }]) });

    const c = clone(b);
    delete c.ledger.k_1;
    delete c.spec!.q_1;
    c.spec!.q_2!.text = 'Fits a 60 × 30 mm case';
    const d2 = diffDesigns(b, c);
    expect(d2.constraints.map((e) => e.change)).toEqual(['removed']);
    expect(d2.spec.map((e) => [e.change, e.name])).toEqual([
      ['removed', 'q_1'],
      ['changed', 'q_2'],
    ]);
  });

  it('summarises copper, planes and keep-outs by count', () => {
    const a = base();
    const b = clone(a);
    b.board!.drawn = {
      tracks: [{ id: 't1', netId: 'n_1', layer: 'F.Cu', width: 0.5, points: [0, 0, 5, 0] } as never],
      vias: [{ id: 'v1', netId: 'n_2', x: 1, y: 1, drill: 0.3, pad: 0.6 } as never],
      next: 2,
    };
    b.board!.planes = [{ netId: 'n_2', layer: 'B.Cu' }];
    b.board!.keepouts = [{ id: 'ko1', poly: [0, 0, 1, 0, 1, 1], layers: 'all', forbid: ['tracks'] }];
    const diff = diffDesigns(a, b);
    expect(diff.copper).toEqual([
      {
        change: 'changed',
        key: 'b_1',
        name: 'Main',
        fields: [
          { field: 'copper mode', from: 'router', to: 'drawn' },
          { field: 'drawn tracks', from: '0', to: '1' },
          { field: 'drawn vias', from: '0', to: '1' },
          { field: 'planes', from: 'automatic', to: 'GND on B.Cu' },
          { field: 'keep-outs', from: '0', to: '1' },
        ],
      },
    ]);
    // the same counts, the track moved
    const c = clone(b);
    (c.board!.drawn!.tracks[0] as unknown as { points: number[] }).points = [0, 0, 6, 0];
    expect(diffDesigns(b, c).copper[0]!.fields).toEqual([{ field: 'drawn copper', from: 'as before', to: 'edited' }]);
  });

  it('reports board settings: outline, layers, rules, fab', () => {
    const a = base();
    const b = clone(a);
    b.board!.width = 60;
    b.board!.layers = 4;
    b.board!.rules.clearance = 0.15;
    const diff = diffDesigns(a, b);
    expect(diff.boards).toEqual([
      {
        change: 'changed',
        key: 'b_1',
        name: 'Main',
        fields: [
          { field: 'outline', from: '50 × 30 mm', to: '60 × 30 mm' },
          { field: 'layers', from: '2', to: '4' },
          { field: 'rule clearance', from: '0.2', to: '0.15' },
        ],
      },
    ]);
  });

  describe('a design of several boards', () => {
    it('lists boards added and removed, and a board renamed', () => {
      const one = base();
      const two = multi();
      const diff = diffDesigns(one, two);
      expect(diff.multiBoard).toBe(true);
      expect(diff.boards).toEqual([{ change: 'added', key: 'b_2', name: 'Sensor', fields: [{ field: 'outline', to: '20 × 20 mm' }, { field: 'layers', to: '2' }] }]);
      expect(entry(diff.parts, 'U1')!.fields).toEqual([{ field: 'board', from: 'Main', to: 'Sensor' }]);
      expect(entry(diff.parts, 'J2')).toMatchObject({ change: 'added', board: 'Sensor' });
      expect(formatDesignDiff(diff)).toContain('  + J2 [Sensor]: part generic:CONN_4');
      expect(diffDesigns(two, one).boards).toEqual([{ change: 'removed', key: 'b_2', name: 'Sensor', fields: [{ field: 'outline', from: '20 × 20 mm' }] }]);

      const renamed = clone(two);
      renamed.boards!.b_2!.name = 'Probe';
      expect(diffDesigns(two, renamed).boards).toEqual([{ change: 'changed', key: 'b_2', name: 'Probe', fields: [{ field: 'name', from: 'Sensor', to: 'Probe' }] }]);
    });

    it('reports a part moved to another board', () => {
      const a = multi();
      const b = clone(a);
      b.components.c_2!.board = 'b_2';
      const diff = diffDesigns(a, b);
      expect(diff.parts).toEqual([{ change: 'changed', key: 'R2', name: 'R2', board: 'Sensor', fields: [{ field: 'board', from: 'Main', to: 'Sensor' }] }]);
    });

    it('lists mates added and changed', () => {
      const a = multi();
      const b = clone(a);
      b.mates = { m_1: { id: 'm_1', a: 'c_4', b: 'c_5', kind: 'cable', length_mm: 100 } };
      const added = diffDesigns(a, b);
      expect(added.mates).toEqual([
        { change: 'added', key: 'm_1', name: 'J1 ↔ J2', fields: [{ field: 'kind', to: 'cable' }, { field: 'length', to: '100 mm' }] },
      ]);
      const c = clone(b);
      c.mates!.m_1 = { ...c.mates!.m_1!, kind: 'stack', length_mm: undefined, height_mm: 11 };
      expect(diffDesigns(b, c).mates).toEqual([
        {
          change: 'changed',
          key: 'm_1',
          name: 'J1 ↔ J2',
          fields: [
            { field: 'kind', from: 'cable', to: 'stack' },
            { field: 'length', from: '100 mm' },
            { field: 'height', to: '11 mm' },
          ],
        },
      ]);
      expect(formatDesignDiff(diffDesigns(b, c))).toContain('  ~ J1 ↔ J2: kind cable → stack; length 100 mm → (none); height (none) → 11 mm\n');
    });

    it('reports a net track width set for one board', () => {
      const a = multi();
      const b = clone(a);
      b.nets.n_1!.attrs.boardTrackWidths = { b_2: 0.4 };
      expect(entry(diffDesigns(a, b).nets, '+3V3')!.fields).toEqual([{ field: 'track width on Sensor', to: '0.4 mm' }]);
    });

    it('summarises copper per board', () => {
      const a = multi();
      const b = clone(a);
      b.boards!.b_2!.settings!.holes = [{ id: 'h1', d: 3, plated: false, corner: 'top_left' }];
      expect(diffDesigns(a, b).copper).toEqual([{ change: 'changed', key: 'b_2', name: 'Sensor', fields: [{ field: 'mounting holes', from: '0', to: '1' }] }]);
    });
  });

  it('gives every entry a key, unique in its section, where names repeat', () => {
    const a = multi();
    a.mates = { m_1: { id: 'm_1', a: 'c_4', b: 'c_5', kind: 'cable' } };
    const b = clone(a);
    // two constraints of the same name, both new: one row each, told apart by their ids
    b.ledger.k_2 = { id: 'k_2', kind: 'near', a: 'c_1', b: 'c_3', maxMm: 3, domain: 'placement', strength: 'soft', source: { type: 'user' } };
    b.ledger.k_3 = { id: 'k_3', kind: 'near', a: 'c_1', b: 'c_3', maxMm: 8, domain: 'placement', strength: 'soft', source: { type: 'agent' } };
    delete b.components.c_2;
    b.components.c_1!.params.resistance = '4k7';
    b.nets.n_1!.name = 'VDD';
    b.nets.n_9 = { id: 'n_9', name: '', attrs: { voltage: 5 } };
    b.mates!.m_1!.kind = 'stack';
    b.boards!.b_2!.settings!.layers = 4;
    b.boards!.b_2!.settings!.holes = [{ id: 'h1', d: 3, plated: false, corner: 'top_left' }];
    b.spec!.q_1!.text = 'Runs from 3.0 V to 3.6 V';
    const diff = diffDesigns(a, b);
    const sections = ['boards', 'mates', 'parts', 'nets', 'constraints', 'spec', 'copper'] as const;
    for (const k of sections) {
      expect(diff[k].length, k).toBeGreaterThan(0);
      const keys = diff[k].map((e) => e.key);
      expect(keys.every((x) => typeof x === 'string' && x.length > 0), k).toBe(true);
      expect(new Set(keys).size, k).toBe(keys.length);
    }
    expect(diff.constraints.map((e) => [e.name, e.key])).toEqual([
      ['near R1 – U1', 'k_2'],
      ['near R1 – U1', 'k_3'],
    ]);
    expect(diff.parts.map((e) => e.key)).toEqual(['R1', 'R2']);
    expect(diff.nets.map((e) => e.key)).toEqual(['ADC', 'GND', 'n_9', 'VDD']);
    expect(diff.boards.map((e) => e.key)).toEqual(['b_2']);
    expect(diff.copper.map((e) => e.key)).toEqual(['b_2']);
    expect(diff.mates.map((e) => e.key)).toEqual(['m_1']);
    expect(diff.spec.map((e) => e.key)).toEqual(['q_1']);
    // the same keys on another run, and the text does not show them
    expect(diffDesigns(clone(a), clone(b))).toEqual(diff);
    expect(formatDesignDiff(diff)).not.toMatch(/k_2|k_3|b_2|m_1/);
  });

  it('gives the same text and JSON on every run, whatever the order of the records', () => {
    const a = multi();
    const b = clone(a);
    b.components.c_9 = comp('c_9', 'R10', 'generic:R', { resistance: '1k' });
    b.components.c_8 = comp('c_8', 'R3', 'generic:R', { resistance: '1k' });
    b.nets.n_1!.attrs.voltage = 5;
    const reversed = (d: Design): Design => ({ ...d, components: Object.fromEntries(Object.entries(d.components).reverse()), nets: Object.fromEntries(Object.entries(d.nets).reverse()) });
    const one = diffDesigns(a, b);
    const two = diffDesigns(reversed(a), reversed(b));
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(formatDesignDiff(two)).toBe(formatDesignDiff(one));
    expect(one.parts.map((e) => e.name)).toEqual(['R3', 'R10']);
  });
});

describe('diffRows', () => {
  /** Every section changed on two boards, and the design renamed. */
  function everySection(): [Design, Design] {
    const a = multi();
    a.mates = { m_1: { id: 'm_1', a: 'c_4', b: 'c_5', kind: 'cable' } };
    const b = clone(a);
    b.name = 'divider rev B';
    b.ledger.k_2 = { id: 'k_2', kind: 'near', a: 'c_1', b: 'c_3', maxMm: 3, domain: 'placement', strength: 'soft', source: { type: 'user' } };
    delete b.components.c_2;
    b.components.c_1!.params.resistance = '4k7';
    b.components.c_6 = comp('c_6', 'C1', 'generic:C', { capacitance: '100nF' }, { '1': 'n_1', '2': 'n_2' }, { board: 'b_2' });
    b.nets.n_1!.name = 'VDD';
    b.nets.n_9 = { id: 'n_9', name: '', attrs: { voltage: 5 } };
    b.mates!.m_1!.kind = 'stack';
    b.boards!.b_2!.settings!.layers = 4;
    b.boards!.b_2!.settings!.holes = [{ id: 'h1', d: 3, plated: false, corner: 'top_left' }];
    b.spec!.q_1!.text = 'Runs from 3.0 V to 3.6 V';
    return [a, b];
  }

  it('gives one row per entry with its section:key id, and formatDesignDiff joins them as before, byte for byte', () => {
    const diff = diffDesigns(...everySection());
    const rows = diffRows(diff);
    expect(rows.map((r) => r.row)).toEqual(['boards:b_2', 'mates:m_1', 'parts:R1', 'parts:R2', 'parts:C1', 'nets:ADC', 'nets:GND', 'nets:n_9', 'nets:VDD', 'constraints:k_2', 'spec:q_1', 'copper:b_2']);
    expect(rows.find((r) => r.row === 'parts:C1')).toEqual({ row: 'parts:C1', section: 'parts', change: 'added', name: 'C1', board: 'Sensor', details: 'part generic:C; capacitance 100nF', text: '+ C1 [Sensor]: part generic:C; capacitance 100nF' });
    // the board's own rows do not repeat its name in brackets
    expect(rows.find((r) => r.row === 'copper:b_2')).toEqual({ row: 'copper:b_2', section: 'copper', change: 'changed', name: 'Sensor', details: 'mounting holes 0 → 1', text: '~ Sensor: mounting holes 0 → 1' });
    // the text the CLI wrote before diffRows existed
    expect(formatDesignDiff(diff)).toBe(`Design renamed: divider → divider rev B

Boards (1)
  ~ Sensor: layers 2 → 4

Mates (1)
  ~ J1 ↔ J2: kind cable → stack

Parts (3)
  ~ R1 [Main]: resistance 10k → 4k7
  - R2 [Main]: part generic:R; package 0603; resistance 10k
  + C1 [Sensor]: part generic:C; capacitance 100nF

Nets (4)
  ~ ADC: left: R2.1
  ~ GND: joined: C1.2; left: R2.2
  + n_9: voltage 5 V
  ~ VDD: name +3V3 → VDD; joined: C1.1

Constraints (1)
  + near R1 – U1 [Main]: a R1; b U1; by user; domain placement; kind near; maxMm 3; strength soft

Spec (1)
  ~ q_1: statement Runs from 3.3 V → Runs from 3.0 V to 3.6 V; verified net.voltage of +3V3 3.2…3.4 → net.voltage of VDD 3.2…3.4

Copper (1)
  ~ Sensor: mounting holes 0 → 1

12 changes (and the name).
`);
    for (const r of rows) expect(formatDesignDiff(diff)).toContain(`\n  ${r.text}\n`);
  });

  it('gives no rows for an empty diff', () => {
    expect(diffRows(diffDesigns(multi(), multi()))).toEqual([]);
  });
});
