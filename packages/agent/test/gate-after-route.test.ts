import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Kernel } from '@4k7/kernel';
import type { Design, GateCard } from '@4k7/schema';
import { Agent } from '../src/loop.ts';
import { ScriptedProvider } from '../src/providers/scripted.ts';
import type { AgentEvent, Block, KernelPort } from '../src/types.ts';
import type { EvalTask } from '../eval/run.ts';

// In the app a route op only asks for routing: the board worker routes after the op returns and
// the app keeps its copper with the design (app.svelte.ts refreshBoard, keepCopper). The agent
// calls reach_gate routing straight after the route, so the gate must wait for that routing
// (KernelPort.settle) and not report the boards as not routed. See docs/design/agent-workflows.md §5.

const dir = new URL('../eval/tasks/', import.meta.url);
const load = <T>(name: string) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as T;
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });

/** The kernel as the app gives it: routing done a while after the route op, in a "worker". */
function appPort(k: Kernel): KernelPort & { routing: Promise<void> } {
  const port = {
    routing: Promise.resolve(),
    transact: async (tx: unknown) => {
      const r = k.transact(tx as Parameters<Kernel['transact']>[0]);
      if (r.status === 'ok' && (tx as { ops: { op: string }[] }).ops.some((o) => o.op === 'route')) {
        port.routing = new Promise<void>((done) =>
          setTimeout(() => {
            for (const { id } of k.scorecard().boards) {
              const b = k.board({}, id);
              if (b.newCopper) k.keepCopper(b.newCopper);
            }
            done();
          }, 200),
        );
      }
      return r;
    },
    query: async (q: unknown) => k.query(q as Parameters<Kernel['query']>[0]),
    snapshot: async () => {
      const s = k.state();
      return { summary: s.summary, diagnostics: s.diagnostics, counts: s.counts, ledger: s.ledger, spec: s.spec };
    },
    // routing under way finished and its copper kept
    settle: () => port.routing,
  };
  return port;
}

describe('the routing gate right after the route op (routing in a worker)', () => {
  it('two boards routed in one edit: the gate card counts them as routed, none open', async () => {
    const task = load<EvalTask>('two-board-stack.json');
    const k = new Kernel(load<Design>(task.design!));
    const boards = ['Main', 'LED board'];
    const agent = new Agent({
      provider: new ScriptedProvider([
        {
          name: 'route then gate',
          match: /[\s\S]*/,
          steps: [
            task.script![0]!,
            [use('design_edit', { summary: 'Place the boards', ops: boards.map((board) => ({ op: 'propose_placement', board })) })],
            [use('design_edit', { summary: 'Route the boards', ops: boards.map((board) => ({ op: 'route', board })) })],
            [use('reach_gate', { gate: 'routing' })],
          ],
        },
      ]),
      kernel: appPort(k),
      mode: () => 'gates',
    });
    const events: AgentEvent[] = [];
    await agent.run(task.prompt, { selection: [] }, (e) => events.push(e));
    expect(events.filter((e) => e.type === 'tool' && !e.ok)).toEqual([]);
    const cards = events.filter((e) => e.type === 'gate').map((e) => (e as { card: GateCard }).card);
    expect(cards.map((c) => c.gate)).toEqual(['routing']);
    const card = cards[0]!;
    expect(card.scorecard.boards.map((b) => [b.name, b.routing])).toEqual(boards.map((n) => [n, 'done']));
    for (const b of card.scorecard.boards) expect(b.connections!.open).toBe(0);
  }, 60000);
});
