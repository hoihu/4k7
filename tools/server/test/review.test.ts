import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { reviewerTools, type EditOp } from '@4k7/schema';
import type { Kernel } from '@4k7/kernel';
import { LocalServer, createMcpServer, type McpMode } from '../src/index.ts';
import { twoBoards } from '../../../packages/kernel/test/fixtures.ts';

// A review over MCP (docs/design/reviewers.md §5): McpMode 'review' lists the reviewer's tools only; in
// cli mode `review` hands an external agent the task and the scopes, and report_finding records.

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
const TASK = doc('review-schematic');
const DATASHEET_TASK = doc('review-datasheet');

function ok(k: Kernel, ops: EditOp[]): Kernel {
  const r = k.transact({ summary: 'edit', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r.rejection));
  k.accept();
  return k;
}

/** Two boards joined by a cable (J2 on the main board, J3 on the LED board), in three blocks. */
const design = () =>
  ok(twoBoards(), [
    { op: 'mate', a: 'J2', b: 'J3', kind: 'cable' },
    { op: 'describe', blocks: [{ title: 'Buck', refs: ['J1', 'U1', 'C1', 'C2', 'C4', 'L1', 'D1', 'R1', 'R2'] }, { title: 'LED', refs: ['R4', 'D2'] }, { title: 'Link', refs: ['J2', 'J3'] }] },
  ]);

/** An MCP client on a server whose tab is a kernel (as the app answers: JSON, a guide as text). */
async function connect(mode: McpMode, k = design()) {
  const text = (t: string, isError = false) => ({ isError, content: [{ type: 'text' as const, text: t }] });
  const server = new LocalServer({
    accessKey: 'k',
    ports: [0],
    local: async (tool, input) => {
      if (tool === 'design_query') {
        const out = k.query(input, { guides: { review_schematic: TASK, review_datasheet: DATASHEET_TASK } });
        return typeof out === 'string' ? text(out) : text(JSON.stringify(out), !!(out && typeof out === 'object' && 'error' in out));
      }
      if (tool === 'design_edit') {
        const r = k.transact(input as never);
        return text(JSON.stringify(r), r.status !== 'ok');
      }
      if (tool === 'read_datasheet') return text('page 3: the LED forward voltage is 2 V.');
      return text(`no ${tool} here`, true);
    },
  });
  const mcp = createMcpServer(server, { mode });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverT);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientT);
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: !!r.isError, text: r.content.map((c) => c.text).join('\n') };
  };
  return { client, call, k };
}

const q = { op: 'get_net', net: 'LED_A' };
const finding = { severity: 'info', message: 'R4 sets about 1.3 mA through D2.', entities: ['R4', 'D2'], evidence: [{ kind: 'query', query: q }] };
const rev = (k: Kernel) => k.diagnostics().filter((d) => d.code === 'REV.SCHEMATIC');

describe("McpMode 'review'", () => {
  it("lists only the reviewer's tools and refuses the others", async () => {
    const { client, call } = await connect('review');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(reviewerTools('chat').map((t) => t.name));
    expect(names).toContain('report_finding');
    for (const t of ['design_edit', 'propose', 'ask_user', 'import_part', 'artwork', 'sourcing', 'reach_gate', 'review']) expect(names).not.toContain(t);
    expect(await call('design_edit', { summary: 'x', ops: [{ op: 'delete', ref: 'R4' }] })).toMatchObject({ isError: true, text: expect.stringContaining('Unknown tool design_edit') });
  });
});

describe('review over MCP in cli mode', () => {
  it('lists review and report_finding beside the cli tools', async () => {
    const { client } = await connect('cli');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['design_edit', 'review', 'report_finding']));
  });

  it('gives the task text and the scopes to review, stale or missing, with their open findings', async () => {
    const { call } = await connect('cli');
    const r = await call('review');
    expect(r.isError).toBe(false);
    expect(r.text).toContain('You review one part of a schematic');
    expect(r.text).toContain('The task of the datasheet scopes (REV.DATASHEET):');
    expect(r.text).toContain('You review one IC against its datasheet');
    for (const key of ['schematic:block:Buck', 'schematic:block:LED', 'schematic:block:Link', 'schematic:mate:', 'datasheet:part:']) expect(r.text).toContain(key);
    expect(r.text).toContain('Datasheet review of U1');
    expect(r.text).toContain('LED board');
    expect(r.text).toContain('<open_findings>');
  });

  it('records a finding on the second board, shown fresh; refuses evidence not read and a finding out of scope', async () => {
    const { call, k } = await connect('cli');
    expect(await call('report_finding', finding)).toMatchObject({ isError: true, text: expect.stringContaining('review') });
    await call('review', { scope: 'schematic:block:LED' });
    // not read yet
    expect(await call('report_finding', finding)).toMatchObject({ isError: true, text: expect.stringContaining('did not run that get_net') });
    expect((await call('design_query', q)).isError).toBe(false);
    expect(await call('report_finding', { ...finding, entities: ['U1'] })).toMatchObject({ isError: true, text: expect.stringContaining('OUT_OF_SCOPE') });
    expect(await call('report_finding', finding)).toMatchObject({ isError: false, text: expect.stringContaining('Recorded') });
    expect(rev(k)).toEqual([expect.objectContaining({ entities: ['R4', 'D2'], evidence: finding.evidence })]);
    const scopes = JSON.parse((await call('design_query', { op: 'get_review_scopes' })).text).scopes;
    expect(scopes.find((s: { key: string }) => s.key === 'schematic:block:LED')).toMatchObject({ review: 'fresh', findings: 1, boards: ['LED board'] });
    const record = k.draftDesign().reviews!['schematic:block:LED']!;
    expect(record.cost).toMatchObject({ engine: 'cli' });
    expect(record.cost!.tokens).toBeUndefined();
    // a fresh scope is not offered again unless asked for
    const again = await call('review');
    expect(again.text).not.toContain('key="schematic:block:LED"');
    expect(again.text).toContain('key="schematic:block:Buck"');
  });

  it('records a mate and a datasheet finding with two scopes open, and a scope ended with nothing found', async () => {
    const { call, k } = await connect('cli');
    const mate = Object.keys(k.draftDesign().mates!)[0]!;
    await call('review', { scope: `schematic:mate:${mate}` });
    await call('review', { scope: 'schematic:block:Buck' });
    await call('review', { scope: 'schematic:block:LED' });
    expect((await call('read_datasheet', { part: 'U1', page: 3 })).isError).toBe(false);
    const f = { severity: 'warning', message: 'C2 is below the output capacitance page 3 asks for.', entities: ['U1', 'C2'], evidence: [{ kind: 'datasheet', part: 'U1', page: 3 }] };
    // several scopes open: say which
    expect(await call('report_finding', f)).toMatchObject({ isError: true, text: expect.stringContaining('scope') });
    expect(await call('report_finding', { ...f, scope: 'schematic:block:Buck' })).toMatchObject({ isError: false });
    const gnd = { op: 'get_net', net: 'GND' };
    await call('design_query', gnd);
    const fm = { severity: 'warning', message: 'The cable crosses +3V3 and GND only.', entities: ['J3.1', 'J2'], evidence: [{ kind: 'query', query: gnd }] };
    expect(await call('report_finding', { ...fm, scope: `schematic:mate:${mate}` })).toMatchObject({ isError: false });
    expect(await call('review', { scope: 'schematic:block:LED', done: true })).toMatchObject({ isError: false, text: expect.stringContaining('0 findings') });
    expect(k.draftDesign().reviews!['schematic:block:LED']).toMatchObject({ findings: [], cost: { engine: 'cli' } });
    expect(rev(k).map((d) => d.entities)).toEqual(expect.arrayContaining([['U1', 'C2'], ['J3.1', 'J2']]));
    // ended: no more findings for it
    expect(await call('report_finding', { ...finding, scope: 'schematic:block:LED' })).toMatchObject({ isError: true });
  });

  it('reviews a datasheet scope with its own task and REV.DATASHEET: a proposed near constraint becomes the fix hint', async () => {
    const { call, k } = await connect('cli');
    const key = JSON.parse((await call('design_query', { op: 'get_review_scopes' })).text).scopes.find((s: { kind: string }) => s.kind === 'datasheet').key as string;
    const r = await call('review', { scope: key });
    expect(r.text).toContain('You review one IC against its datasheet');
    expect(r.text).not.toContain('You review one part of a schematic');
    await call('read_datasheet', { part: 'U1', page: 31 });
    const quote = 'Place the input capacitor as close as possible to the VIN pin.';
    const f = { severity: 'warning', message: 'Page 31 asks for C1 close to VIN; no distance given, so 3 mm.', entities: ['C1', 'U1.VIN'], evidence: [{ kind: 'datasheet', part: 'U1', page: 31 }], constraint: { kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, quote } };
    expect(await call('report_finding', f)).toMatchObject({ isError: false, text: expect.stringContaining('Recorded') });
    expect(k.draftDesign().reviews![key]).toMatchObject({ kind: 'datasheet', findings: [{ code: 'REV.DATASHEET' }], cost: { engine: 'cli' } });
    expect(k.diagnostics().filter((d) => d.code === 'REV.DATASHEET')).toEqual([expect.objectContaining({ fixHints: [expect.objectContaining({ op: 'constrain', kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3, from: { part: 'U1', page: 31 }, quote })] })]);
    // the author agent applies the hint (get_diagnostics shows it) with design_edit: a pending changeset, not committed
    const hints = JSON.parse((await call('design_query', { op: 'get_diagnostics' })).text).diagnostics.find((d: { code: string }) => d.code === 'REV.DATASHEET').fixHints;
    expect(await call('review', { scope: key, done: true })).toMatchObject({ isError: false });
    expect((await call('design_edit', { summary: 'Add constraint', ops: hints })).isError).toBe(false);
    expect(k.state().proposal).toBeTruthy();
    expect(Object.values(k.committedDesign().ledger).some((c) => c.kind === 'near')).toBe(false);
    // the user accepts it: in the ledger, the finding gone
    k.accept(undefined, 'user');
    expect(Object.values(k.committedDesign().ledger).filter((c) => c.kind === 'near')).toEqual([expect.objectContaining({ maxMm: 3, source: expect.objectContaining({ type: 'agent', datasheet: expect.objectContaining({ page: 31 }) }) })]);
    expect(k.diagnostics().filter((d) => d.code === 'REV.DATASHEET')).toEqual([]);
  });
});
