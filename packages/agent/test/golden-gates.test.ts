import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { GATES, gateText, type Design, type GateCard, type GateName } from '@4k7/schema';
import { boardNetDesign, checkExportFiles, fabDiagnostics, filledViaFiles, gerbers } from '../../fab/src/index.ts';
import { Agent, type AgentOptions } from '../src/loop.ts';
import { autoCommits } from '../src/gate.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort } from '../src/types.ts';
import type { EvalTask } from '../eval/run.ts';

// A7's done-when (docs/ROADMAP.md, docs/design/agent-workflows.md §5): a golden brief run from the
// request to production files in Gates mode, the user's only words between runs "Go on.", the run
// stopping only at the five gates. Real kernel, real loop, scripted model; the files are made and
// read back here, as the agent has no export tool.

const dir = new URL('../eval/tasks/', import.meta.url);
const load = <T>(name: string) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as T;
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
const edit = (summary: string, ops: unknown[]) => use('design_edit', { summary, ops });
const gate = (g: GateName) => [use('reach_gate', { gate: g })];

/**
 * The kernel as the app's worker gives it to the loop. After a route op the board is routed and its
 * copper kept, as the app's board worker does (app.svelte.ts, keepCopper); headless, the kernel
 * routes when the board is asked for.
 */
function port(k: Kernel): KernelPort {
  return {
    transact: async (tx) => {
      const r = k.transact(tx as Parameters<Kernel['transact']>[0]);
      if (r.status === 'ok' && (tx as { ops: { op: string }[] }).ops.some((o) => o.op === 'route')) {
        for (const { id } of k.scorecard().boards) {
          const b = k.board({}, id);
          if (b.newCopper) k.keepCopper(b.newCopper);
        }
      }
      return r;
    },
    query: async (q) => k.query(q as Parameters<Kernel['query']>[0]),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger, spec: s.spec };
    },
  };
}

/** The task's own first edit, then the board through placement, routing and files, a gate after each stage. */
function script(task: EvalTask, boards: string[]): Block[][] {
  return [
    task.script![0]!,
    gate('architecture'),
    [use('design_query', { op: 'get_schematic' })],
    gate('schematic'),
    [edit('Place the boards', boards.map((board) => ({ op: 'propose_placement', board })))],
    gate('placement'),
    [edit('Route the boards', boards.map((board) => ({ op: 'route', board })))],
    gate('routing'),
    boards.map((board) => use('design_query', { op: 'get_board', board })),
    gate('files'),
  ];
}

/** Runs the brief in Gates mode; after each run the app commits the clean changeset (as `send` does), and the user says "Go on.". */
async function golden(name: string, boards: string[], review?: (k: Kernel) => AgentOptions['review']) {
  const task = load<EvalTask>(`${name}.json`);
  const k = new Kernel(load<Design>(task.design!));
  const agent = new Agent({
    provider: new ScriptedProvider([{ name, match: /[\s\S]*/, steps: script(task, boards) }]),
    kernel: port(k),
    mode: () => 'gates',
    ...(review ? { review: review(k) } : {}),
  });
  const words = [task.prompt, ...Array(4).fill('Go on.')];
  const runs: { events: AgentEvent[]; changed: boolean }[] = [];
  for (const text of words) {
    const events: AgentEvent[] = [];
    await agent.run(text, { selection: [] }, (e) => events.push(e));
    const changed = !!k.proposal();
    if (changed && autoCommits('gates', k.state().diagnostics)) k.accept();
    // nothing waits for review: every changeset was committed by the mode
    expect(k.proposal()).toBeNull();
    runs.push({ events, changed });
  }
  const cards = runs.map((r) => (r.events.filter((e) => e.type === 'gate') as Extract<AgentEvent, { type: 'gate' }>[]).map((e) => e.card));
  return { task, k, agent, runs, cards, interventions: words.length - 1 };
}

/** Every gate stopped its run and nothing else did; the cards in the five gates' order. */
function expectFiveGates(g: Awaited<ReturnType<typeof golden>>): GateCard[] {
  expect(g.interventions).toBe(4);
  expect(g.runs).toHaveLength(5);
  for (const r of g.runs) {
    expect(r.events.filter((e) => e.type === 'done')).toEqual([{ type: 'done', reason: 'gate' }]);
    expect(r.events.some((e) => e.type === 'question' || e.type === 'verify')).toBe(false);
    expect(r.events.filter((e) => e.type === 'tool' && !e.ok)).toEqual([]);
  }
  // the edits of the request, the placement and the routing were committed by the mode
  expect(g.runs.map((r) => r.changed)).toEqual([true, false, true, true, false]);
  expect(g.cards.map((c) => c.length)).toEqual([1, 1, 1, 1, 1]);
  const cards = g.cards.map((c) => c[0]!);
  expect(cards.map((c) => c.gate)).toEqual([...GATES]);
  // each card compares with the one before
  expect(cards.map((c) => c.since?.gate)).toEqual([undefined, ...GATES.slice(0, 4)]);
  for (const c of cards) expect(c.snapshot.errors).toBe(0);
  return cards;
}

/** The files gate: no findings, every board routed in full, the brief's spec items verified. */
function expectReady(g: Awaited<ReturnType<typeof golden>>, files: GateCard, boards: string[]) {
  expect(files.findings.total).toBe(0);
  expect(files.snapshot).toMatchObject({ errors: 0, warnings: 0, violated: 0 });
  expect(files.scorecard.ledger.violated).toBe(0);
  expect(files.scorecard.boards.map((b) => b.name)).toEqual(boards);
  for (const b of files.scorecard.boards) {
    expect(b.routing).toBe('done');
    expect(b.connections!.open).toBe(0);
    expect(b.connections!.routed).toBe(b.connections!.nets);
  }
  const text = gateText(files);
  expect(text).toMatch(/^Gate 5 of 5: files\nScorecard: 0 errors, 0 warnings/);
  for (const name of boards) expect(text).toContain(`${name}: `);
  // the brief's own items (the eval's expect) and every item the agent wrote
  const { expect: want } = g.task;
  const s = g.k.state().summary;
  expect(want!.parts!.filter((p) => !s.components.some((c) => c.refdes === p))).toEqual([]);
  expect(want!.nets!.filter((n) => !s.nets.some((x) => x.name === n))).toEqual([]);
  expect(g.k.checkSpec(want!.spec!).map((r) => r.status)).toEqual(want!.spec!.map(() => 'verified'));
  expect(files.spec.length).toBeGreaterThan(0);
  expect(files.spec.every((i) => i.status === 'verified')).toBe(true);
}

/** The production files of each board, made from the final design and read back: no findings. */
function expectFiles(k: Kernel) {
  return k.scorecard().boards.map(({ id, name }) => {
    const b = k.board({}, id);
    const files = [...gerbers(b, name), ...filledViaFiles(b, name)];
    expect(files.some((f) => f.name.endsWith('-Edge_Cuts.gbr'))).toBe(true);
    expect(files.some((f) => f.name.endsWith('-PTH.drl'))).toBe(true);
    const c = checkExportFiles(files, boardNetDesign(b), b.fab?.limits ?? {});
    expect(c).not.toBeNull();
    expect(c!.findings).toEqual([]);
    expect([...(c!.rings ?? []), ...(c!.holeCopper ?? []), ...(c!.viasInPads ?? [])]).toEqual([]);
    expect(fabDiagnostics(c, b)).toEqual([]);
    return { name, files: files.length, nets: c!.nets };
  });
}

describe('a golden brief from request to files, stopping only at the gates (Gates mode)', () => {
  it('usbc-led: one board through the five gates, its files read back clean', async () => {
    const g = await golden('usbc-led', ['Main']);
    const cards = expectFiveGates(g);
    expect(cards[2]!.scorecard.boards[0]!.routing).toBe('none');
    expect(cards[3]!.since!.changes).toContainEqual(expect.stringMatching(/^track 0 → \d+ mm$/));
    expectReady(g, cards[4]!, ['Main']);
    expect(expectFiles(g.k)).toHaveLength(1);
  });

  it('two-board-stack: both boards placed, routed and made, the cards listing both', async () => {
    const g = await golden('two-board-stack', ['Main', 'LED board']);
    const cards = expectFiveGates(g);
    for (const c of cards) expect(c.scorecard.boards.map((b) => b.name)).toEqual(['Main', 'LED board']);
    expect(cards[2]!.scorecard.boards.every((b) => b.parts.top + b.parts.bottom > 0 && b.routing === 'none')).toBe(true);
    expectReady(g, cards[4]!, ['Main', 'LED board']);
    expect(expectFiles(g.k).map((f) => f.name)).toEqual(['Main', 'LED board']);
  });
});

// A3f (docs/design/reviewers.md §5, "At a gate"): from the schematic gate on, the stale and missing
// scopes are reviewed before the card is made; the card shows their findings and cost.
describe('reviews at the gates', () => {
  const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
  const task = { schematic: doc('review-schematic'), datasheet: doc('review-datasheet') };
  const q = { op: 'get_net', net: 'LED1_A' };
  /** A scripted reviewer: one finding on the LED board's block, nothing elsewhere; 1000 tokens per call. */
  function reviewer(k: Kernel, keys: string[]): AgentOptions['review'] {
    const s = new ScriptedProvider([
      { name: 'leds', match: /key="schematic:block:LEDs and button"/, steps: [[use('design_query', q)], [use('report_finding', { severity: 'warning', message: 'R4 sets about 1 mA through D1: dim at 3.3 V.', entities: ['R4', 'D1'], evidence: [{ kind: 'query', query: q }] })], [{ type: 'text', text: 'Done.' }]] },
      { name: 'other', match: /key="/, steps: [[{ type: 'text', text: 'Nothing.' }]] },
    ]);
    return {
      provider: { id: 's', label: 's', step: async (r) => ({ ...(await s.step(r)), usage: { input: 800, cacheRead: 0, cacheWrite: 0, output: 200 } }) },
      design: () => k.draftDesign(),
      diagnostics: () => k.diagnostics(),
      task,
      onStart: (key) => keys.push(key),
      onRecord: (op) => expect(k.transact({ summary: 'review', ops: [op] }).committed).toBe(true),
    };
  }

  it('two-board-stack: the schematic gate reviews every scope (a mate, a block on the LED board); later gates nothing', async () => {
    const keys: string[] = [];
    const g = await golden('two-board-stack', ['Main', 'LED board'], (k) => reviewer(k, keys));
    const cards = g.cards.map((c) => c[0]!);
    expect(cards.map((c) => c.gate)).toEqual([...GATES]);
    expect(cards[0]!.review).toBeUndefined();
    expect(keys).toHaveLength(4);
    expect(keys.some((key) => key.startsWith('schematic:mate:'))).toBe(true);
    const sch = cards[1]!;
    expect(sch.review).toMatchObject({ reviewed: expect.arrayContaining([{ scope: 'schematic:block:LEDs and button', findings: 1 }]), notReviewed: [], tokens: 6000 });
    expect(sch.review!.reviewed).toHaveLength(4);
    expect(sch.findings.shown).toContainEqual(expect.stringMatching(/^REV\.SCHEMATIC R4,D1: R4 sets about 1 mA/));
    const text = gateText(sch);
    expect(text).toMatch(/Reviews since the last gate: 4 scopes, 1 finding, 6k tokens, [\d.]+ s/);
    expect(text).toContain('REV.SCHEMATIC R4,D1');
    // nothing changed in the circuit since: the later gates review nothing
    for (const c of cards.slice(2)) expect(c.review).toEqual({ reviewed: [], notReviewed: [], tokens: 0, ms: 0 });
    expect(gateText(cards[2]!)).toContain('Reviews since the last gate: none needed');
  });
});
