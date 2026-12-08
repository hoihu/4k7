import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Kernel, reviewScopes } from '@4k7/kernel';
import { TOOL_NAMES, reviewerTools, type Diagnostic, type EditOp } from '@4k7/schema';
import { ScriptedProvider, reviewScope, reviewStale, runKernelTool, type Block, type KernelPort, type Provider, type ScriptStep, type ToolExecutor } from '../src/index.ts';
import { buck, twoBoards } from '../../kernel/test/fixtures.ts';

// The reviewer run with a scripted model (docs/design/reviewers.md §2, §5): read-only tools,
// report_finding through the boundary check, the record and its cost.

const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
const TASK = { schematic: doc('review-schematic'), datasheet: doc('review-datasheet') };
const FEEDBACK = 'schematic:block:Feedback';

function ok(k: Kernel, ops: EditOp[]): Kernel {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}
const described = () => ok(buck(), [{ op: 'describe', blocks: [{ title: 'Regulator', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1'] }, { title: 'Feedback', refs: ['R1', 'R2'] }] }]);

function port(k: Kernel): KernelPort {
  return {
    transact: async (tx) => k.transact(tx as never),
    query: async (q) => k.query(q),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger };
    },
  };
}

/** The kernel tools, a datasheet page as text; every call kept. */
function executor(k: Kernel, calls: string[]): ToolExecutor {
  return async (name, input) => {
    calls.push(name);
    if (name === TOOL_NAMES.datasheet) return { content: 'page 12: VSNS, the feedback input, regulates to 0.8 V.', isError: false, label: 'datasheet', detail: '' };
    return (await runKernelTool(port(k), name, input)) ?? { content: `Unknown tool ${name}`, isError: true, label: name, detail: '' };
  };
}

/** A scripted model that reports 1000 tokens in, 200 from the cache and 100 out per call. */
function model(steps: ScriptStep[]): Provider {
  const s = new ScriptedProvider([{ name: 'review', match: /./, steps }]);
  return { id: 'scripted', label: 'scripted', step: async (r) => ({ ...(await s.step(r)), usage: { input: 1000, cacheRead: 200, cacheWrite: 0, output: 100 } }) };
}
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
const results = (messages: { content: Block[] }[]) => messages.at(-1)!.content.flatMap((b) => (b.type === 'tool_result' ? [b] : []));

const finding = { severity: 'warning', message: 'R1/R2 set 3.0 V on the rail named +3V3: VSNS regulates to 0.8 V.', entities: ['R1', 'U1.VSNS'] };
const net = { op: 'get_net', net: 'FB' };

describe('reviewerTools', () => {
  it('is the read-only set and report_finding; design_query without the costly ops', () => {
    for (const engine of ['app', 'chat', 'cli'] as const) {
      const tools = reviewerTools(engine);
      expect(tools.map((t) => t.name)).toEqual(['design_query', 'calc', 'read_datasheet', 'get_schematic_image', 'get_board_image', 'report_finding']);
      const ops = JSON.stringify(tools[0]!.input_schema);
      for (const op of ['try_placements', 'suggest_moves', 'list_blocks', 'add_part']) expect(ops).not.toContain(`"${op}"`);
      expect(ops).toContain('"get_net"');
    }
  });
});

describe('reviewScope', () => {
  it('collects accepted findings, returns refusals to the model to retry, and counts the cost', async () => {
    const k = described();
    const calls: string[] = [];
    let refused: Block[] = [];
    let seenSystem = '';
    let prompt = '';
    const steps: ScriptStep[] = [
      ({ messages }) => {
        prompt = (messages[0]!.content[0] as { text: string }).text;
        return [use('design_query', net), use('read_datasheet', { part: 'U1', page: 12 })];
      },
      [
        use('report_finding', { ...finding, evidence: [{ kind: 'datasheet', part: 'U1', page: 13 }] }),
        use('report_finding', { ...finding, severity: 'error', evidence: [{ kind: 'query', query: net }] }),
        use('design_edit', { summary: 'fix', ops: [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }] }),
        use('design_query', { op: 'list_blocks', project: 'other' }),
      ],
      ({ messages }) => {
        refused = results(messages);
        return [use('report_finding', { ...finding, evidence: [{ kind: 'datasheet', part: 'U1', page: 12 }, { kind: 'query', query: net }] })];
      },
      [{ type: 'text', text: 'One finding.' }],
    ];
    const provider = model(steps);
    const step = provider.step.bind(provider);
    provider.step = (r) => ((seenSystem = r.system), step(r));
    const open: Diagnostic[] = [
      { code: 'ERC.TEST', severity: 'warning', message: 'about R2', entities: ['R2'] },
      { code: 'ERC.ELSE', severity: 'warning', message: 'about C1', entities: ['C1'] },
    ];
    let t = 0;
    const run = await reviewScope(k.draftDesign(), FEEDBACK, { provider, exec: executor(k, calls), task: TASK, diagnostics: open, now: () => (t += 1000) });

    expect(seenSystem).toBe(TASK.schematic);
    expect(prompt).toContain(FEEDBACK);
    expect(prompt).toMatch(/R1: generic:R[\s\S]*R2: generic:R/);
    expect(prompt).toContain('about R2');
    expect(prompt).not.toContain('about C1');

    expect(refused[0]).toMatchObject({ is_error: true, content: expect.stringContaining('EVIDENCE_UNRESOLVED') });
    expect(refused[0]!.type === 'tool_result' && refused[0]!.content).toContain('did not read page 13 of U1');
    expect(refused[1]).toMatchObject({ is_error: true, content: expect.stringContaining('INVALID_OP') });
    expect(refused[2]).toMatchObject({ is_error: true, content: expect.stringContaining('not a reviewer') });
    expect(refused[3]).toMatchObject({ is_error: true, content: expect.stringContaining('list_blocks') });
    expect(calls).toEqual(['design_query', 'read_datasheet']); // the edit and the excluded query never ran
    expect(k.draftDesign().components[Object.keys(k.draftDesign().components).find((id) => k.draftDesign().components[id]!.refdes === 'R1')!]!.params.resistance).toBe('31.6k');

    expect(run).toMatchObject({
      op: 'record_review',
      scope: FEEDBACK,
      fingerprint: reviewScopes(k.draftDesign()).find((s) => s.key === FEEDBACK)!.fingerprint,
      findings: [{ code: 'REV.SCHEMATIC', severity: 'warning', message: finding.message, entities: ['R1', 'U1.VSNS'], evidence: [{ kind: 'datasheet', part: 'U1', page: 12 }, { kind: 'query', query: net }] }],
      cost: { tokens: { input: 4000, cacheRead: 800, cacheWrite: 0, output: 400 }, engine: 'app' },
      model: 'scripted',
    });
    expect(run.cost!.ms).toBeGreaterThan(0);

    // the caller records it: the finding is in diagnostics
    ok(k, [run]);
    expect(k.diagnostics().filter((x) => x.code === 'REV.SCHEMATIC')).toEqual([expect.objectContaining({ entities: ['R1', 'U1.VSNS'], message: finding.message })]);
  });

  it('reviews U1’s datasheet scope on the 12 V buck with the datasheet task: a proposed near constraint becomes a fix hint', async () => {
    const k = described();
    const key = reviewScopes(k.draftDesign()).find((s) => s.key.startsWith('datasheet:'))!.key;
    const quote = 'Place the input capacitor as close as possible to the VIN pin.';
    const steps: ScriptStep[] = [
      [use('read_datasheet', { part: 'U1' }), use('read_datasheet', { part: 'U1', page: 31 })],
      [use('report_finding', { severity: 'warning', message: 'Page 31 asks for the input capacitor C1 as close as possible to VIN; it gives no distance, so 3 mm.', entities: ['C1', 'U1.VIN'], evidence: [{ kind: 'datasheet', part: 'U1', page: 31 }], constraint: { kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, quote } })],
      [{ type: 'text', text: 'One finding.' }],
    ];
    let system = '';
    const provider = model(steps);
    const step = provider.step.bind(provider);
    provider.step = (r) => ((system = r.system), step(r));
    const calls: string[] = [];
    const run = await reviewScope(k.draftDesign(), key, { provider, exec: executor(k, calls), task: TASK });
    expect(system).toBe(TASK.datasheet);
    expect(calls).toEqual(['read_datasheet', 'read_datasheet']);
    expect(run.findings).toEqual([expect.objectContaining({ code: 'REV.DATASHEET', constraint: { kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, quote } })]);
    ok(k, [run]);
    expect(k.committedDesign().reviews![key]).toMatchObject({ kind: 'datasheet', scope: { part: expect.any(String) } });
    expect(k.diagnostics().filter((x) => x.code === 'REV.DATASHEET')).toEqual([
      expect.objectContaining({ entities: ['C1', 'U1.VIN'], fixHints: [{ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, strength: 'soft', from: { part: 'U1', page: 31 }, quote }] }),
    ]);
  });

  it('records a run that found nothing', async () => {
    const k = described();
    const run = await reviewScope(k.draftDesign(), FEEDBACK, { provider: model([[{ type: 'text', text: 'Nothing.' }]]), exec: executor(k, []), task: TASK, engine: 'eval' });
    expect(run).toMatchObject({ findings: [], cost: { tokens: { input: 1000, output: 100 }, engine: 'eval' } });
    expect(ok(k, [run]).query({ op: 'get_review_scopes' })).toMatchObject({ scopes: expect.arrayContaining([expect.objectContaining({ key: FEEDBACK, review: 'fresh' })]) });
  });

  it('refuses a scope the design does not have', async () => {
    const k = described();
    await expect(reviewScope(k.draftDesign(), 'schematic:block:Nope', { provider: model([]), exec: executor(k, []), task: TASK })).rejects.toThrow(/Nope/);
  });

  it('reviews a block on the second board of two', async () => {
    const k = ok(twoBoards(), [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }, { op: 'describe', blocks: [{ title: 'Buck', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['R4', 'D2'] }, { title: 'Link', refs: ['J2', 'J3'] }] }]);
    const q = { op: 'get_net', net: 'LED_A' };
    const ev = [{ kind: 'query', query: q }];
    let prompt = '';
    let refused: Block[] = [];
    const steps: ScriptStep[] = [
      ({ messages }) => ((prompt = (messages[0]!.content[0] as { text: string }).text), [use('design_query', q)]),
      [use('report_finding', { severity: 'info', message: 'The buck has no soft-start note.', entities: ['U1'], evidence: ev })],
      ({ messages }) => ((refused = results(messages)), [use('report_finding', { severity: 'info', message: 'R4 sets about 1.3 mA through D2.', entities: ['R4', 'D2'], evidence: ev })]),
      [{ type: 'text', text: 'Done.' }],
    ];
    const run = await reviewScope(k.draftDesign(), 'schematic:block:LED', { provider: model(steps), exec: executor(k, []), task: TASK });
    expect(prompt).toContain('LED board');
    expect(refused[0]).toMatchObject({ is_error: true, content: expect.stringContaining('OUT_OF_SCOPE') });
    expect(run.findings).toEqual([expect.objectContaining({ entities: ['R4', 'D2'] })]);
    ok(k, [run]);
    expect(k.diagnostics().filter((x) => x.code === 'REV.SCHEMATIC')).toEqual([expect.objectContaining({ entities: ['R4', 'D2'] })]);
  });
});

describe('reviewStale', () => {
  const nothing = () => model([[{ type: 'text', text: 'Nothing.' }]]);
  const keyOf = (messages: { content: Block[] }[]) => /key="([^"]+)"/.exec((messages[0]!.content[0] as { text: string }).text)![1]!;
  /** The tab's loop against a kernel: the design read before each scope, each record applied at once. */
  const tab = (k: Kernel, provider: Provider, extra: { keys?: string[]; signal?: AbortSignal; onStart?: (key: string) => void } = {}) => {
    const recorded: string[] = [];
    const run = reviewStale({ design: () => k.draftDesign(), diagnostics: () => k.diagnostics(), provider, exec: executor(k, []), task: TASK, ...extra, onRecord: (op) => (recorded.push(op.scope), expect(k.transact({ summary: 'review', ops: [op] }).committed).toBe(true)) });
    return { run, recorded };
  };

  it('reviews only the stale and missing scopes, in order, one record each', async () => {
    const k = described();
    const once = (key: string) => reviewScope(k.draftDesign(), key, { provider: nothing(), exec: executor(k, []), task: TASK }).then((op) => ok(k, [op]));
    await once('schematic:block:Regulator');
    await once(FEEDBACK);
    ok(k, [{ op: 'set_param', ref: 'R1', params: { resistance: '33k' } }]); // Feedback stale
    ok(k, [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '10k' } }]); // loose, missing
    const started: string[] = [];
    const ds = reviewScopes(k.draftDesign()).find((s) => s.key.startsWith('datasheet:'))!.key; // U1's, never reviewed
    const { run, recorded } = tab(k, nothing(), { onStart: (key) => started.push(key) });
    expect(await run).toEqual({ recorded: [FEEDBACK, 'schematic:loose', ds] });
    expect(started).toEqual([FEEDBACK, 'schematic:loose', ds]);
    expect(recorded).toEqual([FEEDBACK, 'schematic:loose', ds]);
    expect((k.query({ op: 'get_review_scopes' }) as { scopes: { kind: string; review: string }[] }).scopes.map((s) => [s.kind, s.review])).toEqual([...Array(3).fill(['schematic', 'fresh']), ['datasheet', 'fresh']]);
  });

  it('stops the rest on abort and drops the scope that was running', async () => {
    const k = described();
    const stop = new AbortController();
    const steps: ScriptStep[] = [({ messages }) => (keyOf(messages) === FEEDBACK && stop.abort(), [{ type: 'text', text: 'Nothing.' }])];
    const { run, recorded } = tab(k, model(steps), { signal: stop.signal });
    expect(await run).toEqual({ recorded: ['schematic:block:Regulator'], dropped: FEEDBACK });
    expect(recorded).toEqual(['schematic:block:Regulator']);
  });

  it('reviews one scope again, fresh or not', async () => {
    const k = described();
    await tab(k, nothing()).run;
    const { run, recorded } = tab(k, nothing(), { keys: [FEEDBACK] });
    expect(await run).toEqual({ recorded: [FEEDBACK] });
    expect(recorded).toEqual([FEEDBACK]);
  });

  it('reviews a mate and a block on the second board of two', async () => {
    const k = ok(twoBoards(), [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }, { op: 'describe', blocks: [{ title: 'Buck', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['R4', 'D2'] }, { title: 'Link', refs: ['J2', 'J3'] }] }]);
    const q = { op: 'get_net', net: 'LED_A' };
    const steps: ScriptStep[] = [
      ({ messages }) => (keyOf(messages) === 'schematic:block:LED' ? [use('design_query', q)] : [{ type: 'text', text: 'Nothing.' }]),
      [use('report_finding', { severity: 'info', message: 'R4 sets about 1.3 mA through D2.', entities: ['R4', 'D2'], evidence: [{ kind: 'query', query: q }] })],
      [{ type: 'text', text: 'Done.' }],
    ];
    const order = reviewScopes(k.draftDesign()).map((s) => s.key);
    expect(order).toContain('schematic:block:LED');
    expect(order.at(-1)).toMatch(/^datasheet:part:/); // U1's, reviewed too
    expect(order.some((key) => key.startsWith('schematic:mate:'))).toBe(true);
    const { run } = tab(k, model(steps));
    expect((await run).recorded).toEqual(order);
    expect(k.diagnostics().filter((x) => x.code === 'REV.SCHEMATIC')).toEqual([expect.objectContaining({ entities: ['R4', 'D2'] })]);
  });
});
