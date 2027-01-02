import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { MCP_INSTRUCTIONS, DESIGN_GUIDE, agentTools, findStackupPreset, trackCurrentFor, trackRiseFor, trackWidthFor, viaCurrentFor } from '@4k7/schema';
import { Agent, SYSTEM_PROMPT, ScriptedProvider, runCalc, runKernelTool, nearestE, type AgentEvent, type KernelPort, type Script } from '../src/index.ts';
import { DEMO_FALLBACK, DEMO_SCRIPTS } from './scripts.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';

function port(k: Kernel): KernelPort {
  return {
    transact: async (tx) => k.transact(tx),
    query: async (q) => k.query(q),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger };
    },
  };
}

async function turn(agent: Agent, text: string, selection: string[] = []) {
  const events: AgentEvent[] = [];
  await agent.run(text, { selection }, (e) => events.push(e));
  return events;
}

describe('agent loop (offline demo)', () => {
  it('asks, builds, gets caught by verification, fixes, and ends clean', async () => {
    const k = new Kernel();
    const agent = new Agent({ provider: new ScriptedProvider(DEMO_SCRIPTS, { fallback: DEMO_FALLBACK }), kernel: port(k) });

    const first = await turn(agent, '12 V to 3.3 V buck, 2 A. Put C1 left of U1.');
    const q = first.find((e) => e.type === 'question');
    expect(q).toMatchObject({ type: 'question' });
    expect(first.at(-1)).toMatchObject({ type: 'done', reason: 'question' });

    const second = await turn(agent, '6×6 mm, 3.2 A (recommended)');
    const verify = second.find((e) => e.type === 'verify');
    expect(verify, 'verification loop should catch the missing BOOT cap').toBeTruthy();
    expect((verify as { message: string }).message).toContain('U1.BOOT');
    expect(second.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
    expect((second.at(-1) as { message?: string }).message).toBeUndefined();

    const s = k.state();
    expect(s.counts.errors).toBe(0);
    expect(s.proposal?.hunks.length).toBeGreaterThan(10);
    expect(s.ledger.map((l) => l.text)).toContain('left_of(C1, U1)');
    expect(s.ledger[0]?.status).toBe('ok');
  });

  it('keeps the tool_use / tool_result pairing valid for replay', async () => {
    const k = new Kernel();
    const agent = new Agent({ provider: new ScriptedProvider(DEMO_SCRIPTS), kernel: port(k) });
    await turn(agent, '12V to 3.3V buck');
    await turn(agent, '6x6');
    const msgs = agent.messages;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]!;
      if (m.role !== 'assistant') continue;
      const uses = m.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id);
      if (!uses.length) continue;
      const next = msgs[i + 1]!;
      expect(next.role).toBe('user');
      const results = next.content.filter((b) => b.type === 'tool_result').map((b) => (b as { tool_use_id: string }).tool_use_id);
      expect(results.sort()).toEqual(uses.sort());
    }
  });

  it('records a value hint as a hard ledger entry', async () => {
    const k = new Kernel();
    const agent = new Agent({ provider: new ScriptedProvider(DEMO_SCRIPTS), kernel: port(k) });
    await turn(agent, '12V to 3.3V buck');
    await turn(agent, '6x6');
    k.accept();
    await turn(agent, 'make C2 100uF');
    const s = k.state();
    expect(s.summary.components.find((c) => c.refdes === 'C2')?.value).toBe('100uF 10V');
    expect(s.ledger.find((l) => l.text === 'C2.capacitance = 100uF')?.strength).toBe('hard');
  });

  it('gives up after the fix budget and reports remaining errors', async () => {
    const stubborn: Script = {
      name: 'stubborn',
      match: /./,
      steps: [
        [{ type: 'tool_use', id: '', name: 'design_edit', input: { summary: 'ic', ops: [{ op: 'add_part', part: 'ti:NE555DR' }] } }],
        ...Array.from({ length: 10 }, () => [{ type: 'text' as const, text: 'Done.' }]),
      ],
    };
    const agent = new Agent({ provider: new ScriptedProvider([stubborn]), kernel: port(new Kernel()), fixBudget: 2 });
    const ev = await turn(agent, 'add a 555');
    expect(ev.filter((e) => e.type === 'verify')).toHaveLength(2);
    expect(ev.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
    expect((ev.at(-1) as { message: string }).message).toMatch(/error\(s\) remain/);
  });

  it('closes dangling tool calls on abort', async () => {
    const ctrl = new AbortController();
    const script: Script = { name: 'x', match: /./, steps: [[{ type: 'tool_use', id: '', name: 'design_query', input: { op: 'get_summary' } }]] };
    const agent = new Agent({ provider: new ScriptedProvider([script]), kernel: port(new Kernel()) });
    const events: AgentEvent[] = [];
    const p = agent.run('hi', { selection: [] }, (e) => {
      events.push(e);
    }, ctrl.signal);
    ctrl.abort();
    await p;
    const last = agent.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'aborted' });
  });
});

describe('one agent, two engines', () => {
  it('gives the in-app agent and Claude Code the same design tools and guide', () => {
    const names = (e: 'app' | 'chat' | 'cli') => agentTools(e).map((t) => t.name);
    const design = ['design_query', 'design_edit', 'calc', 'simulate', 'import_part', 'sourcing', 'kicad_library', 'pending_import', 'artwork', 'read_datasheet', 'get_schematic_image', 'export_schematic_pdf', 'get_board_image', 'view_gerbers', 'render_enclosure'];
    expect(names('app')).toEqual([...design, 'view_attachment', 'ask_user', 'propose_plan', 'update_plan', 'reach_gate', 'app_feedback']);
    expect(names('chat')).toEqual(['get_context', ...design, 'view_attachment', 'propose', 'reach_gate', 'app_feedback']);
    expect(names('cli')).toEqual(['get_context', ...design, 'propose', 'reach_gate', 'app_feedback', 'propose_plan', 'wait_for_review']);
    expect(SYSTEM_PROMPT).toContain(DESIGN_GUIDE);
    expect(MCP_INSTRUCTIONS).toContain(DESIGN_GUIDE);
  });

  it('offers the schematic PDF to every engine that has the schematic image, with an input schema', () => {
    for (const e of ['app', 'chat', 'cli'] as const) {
      const tool = agentTools(e).find((t) => t.name === 'export_schematic_pdf');
      expect(tool, e).toBeDefined();
      expect(tool!.input_schema).toMatchObject({ type: 'object', properties: {} });
      expect(tool!.description).toMatch(/multi-page vector PDF/);
    }
  });

  it('runs tools through the executor it is given, pictures included', async () => {
    const script: Script = {
      name: 'look',
      match: /./,
      steps: [[{ type: 'tool_use', id: '', name: 'get_schematic_image', input: {} }], [{ type: 'text', text: 'Looks fine.' }]],
    };
    const calls: string[] = [];
    const agent = new Agent({
      provider: new ScriptedProvider([script]),
      kernel: port(new Kernel()),
      exec: async (name) => {
        calls.push(name);
        return { content: '', images: [{ data: 'iVBOR', mimeType: 'image/png' }], isError: false, label: 'schematic image', detail: '1400px' };
      },
    });
    const ev = await turn(agent, 'look at it');
    expect(calls).toEqual(['get_schematic_image']);
    expect(ev).toContainEqual(expect.objectContaining({ type: 'tool', label: 'schematic image', ok: true }));
    const result = agent.messages.flatMap((m) => m.content).find((b) => b.type === 'tool_result');
    expect(result).toMatchObject({ images: [{ data: 'iVBOR', mimeType: 'image/png' }] });
  });
});

describe('calc', () => {
  it('divider finds the optimal E96 pair', () => {
    // 3.3/0.8 − 1 = 3.125 sits exactly between two E96 ratio steps; 35.7k/11.5k (−0.5 %) is the
    // best achievable pair (verified by brute force over all E96 values).
    const r = runCalc({ fn: 'divider', args: { vout: 3.3, vref: 0.8 } });
    expect([r.r_top, r.r_bottom]).toEqual(['35.7k', '11.5k']);
    expect(Number(r.error_pct)).toBeLessThan(0.51);
    const five = runCalc({ fn: 'divider', args: { vout: 5, vref: 0.8 } });
    expect(Math.abs(Number(five.vout_actual) - 5)).toBeLessThan(0.01);
  });

  it('divider, led_resistor and rc with tolerances give the band; without them the old answer', () => {
    const plain = runCalc({ fn: 'divider', args: { vout: 5, vref: 0.8, r_bottom: '10k' } });
    expect(plain).toEqual({ r_top: '52.3k', r_bottom: '10k', vout_actual: 4.984, error_pct: 0.32, series: 'E96', note: 'Vout = Vref × (1 + Rtop/Rbottom); Rtop between Vout and FB, Rbottom between FB and GND.' });
    const five = runCalc({ fn: 'divider', args: { vout: 5, vref: 0.8, r_bottom: '10k', tol: 5 } });
    expect(five).toMatchObject({ r_top: '52.3k', r_bottom: '10k', vout_actual: 4.984, vout_min: 4.5855, vout_max: 5.4244 });
    expect(Number(five.vout_rss_min)).toBeCloseTo(4.69, 2);
    expect(Number(five.vout_rss_max)).toBeCloseTo(5.28, 2);
    const ref = runCalc({ fn: 'divider', args: { vout: 5, vref: 0.8, r_bottom: '10k', tol: '1%', vref_min: 0.788, vref_max: 0.812 } });
    expect([ref.vout_min, ref.vout_max]).toEqual([4.8276, 5.1446]);
    expect(() => runCalc({ fn: 'divider', args: { vout: 5, vref: 0.8, r_bottom: '10k', tol: 'lots' } })).toThrow(/tolerance/);
    expect(() => runCalc({ fn: 'divider', args: { vout: 5, vref: 0.8, r_bottom: '10k', vref_min: 0.9 } })).toThrow(/vref_min/);

    expect(runCalc({ fn: 'led_resistor', args: { vsupply: 5, vf: 2, i: '10mA' } })).toEqual({ r: '300Ω', i_actual: '10mA', power: '30mW' });
    const led = runCalc({ fn: 'led_resistor', args: { vsupply: 5, vf: 2, i: '10mA', tol: 5, vf_min: 1.8, vf_max: 2.2 } });
    expect([led.i_min, led.i_max]).toEqual(['8.89mA', '11.2mA']);

    expect(runCalc({ fn: 'rc', args: { r: '10k', c: '100nF' } })).toEqual({ f: '159Hz' });
    const rc = runCalc({ fn: 'rc', args: { r: '10k', c: '100nF', tol: 1, tol_c: 10 } });
    expect(rc).toMatchObject({ f: '159Hz', tau: '1ms', tau_min: '891µs', tau_max: '1.11ms', f_min: '143Hz', f_max: '179Hz' });
  });

  it('buck inductor rounds up to a standard value', () => {
    const r = runCalc({ fn: 'buck', args: { vin: 12, vout: 3.3, iout: 2, fsw: '570kHz' } });
    expect(r.l_suggested).toBe('10µH');
    expect(r.duty).toBeCloseTo(0.275, 3);
  });

  it('nearest E-series values', () => {
    expect(nearestE(4.6e3, 'E12')).toBe(4700);
    expect(nearestE(101, 'E24', 'up')).toBe(110);
    expect(runCalc({ fn: 'led_resistor', args: { vsupply: 5, vf: 2, i: '10mA' } }).r).toBe('300Ω');
  });

  it('every IEC series, and the design series as the default', () => {
    expect(nearestE(3.4e3, 'E3')).toBe(4700);
    expect(nearestE(1.22e3, 'E48')).toBe(1210);
    expect(nearestE(9.25e3, 'E192')).toBe(9200);
    expect(() => nearestE(1, 'E7')).toThrow(/E3, E6, E12, E24, E48, E96, E192/);
    // the design's resistor series replaces each calculator's own default; an explicit series wins
    const divider = runCalc({ fn: 'divider', args: { vout: 3.3, vref: 0.8 } }, { resistor: 'E12' });
    expect(divider.series).toBe('E12');
    expect(nearestE(Number(String(divider.r_top).replace('k', 'e3')), 'E12')).toBe(Number(String(divider.r_top).replace('k', 'e3')));
    expect(runCalc({ fn: 'led_resistor', args: { vsupply: 5, vf: 2, i: '10mA' } }, { resistor: 'E6' }).r).toBe('330Ω');
    expect(runCalc({ fn: 'rc', args: { r: '10k', f: '1kHz' } }, { capacitor: 'E6' }).c).toBe('15nF');
    expect(runCalc({ fn: 'nearest_e', args: { value: 5300, kind: 'resistor' } }, { resistor: 'E12' }).value).toBe('5.6k');
    expect(runCalc({ fn: 'nearest_e', args: { value: 5300, kind: 'resistor', series: 'E24' } }, { resistor: 'E12' }).value).toBe('5.1k');
    expect(runCalc({ fn: 'nearest_e', args: { value: 5300, kind: 'resistor', round: 'down' } }, { resistor: 'E6' }).value).toBe('4.7k');
  });

  it('impedance on the board\'s stack-up, or on a dielectric given', () => {
    const { name, copper, dielectric, mask } = findStackupPreset('JLC04161H-7628')!;
    const jlc = { name, copper, dielectric, ...(mask ? { mask } : {}) };
    const line = runCalc({ fn: 'impedance', args: { ohms: 50 } }, {}, jlc);
    expect(Number(line.width_mm)).toBeGreaterThan(0.33);
    expect(Number(line.width_mm)).toBeLessThan(0.37);
    expect(Number(line.impedance_ohm)).toBeCloseTo(50, 0);
    expect(line.over).toMatch(/JLC04161H-7628: F\.Cu, 0\.2104 mm to the plane, εr 4\.4/);
    // a pair: the width for its gap, or the gap for its width
    const pair = runCalc({ fn: 'impedance', args: { ohms: 90, gap: 0.2 } }, {}, jlc);
    expect(Number(pair.differential_ohm)).toBeCloseTo(90, 0);
    expect(Number(pair.even_ohm)).toBeGreaterThan(Number(pair.odd_ohm));
    const gap = runCalc({ fn: 'impedance', args: { ohms: 90, width: 0.2, diff: 1 } }, {}, jlc);
    expect(Number(gap.differential_ohm)).toBeCloseTo(90, 0);
    // a 2-layer board's microstrip, without a stack-up: 3 mm over 1.5 mm of FR-4 is about 48 Ω
    const wide = runCalc({ fn: 'impedance', args: { width: 3, h: 1.5, er: 4.5, f: '2.4GHz' } });
    expect(Number(wide.impedance_ohm)).toBeGreaterThan(47);
    expect(Number(wide.impedance_ohm)).toBeLessThan(49);
    expect(Number(wide.wavelength_mm)).toBeGreaterThan(65);
    expect(Number(wide.wavelength_mm)).toBeLessThan(75);
    expect(() => runCalc({ fn: 'impedance', args: { ohms: 50 } })).toThrow(/no stack-up known/);
    expect(() => runCalc({ fn: 'impedance', args: { ohms: 90, diff: 1 } }, {}, jlc)).toThrow(/needs gap/);
  });

  it('track_current sizes a track or vias with the current check\'s own numbers', () => {
    const { name, copper, dielectric, mask } = findStackupPreset('JLC04161H-7628')!;
    const jlc = { name, copper, dielectric, ...(mask ? { mask } : {}) };
    // width → amps, amps → width, both → rise: the check's functions, F.Cu (35 µm) at 10 °C by default
    const cap = runCalc({ fn: 'track_current', args: { width_mm: 0.5 } }, {}, jlc);
    expect(cap).toMatchObject({ width_mm: 0.5, rise_c: 10, copper_um: 35, layer: 'F.Cu', curve: 'IPC-2221 external' });
    expect(cap.amps).toBeCloseTo(trackCurrentFor(0.5, 35, 10), 3);
    const w = runCalc({ fn: 'track_current', args: { amps: 2 } }, {}, jlc);
    expect(w.width_mm).toBe(trackWidthFor(2, 10, 35));
    const rise = runCalc({ fn: 'track_current', args: { amps: 2, width_mm: 0.5 } }, {}, jlc);
    expect(rise.rise_c).toBeCloseTo(trackRiseFor(2, 0.5, 35), 1);
    expect(String(rise.note)).toMatch(/conservative near a plane/);
    // an inner layer of JLC's 4 layers (15.2 µm) needs a wider track than F.Cu
    const inner = runCalc({ fn: 'track_current', args: { amps: 2, layer: 'In1.Cu' } }, {}, jlc);
    expect(inner.copper_um).toBe(15.2);
    expect(Number(inner.width_mm)).toBeGreaterThan(Number(w.width_mm));
    // the board's allowed heating is the default rise
    const warm = runCalc({ fn: 'track_current', args: { amps: 2 } }, {}, jlc, 30);
    expect(warm.rise_c).toBe(30);
    expect(warm.width_mm).toBe(trackWidthFor(2, 30, 35));
    // vias: one via's capacity and how many the current needs
    const vias = runCalc({ fn: 'track_current', args: { amps: 3, via_drill_mm: 0.3 } }, {}, jlc);
    expect(vias.per_via_a).toBeCloseTo(viaCurrentFor(0.3, 10), 3);
    expect(vias.vias_needed).toBe(Math.ceil(3 / viaCurrentFor(0.3, 10)));
    expect(runCalc({ fn: 'track_current', args: { via_drill_mm: 0.3, copper_um: 70 } }).vias_needed).toBeUndefined();
    // impossible input
    expect(() => runCalc({ fn: 'track_current', args: { amps: 2, width_mm: 1, rise_c: 10 } }, {}, jlc)).toThrow(/give two of/);
    expect(() => runCalc({ fn: 'track_current', args: {} }, {}, jlc)).toThrow(/give width_mm/);
    expect(() => runCalc({ fn: 'track_current', args: { amps: -1 } }, {}, jlc)).toThrow(/amps must be a positive/);
    expect(() => runCalc({ fn: 'track_current', args: { amps: 1, layer: 'In3.Cu' } }, {}, jlc)).toThrow(/F\.Cu, In1\.Cu, In2\.Cu, B\.Cu/);
    expect(() => runCalc({ fn: 'track_current', args: { amps: 1, layer: 'F.Cu', copper_um: 35 } }, {}, jlc)).toThrow(/not both/);
    expect(() => runCalc({ fn: 'track_current', args: { amps: 1 } })).toThrow(/no stack-up known/);
  });

  it('track_current works at the board\'s current_rise_c through the tool', async () => {
    const k = new Kernel();
    k.transact({ summary: 'board', ops: [{ op: 'set_board', current_rise_c: 20 }] });
    const out = await runKernelTool(port(k), 'calc', { fn: 'track_current', args: { amps: 2 } });
    expect(out?.isError).toBe(false);
    expect(JSON.parse(out!.content)).toMatchObject({ rise_c: 20, width_mm: trackWidthFor(2, 20, 35) });
  });

  it('impedance works on the design\'s own stack-up through the tool', async () => {
    const k = new Kernel();
    k.transact({ summary: 'board', ops: [{ op: 'set_board', layers: 4 }, { op: 'set_stackup', preset: 'JLC04161H-3313' }] });
    const out = await runKernelTool(port(k), 'calc', { fn: 'impedance', args: { ohms: 50 } });
    expect(out?.isError).toBe(false);
    expect(JSON.parse(out!.content).over).toMatch(/^JLC04161H-3313: F\.Cu, 0\.0994 mm to the plane/);
  });
});

describe('calc on a design of several boards', () => {
  /** Main: 4 layers on JLC04161H-3313; LED board: 2 layers with 2 oz copper and 20 °C heating. */
  function boards(): Kernel {
    const k = twoBoards();
    const r = k.transact({
      summary: 'stack-ups',
      ops: [
        { op: 'set_board', board: 'Main', layers: 4 },
        { op: 'set_stackup', board: 'Main', preset: 'JLC04161H-3313' },
        { op: 'set_fab_profile', board: 'Main', preset: 'jlcpcb/4l-1oz' },
        { op: 'set_fab_profile', board: 'LED board', preset: 'jlcpcb/2l-2oz' },
        { op: 'set_board', board: 'LED board', current_rise_c: 20 },
      ],
    });
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    return k;
  }
  const calc = async (k: Kernel, call: unknown) => {
    const out = await runKernelTool(port(k), 'calc', call);
    return { isError: out!.isError, body: out!.isError ? out!.content : JSON.parse(out!.content) };
  };

  it('impedance works on the named board\'s stack-up', async () => {
    const k = boards();
    const main = await calc(k, { fn: 'impedance', board: 'Main', args: { ohms: 50 } });
    expect(main.body.over).toMatch(/^JLC04161H-3313: F\.Cu, 0\.0994 mm to the plane/);
    const led = await calc(k, { fn: 'impedance', board: 'LED board', args: { ohms: 50 } });
    expect(led.isError).toBe(false);
    const ledStack = (k.state().summary.boards!.find((b) => b.name === 'LED board')!.stackup)!;
    expect(ledStack.copper).toHaveLength(2);
    expect(led.body.over).toMatch(new RegExp(`^${ledStack.name.replace(/[.]/g, '\\.')}: F\\.Cu, ${ledStack.dielectric[0]!.mm} mm`));
    expect(led.body.width_mm).toBeGreaterThan(main.body.width_mm);
  });

  it('track_current works on the named board\'s copper and heating', async () => {
    const k = boards();
    const led = await calc(k, { fn: 'track_current', board: 'LED board', args: { amps: 2 } });
    const copper = k.state().summary.boards!.find((b) => b.name === 'LED board')!.stackup!.copper[0]! * 1000;
    expect(led.body).toMatchObject({ rise_c: 20, copper_um: copper, width_mm: trackWidthFor(2, 20, copper) });
    const main = await calc(k, { fn: 'track_current', board: 'Main', args: { amps: 2 } });
    expect(main.body.rise_c).toBe(10);
  });

  it('asks which board when the boards differ and none is named, unless the arguments need none', async () => {
    const k = boards();
    const none = await calc(k, { fn: 'impedance', args: { ohms: 50 } });
    expect(none.isError).toBe(true);
    expect(none.body).toMatch(/2 boards with different stack-ups or heating \(Main, LED board\): say which with board, or give h/);
    expect((await calc(k, { fn: 'track_current', args: { amps: 2 } })).body).toMatch(/say which with board, or give copper_um/);
    expect((await calc(k, { fn: 'track_current', args: { amps: 2, copper_um: 35 } })).body).toMatch(/say which with board, or give rise_c/);
    expect((await calc(k, { fn: 'track_current', args: { amps: 2, copper_um: 35, rise_c: 10 } })).isError).toBe(false);
    expect((await calc(k, { fn: 'impedance', args: { ohms: 50, h: 0.2, er: 4.5 } })).isError).toBe(false);
    expect((await calc(k, { fn: 'divider', args: { vout: 3.3, vref: 0.8 } })).isError).toBe(false);
  });

  it('boards with the same stack-up need not be named; an unknown board is refused', async () => {
    const k = twoBoards();
    expect((await calc(k, { fn: 'track_current', args: { amps: 1 } })).isError).toBe(false);
    const bad = await calc(k, { fn: 'impedance', board: 'Nope', args: { ohms: 50 } });
    expect(bad.isError).toBe(true);
    expect(bad.body).toMatch(/No board "Nope": the design's boards are Main, LED board/);
  });
});
