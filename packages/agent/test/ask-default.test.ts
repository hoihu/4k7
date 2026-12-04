import { describe, expect, it } from 'vitest';
import { answerQuestion, askWithDefault, type Design } from '@4k7/schema';
import { Kernel } from '@4k7/kernel';
import { Agent } from '../src/loop.ts';
import { formatDesignContext } from '../src/prompt.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort } from '../src/types.ts';
import { runTask, scriptedFor, type EvalTask } from '../eval/run.ts';
import { headlessCalls } from '../eval/headless.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';

// Questions that do not block: ask_user with a default (docs/design/agent-workflows.md §5).

const Q = 'Which package for the decoupling caps?';
const ask = (input: Record<string, unknown>): Block[] => [{ type: 'tool_use', id: 'ask1', name: 'ask_user', input: { question: Q, options: ['0402', '0603'], ...input } }];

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

async function turn(k: Kernel, steps: Block[][]) {
  const agent = new Agent({ provider: new ScriptedProvider([{ name: 't', match: /[\s\S]*/, steps }]), kernel: port(k) });
  const events: AgentEvent[] = [];
  await agent.run('go', { selection: [] }, (e) => events.push(e));
  return { agent, events };
}

/** The result of the turn's ask_user call. */
const toolResult = (agent: Agent) => {
  const use = agent.messages.flatMap((m) => m.content).find((b) => b.type === 'tool_use' && b.name === 'ask_user') as { id: string } | undefined;
  return agent.messages.flatMap((m) => m.content).find((b) => b.type === 'tool_result' && b.tool_use_id === use?.id) as Extract<Block, { type: 'tool_result' }> | undefined;
};

describe('askWithDefault', () => {
  it('is null without a default: the question blocks', () => {
    expect(askWithDefault({ question: Q, options: ['0402', '0603'] })).toBeNull();
  });

  it('refuses a default that is not one of the options', () => {
    const r = askWithDefault({ question: Q, options: ['0402', '0603'], default: '0805' });
    expect(r).toEqual({ error: 'The default "0805" is not one of the options (0402, 0603): give one of them, or leave default out to wait for the user.' });
  });

  it('records the default as an assumed spec item that names the question', () => {
    const r = askWithDefault({ question: Q, options: ['0402', '0603'], default: '0603' });
    expect(r).toMatchObject({ default: '0603', tx: { ops: [{ op: 'specify', asked: { question: Q, options: ['0402', '0603'], default: '0603' } }] } });
    expect((r as { tx: { ops: { quote?: string; text: string }[] } }).tx.ops[0]!.quote).toBeUndefined();
  });
});

describe('ask_user in the agent loop', () => {
  it('without a default still ends the turn with the question', async () => {
    const { events } = await turn(new Kernel(), [ask({})]);
    expect(events.find((e) => e.type === 'question')).toMatchObject({ question: Q });
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'question' });
  });

  it('with a default goes on at once, records an assumed item and queues the question (on a design of two boards)', async () => {
    const k = twoBoards();
    const { agent, events } = await turn(k, [ask({ default: '0603' }), [{ type: 'text', text: 'Done with 0603.' }]]);
    expect(events.some((e) => e.type === 'question')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
    const r = toolResult(agent)!;
    expect(r.is_error).toBeUndefined();
    expect(r.content).toMatch(/^Not waiting for the user: go on with the default "0603"\./);

    const s = k.state();
    const item = s.spec!.items.find((x) => x.asked)!;
    expect(item).toMatchObject({ assumed: true, source: { type: 'agent' }, asked: { question: Q, options: ['0402', '0603'], default: '0603' } });
    expect(item.text).toContain(Q);
    expect(r.content).toContain(item.id);

    const ctx = formatDesignContext({ summary: s.summary, diagnostics: s.diagnostics, ledger: s.ledger, spec: s.spec, selection: [] });
    expect(ctx).toContain(`open questions (1, you went on with the default; the user has not answered):\n  ${item.id} "${Q}" options: 0402 | 0603; default: 0603`);
  });

  it('refuses a default that is not an option, and the turn goes on', async () => {
    const k = new Kernel();
    const { agent } = await turn(k, [ask({ default: 'none' }), [{ type: 'text', text: 'ok' }]]);
    expect(toolResult(agent)).toMatchObject({ is_error: true, content: expect.stringContaining('is not one of the options') });
    expect(k.state().spec).toBeFalsy();
  });
});

describe('ask_user with a default in the evals', () => {
  const task = (answers?: EvalTask['answers']): EvalTask => ({ name: 'asks', prompt: 'p', ...(answers ? { answers } : {}), script: [ask({ default: '0603' }), [{ type: 'text', text: 'ok' }]] });

  it('the runner goes on with the default when no scripted answer matches', async () => {
    const t = task([{ match: 'colour', answer: 'red' }]);
    const score = await runTask(undefined, t, scriptedFor(t));
    expect(score.ok).toBe(true);
    expect(score.spec_written).toEqual({ items: 1, verified: 0, assumed: 1 });
  });

  it('the runner uses the scripted answer when one matches', async () => {
    const t = task([{ match: 'package', answer: '0402' }]);
    const score = await runTask(undefined, t, scriptedFor(t));
    expect(score.ok).toBe(true);
    expect(score.spec_written).toBeUndefined();
  });

  it('the headless server answers from the task first, else goes on with the default', async () => {
    const { call, kernel, unanswered } = headlessCalls(undefined as Design | undefined, { name: 't', prompt: 'p', answers: [{ match: 'package', answer: '0402' }] });
    const args = { question: Q, options: ['0402', '0603'], default: '0603' };
    expect(await call('ask_user', args)).toEqual({ isError: false, content: [{ type: 'text', text: 'The user answered: 0402' }] });
    const r = await call('ask_user', args);
    expect(r.isError).toBe(false);
    expect((r.content[0] as { text: string }).text).toMatch(/^Not waiting for the user: go on with the default "0603"\./);
    expect(unanswered).toEqual([]);
    expect(kernel.state().spec!.items).toHaveLength(1);
    const ctx = await call('get_context', {});
    expect((ctx.content[0] as { text: string }).text).toContain('open questions (1,');
  });
});

describe('answering a queued question (the user, from the app)', () => {
  /** A design of two boards with the question asked with default 0603, accepted. */
  async function queued() {
    const k = twoBoards();
    await turn(k, [ask({ default: '0603' }), [{ type: 'text', text: 'ok' }]]);
    k.accept(); // the user accepted the agent's changeset
    const item = () => k.state().spec!.items.find((x) => x.asked)!;
    return { k, item };
  }
  const ctx = (k: Kernel) => {
    const s = k.state();
    return formatDesignContext({ summary: s.summary, diagnostics: s.diagnostics, ledger: s.ledger, spec: s.spec, selection: [] });
  };
  const send = (k: Kernel, e: ReturnType<typeof answerQuestion>) => {
    if ('error' in e) throw new Error(e.error);
    const r = k.transact({ summary: e.summary, ops: e.ops }, 'user');
    expect(r.status, JSON.stringify(r.rejection)).toBe('ok');
    k.accept(undefined, 'user', e.summary);
  };

  it('another option changes the item, makes it the user\'s and closes the question; undo opens it again', async () => {
    const { k, item } = await queued();
    const before = item();
    expect(ctx(k)).toContain('open questions (1,');
    send(k, answerQuestion(before, '0402'));
    expect(item()).toMatchObject({ id: before.id, text: `0402 (answer to "${Q}")`, assumed: false, source: { type: 'user' } });
    expect(ctx(k)).not.toContain('open questions');
    expect(k.state().spec!.counts.assumed).toBe(0);

    k.undo();
    expect(item()).toEqual(before);
    expect(ctx(k)).toContain(`open questions (1, you went on with the default; the user has not answered):\n  ${before.id} "${Q}"`);
  });

  it('the default keeps the value and closes the question', async () => {
    const { k, item } = await queued();
    const before = item();
    send(k, answerQuestion(before, ' 0603 '));
    expect(item()).toMatchObject({ text: `0603 (answer to "${Q}")`, assumed: false, status: before.status, verify: before.verify });
    expect(ctx(k)).not.toContain('open questions');
  });

  it('refuses an answer that is not an option, and an item with no open question', async () => {
    const { item } = await queued();
    expect(answerQuestion(item(), '0805')).toEqual({ error: `"0805" is not one of the options for "${Q}": 0402, 0603.` });
    expect(answerQuestion({ ...item(), assumed: false }, '0402')).toEqual({ error: `${item().id} has no open question.` });
    expect(answerQuestion({ id: 'q_9', assumed: true }, '0402')).toEqual({ error: 'q_9 has no open question.' });
  });
});
