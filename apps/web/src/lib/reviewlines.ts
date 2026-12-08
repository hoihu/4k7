import type { KernelState } from '@4k7/kernel';

/** One line of the Issues tab per review scope, with what its run cost. See docs/design/ui.md and reviewers.md §5. */
export interface ReviewLine {
  key: string;
  text: string;
  state: 'fresh' | 'stale' | 'missing';
  /** On a design of several boards: the boards its parts are on, by name. */
  boards?: string[];
}

type Scope = KernelState['reviews'][number];

function title(s: Scope): string {
  if ('block' in s && s.block) return s.block;
  if ('mate' in s && s.mate) return `Mate ${s.parts.join(' – ')}`;
  if ('loose' in s && s.loose) return 'Loose parts';
  return 'Whole design';
}

function cost(c: Scope['cost']): string {
  if (!c) return '';
  const t = c.tokens ? c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite + c.tokens.output : undefined;
  const tokens = t === undefined ? 'tokens unknown' : t < 1000 ? `${t} tokens` : `${Math.round(t / 100) / 10}k tokens`;
  const s = c.ms < 10_000 ? Math.round(c.ms / 100) / 10 : Math.round(c.ms / 1000);
  return `, ${tokens}, ${s} s`;
}

/** The lines for the scopes of KernelState.reviews (empty while the design has no review record). */
export function reviewLines(scopes: KernelState['reviews']): ReviewLine[] {
  return scopes.map((s) => {
    const state = s.review as ReviewLine['state'];
    const n = s.findings ?? 0;
    const what = state === 'missing' ? 'not reviewed' : state === 'stale' ? 'not reviewed since it changed' : `reviewed, ${n === 0 ? 'nothing found' : n === 1 ? '1 finding' : `${n} findings`}`;
    return { key: s.key, text: `${title(s)}: ${what}${cost(s.cost)}`, state, ...(s.boards ? { boards: s.boards } : {}) };
  });
}

/** Why the Review button cannot run, or null: it runs on the API the chat uses (reviewers.md §5). */
export function reviewBlocked(provider: 'api' | 'agent', apiProblem: string | null): string | null {
  if (provider === 'agent') return 'Needs an API key; a review through your coding agent comes later.';
  return apiProblem ? `Needs an API key: set one up in Settings (${apiProblem}).` : null;
}
