/**
 * `npm run eval:faults -- --reviewer claude [claude options]`: each review reviewFaults asks for is run by a
 * real `claude -p` against a headless server with the reviewer's tools (docs/design/reviewers.md §7). The
 * run is a Provider to reviewScope: each MCP call Claude makes comes back from `step` as a tool_use, and the
 * loop's tool_result answers it, so report_finding goes through checkFinding and the record as with the
 * scripted reviewer. Tokens are what Claude's result reports. Spends on the user's model: by hand only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { commandFor } from '../../../tools/server/src/claude-bin.ts';
import type { CallResult } from '../../../tools/server/src/server.ts';
import type { Block, StepRequest, StepResult } from '../src/types.ts';
import type { Reviewer } from './faults.ts';
import { claudeResult, startHeadlessReview } from './headless.ts';

export const FAULTS_USAGE = 'usage: npm run eval:faults -- [--faults <id>,<id>…] [--reviewer claude [claude options, e.g. --model sonnet]]';

/** The eval:faults arguments: the faults to run (all without), and with `--reviewer claude` the options passed on to claude. */
export function faultsArgs(argv: string[]): { only?: string[]; claude?: string[] } | { error: string } {
  const out: { only?: string[]; claude?: string[] } = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--faults' && argv[i + 1]) out.only = argv[++i]!.split(',');
    else if (argv[i] === '--reviewer' && argv[i + 1] === 'claude') return { ...out, claude: argv.slice(i + 2) };
    else return { error: FAULTS_USAGE };
  }
  return out;
}

type Call = { use: Extract<Block, { type: 'tool_use' }>; answer: (r: CallResult) => void };

/** A reviewer that runs each scope's review with claude (CLAUDE_BIN, default claude on the PATH). */
export const claudeReviewer = (options: string[]): Reviewer => () => {
  const calls: Call[] = [];
  const waiting = new Map<string, Call['answer']>();
  let wake = () => {};
  let ended: ReturnType<typeof claudeResult> | null = null;
  let server: Awaited<ReturnType<typeof startHeadlessReview>> | undefined;
  let child: ChildProcess | undefined;

  async function start(req: StepRequest): Promise<void> {
    let n = 0;
    server = await startHeadlessReview(req.tools, (name, input) => new Promise((answer) => {
      calls.push({ use: { type: 'tool_use', id: `c${++n}`, name, input }, answer });
      wake();
    }));
    const mcp = JSON.stringify({ mcpServers: { '4k7': { type: 'http', url: server.url, headers: { Authorization: `Bearer ${server.token}` } } } });
    const args = ['-p', '--output-format', 'json', '--mcp-config', mcp, '--strict-mcp-config', '--tools', '', '--allowedTools', 'mcp__4k7', '--permission-mode', 'dontAsk', '--append-system-prompt', req.system, ...options];
    const cmd = commandFor(process.env.CLAUDE_BIN ?? 'claude');
    const proc = (child = spawn(cmd.file, [...cmd.args, ...args], { stdio: ['pipe', 'pipe', 'inherit'] }));
    let out = '';
    proc.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    proc.on('error', (e) => void ((ended = claudeResult(`could not start claude: ${e.message}`)), wake()));
    proc.on('close', () => void ((ended ??= claudeResult(out)), wake()));
    const first = req.messages[0]?.content.find((b) => b.type === 'text');
    proc.stdin!.end(first?.type === 'text' ? first.text : '');
  }

  return {
    id: 'claude',
    label: 'claude -p',
    async step(req: StepRequest): Promise<StepResult> {
      for (const b of req.messages.at(-1)?.content ?? []) {
        if (b.type !== 'tool_result') continue;
        waiting.get(b.tool_use_id)?.({ isError: !!b.is_error, content: [...(b.images ?? []).map((i) => ({ type: 'image' as const, ...i })), { type: 'text', text: b.content }] });
        waiting.delete(b.tool_use_id);
      }
      if (!server) await start(req);
      while (!calls.length && !ended) await new Promise<void>((r) => (wake = r));
      const now = calls.splice(0);
      for (const c of now) waiting.set(c.use.id, c.answer);
      if (now.length) return { content: now.map((c) => c.use), stop: 'tool_use' };
      const r = ended!;
      // no tokens in claude's result: none counted, and the table prints unknown
      const usage = r.tokensIn + r.tokensOut ? { usage: { input: r.tokensIn, cacheRead: 0, cacheWrite: 0, output: r.tokensOut } } : {};
      return { content: [{ type: 'text', text: r.done.message ?? r.done.reason }], stop: 'end_turn', ...usage };
    },
    async stop() {
      if (!ended) child?.kill();
      for (const answer of waiting.values()) answer({ isError: true, content: [{ type: 'text', text: 'The review has ended.' }] });
      await server?.stop();
    },
  };
};
