/**
 * MCP server side: lists the 4k7 tools and forwards calls through the server.
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MCP_INSTRUCTIONS, TOOL_NAMES, agentTools, ingestTools, reviewerTools } from '@4k7/schema';
import pkg from '../../../package.json' with { type: 'json' };
import { CLI_REVIEW_TOOLS, ReviewSession } from './review.ts';
import type { LocalServer, HttpHandler } from './server.ts';

/** The package's version: read from the root package.json in a checkout, inlined in the bundle. */
export const VERSION: string = pkg.version;

/** Server instructions for the runs the server starts itself; their real prompt comes with the run (system prompt or first message). */
const RUN_INSTRUCTIONS = '4k7 tools. How to use them is in your instructions.';

/**
 * 'cli': Claude Code CLI drives the app; 'chat': it answers the app's chat; 'ingest': it imports a datasheet
 * (submit_part, and app_feedback for what got in the import's way);
 * 'eval': the headless eval server, the cli tools plus ask_user, answered from the task's script (docs/ARCHITECTURE.md §3.9);
 * 'review': a reviewer run ChatRunner started for one scope, only the reviewer's tools (reviewerTools; its
 * report_finding goes to the run's ReviewSession; docs/design/reviewers.md §5).
 */
export type McpMode = 'cli' | 'chat' | 'ingest' | 'eval' | 'review';

export function createMcpServer(server: LocalServer, opts: { mode?: McpMode; review?: ReviewSession | null } = {}): Server {
  const mode = opts.mode ?? 'cli';
  const mcp = new Server(
    { name: '4k7', version: VERSION },
    // chat and ingest runs are started by this server, which appends their prompt to the system prompt
    // (chat.ts); repeating it here would send it twice with every message
    { capabilities: { tools: {} }, instructions: mode === 'cli' || mode === 'eval' ? MCP_INSTRUCTIONS : RUN_INSTRUCTIONS },
  );
  const tools =
    mode === 'ingest'
      ? ingestTools()
      : mode === 'eval'
        ? [...agentTools('cli'), ...agentTools('app').filter((t) => t.name === TOOL_NAMES.ask)]
        : mode === 'review'
          ? reviewerTools('chat')
          : mode === 'cli'
            ? [...agentTools('cli'), ...CLI_REVIEW_TOOLS]
            : agentTools(mode);
  // what this session's review read, per scope (cli mode: an external agent reviews; review mode: the run's own; reviewers.md §5)
  const review = mode === 'cli' ? new ReviewSession((t, i) => server.call(t, i)) : mode === 'review' ? (opts.review ?? null) : null;

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema as { type: 'object' } })),
  }));

  mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    if (!tools.some((t) => t.name === name)) {
      return { isError: true, content: [{ type: 'text' as const, text: `Unknown tool ${name}` }] };
    }
    const args = req.params.arguments ?? {};
    // (a note on 4k7 itself goes to the tab with the kind of run it comes from: the importer's is kept with the import)
    const forward = name === TOOL_NAMES.feedback ? { ...args, from: mode } : args;
    const r = review && name === 'review' ? await review.review(args) : review && name === TOOL_NAMES.reportFinding ? await review.report(args) : await server.call(name, forward);
    review?.saw(name, args, r);
    return { isError: r.isError, content: r.content };
  });

  if (mode === 'cli') {
    mcp.oninitialized = () => {
      const client = mcp.getClientVersion();
      server.setAgent(client ? prettyAgent(client.name) : null);
    };
  }
  return mcp;
}

/**
 * Streamable-HTTP MCP endpoint (/mcp) for the headless Claude Code the server starts for the
 * app's chat. Stateless: one server + transport per request. Only requests carrying a token
 * issued to a running chat process are accepted; browsers (any Origin header) are refused.
 */
export function mcpHttpHandler(server: LocalServer, modeForToken: (token: string) => McpMode | null, reviewForToken?: (token: string) => ReviewSession | null): HttpHandler {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if ((req.url ?? '').split('?')[0] !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.origin) {
      res.writeHead(403).end('browsers may not call this endpoint');
      return;
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const mode = token ? modeForToken(token) : null;
    if (!mode) {
      res.writeHead(401).end('missing or invalid token');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const body = await readJson(req);
    const mcp = createMcpServer(server, { mode, review: mode === 'review' ? reviewForToken?.(token) : null });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}

export function secretsMatch(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 8 * 1024 * 1024) throw new Error('request too large');
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

function prettyAgent(name: string): string {
  if (/claude[-_ ]?code/i.test(name)) return 'Claude Code';
  if (/cursor/i.test(name)) return 'Cursor';
  if (/codex/i.test(name)) return 'Codex';
  return name;
}
