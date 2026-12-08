/**
 * A review by an external agent over MCP (cli mode): `review` hands it the reviewer's task text and the
 * scopes to review; report_finding checks the evidence against what this MCP session read since `review`
 * opened the scope, then records the scope's findings with record_review in the tab, whose kernel runs
 * checkFinding on each (entities, scope, repeats). A run ChatRunner starts (McpMode review) uses the same
 * session with `defer`: each finding is checked by a dry run, and the scope is recorded once, by `close`, when
 * the run ends. See docs/design/reviewers.md §5.
 */
import { BoardImageInput, CalcCall, DatasheetInput, Evidence, ImageInput, QueryOp, REVIEW_QUERY_EXCLUDED, TOOL_NAMES, reviewerTools, type ToolDefinition } from '@4k7/schema';
import type { CallResult } from './server.ts';

type Call = (tool: string, input: unknown) => Promise<CallResult>;
type Cost = { tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number }; engine: 'chat' | 'cli' };
interface Scope { key: string; kind?: 'schematic' | 'datasheet'; part?: string; parts: string[]; boards?: string[]; fingerprint: string; review: string }
interface Run { code: string; fingerprint: string; started: number; findings: Record<string, unknown>[]; queries: unknown[]; calcs: { call: unknown; result: Record<string, unknown> }[]; pages: { part: string; page: number }[]; pictures: { tool: string; input: unknown }[] }

const report = reviewerTools('cli').find((t) => t.name === TOOL_NAMES.reportFinding)!;
const reportSchema = report.input_schema as { properties: Record<string, unknown> };

/** The two tools cli mode adds: review, and report_finding with the scope it is for. */
export const CLI_REVIEW_TOOLS: ToolDefinition[] = [
  {
    name: 'review',
    description:
      "Review the schematic as a second engineer (a fresh context, read-only): answers the reviewer's task text and the scopes to review (stale or missing; " +
      'scope: one key of get_review_scopes to review it again), each with its parts and open findings; a datasheet scope is one IC read against its datasheet. Review each scope, as a subagent if you can, with ' +
      'design_query, calc, read_datasheet and the pictures, and report with report_finding; only what you read after this call counts as evidence. ' +
      'done: true with a scope ends it and records it, also when nothing was found.',
    input_schema: { type: 'object', properties: { scope: { type: 'string', description: 'A scope key ("schematic:block:Power in")' }, done: { type: 'boolean', description: 'End the review of scope and record it' } } },
  },
  { ...report, input_schema: { ...reportSchema, properties: { ...reportSchema.properties, scope: { type: 'string', description: 'The scope key; needed when several scopes are under review' } } } },
];

export class ReviewSession {
  readonly #runs = new Map<string, Run>();
  readonly #call: Call;
  readonly #now: () => number;
  readonly #defer: boolean;
  constructor(call: Call, now: () => number = Date.now, defer = false) {
    this.#call = call;
    this.#now = now;
    this.#defer = defer;
  }

  async review(input: { scope?: unknown; done?: unknown }): Promise<CallResult> {
    const key = typeof input?.scope === 'string' ? input.scope : undefined;
    if (input?.done) {
      if (!key) return text('No review of (no scope given) is open; give the scope key you reviewed.', true);
      return this.close(key, { engine: 'cli' });
    }
    const listed = await this.#json<{ scopes: Scope[] }>({ op: 'get_review_scopes' });
    if ('error' in listed) return text(listed.error, true);
    const scopes = key ? listed.scopes.filter((s) => s.key === key) : listed.scopes.filter((s) => s.review !== 'fresh');
    if (key && !scopes.length) return text(`No review scope "${key}". Scopes: ${listed.scopes.map((s) => s.key).join(', ')}.`, true);
    if (!scopes.length) return text('Every scope has a fresh review: nothing to review. Give a scope to review one again.');
    // the task text by the scopes' kinds: review_schematic, review_datasheet, each once
    const kinds = [...new Set(scopes.map(kindOf))];
    const task: CallResult['content'] = [];
    for (const kind of kinds) {
      const g = await this.#call('design_query', { op: 'get_guide', topic: `review_${kind}` });
      if (g.isError) return g;
      if (kinds.length > 1) task.push({ type: 'text', text: `The task of the ${kind} scopes (${CODE[kind]}):` });
      task.push(...g.content);
    }
    const diags = await this.#json<{ diagnostics: { code: string; severity: string; message: string; entities: string[]; waivedBy?: unknown }[] }>({ op: 'get_diagnostics', limit: 200 });
    const open = 'error' in diags ? [] : diags.diagnostics.filter((d) => !d.waivedBy);
    for (const s of scopes) this.#runs.set(s.key, { code: CODE[kindOf(s)], fingerprint: s.fingerprint, started: this.#now(), findings: [], queries: [], calcs: [], pages: [], pictures: [] });
    const lines = scopes.flatMap((s) => {
      const mine = open.filter((d) => d.entities.some((e) => s.parts.includes(e.split('.')[0]!)));
      return [
        `<review_scope key="${s.key}" review="${s.review}">`,
        ...(kindOf(s) === 'datasheet' ? [`Datasheet review of ${s.part}: read its datasheet; the other parts are on its nets.`] : []),
        `parts: ${s.parts.join(', ')}${s.boards ? `\nboards: ${s.boards.join(', ')}${s.boards.length > 1 ? ' (this scope spans boards)' : ''}` : ''}`,
        '<open_findings>',
        ...(mine.length ? mine.map((d) => `${d.code} ${d.severity} ${d.entities.join(', ')}: ${d.message}`) : ['none']),
        '</open_findings>',
        '</review_scope>',
      ];
    });
    const how = this.#defer
      ? 'Review this scope and report each finding with report_finding. Stop when you are done.'
      : 'Review each scope and report each finding with report_finding (with scope, when several are open); then call review with that scope and done: true.';
    return { isError: false, content: [...task, { type: 'text', text: [...lines, how].join('\n') }] };
  }

  /** Keeps a read that answered without an error for every open scope, as reviewScope's run does. */
  saw(name: string, input: unknown, r: CallResult): void {
    if (r.isError || !this.#runs.size) return;
    const body = r.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
    for (const run of this.#runs.values()) {
      if (name === TOOL_NAMES.query && QueryOp.safeParse(input).success && !(REVIEW_QUERY_EXCLUDED as readonly string[]).includes((input as { op: string }).op)) run.queries.push(input);
      const d = name === TOOL_NAMES.datasheet ? DatasheetInput.safeParse(input) : null;
      if (d?.success && d.data.page) run.pages.push({ part: d.data.part, page: d.data.page });
      if (name === TOOL_NAMES.calc && CalcCall.safeParse(input).success) run.calcs.push({ call: input, result: parse(body) });
      if (name === TOOL_NAMES.image || name === TOOL_NAMES.boardImage) run.pictures.push({ tool: name, input });
    }
  }

  async report(input: Record<string, unknown>): Promise<CallResult> {
    const { scope, ...finding } = input ?? {};
    const open = [...this.#runs.keys()];
    const key = typeof scope === 'string' ? scope : open.length === 1 ? open[0] : undefined;
    const run = key && this.#runs.get(key);
    if (!run) return text(open.length ? `Several scopes are under review (${open.join(', ')}): give the scope this finding is for.` : `No review is open${key ? ` for ${key}` : ''}: call review first.`, true);
    const evidence = Array.isArray(finding.evidence) ? finding.evidence : [];
    const kept: unknown[] = [];
    for (const e of evidence) {
      const r = this.#seen(run, e);
      if (typeof r === 'string') return text(`Refused (EVIDENCE_UNRESOLVED): ${r}`, true);
      kept.push(r);
    }
    const next = { ...finding, code: run.code, evidence: evidence.length ? kept : finding.evidence };
    const r = await this.#record(key, { ...run, findings: [...run.findings, next] }, { engine: 'cli' }, undefined, this.#defer);
    if (r.isError) return r;
    run.findings.push(next);
    return text(`Recorded (${run.findings.length} so far).`);
  }

  /** Records the scope's findings and ends its review; tokens when the caller counted them, time from review to now. */
  async close(key: string, cost: Cost, model?: string): Promise<CallResult> {
    const run = this.#runs.get(key);
    if (!run) return text(`No review of ${key} is open; give the scope key you reviewed.`, true);
    const r = await this.#record(key, run, cost, model);
    if (r.isError) return r;
    this.#runs.delete(key);
    return text(`Recorded the review of ${key}: ${run.findings.length} findings.`);
  }

  /** record_review of the run's findings, as reviewScope's op (a dry run only checks them). */
  async #record(key: string, run: Run, cost: Cost, model?: string, dry = false): Promise<CallResult> {
    const op = { op: 'record_review', scope: key, fingerprint: run.fingerprint, findings: run.findings, cost: { ...cost, ms: this.#now() - run.started }, ...(model ? { model } : {}) };
    const r = await this.#call(TOOL_NAMES.edit, { summary: `Review of ${key}`, ops: [op], ...(dry ? { dry_run: true } : {}) });
    if (!r.isError) return r;
    const out = parse(r.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('')) as { rejection?: { code: string; message: string; candidates?: string[] } };
    const j = out.rejection;
    if (!j) return r;
    return text(`Refused (${j.code}): ${j.message.replace(/^Finding \d+: /, '')}${j.candidates?.length ? ` Did you mean: ${j.candidates.join(', ')}?` : ''}`, true);
  }

  /** The evidence as the run saw it (a calc with the result it got), or why not: matched as checkFinding matches. */
  #seen(run: Run, input: unknown): unknown {
    const p = Evidence.safeParse(input);
    if (!p.success) return input; // the kernel refuses it with its message
    const e = p.data;
    const same = (a: unknown, b: unknown) => stable(a) === stable(b);
    if (e.kind === 'datasheet') {
      return run.pages.some((x) => x.page === e.page && x.part.toUpperCase() === e.part.toUpperCase()) ? e : `This run did not read page ${e.page} of ${e.part}'s datasheet; read it with read_datasheet first.`;
    }
    if (e.kind === 'query') return run.queries.some((q) => same(QueryOp.safeParse(q).data, e.query)) ? e : `This run did not run that ${e.query.op}, or it answered with an error; run it with design_query first.`;
    if (e.kind === 'calc') {
      const ran = run.calcs.find((x) => same(CalcCall.safeParse(x.call).data, e.call));
      return ran ? { ...e, result: ran.result } : 'This run did not make that calc call, or it failed; run it with calc first.';
    }
    const schema = e.tool === 'get_schematic_image' ? ImageInput : BoardImageInput;
    const want = schema.safeParse(e.input);
    return want.success && run.pictures.some((x) => x.tool === e.tool && same(schema.safeParse(x.input).data, want.data)) ? e : `This run was not shown that picture (${e.tool} with that input); call ${e.tool} first.`;
  }

  async #json<T>(q: unknown): Promise<T | { error: string }> {
    const r = await this.#call(TOOL_NAMES.query, q);
    const body = r.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
    return r.isError ? { error: body } : (parse(body) as T);
  }
}

/** A scope's kind and its findings' code (as reviewCode in packages/kernel/src/review.ts). */
const kindOf = (s: Scope): 'schematic' | 'datasheet' => s.kind ?? (s.key.startsWith('datasheet:') ? 'datasheet' : 'schematic');
const CODE = { schematic: 'REV.SCHEMATIC', datasheet: 'REV.DATASHEET' } as const;

const text = (t: string, isError = false): CallResult => ({ isError, content: [{ type: 'text', text: t }] });

function parse(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** JSON with sorted keys, so equal calls compare equal whatever the order of their keys. */
function stable(v: unknown): string {
  const sort = (x: unknown): unknown => (Array.isArray(x) ? x.map(sort) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().filter((k) => (x as Record<string, unknown>)[k] !== undefined).map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x);
  return JSON.stringify(sort(v));
}
