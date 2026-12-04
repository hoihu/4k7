/**
 * reach_gate for every engine: the card of the design as it is now, compared with the last gate's
 * snapshot, which this keeps (run state, forgotten with the conversation). See docs/design/agent-workflows.md §5.
 */
import { ReachGateInput, gateCard, gateText, type GateCard, type GateSnapshot, type Scorecard } from '@4k7/schema';
import type { KernelPort } from './types.ts';

export class Gates {
  /** The last gate's numbers, which the next card's "changed since" is worked out from. */
  last: GateSnapshot | undefined;

  async reach(kernel: KernelPort, input: unknown): Promise<{ card: GateCard; text: string } | { error: string }> {
    const p = ReachGateInput.safeParse(input);
    if (!p.success) return { error: `Invalid input: ${p.error.issues.map((i) => i.message).join('; ')}` };
    const snap = await kernel.snapshot();
    const scorecard = (await kernel.query({ op: 'get_scorecard' })) as Scorecard;
    const card = gateCard({ ...snap, scorecard }, p.data.gate, this.last);
    this.last = card.snapshot;
    return { card, text: gateText(card) };
  }

  reset(): void {
    this.last = undefined;
  }
}
