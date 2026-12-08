/**
 * A reviewer run: a fresh conversation with the reviewer's task text, its scope and the open findings
 * there, read-only tools and report_finding. Each finding goes through the kernel's boundary check
 * (checkFinding) against what this run read; a refusal goes back to the model to fix. The run returns
 * the record_review op and does not apply it. See docs/design/reviewers.md §2, §5.
 */
import { boardList, boardOf, checkFinding, isDatasheetScope, multiBoard, reviewCode, reviewScopes, type ReviewSeen } from '@4k7/kernel';
import { CalcCall, DatasheetInput, QueryOp, REVIEW_QUERY_EXCLUDED, TOOL_NAMES, TOOL_RESULT_CHARS, reviewerTools, type Design, type Diagnostic, type EditOp, type GateReview, type ReviewFinding } from '@4k7/schema';
import type { ToolExecutor, ToolOutcome } from './tools.ts';
import type { Block, Message, Provider, Usage } from './types.ts';

export type RecordReviewOp = Extract<EditOp, { op: 'record_review' }> & { findings: ReviewFinding[] };

export interface ReviewOptions {
  provider: Provider;
  /** Runs the read-only tools (the engine's executor); report_finding is the run's own. */
  exec: ToolExecutor;
  /** The reviewers' task texts by the scope's kind: docs/design/review-schematic.md and review-datasheet.md, loaded as the guides are. */
  task: ReviewTasks;
  /** The design's open findings (Kernel.diagnostics()); those in the scope go in the prompt. */
  diagnostics?: Diagnostic[];
  /** Who runs it, for the record's cost (default app). */
  engine?: 'app' | 'chat' | 'cli' | 'eval';
  /** Model calls before the run stops (default 30). */
  maxSteps?: number;
  now?: () => number;
  signal?: AbortSignal;
}

/** The task text of each kind of scope (get_guide review_schematic, review_datasheet). */
export interface ReviewTasks {
  schematic: string;
  datasheet: string;
}

/** Reviews one scope (a key of get_review_scopes) and returns the record_review op for the caller to apply. */
export async function reviewScope(design: Design, key: string, opts: ReviewOptions): Promise<RecordReviewOp> {
  const scope = reviewScopes(design).find((s) => s.key === key);
  if (!scope) throw new Error(`No review scope "${key}"; get_review_scopes lists them.`);
  const code = reviewCode(key);
  const task = isDatasheetScope(key) ? opts.task.datasheet : opts.task.schematic;
  const now = opts.now ?? Date.now;
  const started = now();
  const tools = reviewerTools(opts.engine === 'chat' || opts.engine === 'cli' ? opts.engine : 'app');
  const allowed = new Set(tools.map((t) => t.name));
  const seen: ReviewSeen = { pages: [], queries: [], calcs: [], pictures: [] };
  const findings: ReviewFinding[] = [];
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let model: string | undefined;
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: reviewPrompt(design, scope.key, scope.parts, opts.diagnostics ?? []) }] }];

  const run = async (name: string, input: unknown): Promise<ToolOutcome> => {
    const fail = (content: string): ToolOutcome => ({ content, isError: true, label: name, detail: content });
    if (name === TOOL_NAMES.reportFinding) {
      const r = checkFinding(design, input, { code, scope, seen, reported: findings });
      if (!r.ok) return fail(`Refused (${r.refusal.code}): ${r.refusal.message}${r.refusal.candidates?.length ? ` Did you mean: ${r.refusal.candidates.join(', ')}?` : ''}`);
      findings.push(r.finding);
      return { content: `Recorded (${findings.length} so far).`, isError: false, label: 'report_finding', detail: r.finding.message };
    }
    if (!allowed.has(name)) return fail(`${name} is not a reviewer's tool: a review reads the design and reports with report_finding; it cannot change it.`);
    const op = (input as { op?: string })?.op;
    if (name === TOOL_NAMES.query && (REVIEW_QUERY_EXCLUDED as readonly string[]).includes(op ?? '')) return fail(`A reviewer may not use ${op}.`);
    const out = await opts.exec(name, input).catch((e: unknown) => fail(`Tool failed: ${e instanceof Error ? e.message : String(e)}`));
    if (!out.isError) see(seen, name, input, out.content);
    return out;
  };

  for (let step = 0; step < (opts.maxSteps ?? 30) && !opts.signal?.aborted; step++) {
    const res = await opts.provider.step({ system: task, tools, messages, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.usage) add(tokens, res.usage);
    model = res.model ?? model;
    messages.push({ role: 'assistant', content: res.content, raw: res.raw });
    if (res.stop === 'pause_turn') continue;
    const uses = res.content.filter((b): b is Extract<Block, { type: 'tool_use' }> => b.type === 'tool_use');
    if (!uses.length || res.stop === 'refusal' || res.stop === 'max_tokens') break;
    const results: Block[] = [];
    for (const u of uses) {
      const r = await run(u.name, u.input);
      results.push({ type: 'tool_result', tool_use_id: u.id, content: r.content.length > TOOL_RESULT_CHARS ? `${r.content.slice(0, TOOL_RESULT_CHARS)}… [truncated; query more specifically]` : r.content, ...(r.images?.length ? { images: r.images } : {}), ...(r.isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { op: 'record_review', scope: scope.key, fingerprint: scope.fingerprint, findings, cost: { tokens, ms: now() - started, engine: opts.engine ?? 'app' }, ...(model ? { model } : {}) };
}

/** Keeps what a call that answered without an error read, ran or showed, for the boundary check. */
function see(seen: ReviewSeen, name: string, input: unknown, content: string): void {
  if (name === TOOL_NAMES.query && QueryOp.safeParse(input).success) seen.queries.push(input);
  if (name === TOOL_NAMES.datasheet) {
    const d = DatasheetInput.safeParse(input);
    if (d.success && d.data.page) seen.pages.push({ part: d.data.part, page: d.data.page });
  }
  if (name === TOOL_NAMES.calc && CalcCall.safeParse(input).success) {
    let result: Record<string, unknown> = {};
    try {
      result = JSON.parse(content) as Record<string, unknown>;
    } catch {
      /* a result that is not JSON is kept as none */
    }
    seen.calcs.push({ call: input, result });
  }
  if (name === TOOL_NAMES.image || name === TOOL_NAMES.boardImage) seen.pictures.push({ tool: name, input });
}

/** Tokens as the run budget counts them: in, cache read and written, out (budget.ts), kept apart. */
function add(t: Usage, u: Usage): void {
  t.input += u.input;
  t.cacheRead += u.cacheRead;
  t.cacheWrite += u.cacheWrite;
  t.output += u.output;
}

/** The first message: the scope (its parts, on several boards with their boards) and the open findings in it. */
export function reviewPrompt(d: Design, key: string, parts: string[], diagnostics: Diagnostic[]): string {
  const comps = parts.map((id) => d.components[id]!);
  const names = new Map(boardList(d).map((b) => [b.id, b.name]));
  const boardOfComp = (c: (typeof comps)[number]) => names.get(boardOf(d, c)) ?? boardOf(d, c);
  const refs = new Set(comps.map((c) => c.refdes));
  const nets = new Set(comps.flatMap((c) => Object.values(c.pins)).map((n) => d.nets[n]?.name ?? n));
  const inScope = (e: string) => (e.startsWith('net:') ? nets.has(e.slice(4)) : refs.has(e.split('.')[0]!));
  const open = diagnostics.filter((x) => !x.waivedBy && x.entities.some(inScope));
  const multi = multiBoard(d);
  const lines = [
    `<review_scope key="${key}">`,
    ...(isDatasheetScope(key) ? [`Datasheet review of ${comps[0]!.refdes}: read its datasheet; the other parts are on its nets.`] : []),
    ...comps.map((c) => `${c.refdes}: ${c.part}${Object.keys(c.params).length ? ` ${JSON.stringify(c.params)}` : ''}${multi ? ` (on ${boardOfComp(c)})` : ''}`),
    ...(multi && new Set(comps.map(boardOfComp)).size > 1 ? ['This scope spans boards.'] : []),
    '</review_scope>',
    '<open_findings>',
    ...(open.length ? open.map((x) => `${x.code} ${x.severity} ${x.entities.join(', ')}: ${x.message}`) : ['none']),
    '</open_findings>',
    'Review this scope and report each finding with report_finding. Stop when you are done.',
  ];
  return lines.join('\n');
}

export interface ReviewStaleOptions extends Omit<ReviewOptions, 'diagnostics'> {
  /** The design as it is now (the working copy), read again before each scope. */
  design: () => Design | Promise<Design>;
  diagnostics?: () => Diagnostic[] | Promise<Diagnostic[]>;
  /** The scopes to review (again); default those stale or missing, in get_review_scopes order. */
  keys?: string[];
  onStart?: (key: string) => void;
  /** Applies a scope's record as soon as its run ends (a transaction of it alone commits at once). */
  onRecord: (op: RecordReviewOp) => unknown;
}

/** The scopes stale or missing in this design, schematic and datasheet, in get_review_scopes order (also before its first review). */
export function staleScopes(design: Design): string[] {
  return reviewScopes(design).filter((s) => design.reviews?.[s.key]?.fingerprint !== s.fingerprint).map((s) => s.key);
}

/**
 * Reviews scopes one after another (docs/design/reviewers.md §5, "On request"). On abort the rest are
 * not started and the scope then running is dropped: a run cut short is not recorded as reviewed.
 */
export async function reviewStale(opts: ReviewStaleOptions): Promise<{ recorded: string[]; dropped?: string }> {
  const first = await opts.design();
  const keys = opts.keys ?? staleScopes(first);
  const recorded: string[] = [];
  for (const key of keys) {
    if (opts.signal?.aborted) break;
    const design = await opts.design();
    if (!reviewScopes(design).some((s) => s.key === key)) continue; // gone since (a block renamed or emptied)
    opts.onStart?.(key);
    let op: RecordReviewOp;
    try {
      op = await reviewScope(design, key, { ...opts, diagnostics: (await opts.diagnostics?.()) ?? [] });
    } catch (e) {
      if (opts.signal?.aborted) return { recorded, dropped: key };
      throw e;
    }
    if (opts.signal?.aborted) return { recorded, dropped: key };
    await opts.onRecord(op);
    recorded.push(key);
  }
  return { recorded };
}

/**
 * The reviews at a gate (docs/design/reviewers.md §5, "At a gate"): the stale and missing scopes, one after
 * another. `spend` counts each model call's tokens to the run's budget and says whether it ran out; then the
 * rest are not started and the scope under way is not recorded. A failed run stops the rest too; the card is
 * made anyway and says which scopes were not reviewed.
 */
export async function reviewAtGate(opts: Omit<ReviewStaleOptions, 'keys'>, spend: (usage?: Usage) => boolean): Promise<GateReview> {
  const keys = staleScopes(await opts.design());
  const out = new AbortController();
  if (spend()) out.abort();
  const inner = opts.provider;
  const provider: Provider = { id: inner.id, label: inner.label, step: async (req) => {
    const r = await inner.step(req);
    if (spend(r.usage)) out.abort();
    return r;
  } };
  const ops: RecordReviewOp[] = [];
  let stopped: string | undefined;
  try {
    await reviewStale({ ...opts, provider, keys, signal: opts.signal ? AbortSignal.any([opts.signal, out.signal]) : out.signal, onRecord: async (op) => (await opts.onRecord(op), ops.push(op)) });
  } catch (e) {
    stopped = e instanceof Error ? e.message : String(e);
  }
  if (out.signal.aborted) stopped = "the run's budget ran out";
  else if (opts.signal?.aborted) stopped = 'stopped by the user';
  const done = new Set(ops.map((op) => op.scope));
  const tokens = ops.every((op) => op.cost?.tokens) ? ops.reduce((n, op) => n + Object.values(op.cost!.tokens!).reduce((a, b) => a + b, 0), 0) : undefined;
  return {
    reviewed: ops.map((op) => ({ scope: op.scope, findings: op.findings.length })),
    notReviewed: keys.filter((k) => !done.has(k)),
    ...(stopped ? { stopped } : {}),
    ...(tokens === undefined ? {} : { tokens }),
    ms: ops.reduce((n, op) => n + (op.cost?.ms ?? 0), 0),
  };
}
