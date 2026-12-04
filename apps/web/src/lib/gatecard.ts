/**
 * The gate card in the chat (reach_gate): read-only lines from the shared card. See docs/design/agent-workflows.md §5.
 */
import { gateTitle, questionLine, scoreLine, sinceLine, specLineOf, type GateCard } from '@4k7/schema';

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
  };
}
