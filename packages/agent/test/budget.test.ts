import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { Agent } from '../src/loop.ts';
import { BUDGET_HARD, budgetLine, budgetState } from '../src/budget.ts';
import type { Mode } from '../src/gate.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort, Provider } from '../src/types.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';

// The run budget: a limit in tokens and time; at the limit the run stops at the next gate (docs/design/agent-workflows.md §5).

const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
const say = (text: string): Block[] => [{ type: 'text', text }];
const R = (n: number) => use('design_edit', { summary: `R${n}`, ops: [{ op: 'add_part', part: 'generic:R', refdes: `R${n}`, params: { resistance: '1k' }, sheet: 'LED' }] });

function port(k: Kernel): KernelPort {
  return {
    transact: async (tx) => k.transact(tx as Parameters<Kernel['transact']>[0]),
    query: async (q) => k.query(q as Parameters<Kernel['query']>[0]),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger, spec: s.spec };
    },
  };
}

/** The scripted provider, each model call costing `tokens` (in + out) and, on the injected clock, `seconds`. */
function costly(steps: Block[][], tokens: number, clock?: { t: number; seconds: number }): Provider {
  const p = new ScriptedProvider([{ name: 't', match: /[\s\S]*/, steps }]);
  return {
    id: 'costly',
    label: 'costly',
    step: async (req) => {
      const r = await p.step(req);
      if (clock) clock.t += clock.seconds * 1000;
      return { ...r, usage: { input: tokens / 2, cacheRead: 0, cacheWrite: 0, output: tokens / 2 } };
    },
  };
}

async function run(agent: Agent): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await agent.run('go', { selection: [] }, (e) => events.push(e));
  return events;
}

const steps = [[R(11)], [R(12)], [use('reach_gate', { gate: 'placement' })], [R(13)], say('went on')];

describe('budgetState', () => {
  it('is the larger share of the limits that are set, over at 1', () => {
    expect(budgetState({}, { tokens: 1e9, seconds: 1e9 })).toEqual({ fraction: 0, over: false, hard: false });
    expect(budgetState({ tokens: 1000 }, { tokens: 500, seconds: 1e9 })).toEqual({ fraction: 0.5, over: false, hard: false });
    expect(budgetState({ tokens: 1000, seconds: 60 }, { tokens: 500, seconds: 60 })).toEqual({ fraction: 1, over: true, hard: false });
    expect(budgetState({ seconds: 60 }, { tokens: 0, seconds: 60 * BUDGET_HARD })).toMatchObject({ over: true, hard: true });
    // zero or a non-number is no limit
    expect(budgetState({ tokens: 0, seconds: Number.NaN }, { tokens: 5, seconds: 5 }).fraction).toBe(0);
  });

  it('reads as one line', () => {
    expect(budgetLine({ tokens: 50_000, seconds: 1200 }, { tokens: 12_300, seconds: 185 })).toBe('Budget: 12.3k / 50k tokens · 3 / 20 min');
    expect(budgetLine({ seconds: 600 }, { tokens: 12_300, seconds: 30 })).toBe('Budget: 0 / 10 min');
    expect(budgetLine({}, { tokens: 1, seconds: 1 })).toBe('');
  });
});

describe('the run budget in the in-app loop, on two boards', () => {
  it('Auto over its token limit stops at the next gate, the card posted, with reason budget', async () => {
    const k = twoBoards();
    const agent = new Agent({ provider: costly(steps, 1000), kernel: port(k), mode: () => 'auto', budget: () => ({ tokens: 1500 }) });
    const events = await run(agent);
    const card = (events.find((e) => e.type === 'gate') as Extract<AgentEvent, { type: 'gate' }>).card;
    expect(card.gate).toBe('placement');
    expect(card.scorecard.boards).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'budget', message: expect.stringContaining('budget') });
    expect(events.at(-1)).toMatchObject({ message: expect.stringContaining('placement gate') });
    expect(events.some((e) => e.type === 'text')).toBe(false);
    expect(events.filter((e) => e.type === 'budget').at(-1)).toEqual({ type: 'budget', limits: { tokens: 1500 }, used: { tokens: 3000, seconds: expect.any(Number) } });
  });

  it('without a limit Auto runs past the gate as before', async () => {
    const events = await run(new Agent({ provider: costly(steps, 1000), kernel: port(twoBoards()), mode: () => 'auto' }));
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
    expect(events.some((e) => e.type === 'budget')).toBe(false);
  });

  it('under the limit Auto runs past the gate', async () => {
    const events = await run(new Agent({ provider: costly(steps, 1000), kernel: port(twoBoards()), mode: () => 'auto', budget: () => ({ tokens: 100_000 }) }));
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
  });

  it('stops at the gate on a time limit, on an injected clock', async () => {
    const clock = { t: 0, seconds: 30 };
    const agent = new Agent({ provider: costly(steps, 0, clock), kernel: port(twoBoards()), mode: () => 'auto', budget: () => ({ seconds: 60 }), now: () => clock.t });
    const events = await run(agent);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'budget' });
    expect(events.some((e) => e.type === 'gate')).toBe(true);
  });

  it(`stops hard at ${BUDGET_HARD}× the limit when no gate comes`, async () => {
    const noGate = [[R(11)], [R(12)], [R(13)], [R(14)], say('done')];
    const agent = new Agent({ provider: costly(noGate, 1000), kernel: port(twoBoards()), mode: () => 'auto', budget: () => ({ tokens: 2000 }) });
    const events = await run(agent);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'budget', message: expect.stringContaining('no gate') });
    // 3 calls = 3000 tokens = 1.5× the limit
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(3);
  });

  for (const mode of ['review', 'gates'] as Mode[]) {
    it(`${mode} still ends at the gate with reason gate, budget or not`, async () => {
      const events = await run(new Agent({ provider: costly(steps, 1000), kernel: port(twoBoards()), mode: () => mode, budget: () => ({ tokens: 1500 }) }));
      expect(events.at(-1)).toEqual({ type: 'done', reason: 'gate' });
    });
  }
});
