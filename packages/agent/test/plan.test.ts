import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { Agent } from '../src/loop.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort } from '../src/types.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';

// The plan step for the in-app agent: propose_plan records the plan, update_plan tracks its steps, and the
// changes made while a step is doing are linked to it (docs/design/agent-workflows.md §5).

const STEPS = ['U1 buck regulator, 12 V → 3.3 V', 'USB-C connector on the left edge', 'LED with its resistor'];
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
const say = (text: string): Block[] => [{ type: 'text', text }];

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

function agentFor(k: Kernel, turns: Record<string, Block[][]>) {
  const scripts = Object.entries(turns).map(([name, steps]) => ({ name, match: new RegExp(`(^|\\n)${name}$`), steps }));
  return new Agent({ provider: new ScriptedProvider(scripts), kernel: port(k) });
}

async function run(agent: Agent, text: string) {
  const events: AgentEvent[] = [];
  await agent.run(text, { selection: [] }, (e) => events.push(e));
  return events;
}

/** The result the loop gave the n-th tool call of a name. */
function result(agent: Agent, name: string, n = 0) {
  const blocks = agent.messages.flatMap((m) => m.content);
  const id = (blocks.filter((b) => b.type === 'tool_use' && b.name === name)[n] as { id: string } | undefined)?.id;
  return blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === id) as Extract<Block, { type: 'tool_result' }> | undefined;
}

describe('the plan step in the in-app agent loop', () => {
  it('records the plan with every step todo and keeps it across turns', async () => {
    const agent = agentFor(new Kernel(), {
      plan: [[use('propose_plan', { steps: STEPS, summary: 'LED board' })], say('Planned.')],
      next: [say('ok')],
    });
    const events = await run(agent, 'plan');
    expect(result(agent, 'propose_plan')).toMatchObject({ content: expect.stringMatching(/^Recorded a plan of 3 steps/) });
    expect(result(agent, 'propose_plan')!.is_error).toBeUndefined();
    expect(agent.plan).toEqual({ steps: STEPS, summary: 'LED board', status: ['todo', 'todo', 'todo'] });
    expect(events.filter((e) => e.type === 'plan').at(-1)).toEqual({ type: 'plan', plan: agent.plan });

    await run(agent, 'next');
    const turn2 = agent.messages.filter((m) => m.role === 'user').at(-1)!.content.find((b) => b.type === 'text') as { text: string };
    expect(turn2.text).toContain(`<plan>LED board\n  1. todo: ${STEPS[0]}\n  2. todo: ${STEPS[1]}\n  3. todo: ${STEPS[2]}\n</plan>`);

    agent.reset();
    expect(agent.plan).toBeNull();
  });

  it('updates a step and refuses an unknown step or a missing plan', async () => {
    const agent = agentFor(new Kernel(), {
      early: [[use('update_plan', { step: 1, status: 'doing' })], say('ok')],
      plan: [[use('propose_plan', { steps: STEPS }), use('update_plan', { step: 1, status: 'done' }), use('update_plan', { step: 2, status: 'doing' }), use('update_plan', { step: 7, status: 'done' })], say('ok')],
    });
    await run(agent, 'early');
    expect(result(agent, 'update_plan')).toEqual(expect.objectContaining({ is_error: true, content: 'Refused: there is no plan yet. Record one with propose_plan first.' }));

    await run(agent, 'plan');
    expect(result(agent, 'update_plan', 1)).toMatchObject({ content: 'Step 1 is done.' });
    expect(result(agent, 'update_plan', 3)).toEqual(expect.objectContaining({ is_error: true, content: 'Refused: there is no step 7. The plan has 3 steps (1–3).' }));
    expect(agent.plan!.status).toEqual(['done', 'doing', 'todo']);
  });

  it('links the changes made while a step is doing to that step (on a design of two boards)', async () => {
    const k = twoBoards();
    const edit = use('design_edit', { summary: 'LED', ops: [{ op: 'add_part', part: 'generic:LED', refdes: 'D9', sheet: 'LED' }] });
    const agent = agentFor(k, {
      build: [[use('propose_plan', { steps: STEPS }), use('update_plan', { step: 3, status: 'doing' })], [edit], say('Added the LED.')],
      plain: [[use('update_plan', { step: 3, status: 'done' })], [use('design_edit', { summary: 'R', ops: [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' }, sheet: 'LED' }] })], say('ok')],
    });
    expect(agent.proposalStep).toBeUndefined();
    await run(agent, 'build');
    expect(result(agent, 'design_edit')!.is_error).toBeUndefined();
    expect(agent.proposalStep).toBe(3);

    // a step no longer doing: the next changes belong to no step
    await run(agent, 'plain');
    expect(result(agent, 'design_edit', 1)!.is_error).toBeUndefined();
    expect(agent.proposalStep).toBeUndefined();
  });
});
