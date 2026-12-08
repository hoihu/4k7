import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import type { EditOp, GateCard } from '@4k7/schema';
import { Agent, type AgentOptions } from '../src/loop.ts';
import { staleScopes } from '../src/review.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort } from '../src/types.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';

// Reviews at a gate on a design of two boards (docs/design/reviewers.md §5): only what changed is
// reviewed, and the reviews' tokens count towards the run's budget.

const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
const TASK = { schematic: doc('review-schematic'), datasheet: doc('review-datasheet') };
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });

function ok(k: Kernel, ops: EditOp[]): Kernel {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}
const design = () => ok(twoBoards(), [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }, { op: 'describe', blocks: [{ title: 'Buck', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['R4', 'D2'] }, { title: 'Link', refs: ['J2', 'J3'] }] }]);

function port(k: Kernel): KernelPort {
  return {
    transact: async (tx) => k.transact(tx as never),
    query: async (q) => k.query(q),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger, spec: s.spec };
    },
  };
}

/** The agent reaching the given gates, one per run; a reviewer that finds nothing at 1000 tokens per call. */
function agent(k: Kernel, gates: string[], keys: string[], opts: Partial<AgentOptions> = {}) {
  const s = new ScriptedProvider([{ name: 'r', match: /./, steps: [[{ type: 'text', text: 'Nothing.' }]] }]);
  return new Agent({
    provider: new ScriptedProvider([{ name: 'gates', match: /[\s\S]*/, steps: gates.map((gate) => [use('reach_gate', { gate })]) }]),
    kernel: port(k),
    mode: () => 'gates',
    review: {
      provider: { id: 's', label: 's', step: async (r) => ({ ...(await s.step(r)), usage: { input: 900, cacheRead: 0, cacheWrite: 0, output: 100 } }) },
      design: () => k.draftDesign(),
      task: TASK,
      onStart: (key) => keys.push(key),
      onRecord: (op) => expect(k.transact({ summary: 'review', ops: [op] }).committed).toBe(true),
    },
    ...opts,
  });
}

async function run(a: Agent) {
  const events: AgentEvent[] = [];
  await a.run('Go on.', { selection: [] }, (e) => events.push(e));
  const card = (events.find((e) => e.type === 'gate') as { card: GateCard } | undefined)?.card;
  return { events, card: card! };
}

describe('reviews at the gates, two boards', () => {
  it('the architecture gate reviews nothing; later gates only the scopes changed since', async () => {
    const k = design();
    const all = staleScopes(k.draftDesign());
    expect(all.some((key) => key.startsWith('schematic:mate:'))).toBe(true);
    const keys: string[] = [];
    const a = agent(k, ['architecture', 'schematic', 'placement', 'routing'], keys);
    expect((await run(a)).card.review).toBeUndefined();
    expect(keys).toEqual([]);
    expect((await run(a)).card.review!.reviewed.map((r) => r.scope)).toEqual(all);
    ok(k, [{ op: 'set_param', ref: 'R4', params: { resistance: '470' } }]); // the LED block, on the second board
    keys.length = 0;
    const third = await run(a);
    expect(keys).toEqual(['schematic:block:LED']);
    expect(third.card.review).toMatchObject({ reviewed: [{ scope: 'schematic:block:LED', findings: 0 }], notReviewed: [], tokens: 1000 });
    keys.length = 0;
    expect((await run(a)).card.review).toMatchObject({ reviewed: [], notReviewed: [] });
    expect(keys).toEqual([]);
  });

  it('counts review tokens in the run budget; out of budget, the rest are not reviewed and the card says which', async () => {
    const k = design();
    const all = staleScopes(k.draftDesign());
    const keys: string[] = [];
    // Auto: the gate stops the run only because the budget ran out, which only the reviews spend
    const a = agent(k, ['schematic'], keys, { mode: () => 'auto', budget: () => ({ tokens: 1500 }) });
    const { events, card } = await run(a);
    expect(keys).toEqual(all.slice(0, 2));
    // the second scope ran out the budget: dropped, not recorded
    expect(card.review).toMatchObject({ reviewed: [{ scope: all[0], findings: 0 }], notReviewed: all.slice(1), tokens: 1000, stopped: expect.stringMatching(/budget/) });
    expect(staleScopes(k.draftDesign())).toEqual(all.slice(1));
    const used = events.filter((e) => e.type === 'budget').at(-1) as Extract<AgentEvent, { type: 'budget' }>;
    expect(used.used.tokens).toBe(2000);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'budget', message: "The run's budget was reached: stopped at the schematic gate." });
  });
});
