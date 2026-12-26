/**
 * The gate card in the chat (reach_gate): read-only lines from the shared card. See docs/design/agent-workflows.md §5.
 */
import { gateReviewLines, gateTitle, proposalLine, questionLine, scoreLine, sinceLine, specLineOf, type GateCard } from '@4k7/schema';

export function gateView(c: GateCard) {
  const n = c.findings.total;
  return {
    title: gateTitle(c),
    score: scoreLine(c),
    since: sinceLine(c),
    spec: specLineOf(c),
    items: c.spec,
    assumptions: c.assumptions.map((a) => a.text),
    questions: c.questions.map(questionLine),
    findings: n ? `${n} open finding${n === 1 ? '' : 's'}` : 'No open findings',
    shown: c.findings.shown,
    /** The reviews at this gate and, when it stopped, the scopes not reviewed (reviewers.md §5). */
    review: gateReviewLines(c),
    /** The constraints reviewers proposed that the user has not accepted yet (datasheet-reviewer.md §2). */
    proposals: proposalLine(c),
  };
}
