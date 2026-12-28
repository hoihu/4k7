import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewerTools, type ChatEvent, type EditOp } from '@4k7/schema';
import type { Kernel } from '@4k7/kernel';
import { ChatRunner, detectClaude, mcpHttpHandler } from '../src/index.ts';
import { connectTab, runChat, startServer } from './helpers.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

// A review through the chat's coding agent (docs/design/reviewers.md §5): ChatRunner starts a fresh headless
// run of the harness for one scope, its token in McpMode 'review', and records the scope when it ends.

const FAKE = fileURLToPath(new URL(process.platform === 'win32' ? './fake-claude.cmd' : './fake-claude.mjs', import.meta.url));
const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
const TASK = doc('review-schematic');
const DATASHEET_TASK = doc('review-datasheet');
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Two boards joined by a cable (J2 on the main board, J3 on the LED board), in three blocks. */
function design(): Kernel {
  const k = twoBoards();
  const ops: EditOp[] = [
    { op: 'mate', a: 'J2', b: 'J3', kind: 'cable' },
    { op: 'describe', blocks: [{ title: 'Buck', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['R4', 'D2'] }, { title: 'Link', refs: ['J2', 'J3'] }] },
  ] as EditOp[];
  if (k.transact({ summary: 'edit', ops }).status !== 'ok') throw new Error('setup');
  k.accept();
  return k;
}

/** A server with the fake Claude Code and a tab whose kernel answers the tool calls, as the app does. */
async function setup() {
  const k = design();
  const { server, port } = await startServer(cleanups);
  const chat = new ChatRunner({ server, claudeBin: FAKE, workDir: mkdtempSync(join(tmpdir(), 'tw-review-')) });
  cleanups.push(() => chat.stopAll());
  server.setChatHandler(chat.handle, detectClaude(FAKE));
  server.setHttpHandler(mcpHttpHandler(server, (t) => chat.modeFor(t), (t) => chat.reviewFor(t)));
  const { ws, events } = await connectTab(port, cleanups, {
    answer: (m) => {
      if (m.tool === 'design_query') {
        const out = k.query(m.input as never, { guides: { review_schematic: TASK, review_datasheet: DATASHEET_TASK } });
        return typeof out === 'string' ? out : { text: JSON.stringify(out), isError: !!(out && typeof out === 'object' && 'error' in out) };
      }
      if (m.tool === 'design_edit') {
        const r = k.transact(m.input as never);
        return { text: JSON.stringify(r), isError: r.status !== 'ok' };
      }
      if (m.tool === 'read_datasheet') return 'page 31: place the input capacitor close to VIN.';
      return { text: `no ${m.tool} here`, isError: true };
    },
  });
  const review = (id: string, scope: string, model?: string) => runChat(ws, events, { type: 'review', id, scope, ...(model ? { model } : {}) });
  return { k, chat, ws, events, review };
}

const text = (es: ChatEvent[]) => es.filter((e) => e.kind === 'text').map((e) => (e as { text: string }).text).join('');
const reply = (es: ChatEvent[]) => {
  const t = text(es);
  return { review: JSON.parse(t.slice(t.indexOf('review=') + 7, t.indexOf(' flags='))), flags: JSON.parse(t.slice(t.indexOf('flags=') + 6)), tools: t.slice(t.indexOf('tools=') + 6).split(' ')[0]!.split(',') };
};

describe('a review through the chat coding agent', () => {
  it("gives the run a fresh token of McpMode 'review': the reviewer's tools, no edits, revoked at the end", async () => {
    const { chat, review } = await setup();
    const es = await review('r1', 'schematic:block:Buck');
    expect(es.at(-1)).toMatchObject({ kind: 'done', ok: true });
    const r = reply(es);
    expect(r.tools).toEqual(reviewerTools('chat').map((t) => t.name));
    expect(r.review.edit).toContain('Unknown tool design_edit');
    // a fresh session; the reviewer's task in the system prompt, the scope in the message
    expect(r.flags).toMatchObject({ tools: '', strict: true, allowed: 'mcp__4k7' });
    expect(es.some((e) => e.kind === 'session')).toBe(true);
    expect(r.flags.appended).toMatch(/^You review one part of a schematic/);
    expect(r.flags.prompt).toContain('<review_scope key="schematic:block:Buck"');
    expect(chat.modeFor(r.review.token)).toBeNull();
  });

  it('records the scope on the second board with its findings, tokens, time and engine; it is no longer stale', async () => {
    const { k, review } = await setup();
    const es = await review('r2', 'schematic:block:LED');
    expect(es.at(-1)).toMatchObject({ kind: 'done', ok: true });
    expect(reply(es).review.reported).toContain('Recorded');
    const rec = k.draftDesign().reviews!['schematic:block:LED']!;
    expect(rec.findings).toEqual([expect.objectContaining({ code: 'REV.SCHEMATIC', entities: ['R4', 'D2'] })]);
    expect(rec.cost).toMatchObject({ engine: 'chat', tokens: { input: 1500, cacheRead: 17000, cacheWrite: 500, output: 190 }, ms: expect.any(Number) });
    expect(rec.model).toBe('claude-sonnet-5');
    const scopes = (k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; review: string; findings?: number; boards?: string[] }[] }).scopes;
    expect(scopes.find((s) => s.key === 'schematic:block:LED')).toMatchObject({ review: 'fresh', findings: 1, boards: ['LED board'] });
    // one history step, committed at once
    expect(k.state().proposal).toBeFalsy();
  });

  it('records a mate with nothing found', async () => {
    const { k, review } = await setup();
    const mate = `schematic:mate:${Object.keys(k.draftDesign().mates!)[0]}`;
    expect((await review('r3', mate)).at(-1)).toMatchObject({ kind: 'done', ok: true });
    expect(k.draftDesign().reviews![mate]).toMatchObject({ findings: [], cost: { engine: 'chat' } });
  });

  it('records nothing when stopped, and runs one review at a time', async () => {
    const { k, ws, events, review } = await setup();
    const ended = review('h1', 'schematic:block:LED', 'hang');
    for (let i = 0; i < 250 && !events.get('h1')?.some((e) => e.kind === 'session'); i++) await new Promise((r) => setTimeout(r, 20));
    expect((await review('h2', 'schematic:block:Buck')).at(-1)).toMatchObject({ kind: 'done', ok: false, error: expect.stringContaining('still') });
    ws.send(JSON.stringify({ type: 'chat_cancel', id: 'h1' }));
    expect((await ended).at(-1)).toMatchObject({ kind: 'done', ok: false, error: 'Stopped.' });
    expect(k.draftDesign().reviews).toBeUndefined();
  }, 10_000);

  it("reviews a datasheet scope with the datasheet reviewer's task and records it as kind datasheet", async () => {
    const { k, review } = await setup();
    const key = (k.query({ op: 'get_review_scopes' }) as { scopes: { key: string; kind: string }[] }).scopes.find((s) => s.kind === 'datasheet')!.key;
    const es = await review('d1', key);
    expect(es.at(-1)).toMatchObject({ kind: 'done', ok: true });
    expect(reply(es).flags.appended).toMatch(/^You review one IC against its datasheet/);
    expect(reply(es).flags.prompt).toContain('Datasheet review of U1');
    expect(k.draftDesign().reviews![key]).toMatchObject({ kind: 'datasheet', findings: [{ code: 'REV.DATASHEET' }], cost: { engine: 'chat' } });
    expect(reply(es).review.reported).toContain('Recorded');
    expect(k.state().proposal).toBeFalsy(); // the record committed at once, the constraint only proposed
    // its fix hint applied as a changeset: pending until the user accepts it, then in the ledger and the finding gone
    const hint = k.diagnostics().find((d) => d.code === 'REV.DATASHEET')!.fixHints!;
    expect(hint).toEqual([expect.objectContaining({ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, from: { part: 'U1', page: 31 } })]);
    expect(k.transact({ summary: 'Add constraint', ops: hint }, 'user').status).toBe('ok');
    expect(k.state().proposal).toBeTruthy();
    expect(Object.values(k.committedDesign().ledger).some((c) => c.kind === 'near')).toBe(false);
    k.accept(undefined, 'user');
    expect(Object.values(k.committedDesign().ledger).filter((c) => c.kind === 'near')).toEqual([expect.objectContaining({ maxMm: 3, strength: 'soft' })]);
    expect(k.diagnostics().filter((d) => d.code === 'REV.DATASHEET')).toEqual([]);
  });

  it('says so for a scope that does not exist', async () => {
    const { review } = await setup();
    expect((await review('n1', 'schematic:block:Nope')).at(-1)).toMatchObject({ kind: 'done', ok: false, error: expect.stringContaining('No review scope') });
  });
});
