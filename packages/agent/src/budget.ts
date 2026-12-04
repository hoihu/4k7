/**
 * The run budget: a limit in tokens and wall time per run of the in-app agent. At the limit the run
 * stops at the next gate; with no gate it stops at BUDGET_HARD times the limit. See docs/design/agent-workflows.md §5.
 */

/** The limits of a run; a missing, zero or non-number limit is none. */
export interface Budget {
  tokens?: number;
  seconds?: number;
}

/** What a run has used: tokens in (with the cache) and out, summed over its model calls, and seconds since it started. */
export interface BudgetUsed {
  tokens: number;
  seconds: number;
}

/** Where no gate comes, the run still ends at this multiple of the limit. */
export const BUDGET_HARD = 1.5;

const set = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** The share used of the tightest limit (0 without limits); over at 1, hard at BUDGET_HARD. */
export function budgetState(limits: Budget, used: BudgetUsed): { fraction: number; over: boolean; hard: boolean } {
  const shares = [set(limits.tokens) ? used.tokens / limits.tokens : 0, set(limits.seconds) ? used.seconds / limits.seconds : 0];
  const fraction = Math.max(...shares);
  return { fraction, over: fraction >= 1, hard: fraction >= BUDGET_HARD };
}

export function hasBudget(limits: Budget): boolean {
  return set(limits.tokens) || set(limits.seconds);
}

const k = (n: number) => (n >= 1000 ? `${+(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(Math.round(n)));

/** "Budget: 12.3k / 50k tokens · 3 / 20 min" ('' without limits). */
export function budgetLine(limits: Budget, used: BudgetUsed): string {
  const parts = [
    ...(set(limits.tokens) ? [`${k(used.tokens)} / ${k(limits.tokens)} tokens`] : []),
    ...(set(limits.seconds) ? [`${Math.floor(used.seconds / 60)} / ${+(limits.seconds / 60).toFixed(1)} min`] : []),
  ];
  return parts.length ? `Budget: ${parts.join(' · ')}` : '';
}
