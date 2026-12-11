/**
 * The agent loop: model ↔ tools ↔ kernel, plus the verification loop that refuses to
 * finish a turn while the design has open errors (within a fix budget).
 * See docs/design/ai-loop.md.
 */
import { AskUser, GATES, LAYOUT_SCH_RULES, ReachGateInput, askWithDefault, TOOL_NAMES, TOOL_RESULT_CHARS, agentTools, mustFix, type Diagnostic, type ScopeInfo, type ViewInfo } from '@4k7/schema';
import type { TrackedPlan } from '@4k7/schema';
import { BUDGET_HARD, budgetState, hasBudget, type Budget } from './budget.ts';
import { GATE_GO_ON, Gates, modePolicy, type Mode } from './gate.ts';
import { reviewAtGate, type ReviewStaleOptions } from './review.ts';
import { Friction } from './friction.ts';
import { doingStep, formatPlan, recordPlan, updatePlan } from './plan.ts';
import { SYSTEM_PROMPT, formatDesignContext, formatReview, formatVerification } from './prompt.ts';
import { runKernelTool, unknownTool, type ToolExecutor, type ToolOutcome } from './tools.ts';
import type { AgentEvent, Block, KernelPort, Message, Provider } from './types.ts';

export interface AgentOptions {
  provider: Provider;
  kernel: KernelPort;
  /** Model calls per user turn. */
  maxSteps?: number;
  /** Verification rounds before giving up and reporting remaining errors. */
  fixBudget?: number;
  /** Runs the tools (the app's executor, shared with the server). Default: the kernel tools only. */
  exec?: ToolExecutor;
  /** Answers a question with a default before the agent goes on with it (the eval runner's scripted answers). */
  answer?: (question: string) => string | null;
  /** The user's autonomy, read at each gate: whether the run stops there (default Review: it stops). */
  mode?: () => Mode;
  /** The run's limits, read when a run starts (default none). At the limit the run stops at the next gate. */
  budget?: () => Budget;
  /** The clock the time limit is measured on (ms; default Date.now). */
  now?: () => number;
  /**
   * Reviews the stale and missing scopes at each gate from schematic on, before its card (default none);
   * the reviewer runs on `provider` (default the agent's). See docs/design/reviewers.md §5.
   */
  review?: Pick<ReviewStaleOptions, 'design' | 'diagnostics' | 'task' | 'onStart' | 'onRecord'> & { provider?: Provider };
}

/** What the next turn starts with: the tool results of a run that stopped at a question (askId) or a gate. */
interface PendingQuestion {
  askId?: string;
  otherResults: Block[];
}

const MAX_RESULT_CHARS = TOOL_RESULT_CHARS;

export class Agent {
  readonly messages: Message[] = [];
  private pending: PendingQuestion | null = null;
  private readonly tools = agentTools('app');
  /** The plan the agent recorded (propose_plan) and tracks (update_plan); run state, forgotten with the conversation. */
  plan: TrackedPlan | null = null;
  /** The plan step that was doing at the last design change, which the proposal is linked to. */
  proposalStep: number | undefined;
  /** The last gate reached (reach_gate), which the next gate card compares with. */
  readonly gates = new Gates();
  /** Reminds the agent once, in a run with failed calls, to note what got in its way (app_feedback). */
  private readonly friction = new Friction();

  constructor(private opts: AgentOptions) {}

  setProvider(p: Provider): void {
    this.opts.provider = p;
  }

  get provider(): Provider {
    return this.opts.provider;
  }

  /** Forget the conversation (the design is unaffected). */
  reset(): void {
    this.messages.length = 0;
    this.pending = null;
    this.plan = null;
    this.proposalStep = undefined;
    this.gates.reset();
  }

  async run(userText: string, ctx: { selection: string[]; scope?: ScopeInfo | null; view?: ViewInfo | null; rules?: string; layoutRules?: string; enclosureRules?: string }, emit: (e: AgentEvent) => void, signal?: AbortSignal): Promise<void> {
    const { kernel } = this.opts;
    const maxSteps = this.opts.maxSteps ?? 40;
    const fixBudget = this.opts.fixBudget ?? 5;
    const now = this.opts.now ?? Date.now;
    const limits = this.opts.budget?.() ?? {};
    const started = now();
    let tokens = 0;
    const used = () => ({ tokens, seconds: (now() - started) / 1000 });

    const snap = await kernel.snapshot();
    const context = formatDesignContext({ ...snap, selection: ctx.selection, scope: ctx.scope ?? null, view: ctx.view ?? null, rules: ctx.rules, layoutRules: ctx.layoutRules, enclosureRules: ctx.enclosureRules }) + (this.plan ? `\n${formatPlan(this.plan)}` : '');
    const content: Block[] = [];
    if (this.pending?.askId) {
      content.push(...this.pending.otherResults, { type: 'tool_result', tool_use_id: this.pending.askId, content: `The user answered: ${userText}` });
      this.pending = null;
      content.push({ type: 'text', text: context });
    } else if (this.pending) {
      // stopped at a gate: its card, then what the user says now
      content.push(...this.pending.otherResults, { type: 'text', text: `${context}\n\n${userText}` });
      this.pending = null;
    } else {
      content.push({ type: 'text', text: `${context}\n\n${userText}` });
    }
    this.messages.push({ role: 'user', content });

    this.friction.reset();
    let fixRounds = 0;
    // the drawing warnings there were before the turn: only new ones are reviewed, once
    const before = new Set(snap.diagnostics.filter(drawingWarning).map(findingKey));
    let reviewed = false;
    for (let step = 0; ; step++) {
      if (signal?.aborted) return this.abort(emit);
      if (step >= maxSteps) {
        emit({ type: 'done', reason: 'budget', message: `Stopped after ${maxSteps} model calls.` });
        return;
      }
      if (budgetState(limits, used()).hard) {
        emit({ type: 'done', reason: 'budget', message: `The run's budget was reached and no gate came: stopped at ${BUDGET_HARD} times the limit.` });
        return;
      }

      let res;
      try {
        res = await this.opts.provider.step({
          system: SYSTEM_PROMPT,
          tools: this.tools,
          messages: this.messages,
          ...(signal ? { signal } : {}),
          onText: (delta) => emit({ type: 'text', delta }),
          onThinking: (delta) => emit({ type: 'thinking', delta }),
        });
      } catch (e) {
        if (signal?.aborted) return this.abort(emit);
        emit({ type: 'done', reason: 'error', message: errorMessage(e) });
        return;
      }
      if (res.usage) {
        emit({ type: 'usage', usage: res.usage, ...(res.model ? { model: res.model } : {}) });
        tokens += res.usage.input + res.usage.cacheRead + res.usage.cacheWrite + res.usage.output;
      }
      if (hasBudget(limits)) emit({ type: 'budget', limits, used: used() });
      this.messages.push({ role: 'assistant', content: res.content, raw: res.raw });

      if (res.stop === 'refusal') {
        emit({ type: 'done', reason: 'refusal', message: res.detail ?? 'The model declined this request.' });
        this.closeDanglingToolUses('The request was declined.');
        return;
      }
      if (res.stop === 'max_tokens') {
        this.closeDanglingToolUses('Output was cut off (max_tokens); the tool call was not executed.');
        emit({ type: 'done', reason: 'max_tokens', message: 'The response hit the output limit.' });
        return;
      }
      if (res.stop === 'pause_turn') continue;

      const uses = res.content.filter((b): b is Extract<Block, { type: 'tool_use' }> => b.type === 'tool_use');
      if (uses.length) {
        const results: Block[] = [];
        let question: { id: string; q: AskUser } | null = null;
        let gate = false;
        let budgetGate = '';
        for (const u of uses) {
          if (signal?.aborted) {
            results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Aborted by the user before execution.', is_error: true });
            continue;
          }
          if (u.name === TOOL_NAMES.ask) {
            const parsed = AskUser.safeParse(u.input);
            const scripted = parsed.success && parsed.data.default !== undefined ? (this.opts.answer?.(parsed.data.question) ?? null) : null;
            if (scripted !== null) {
              results.push({ type: 'tool_result', tool_use_id: u.id, content: `The user answered: ${scripted}` });
              continue;
            }
            const d = parsed.success ? askWithDefault(parsed.data) : null;
            if (d) {
              const r = 'error' in d ? { content: d.error, isError: true, label: 'ask_user', detail: d.error } : await this.execTool(TOOL_NAMES.edit, d.tx);
              const content = 'error' in d || r.isError ? r.content : d.answer(effectOf(r.content));
              emit({ type: 'tool', id: u.id, name: u.name, label: 'ask_user · default', ok: !r.isError, detail: 'error' in d ? d.error : `${d.default}: ${parsed.data!.question}` });
              results.push({ type: 'tool_result', tool_use_id: u.id, content, ...(r.isError ? { is_error: true } : {}) });
              continue;
            }
            if (parsed.success && !question) {
              question = { id: u.id, q: parsed.data };
              continue;
            }
            results.push({ type: 'tool_result', tool_use_id: u.id, content: parsed.success ? 'Only one question per turn.' : `Invalid input: ${parsed.error.message}`, is_error: true });
            continue;
          }
          if (u.name === TOOL_NAMES.proposePlan || u.name === TOOL_NAMES.updatePlan) {
            const o = u.name === TOOL_NAMES.proposePlan ? recordPlan(u.input) : updatePlan(this.plan, u.input);
            if ('plan' in o) {
              this.plan = o.plan;
              emit({ type: 'plan', plan: o.plan });
            }
            emit({ type: 'tool', id: u.id, name: u.name, label: 'plan' in o ? o.label : u.name, ok: 'plan' in o, detail: 'plan' in o ? o.text : o.error });
            results.push({ type: 'tool_result', tool_use_id: u.id, content: 'plan' in o ? o.text : o.error, ...('plan' in o ? {} : { is_error: true }) });
            continue;
          }
          if (u.name === TOOL_NAMES.reachGate) {
            const at = ReachGateInput.safeParse(u.input).data?.gate;
            const rev = this.opts.review;
            const review = rev && at && GATES.indexOf(at) >= GATES.indexOf('schematic')
              ? await reviewAtGate({ ...rev, provider: rev.provider ?? this.opts.provider, exec: (n, i) => this.execTool(n, i), ...(signal ? { signal } : {}) }, (usage) => {
                  if (usage) tokens += usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
                  return budgetState(limits, used()).over;
                })
              : undefined;
            if (review && hasBudget(limits)) emit({ type: 'budget', limits, used: used() });
            const o = await this.gates.reach(this.opts.kernel, u.input, review);
            const modeStops = modePolicy(this.opts.mode?.() ?? 'review').stopAtGate;
            const stop = modeStops || budgetState(limits, used()).over;
            if ('card' in o) {
              gate ||= stop;
              if (!modeStops && stop) budgetGate ||= o.card.gate;
              emit({ type: 'gate', card: o.card });
            }
            emit({ type: 'tool', id: u.id, name: u.name, label: 'card' in o ? `reach_gate · ${o.card.gate}` : u.name, ok: 'card' in o, detail: 'card' in o ? `${o.card.spec.length} spec items, ${o.card.questions.length} open questions` : o.error });
            results.push({ type: 'tool_result', tool_use_id: u.id, content: 'card' in o ? `${o.text}\n${stop ? `The run stopped here${modeStops ? '' : ' (its budget was reached)'}; the user saw this card.` : GATE_GO_ON}` : o.error, ...('card' in o ? {} : { is_error: true }) });
            continue;
          }
          const r = await this.execTool(u.name, u.input);
          emit({ type: 'tool', id: u.id, name: u.name, label: r.label, ok: !r.isError, detail: r.detail });
          results.push({ type: 'tool_result', tool_use_id: u.id, content: truncate(r.content) + this.friction.hint(u.name, r.isError), ...(r.images?.length ? { images: r.images } : {}), ...(r.isError ? { is_error: true } : {}) });
        }
        if (question) {
          this.pending = { askId: question.id, otherResults: results };
          emit({ type: 'question', question: question.q.question, options: question.q.options });
          emit({ type: 'done', reason: 'question' });
          return;
        }
        if (gate) {
          this.pending = { otherResults: results };
          emit(budgetGate ? { type: 'done', reason: 'budget', message: `The run's budget was reached: stopped at the ${budgetGate} gate.` } : { type: 'done', reason: 'gate' });
          return;
        }
        this.messages.push({ role: 'user', content: results });
        if (signal?.aborted) return this.abort(emit);
        continue;
      }

      // The model considers itself done: verify. A drawing rule the layout itself breaks is not held
      // against it: there is no edit that fixes a layout bug.
      const after = await kernel.snapshot();
      const errors = after.diagnostics.filter(mustFix);
      if (errors.length && fixRounds < fixBudget) {
        fixRounds++;
        const message = formatVerification(errors);
        emit({ type: 'verify', round: fixRounds, errors: errors.length, message });
        this.messages.push({ role: 'user', content: [{ type: 'text', text: message }] });
        continue;
      }
      const fresh = errors.length ? [] : after.diagnostics.filter((x) => drawingWarning(x) && !before.has(findingKey(x)));
      if (fresh.length && !reviewed) {
        reviewed = true;
        const message = formatReview(fresh);
        emit({ type: 'verify', round: 0, errors: fresh.length, message, review: true });
        this.messages.push({ role: 'user', content: [{ type: 'text', text: message }] });
        continue;
      }
      emit({
        type: 'done',
        reason: 'complete',
        ...(errors.length ? { message: `${errors.length} error(s) remain after ${fixRounds} fix round(s).` } : {}),
      });
      return;
    }
  }

  private abort(emit: (e: AgentEvent) => void): void {
    this.closeDanglingToolUses('Aborted by the user.');
    emit({ type: 'done', reason: 'aborted' });
  }

  /** Keep the history valid: every tool_use needs a tool_result in the next user message. */
  private closeDanglingToolUses(reason: string): void {
    const last = this.messages.at(-1);
    if (last?.role !== 'assistant') return;
    const uses = last.content.filter((b) => b.type === 'tool_use') as Extract<Block, { type: 'tool_use' }>[];
    if (!uses.length) return;
    this.messages.push({ role: 'user', content: uses.map((u) => ({ type: 'tool_result', tool_use_id: u.id, content: reason, is_error: true })) });
  }

  private async execTool(name: string, input: unknown): Promise<ToolOutcome> {
    const { exec, kernel } = this.opts;
    try {
      const r = exec ? await exec(name, input) : ((await runKernelTool(kernel, name, input)) ?? unknownTool(name));
      if (name === TOOL_NAMES.edit && !r.isError) this.proposalStep = doingStep(this.plan);
      return r;
    } catch (e) {
      const msg = errorMessage(e);
      return { content: `Tool failed: ${msg}`, isError: true, label: name, detail: msg };
    }
  }
}

/** The effect line of a design_edit result (compactTx's JSON), else the result as it is. */
export function effectOf(content: string): string {
  try {
    return (JSON.parse(content) as { effects?: string[] }).effects?.join('; ') || content;
  } catch {
    return content;
  }
}

/** A drawing check's warning the agent can act on (a rule the layout follows itself is its bug, not the agent's). */
const drawingWarning = (x: Diagnostic) => x.code.startsWith('SCH.') && x.severity === 'warning' && !x.waivedBy && !LAYOUT_SCH_RULES.has(x.code);
const findingKey = (x: Diagnostic) => `${x.code} ${x.entities.join(',')}`;

function truncate(s: string): string {
  return s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}… [truncated; query more specifically]` : s;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
