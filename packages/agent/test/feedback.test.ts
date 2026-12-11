import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import type { AppFeedbackInput } from '@4k7/schema';
import { Agent, FRICTION_AFTER, FRICTION_HINT, Friction, ScriptedProvider, runFeedback, type AgentEvent, type Block, type KernelPort } from '../src/index.ts';
import { headlessCalls } from '../eval/headless.ts';
import { runTask, scriptedFor, type EvalTask } from '../eval/run.ts';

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

const NOTE: AppFeedbackInput = {
  title: 'get_part answers unknown part without naming the parts that are close',
  kind: 'unclear',
  area: 'parts',
  detail: 'design_query get_part { part: "nope:X1" } answered only that there is no such part. A list of the nearest ids would have saved a search_parts call.',
};
/** A query the kernel refuses. */
const bad = (id: string): Block => ({ type: 'tool_use', id, name: 'design_query', input: { op: 'get_part', part: 'nope:X1' } });
const results = (agent: Agent) => agent.messages.flatMap((m) => m.content).filter((b): b is Extract<Block, { type: 'tool_result' }> => b.type === 'tool_result');

describe('app_feedback', () => {
  it('hands a valid note to its keeper and tells the agent to go on', async () => {
    const kept: AppFeedbackInput[] = [];
    const first = await runFeedback(NOTE, (n) => kept.push(n));
    expect(first).toMatchObject({ isError: false, label: 'feedback · unclear', detail: NOTE.title });
    expect(first.content).toMatch(/^Noted\. Go on with the task/);
    expect((await runFeedback(NOTE, (n) => kept.push(n))).content).toContain('it has come up 2 times now');
    expect(kept).toEqual([NOTE, NOTE]);

    const thin = await runFeedback({ ...NOTE, detail: 'bad' }, (n) => kept.push(n));
    expect(thin.isError).toBe(true);
    expect(thin.content).toContain('detail');
    expect(kept).toHaveLength(2);
    // a note that cannot be kept does not stop the task
    const lost = await runFeedback(NOTE, () => Promise.reject(new Error('The 4k7 server is not reachable')));
    expect(lost).toMatchObject({ isError: true, content: 'The note could not be kept (The 4k7 server is not reachable). Go on with the task.' });
  });

  it('reminds once, at the third failed call of a run', () => {
    const f = new Friction();
    expect(FRICTION_AFTER).toBe(3);
    expect([f.hint('design_edit', true), f.hint('design_query', false), f.hint('design_edit', true)]).toEqual(['', '', '']);
    expect(f.hint('design_edit', true)).toBe(`\n\n${FRICTION_HINT}`);
    expect(f.hint('design_edit', true)).toBe('');
    f.reset();
    expect([f.hint('a', true), f.hint('a', true)]).toEqual(['', '']);
    // a note made without being asked settles it for the run
    expect(f.hint('app_feedback', false)).toBe('');
    expect(f.hint('a', true)).toBe('');
  });

  it('the loop adds the reminder to the third failed result, and the note goes through the executor', async () => {
    const kept: AppFeedbackInput[] = [];
    const k = new Kernel();
    const agent = new Agent({
      provider: new ScriptedProvider([
        {
          name: 'stuck',
          match: /./,
          steps: [[bad('')], [bad('')], [bad('')], [{ type: 'tool_use', id: '', name: 'app_feedback', input: NOTE }], [bad('')], [{ type: 'text', text: 'Could not find the part.' }]],
        },
      ]),
      kernel: port(k),
      exec: async (name, input) => (name === 'app_feedback' ? runFeedback(input, (n) => kept.push(n)) : { content: 'No part nope:X1.', isError: true, label: 'query · get_part', detail: 'no part' }),
    });
    const events: AgentEvent[] = [];
    await agent.run('add X1', { selection: [] }, (e) => events.push(e));
    const r = results(agent).map((b) => b.content);
    expect(r).toEqual(['No part nope:X1.', 'No part nope:X1.', `No part nope:X1.\n\n${FRICTION_HINT}`, expect.stringMatching(/^Noted\./), 'No part nope:X1.']);
    expect(kept).toEqual([NOTE]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool', name: 'app_feedback', label: 'feedback · unclear', ok: true, detail: NOTE.title }));
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });

    // the next run counts anew
    await agent.run('again', { selection: [] }, () => {});
    expect(results(agent).filter((b) => b.content.includes(FRICTION_HINT))).toHaveLength(2);
  });

  it('an eval run reports what the agent noted, through the loop and through the headless server', async () => {
    const task: EvalTask = { name: 'note', prompt: 'p', script: [[{ type: 'tool_use', id: '', name: 'app_feedback', input: NOTE }], [{ type: 'text', text: 'Done.' }]] };
    const score = await runTask(undefined, task, scriptedFor(task));
    expect(score.ok).toBe(true);
    expect(score.feedback).toEqual([NOTE]);
    const quiet: EvalTask = { name: 'quiet', prompt: 'p', script: [[{ type: 'text', text: 'Done.' }]] };
    expect('feedback' in (await runTask(undefined, quiet, scriptedFor(quiet)))).toBe(false);

    const h = headlessCalls(undefined, { name: 't', prompt: 'p' });
    const r = await h.call('app_feedback', NOTE);
    expect(r.isError).toBe(false);
    expect((r.content[0] as { text: string }).text).toMatch(/^Noted\./);
    expect(h.feedback).toEqual([NOTE]);
  });
});
