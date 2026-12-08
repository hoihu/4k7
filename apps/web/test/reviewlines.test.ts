import { describe, expect, it } from 'vitest';
import type { EditOp } from '@4k7/schema';
import { ScriptedProvider, reviewStale, runKernelTool, type Provider, type ScriptStep } from '@4k7/agent';
import { reviewBlocked, reviewEach, reviewLines } from '../src/lib/reviewlines.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';
import { reviewScopes } from '../../../packages/kernel/src/review.ts';
import type { Kernel } from '../../../packages/kernel/src/index.ts';

// The Issues tab's line per review scope with its cost (docs/design/ui.md, reviewers.md §5).

const fp = (k: Kernel, key: string) => reviewScopes(k.draftDesign()).find((s) => s.key === key)!.fingerprint;
function edit(k: Kernel, ops: EditOp[]) {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
}
const finding = (ref: string, message: string) => ({ code: 'REV.SCHEMATIC', severity: 'warning', message, entities: [ref], evidence: [{ kind: 'query', query: { op: 'get_component', ref } }] });

function reviewed(): Kernel {
  const k = twoBoards();
  edit(k, [{ op: 'describe', blocks: [{ title: 'Power in', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['J3', 'R4', 'D2'] }] } as EditOp]);
  const led = 'schematic:block:LED';
  const power = 'schematic:block:Power in';
  edit(k, [
    { op: 'record_review', scope: led, fingerprint: fp(k, led), findings: [finding('R4', 'R4 sets 1 mA.'), finding('D2', 'D2 is dim.')], cost: { tokens: { input: 12000, cacheRead: 1500, cacheWrite: 0, output: 700 }, ms: 38200, engine: 'app' } },
    { op: 'record_review', scope: power, fingerprint: fp(k, power), findings: [], cost: { ms: 4000, engine: 'cli' } },
  ] as EditOp[]);
  return k;
}

describe('reviewLines', () => {
  it('shows nothing while the design has no review', () => {
    expect(reviewLines(twoBoards().state().reviews)).toEqual([]);
  });

  it('shows a line per datasheet scope, by its IC, after the schematic ones (datasheet-reviewer.md, A4c)', () => {
    const k = reviewed();
    const ds = k.state().reviews.find((s) => s.key.startsWith('datasheet:'))!; // U1's, on the main board
    const lines = reviewLines(k.state().reviews);
    expect(lines.at(-1)).toEqual({ key: ds.key, text: 'U1 datasheet: not reviewed', state: 'missing', boards: ['Main'] });
    edit(k, [{ op: 'record_review', scope: ds.key, fingerprint: ds.fingerprint, findings: [], cost: { ms: 2000, engine: 'app' } } as EditOp]);
    expect(reviewLines(k.state().reviews).at(-1)).toMatchObject({ text: 'U1 datasheet: reviewed, nothing found, tokens unknown, 2 s', state: 'fresh' });
  });

  it('shows each scope with its findings, tokens (or unknown) and time, with its boards on two boards', () => {
    const lines = reviewLines(reviewed().state().reviews);
    expect(lines).toContainEqual({ key: 'schematic:block:LED', text: 'LED: reviewed, 2 findings, 14.2k tokens, 38 s', state: 'fresh', boards: ['LED board'] });
    expect(lines).toContainEqual(expect.objectContaining({ text: 'Power in: reviewed, nothing found, tokens unknown, 4 s', state: 'fresh' }));
  });

  it('says stale after a change in the block, and not reviewed for a scope without a record', () => {
    const k = reviewed();
    edit(k, [{ op: 'set_param', ref: 'R4', params: { resistance: '470' } }]);
    edit(k, [{ op: 'add_part', part: 'generic:R', refdes: 'R9', params: { resistance: '10k' } }]);
    const lines = reviewLines(k.state().reviews);
    expect(lines).toContainEqual(expect.objectContaining({ text: 'LED: not reviewed since it changed, 14.2k tokens, 38 s', state: 'stale' }));
    expect(lines).toContainEqual(expect.objectContaining({ text: 'Power in: reviewed, nothing found, tokens unknown, 4 s', state: 'fresh' }));
    expect(lines).toContainEqual(expect.objectContaining({ text: 'Loose parts: not reviewed', state: 'missing' }));
  });
});

describe('the Review button', () => {
  it('runs on the engine the chat uses: its API set up, or its coding agent through the server', () => {
    expect(reviewBlocked('agent', null, null)).toBeNull();
    expect(reviewBlocked('agent', 'no key', 'Claude Code is not connected: start the server.')).toBe('Claude Code is not connected: start the server.');
    expect(reviewBlocked('api', 'no key', null)).toBe('Needs an API key: set one up in Settings (no key).');
    expect(reviewBlocked('api', null, 'not connected')).toBeNull();
  });

  it('through the coding agent: one server run per scope, one after another; Stop starts no more and drops the one under way', async () => {
    const stop = new AbortController();
    const started: string[] = [];
    const run = async (key: string) => {
      started.push(key);
      if (key === 'b') stop.abort(); // the user stops while b runs: the server answers Stopped.
      return key === 'b' ? { ok: false, error: 'Stopped.' } : { ok: true };
    };
    const design = () => twoBoards().draftDesign();
    expect(await reviewEach(['a', 'b', 'c'], design, run, stop.signal)).toEqual({ recorded: ['a'], dropped: 'b' });
    expect(started).toEqual(['a', 'b']);
    await expect(reviewEach(['a'], design, async () => ({ ok: false, error: 'Claude Code exited (1)' }), new AbortController().signal)).rejects.toThrow('Claude Code exited (1)');
  });

  it('through the coding agent before the first review: one review message per missing scope, as on an API', async () => {
    const k = twoBoards();
    expect(k.state().reviews).toEqual([]); // no stored review yet: the tab's lines are empty
    const want = reviewScopes(k.draftDesign()).map((s) => s.key);
    expect(want.some((key) => key.startsWith('datasheet:'))).toBe(true); // U1's datasheet scope too
    // A fake server: each review message ends its run a tick later; none may overlap.
    const sent: { scope: string }[] = [];
    let running = 0;
    const sendReview = (msg: { scope: string }, on: (e: { kind: 'done'; ok: boolean }) => void) => {
      expect(running).toBe(0);
      running++;
      sent.push(msg);
      setTimeout(() => (running--, on({ kind: 'done', ok: true })), 1);
      return true;
    };
    const run = (scope: string) => new Promise<{ ok: boolean }>((resolve) => sendReview({ scope }, resolve));
    const r = await reviewEach(undefined, () => k.draftDesign(), run, new AbortController().signal);
    expect(sent).toEqual(want.map((scope) => ({ scope })));
    expect(r).toEqual({ recorded: want });
  });

  it('reviews the scopes not reviewed, and each line shows its findings, tokens and time (two boards)', async () => {
    const k = twoBoards();
    edit(k, [{ op: 'describe', blocks: [{ title: 'Power in', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['J3', 'R4', 'D2'] }] } as EditOp]);
    const q = { op: 'get_net', net: 'LED_A' };
    const use = (name: string, input: unknown) => ({ type: 'tool_use' as const, id: '', name, input });
    const steps: ScriptStep[] = [
      ({ messages }) => ((messages[0]!.content[0] as { text: string }).text.includes('block:LED') ? [use('design_query', q)] : [{ type: 'text', text: 'Nothing.' }]),
      [use('report_finding', { severity: 'info', message: 'R4 sets about 1.3 mA through D2.', entities: ['R4', 'D2'], evidence: [{ kind: 'query', query: q }] })],
    ];
    const s = new ScriptedProvider([{ name: 'review', match: /./, steps }]);
    const provider: Provider = { id: 'scripted', label: 'scripted', step: async (r) => ({ ...(await s.step(r)), usage: { input: 1000, cacheRead: 200, cacheWrite: 0, output: 100 } }) };
    const port = { transact: async (tx: unknown) => k.transact(tx as never), query: async (x: unknown) => k.query(x as never), snapshot: async () => ({}) as never };
    let t = 0;
    await reviewStale({ design: () => k.draftDesign(), provider, exec: async (n, i) => (await runKernelTool(port, n, i))!, task: 'Review.', now: () => (t += 1000), onRecord: (op) => void k.transact({ summary: 'review', ops: [op] }) });
    const lines = reviewLines(k.state().reviews);
    expect(lines).toContainEqual(expect.objectContaining({ text: 'LED: reviewed, 1 finding, 3.9k tokens, 1 s', state: 'fresh', boards: ['LED board'] }));
    expect(lines).toContainEqual(expect.objectContaining({ text: 'Power in: reviewed, nothing found, 1.3k tokens, 1 s', state: 'fresh' }));
  });
});
