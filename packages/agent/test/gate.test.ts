import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import { GATES, ReachGateInput, gateCard, gateText, mustFix, type GateState } from '@4k7/schema';
import { Agent } from '../src/loop.ts';
import { GATE_GO_ON, Gates, autoCommits, modePolicy, type Mode } from '../src/gate.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort } from '../src/types.ts';
import { headlessCalls } from '../eval/headless.ts';
import { twoBoards } from '../../kernel/test/fixtures.ts';

// Gates and the gate card: at a gate the agent stops and posts one card (docs/design/agent-workflows.md §5).

const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
const say = (text: string): Block[] => [{ type: 'text', text }];
const Q = 'Which package for the decoupling caps?';

/** The result the loop gave the n-th call of a tool. */
function result(agent: Agent, name: string, n = 0) {
  const blocks = agent.messages.flatMap((m) => m.content);
  const id = (blocks.filter((b) => b.type === 'tool_use' && b.name === name)[n] as { id: string } | undefined)?.id;
  return blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === id) as Extract<Block, { type: 'tool_result' }> | undefined;
}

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

function stateOf(k: Kernel): GateState {
  const s = k.state();
  return { summary: s.summary, diagnostics: s.diagnostics, spec: s.spec, scorecard: k.scorecard() };
}

/** A two-board design with a spec item of the user's and one the agent assumed from a question with a default. */
function design(): Kernel {
  const k = twoBoards();
  const r = k.transact({
    summary: 'spec',
    ops: [
      { op: 'specify', text: 'Runs from 12 V', quote: 'it runs from 12 V' },
      { op: 'specify', text: '0603 (assumed answer to "' + Q + '")', asked: { question: Q, options: ['0402', '0603'], default: '0603' } },
    ],
  });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r));
  k.accept();
  return k;
}

describe('gateCard', () => {
  it('lists every spec item with its status, the assumptions and the open questions, over all boards', () => {
    const k = design();
    const card = gateCard(stateOf(k), 'architecture');
    expect(card.gate).toBe('architecture');
    expect(card.since).toBeUndefined();
    expect(card.spec.map((i) => [i.text, i.assumed])).toEqual([
      ['Runs from 12 V', false],
      [`0603 (assumed answer to "${Q}")`, true],
    ]);
    expect(card.spec.every((i) => ['verified', 'violated', 'unverified', 'waived'].includes(i.status))).toBe(true);
    expect(card.assumptions.map((a) => a.text)).toEqual([`0603 (assumed answer to "${Q}")`]);
    expect(card.questions).toEqual([{ id: card.assumptions[0]!.id, question: Q, options: ['0402', '0603'], default: '0603' }]);
    expect(card.scorecard.boards.map((b) => b.name)).toHaveLength(2);
    expect(card.scorecard.boards.map((b) => b.name)).toContain('LED board');

    const text = gateText(card);
    expect(text).toMatch(/^Gate 1 of 5: architecture\n/);
    expect(text).toContain('First gate: nothing to compare with.');
    expect(text).toContain('LED board');
    expect(text).toContain(`"${Q}" 0402 | 0603 (went on with 0603)`);
  });

  it('shows what changed since the last gate', () => {
    const k = design();
    const first = gateCard(stateOf(k), 'architecture');
    expect(gateCard(stateOf(k), 'schematic', first.snapshot).since).toEqual({ gate: 'architecture', changes: [] });

    const r = k.transact({ summary: 'R', ops: [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' }, sheet: 'LED' }, { op: 'connect', pins: ['R9.1', 'D2.A'], net: 'LED_A' }] });
    expect(r.status).toBe('ok');
    const second = gateCard(stateOf(k), 'schematic', first.snapshot);
    expect(second.since!.gate).toBe('architecture');
    expect(second.since!.changes).toContain(`parts ${first.snapshot.parts} → ${first.snapshot.parts + 1}`);
    expect(gateText(second)).toContain(`Since the architecture gate: parts ${first.snapshot.parts} → ${first.snapshot.parts + 1}`);
  });

  it('refuses a gate that is not one of the five, saying which there are', () => {
    expect(GATES).toEqual(['architecture', 'schematic', 'placement', 'routing', 'files']);
    const p = ReachGateInput.safeParse({ gate: 'layout' });
    expect(p.success).toBe(false);
    expect(p.error!.issues[0]!.message).toBe('Unknown gate "layout": one of architecture, schematic, placement, routing, files');
  });
});

describe('reach_gate in the in-app agent loop', () => {
  it('posts the card and stops the run; the next gate compares with it', async () => {
    const k = design();
    const agent = new Agent({
      // one script: the next turn goes on where the run stopped (the scripted provider does not start over after a tool result)
      provider: new ScriptedProvider([{ name: 'arch', match: /[\s\S]*/, steps: [
        [use('reach_gate', { gate: 'architecture' })],
        [use('design_edit', { summary: 'R', ops: [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '1k' }, sheet: 'LED' }] })],
        [use('reach_gate', { gate: 'schematic' })],
      ] }]),
      kernel: port(k),
    });
    const events: AgentEvent[] = [];
    await agent.run('arch', { selection: [] }, (e) => events.push(e));
    const gate = events.find((e) => e.type === 'gate');
    expect(gate).toMatchObject({ type: 'gate', card: { gate: 'architecture' } });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'gate' });
    expect(events.some((e) => e.type === 'text')).toBe(false);

    const later: AgentEvent[] = [];
    await agent.run('sch', { selection: [] }, (e) => later.push(e));
    // the gate's result reaches the model at the start of the next turn, before the user's words
    const turn2 = agent.messages.find((m) => m.role === 'user' && m.content.some((b) => b.type === 'text' && b.text.endsWith('\n\nsch')))!.content;
    expect(turn2[0]).toEqual(result(agent, 'reach_gate'));
    expect(result(agent, 'reach_gate')).toMatchObject({ content: expect.stringMatching(/^Gate 1 of 5: architecture\n[\s\S]*The run stopped here/) });
    const card = (later.find((e) => e.type === 'gate') as Extract<AgentEvent, { type: 'gate' }>).card;
    expect(card.since!.gate).toBe('architecture');
    expect(card.since!.changes).toContainEqual(expect.stringMatching(/^parts (\d+) → \d+$/));

    agent.reset();
    expect(agent.gates.last).toBeUndefined();
  });

  it('refuses an unknown gate and goes on', async () => {
    const agent = new Agent({ provider: new ScriptedProvider([{ name: 't', match: /[\s\S]*/, steps: [[use('reach_gate', { gate: 'layout' })], say('ok')] }]), kernel: port(new Kernel()) });
    const events: AgentEvent[] = [];
    await agent.run('go', { selection: [] }, (e) => events.push(e));
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
    expect(result(agent, 'reach_gate')).toMatchObject({ is_error: true, content: expect.stringContaining('Unknown gate "layout"') });
  });
});

describe('reach_gate for terminal agents', () => {
  it('answers with the card as text', async () => {
    const calls = headlessCalls(design().draftDesign(), { name: 't', prompt: 'p', answers: [] });
    const r = await calls.call('reach_gate', { gate: 'architecture' });
    expect(r.isError).toBe(false);
    expect((r.content[0] as { text: string }).text).toMatch(/^Gate 1 of 5: architecture\n/);
    const again = await calls.call('reach_gate', { gate: 'schematic' });
    expect((again.content[0] as { text: string }).text).toContain('Since the architecture gate: nothing changed');
  });

  it('shares one builder: Gates.reach keeps the last snapshot', async () => {
    const g = new Gates();
    const o = await g.reach(port(design()), { gate: 'placement' });
    expect('card' in o && o.card.gate).toBe('placement');
    expect(g.last?.gate).toBe('placement');
  });
});

describe('autonomy modes (docs/design/agent-workflows.md §5)', () => {
  it('Review waits for the user, Gates commits and stops at a gate, Auto commits and goes on', () => {
    expect(modePolicy('review')).toEqual({ autoCommit: false, stopAtGate: true });
    expect(modePolicy('gates')).toEqual({ autoCommit: true, stopAtGate: true });
    expect(modePolicy('auto')).toEqual({ autoCommit: true, stopAtGate: false });
    // a value no version wrote is the safe one
    expect(modePolicy('yolo' as Mode)).toEqual({ autoCommit: false, stopAtGate: true });
  });

  it('a clean changeset commits by itself in Gates and Auto, not in Review; one with an error never does', () => {
    // the two-board design's findings that need no fix (warnings) do not hold a changeset back
    const clean = design().state().diagnostics.filter((d) => !mustFix(d));
    expect(clean.length).toBeGreaterThan(0);
    const error = [...clean, { code: 'ERC.TEST', severity: 'error' as const, message: 'x', entities: [] }];
    expect((['review', 'gates', 'auto'] as const).map((m) => autoCommits(m, clean))).toEqual([false, true, true]);
    expect((['review', 'gates', 'auto'] as const).map((m) => autoCommits(m, error))).toEqual([false, false, false]);
  });

  for (const [mode, stops] of [['review', true], ['gates', true], ['auto', false]] as const) {
    it(`on two boards, ${mode} ${stops ? 'stops at' : 'goes on past'} a gate and posts its card`, async () => {
      const agent = new Agent({
        provider: new ScriptedProvider([{ name: 't', match: /[\s\S]*/, steps: [[use('reach_gate', { gate: 'placement' })], say('went on')] }]),
        kernel: port(design()),
        mode: () => mode,
      });
      const events: AgentEvent[] = [];
      await agent.run('go', { selection: [] }, (e) => events.push(e));
      const card = (events.find((e) => e.type === 'gate') as Extract<AgentEvent, { type: 'gate' }>).card;
      expect(card.gate).toBe('placement');
      expect(card.scorecard.boards).toHaveLength(2);
      expect(events.at(-1)).toMatchObject({ type: 'done', reason: stops ? 'gate' : 'complete' });
      expect(events.some((e) => e.type === 'text')).toBe(!stops);
      if (!stops) expect(result(agent, 'reach_gate')!.content).toMatch(new RegExp(`^Gate 3 of 5: placement\\n[\\s\\S]*${GATE_GO_ON.slice(0, 20)}`));
    });
  }
});
