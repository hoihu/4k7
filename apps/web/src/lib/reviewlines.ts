import type { KernelState } from '@4k7/kernel';
import { proposedConstraints, type Design, type Diagnostic, type EditOp } from '@4k7/schema';
import { staleScopes } from '@4k7/agent';

/** One line of the Issues tab per review scope, with what its run cost. See docs/design/ui.md and reviewers.md §5. */
export interface ReviewLine {
  key: string;
  text: string;
  state: 'fresh' | 'stale' | 'missing';
  /** On a design of several boards: the boards its parts are on, by name. */
  boards?: string[];
}

type Scope = KernelState['reviews'][number];

/** A scope's name as its line shows it ("Power in", "U1 datasheet"). */
export function scopeTitle(s: Scope): string {
  if ('block' in s && s.block) return s.block;
  if ('mate' in s && s.mate) return `Mate ${s.parts.join(' – ')}`;
  if ('loose' in s && s.loose) return 'Loose parts';
  if (s.kind === 'datasheet' && 'part' in s) return `${s.part} datasheet`;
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
    return { key: s.key, text: `${scopeTitle(s)}: ${what}${cost(s.cost)}`, state, ...(s.boards ? { boards: s.boards } : {}) };
  });
}

/** Why the Review button cannot run, or null: it runs on what the chat uses, its API or its coding agent (reviewers.md §5). */
export function reviewBlocked(provider: 'api' | 'agent', apiProblem: string | null, agentProblem: string | null): string | null {
  if (provider === 'agent') return agentProblem;
  return apiProblem ? `Needs an API key: set one up in Settings (${apiProblem}).` : null;
}

/**
 * Reviews scopes one after another, each by one run of the chat's coding agent on the server, which records it
 * (`run` resolves with the run's end). On abort the rest are not started and the scope then running is dropped:
 * the server records nothing for a run it stopped. As reviewStale does on an API, and without `keys` on the same
 * scopes: those stale or missing in the design (staleScopes), also before its first review.
 */
export async function reviewEach(keys: string[] | undefined, design: () => Design | Promise<Design>, run: (key: string) => Promise<{ ok: boolean; error?: string }>, signal: AbortSignal, onStart?: (key: string) => void): Promise<{ recorded: string[]; dropped?: string }> {
  const recorded: string[] = [];
  for (const key of keys ?? staleScopes(await design())) {
    if (signal.aborted) break;
    onStart?.(key);
    const done = await run(key);
    if (signal.aborted) return { recorded, dropped: key };
    if (!done.ok) throw new Error(done.error ?? 'the review run failed');
    recorded.push(key);
  }
  return { recorded };
}

/**
 * The transaction a finding's "Add constraint" applies: the constraints a reviewer proposed (its fix hints), left
 * pending for the user to accept or reject, never committed by the button; null on a finding without one. The ops
 * name their parts, so they keep to those parts' board (not the board shown). See docs/design/datasheet-reviewer.md §2.
 */
export function constraintChange(d: Pick<Diagnostic, 'fixHints'>): { summary: string; text: string; ops: EditOp[] } | null {
  const ops = proposedConstraints(d);
  if (!ops.length) return null;
  const what = (o: (typeof ops)[number]) => `${o.kind}(${o.a}, ${o.b}${o.pin ? `.${o.pin}` : ''})${o.max_mm ? ` ≤ ${o.max_mm} mm` : ''}${o.from ? `, ${o.from.part} datasheet p. ${o.from.page}` : ''}`;
  const text = ops.map(what).join('; ');
  return { summary: `Add constraint ${text}`, text, ops };
}
