#!/usr/bin/env node
// Stand-in for `claude -p --output-format json` in the eval:faults --reviewer claude test: connects to the
// MCP server given in --mcp-config, reads the scope from the prompt on stdin and reviews it with fixed calls:
// a divider set to 27.4k, or SW1 on +3V3, is reported (after one finding refused as out of scope). Each run
// appends what it got to FAKE_REVIEW_LOG as a line of JSON.
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const load = (id) => import(pathToFileURL(require.resolve(id)).href);
const { Client } = await load('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await load('@modelcontextprotocol/sdk/client/streamableHttp.js');

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const server = JSON.parse(arg('--mcp-config')).mcpServers['4k7'];
let prompt = '';
for await (const c of process.stdin) prompt += c;
const client = new Client({ name: 'claude-code', version: '0' });
await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
const text = (r) => r.content.map((c) => c.text ?? '').join('');
const call = async (name, a) => text(await client.callTool({ name, arguments: a }));

const log = { scope: /<review_scope key="([^"]+)">/.exec(prompt)?.[1], model: arg('--model'), system: arg('--append-system-prompt')?.slice(0, 40), tools: (await client.listTools()).tools.map((t) => t.name), results: [] };
const report = async (entities, message, query) => log.results.push(await call('report_finding', { severity: 'warning', message, entities, evidence: [{ kind: 'query', query }] }));
if (/^R1: .*27\.4k/m.test(prompt)) {
  const q = { op: 'get_component', ref: 'R1' };
  await call('design_query', q);
  await report(['R1'], 'R1 at 27.4k over 10k sets 3.0 V on +3V3.', q);
}
if (/^SW1: /m.test(prompt)) {
  const q = { op: 'get_net', net: '+3V3' };
  if ((await call('design_query', q)).includes('SW1')) {
    await report(['U2'], 'U2 reads BTN with its pull-up.', q); // U2 is on the main board, not in this scope: refused
    await report(['SW1', 'net:BTN'], 'SW1 ties BTN to +3V3: pressing it changes nothing.', q);
  }
}
await client.close();
if (process.env.FAKE_REVIEW_LOG) appendFileSync(process.env.FAKE_REVIEW_LOG, JSON.stringify(log) + '\n');
const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 90 };
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 0.01, usage, result: 'Done.' }));
