import type { GateCard, TrackedPlan, DesignSummary, Diagnostic, DiagnosticCounts, SpecAnswer, ToolDefinition, TransactionResult } from '@4k7/schema';
import type { SimAnswer, SimError } from '@4k7/kernel';
import type { Budget, BudgetUsed } from './budget.ts';

/** Provider-neutral conversation blocks. Assistant messages also keep the raw provider payload. */
export type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; images?: { data: string; mimeType: string }[]; is_error?: boolean };

export interface Message {
  role: 'user' | 'assistant';
  content: Block[];
  /** Exact provider content for assistant turns, replayed unchanged (thinking signatures). */
  raw?: unknown;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause_turn' | 'other';

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface StepRequest {
  system: string;
  tools: ToolDefinition[];
  messages: Message[];
  signal?: AbortSignal;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
}

export interface StepResult {
  content: Block[];
  raw?: unknown;
  stop: StopReason;
  usage?: Usage;
  /** Human-readable detail for refusals / errors. */
  detail?: string;
  /** Model that actually served the request (fallbacks may change it). */
  model?: string;
}

export interface Provider {
  readonly id: string;
  readonly label: string;
  step(req: StepRequest): Promise<StepResult>;
}

/** The agent talks to the kernel through this async port (a Web Worker in the app). */
export interface KernelPort {
  transact(tx: unknown): Promise<TransactionResult>;
  query(q: unknown): Promise<unknown>;
  /** The design state each turn starts from; spec is the kernel's state().spec (absent or null without a spec). */
  snapshot(): Promise<{ summary: DesignSummary; diagnostics: Diagnostic[]; counts: DiagnosticCounts; ledger: { id: string; text: string; strength: string }[]; spec?: SpecAnswer | null }>;
  /**
   * Routing asked for (a route op) and not yet kept with the design is finished and its copper kept, on
   * every board: where routing runs after the op returns (the app's board worker). A gate's card waits for it.
   */
  settle?(): Promise<void>;
  /**
   * The simulate tool: a bench (SimulateInput) built on the working copy and run on an engine, as the answer or
   * the error in the design's words. Absent where no engine is wired in. See docs/design/simulator.md §3.
   */
  simulate?(bench: unknown): Promise<SimAnswer | SimError>;
}

export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool'; id: string; name: string; label: string; ok: boolean; detail: string }
  | { type: 'verify'; round: number; errors: number; message: string; /** A look over the drawing (new SCH.* warnings), not errors to fix. */ review?: boolean }
  | { type: 'question'; question: string; options: string[] }
  | { type: 'plan'; plan: TrackedPlan }
  /** The agent reached a gate (reach_gate): its card; the run stops. */
  | { type: 'gate'; card: GateCard }
  | { type: 'usage'; usage: Usage; model?: string }
  /** The run's budget and what it has used, after each model call (only when a limit is set). */
  | { type: 'budget'; limits: Budget; used: BudgetUsed }
  | { type: 'done'; reason: 'complete' | 'question' | 'gate' | 'budget' | 'refusal' | 'max_tokens' | 'aborted' | 'error'; message?: string };
