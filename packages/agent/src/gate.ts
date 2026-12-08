/**
 * reach_gate for every engine: the card of the design as it is now, compared with the last gate's
 * snapshot, which this keeps (run state, forgotten with the conversation). See docs/design/agent-workflows.md §5.
 */
import { ReachGateInput, gateCard, gateText, mustFix, type Diagnostic, type GateCard, type GateReview, type GateSnapshot, type Scorecard } from '@4k7/schema';
import type { KernelPort } from './types.ts';

export class Gates {
  /** The last gate's numbers, which the next card's "changed since" is worked out from. */
  last: GateSnapshot | undefined;

  async reach(kernel: KernelPort, input: unknown, review?: GateReview): Promise<{ card: GateCard; text: string } | { error: string }> {
    const p = ReachGateInput.safeParse(input);
    if (!p.success) return { error: `Invalid input: ${p.error.issues.map((i) => i.message).join('; ')}` };
    // the routing a route op asked for, so the card does not say "not routed" while it runs
    await kernel.settle?.();
    const snap = await kernel.snapshot();
    const scorecard = (await kernel.query({ op: 'get_scorecard' })) as Scorecard;
    const card = gateCard({ ...snap, scorecard }, p.data.gate, this.last, review);
    this.last = card.snapshot;
    return { card, text: gateText(card) };
  }

  reset(): void {
    this.last = undefined;
  }
}

/** The user's autonomy: Review waits for them on each changeset; Gates commits clean changesets and stops at each gate; Auto commits and runs on through the gates. */
export type Mode = 'review' | 'gates' | 'auto';
export const MODES: readonly Mode[] = ['review', 'gates', 'auto'];

/** What a mode lets the agent do by itself. A value no version wrote is taken as Review. */
export function modePolicy(mode: Mode): { autoCommit: boolean; stopAtGate: boolean } {
  return { autoCommit: mode === 'gates' || mode === 'auto', stopAtGate: mode !== 'auto' };
}

/** Whether a changeset commits without the user: the mode commits by itself and no finding must be fixed. */
export function autoCommits(mode: Mode, diagnostics: readonly Diagnostic[]): boolean {
  return modePolicy(mode).autoCommit && !diagnostics.some(mustFix);
}

/** Said after the card where the mode goes on past a gate (Auto). */
export const GATE_GO_ON = 'The user saw this card. Autonomy is Auto: do not wait, go on with the next gate\'s work.';
