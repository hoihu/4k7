#!/usr/bin/env node
// Stand-in for `claude -p ... --output-format stream-json` in tests. It reads the message from stdin and its
// rules from --append-system-prompt-file, connects to the MCP server given in --mcp-config exactly like Claude
// Code would, calls one tool, and streams output.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const load = (id) => import(pathToFileURL(require.resolve(id)).href);
const { Client } = await load('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await load('@modelcontextprotocol/sdk/client/streamableHttp.js');

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('2.1.282 (Claude Code, fake)');
  process.exit(0);
}
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const session = arg('--resume') ?? 'sess-1234';
const cfg = JSON.parse(arg('--mcp-config'));
const tw = cfg.mcpServers['4k7'];
let message = '';
for await (const chunk of process.stdin) message += chunk;
const rules = readFileSync(arg('--append-system-prompt-file'), 'utf8');

out({ type: 'system', subtype: 'init', session_id: session, mcp_servers: [{ name: '4k7', status: 'connected' }] });
if (message.startsWith('please hang') || arg('--model') === 'hang') {
  // until it is stopped; the second kind has started a program of its own, which keeps the output open, like npm's opencode
  if (message.includes('child')) spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'inherit' });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

const client = new Client({ name: 'claude-code', version: 'fake' });
await client.connect(new StreamableHTTPClientTransport(new URL(tw.url), { requestInit: { headers: tw.headers } }));
const tools = (await client.listTools()).tools.map((t) => t.name);
const instructions = client.getInstructions() ?? '';
const reviewing = tools.includes('report_finding');
const ctx = tools.includes('get_context')
  ? await client.callTool({ name: 'get_context', arguments: {} })
  : reviewing
    ? await client.callTool({ name: 'design_query', arguments: { op: 'get_review_scopes' } })
    : await client.callTool({ name: 'submit_part', arguments: { mpn: 'FAKE1' } });
// a reviewer run (McpMode review): try to edit, and on the LED block report one finding with what it read
let review = null;
if (reviewing) {
  const edit = await client.callTool({ name: 'design_edit', arguments: { summary: 'x', ops: [] } });
  let reported = null;
  if (message.includes('key="schematic:block:LED"')) {
    const q = { op: 'get_net', net: 'LED_A' };
    await client.callTool({ name: 'design_query', arguments: q });
    const f = { severity: 'info', message: 'R4 sets about 1.3 mA through D2.', entities: ['R4', 'D2'], evidence: [{ kind: 'query', query: q }] };
    reported = (await client.callTool({ name: 'report_finding', arguments: f })).content[0].text;
  }
  // a datasheet scope: read page 31 of U1's datasheet and propose C1 near its VIN pin
  if (message.includes('key="datasheet:part:') && message.includes('Datasheet review of U1')) {
    await client.callTool({ name: 'read_datasheet', arguments: { part: 'U1', page: 31 } });
    const f = { severity: 'warning', message: 'Page 31 asks for C1 close to VIN; no distance given, so 3 mm.', entities: ['C1', 'U1.VIN'], evidence: [{ kind: 'datasheet', part: 'U1', page: 31 }], constraint: { kind: 'near', a: 'C1', b: 'U1', pin: 'VIN', max_mm: 3 } };
    reported = (await client.callTool({ name: 'report_finding', arguments: f })).content[0].text;
  }
  review = { edit: edit.content[0].text, reported, token: tw.headers.Authorization.slice(7) };
}
await client.close();

const flags = {
  tools: arg('--tools'),
  strict: args.includes('--strict-mcp-config'),
  allowed: arg('--allowedTools'),
  permission: arg('--permission-mode'),
  model: args.includes('--model') ? arg('--model') : null,
  effort: arg('--effort') ?? null,
  prompt: message,
  appended: rules.slice(0, 40),
  instructionsLength: instructions.length,
  verify: rules.includes('independent verification pass'),
  files: (await import('node:fs')).readdirSync('.').sort(),
  env: {
    configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    bedrock: 'CLAUDE_CODE_USE_BEDROCK' in process.env,
    vertex: 'CLAUDE_CODE_USE_VERTEX' in process.env,
    apiKey: 'ANTHROPIC_API_KEY' in process.env,
    nested: 'CLAUDECODE' in process.env,
  },
};
// model call 1 (its prompt: fresh, from the cache, into the cache)
out({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-sonnet-5', usage: { input_tokens: 1200, cache_read_input_tokens: 8000, cache_creation_input_tokens: 500, output_tokens: 1 } } } });
if (!tools.includes('get_context')) {
  // the importer writes its part as one long tool call
  out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__4k7__submit_part' } } });
  for (let i = 1; i <= 45; i++) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: `{"number":"${i}",` } } });
}
for (const chunk of ['Got it. ', `tools=${tools.join(',')} `, `context=${JSON.stringify(ctx.content[0].text).slice(0, 30)} `, ...(review ? [`review=${JSON.stringify(review)} `] : []), `flags=${JSON.stringify(flags)}`]) {
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: chunk } } });
}
out({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 150 } } });
out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'pages/page-001.txt' } }, { type: 'text', text: 'Got it. (full message)' }] } });
// model call 2, after the tool result (mostly from the cache now)
out({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-sonnet-5', usage: { input_tokens: 300, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 1 } } } });
out({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 20 } } });
out({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 40 } } });
if (flags.prompt === 'please fail') {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: session });
} else {
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Got it.', total_cost_usd: 0.012, session_id: session });
}
