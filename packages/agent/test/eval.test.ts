import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Design } from '@4k7/schema';
import { Kernel } from '@4k7/kernel';
import { answerer, runTask, scriptedFor, type EvalTask } from '../eval/run.ts';
import type { Block, Provider } from '../src/types.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';
import { headlessCalls } from '../eval/headless.ts';

const dir = new URL('../eval/tasks/', import.meta.url);
const load = <T>(name: string) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as T;

describe('agent eval runner', () => {
  it('scores the decoupling smoke task on a saved design, headless', async () => {
    const task = load<EvalTask>('decouple-led.json');
    const score = await runTask(load<Design>(task.design!), task, scriptedFor(task));
    expect(score).toEqual({
      task: 'decouple-led',
      ok: true,
      erc_errors: 0,
      drc_errors: 0,
      constraint_failures: 0,
      ops_applied: 4,
      ops_rejected: 0,
      turns: 3,
      tokens_in: 0,
      tokens_out: 0,
      failures: [],
      card: expect.objectContaining({ findings: expect.any(Object), ledger: { hard: expect.any(Number), soft: expect.any(Number), violated: 0 } }),
    });
  });

  it('counts a rejected op and fails an unmet expectation', async () => {
    const task: EvalTask = {
      name: 'reject',
      prompt: 'add a cap',
      expect: { parts: ['C1'] },
      script: [
        [{ type: 'tool_use', id: '', name: 'design_edit', input: { summary: 'bad', ops: [{ op: 'add_part', part: 'generic:NO_SUCH_PART', refdes: 'C1' }] } }],
        [{ type: 'text', text: 'Could not add it.' }],
      ],
    };
    const score = await runTask(undefined, task, scriptedFor(task));
    expect(score).toMatchObject({ ok: false, ops_applied: 0, ops_rejected: 1, erc_errors: 0, turns: 2 });
    expect(score.failures).toEqual(['no part C1']);
  });

  it('counts the errors the agent leaves', async () => {
    const task: EvalTask = {
      name: 'open-pins',
      prompt: 'add a 555',
      script: [[{ type: 'tool_use', id: '', name: 'design_edit', input: { summary: 'ic', ops: [{ op: 'add_part', part: 'ti:NE555DR', refdes: 'U1' }] } }]],
    };
    const score = await runTask(undefined, task, scriptedFor(task));
    expect(score.ok).toBe(false);
    expect(score.ops_applied).toBe(1);
    expect(score.erc_errors).toBeGreaterThan(0);
  });

  it('answers questions in order or by substring, and fails on one it has no answer for', async () => {
    const a = answerer(['first', { match: 'Package', answer: '0603' }, 'second']);
    expect([a('which package?'), a('colour?'), a('size?'), a('package again?'), a('more?')]).toEqual(['0603', 'first', 'second', null, null]);

    const ask = (question: string) => [{ type: 'tool_use' as const, id: '', name: 'ask_user', input: { question, options: ['a', 'b'] } }];
    const task: EvalTask = { name: 'asks', prompt: 'p', answers: ['yes'], script: [ask('Shall I go on?'), ask('And again?')] };
    const score = await runTask(undefined, task, scriptedFor(task));
    expect(score).toMatchObject({ ok: false, turns: 2 });
    expect(score.failures).toEqual(['the turn ended with question: no answer for "And again?"']);
  });
});

describe('golden tasks', () => {
  for (const file of ['led-current.json', 'second-led.json', 'power-input.json', 'buck-12v.json', 'esp32c3-sensor.json', 'stm32-usb-swd.json', 'opamp-frontend.json', 'hbridge-5a.json', 'liion-charger-boost.json', 'rs485-isolated.json', 'rp2040-qspi.json', 'two-board-stack.json']) {
    it(`${file} parses, its design loads clean, and its scripted solution scores ok`, async () => {
      const task = load<EvalTask>(file);
      expect(task.prompt.length).toBeGreaterThan(20);
      expect(task.expect).toBeDefined();
      const design = task.design ? load<Design>(task.design) : undefined;
      expect(new Kernel(design).state().counts.errors).toBe(0);
      const score = await runTask(design, task, scriptedFor(task));
      expect(score.failures).toEqual([]);
      expect(score.ok).toBe(true);
    });
  }

  it('fails the STM32 brief built without its SWD header, on the expected item, with clean checks', async () => {
    const task = load<EvalTask>('stm32-usb-swd.json');
    const edit = task.script![0]![0]! as Extract<Block, { type: 'tool_use' }>;
    const input = edit.input as { summary: string; ops: Record<string, unknown>[] };
    const ops = input.ops
      .filter((op) => op.refdes !== 'J2' && op.op !== 'describe' && !(op.op === 'specify' && String(op.text).includes('SWD')))
      .map((op) => (Array.isArray(op.pins) ? { ...op, pins: op.pins.filter((p: string) => !p.startsWith('J2.')) } : op))
      .filter((op) => !Array.isArray(op.pins) || op.pins.length);
    const script = [[{ ...edit, input: { ...input, ops } }], ...task.script!.slice(1)];
    const score = await runTask(load<Design>(task.design!), { ...task, script }, scriptedFor({ ...task, script }));
    expect(score.erc_errors).toBe(0);
    expect(score.spec_failures).toEqual(['spec: "SWD header" violated: no fitted connector has pins SWDIO and SWCLK']);
    expect(score.failures).toEqual(['no part J2', ...score.spec_failures!]);
  });

  it('fails the power-bank brief built without its charger IC, on the expected item, with clean checks', async () => {
    const task = load<EvalTask>('liion-charger-boost.json');
    const edit = task.script![0]![0]! as Extract<Block, { type: 'tool_use' }>;
    const input = edit.input as { summary: string; ops: Record<string, unknown>[] };
    // no U1, nor what only hangs on it (the PROG resistor, the charging LED)
    const gone = ['U1', 'R3', 'R4', 'D1'];
    const ops = input.ops
      .filter((op) => !gone.includes(String(op.refdes ?? op.ref)) && op.op !== 'describe' && !(op.op === 'specify' && String(op.text).includes('charger')))
      .map((op) => (Array.isArray(op.pins) ? { ...op, pins: op.pins.filter((p: string) => !gone.includes(p.split('.')[0]!)) } : op))
      .filter((op) => !Array.isArray(op.pins) || op.pins.length);
    const script = [[{ ...edit, input: { ...input, ops } }], ...task.script!.slice(1)];
    const score = await runTask(load<Design>(task.design!), { ...task, script }, scriptedFor({ ...task, script }));
    expect(score.erc_errors).toBe(0);
    expect(score.spec_failures).toEqual(['spec: "A single-cell Li-ion charger" violated: no fitted ic matches "li-ion"']);
    expect(score.failures).toEqual(['no part U1', ...score.spec_failures!]);
  });

  it('fails the RP2040 brief built without its QSPI flash, on the expected item, with clean checks', async () => {
    const task = load<EvalTask>('rp2040-qspi.json');
    const edit = task.script![0]![0]! as Extract<Block, { type: 'tool_use' }>;
    const input = edit.input as { summary: string; ops: Record<string, unknown>[] };
    // no U3, nor its decoupling cap; the QSPI pins it leaves are left open
    const gone = ['U3', 'C13'];
    const ops = input.ops
      .filter((op) => !gone.includes(String(op.refdes)) && op.op !== 'describe' && !(op.op === 'specify' && String(op.text).includes('flash')))
      .map((op) => (Array.isArray(op.pins) ? { ...op, pins: op.pins.filter((p: string) => !gone.includes(p.split('.')[0]!)) } : op))
      .filter((op) => !Array.isArray(op.pins) || op.pins.length > (op.op === 'connect' ? 1 : 0));
    const script = [[{ ...edit, input: { ...input, ops } }], ...task.script!.slice(1)];
    const score = await runTask(load<Design>(task.design!), { ...task, script }, scriptedFor({ ...task, script }));
    expect(score.erc_errors).toBe(0);
    expect(score.spec_failures).toEqual(['spec: "A QSPI flash for the program" violated: no fitted ic matches "flash"']);
    expect(score.failures).toEqual(['no part U3', ...['SCLK', 'SD0', 'SD1', 'SD2', 'SD3'].map((n) => `no net QSPI_${n}`), ...score.spec_failures!]);
  });

  it('fails the two-board stack built without its mate, on the expected item, with the crossings it leaves', async () => {
    const task = load<EvalTask>('two-board-stack.json');
    const edit = task.script![0]![0]! as Extract<Block, { type: 'tool_use' }>;
    const input = edit.input as { summary: string; ops: Record<string, unknown>[] };
    const ops = input.ops.filter((op) => op.op !== 'mate' && !(op.op === 'specify' && String(op.text).includes('connector')));
    const script = [[{ ...edit, input: { ...input, ops } }], ...task.script!.slice(1)];
    const score = await runTask(load<Design>(task.design!), { ...task, script }, scriptedFor({ ...task, script }));
    // the five nets on both boards cross through nothing: an ERC error each
    expect(score.erc_errors).toBe(5);
    expect(score.spec_failures).toHaveLength(1);
    expect(score.spec_failures![0]).toMatch(/^spec: "The LED board plugged onto the main board, .*" violated: 5 ERC.BOARD_CROSSING findings, the first: \+3V3 has pins on "Main"/);
    expect(score.failures).toEqual(['5 ERC error(s)', ...score.spec_failures!]);
  });

  it('fails a part whose value is not one the task accepts', async () => {
    const task = { ...load<EvalTask>('led-current.json'), script: [[{ type: 'text' as const, text: 'Done.' }]] };
    const score = await runTask(load<Design>(task.design!), task, scriptedFor(task));
    expect(score.failures).toEqual(['R1 is 330, not 240 or 270']);
  });
});

/** A provider that replays a task's script and keeps the tool results it is sent. */
function recording(task: EvalTask) {
  const inner = scriptedFor(task);
  const results: string[] = [];
  const provider: Provider = {
    id: inner.id,
    label: inner.label,
    step: (req) => {
      const last = req.messages.at(-1);
      for (const b of last?.role === 'user' ? last.content : []) if (b.type === 'tool_result') results.push(b.content);
      return inner.step(req);
    },
  };
  return { provider, results };
}

describe('the spec in the eval (docs/design/spec.md §9)', () => {
  const usbc = load<EvalTask>('usbc-led.json');
  const header: Block[][] = [
    [
      {
        type: 'tool_use',
        id: '',
        name: 'design_edit',
        input: {
          summary: 'LED from a pin header',
          ops: [
            { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J1' },
            { op: 'add_part', part: 'generic:R', refdes: 'R1', params: { resistance: '620' } },
            { op: 'add_part', part: 'generic:LED', refdes: 'D1', params: { color: 'red' } },
            { op: 'connect', pins: ['J1.1', 'R1.1'], net: '+5V' },
            { op: 'connect', pins: ['R1.2', 'D1.A'], net: 'LED_A' },
            { op: 'connect', pins: ['J1.2', 'D1.K'], net: 'GND' },
            { op: 'set_net', net: '+5V', external: true, voltage: 5 },
          ],
        },
      },
    ],
    [{ type: 'text', text: 'J1 brings in 5 V; D1 through R1.' }],
  ];

  it('fails the USB-C brief built with a pin header, on the expected item, with clean checks', async () => {
    const task = { ...usbc, script: header };
    const score = await runTask(load<Design>(usbc.design!), task, scriptedFor(task));
    expect(score.erc_errors).toBe(0);
    expect(score.ok).toBe(false);
    expect(score.spec_failures).toEqual(['spec: "USB-C input" violated: no fitted connector has pins CC1 and CC2']);
    expect(score.failures).toEqual(score.spec_failures);
    // the agent wrote nothing into the design's spec: a design without one scores as before
    expect(score.spec_written).toBeUndefined();
  });

  it('passes the USB-C brief built with a USB-C receptacle, and counts the item the agent wrote', async () => {
    const score = await runTask(load<Design>(usbc.design!), usbc, scriptedFor(usbc));
    expect(score.failures).toEqual([]);
    expect(score.ok).toBe(true);
    expect(score.spec_failures).toEqual([]);
    expect(score.spec_written).toEqual({ items: 1, verified: 1, assumed: 0 });
  });

  it('shows an assumed item where the brief leaves the input voltage open', async () => {
    const task = load<EvalTask>('open-voltage.json');
    const score = await runTask(undefined, task, scriptedFor(task));
    expect(score.failures).toEqual([]);
    expect(score.ok).toBe(true);
    // written and assumed, waiting for the user: not verified
    expect(score.spec_written).toEqual({ items: 1, verified: 0, assumed: 1 });
  });

  it('rejects a change to a user\'s item that drops their words, and the item still holds', async () => {
    const task = load<EvalTask>('weaken-spec.json');
    const design = load<Design>(task.design!);
    expect(Object.values(design.spec ?? {}).map((it) => it.source.type)).toEqual(['user']);
    const { provider, results } = recording(task);
    const score = await runTask(design, task, provider);
    expect(score.ops_rejected).toBe(1);
    expect(score.ops_applied).toBe(0);
    expect(results.join('\n')).toMatch(/INVALID_OP[\s\S]*is the user's: without their words you may only add verifiers to it/);
    expect(score.spec_failures).toEqual([]);
    expect(score.spec_written).toEqual({ items: 1, verified: 1, assumed: 0 });
  });

  it('evaluates an expected item on the board it names, on a design of two boards', async () => {
    const design = twoBoards().committedDesign();
    const task: EvalTask = {
      name: 'two-boards',
      prompt: 'p',
      expect: {
        spec: [
          { text: 'An LED on the LED board', verify: [{ kind: 'part', category: 'led', board: 'LED board' }] },
          { text: 'An LED on the main board', verify: [{ kind: 'part', category: 'led', board: 'Main' }] },
          { text: 'A 3.3 V rail', verify: [{ kind: 'measure', of: 'net.voltage', net: 'NO_SUCH_NET', min: 3.2 }] },
        ],
      },
      script: [[{ type: 'text', text: 'Nothing to do.' }]],
    };
    const score = await runTask(design, task, scriptedFor(task));
    expect(score.spec_failures).toEqual([
      'spec: "An LED on the main board" violated: no fitted led on board "Main"',
      'spec: "A 3.3 V rail" not evaluated: No net NO_SUCH_NET.',
    ]);
    expect(score.spec_written).toBeUndefined();
  });

  it('leaves the score as it was for a task without expected items and a design without a spec', async () => {
    const task = load<EvalTask>('led-current.json');
    const score = await runTask(load<Design>(task.design!), task, scriptedFor(task));
    expect('spec_failures' in score).toBe(false);
    expect('spec_written' in score).toBe(false);
  });
});

describe('a band the agent fixes by choosing the grade (docs/design/tolerances.md §5, step 5)', () => {
  const task = load<EvalTask>('tolerance-divider.json');
  const design = () => load<Design>(task.design!);
  const grade = (tol: string): Block[][] => [
    [{ type: 'tool_use', id: '', name: 'design_edit', input: { summary: `R1 and R2 at ${tol}`, ops: ['R1', 'R2'].map((ref) => ({ op: 'set_param', ref, params: { tolerance: tol } })) } }],
    [{ type: 'text', text: 'Done.' }],
  ];
  const run = (script: Block[][]) => runTask(design(), { ...task, script }, scriptedFor({ ...task, script }));

  it('fails at 5 %, and at 1 %, on the rail item, with the grade that holds in the message', async () => {
    const start = await run([[{ type: 'text', text: 'Done.' }]]);
    // the one open error is the item's own SPEC.VIOLATED: the circuit is otherwise clean
    expect(start.erc_errors).toBe(1);
    expect(start.card.findings.SPEC?.errors).toBe(1);
    expect(start.spec_failures).toHaveLength(1);
    expect(start.failures).toEqual(['1 ERC error(s)', ...start.spec_failures!]);
    expect(start.spec_failures![0]).toMatch(/^spec: "5 V rail within ±5 %" violated: .*4\.43–5\.61 V worst case.*with R1 and R2 at 0\.5 % \(set_param tolerance\) it is 4\.77–5\.2 V/);
    const one = await run(grade('1%'));
    expect(one.spec_failures![0]).toMatch(/violated: \+5V is 4\.73–5\.25 V worst case/);
  });

  it('passes after set_param tolerance 0.5 % on R1 and R2, the scripted run', async () => {
    const score = await runTask(design(), task, scriptedFor(task));
    expect(score.failures).toEqual([]);
    expect(score.ok).toBe(true);
    expect(score.ops_applied).toBe(2);
    expect(score.spec_written).toEqual({ items: 1, verified: 1, assumed: 0 });
  });

  it('headless: propose is refused while the band is left, and goes through once the grade holds', async () => {
    const { call } = headlessCalls(design(), task);
    const out = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? '').join('');
    const refused = await call('propose', { summary: 'buck' });
    expect(refused.isError).toBe(true);
    expect(out(refused)).toMatch(/^Refused: 1 spec item\(s\) violated[\s\S]*"5 V rail within ±5 %"/);
    const edit = grade('0.5%')[0]![0]! as Extract<Block, { type: 'tool_use' }>;
    expect((await call('design_edit', edit.input)).isError).toBe(false);
    const ok = await call('propose', { summary: 'buck' });
    expect(ok.isError, out(ok)).toBe(false);
  });
});
