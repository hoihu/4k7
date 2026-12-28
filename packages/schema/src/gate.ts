/**
 * Gates and the gate card: at each of five gates the agent stops and posts one card with the scorecard,
 * what changed since the last gate, every spec item's status, the open findings, its assumptions and the
 * questions waiting. One builder for the in-app agent, terminal agents and the chat.
 * See docs/design/agent-workflows.md §5.
 */
import { z } from 'zod';
import type { EditOp } from './ops.ts';
import type { DesignSummary, Diagnostic, Scorecard, SpecAnswer, SpecStatus } from './results.ts';

export const GATES = ['architecture', 'schematic', 'placement', 'routing', 'files'] as const;
export type GateName = (typeof GATES)[number];

export const ReachGateInput = z.object({
  gate: z
    .enum(GATES, { error: (iss) => `Unknown gate ${JSON.stringify(iss.input)}: one of ${GATES.join(', ')}` })
    .describe('architecture (blocks, power tree, main parts), schematic, placement, routing or files'),
});

/** The design state a card is built from: the turn's snapshot and get_scorecard. */
export interface GateState {
  summary: DesignSummary;
  diagnostics: Diagnostic[];
  spec?: SpecAnswer | null;
  scorecard: Scorecard;
}

/** The numbers the next gate compares with (run state, not part of the design). */
export interface GateSnapshot {
  gate: GateName;
  parts: number;
  nets: number;
  track_mm: number;
  vias: number;
  errors: number;
  warnings: number;
  verified: number;
  violated: number;
}

export interface GateCard {
  gate: GateName;
  scorecard: Scorecard;
  snapshot: GateSnapshot;
  /** Absent at the first gate; `changes` empty when nothing changed. */
  since?: { gate: GateName; changes: string[] };
  spec: { id: string; text: string; status: SpecStatus; assumed: boolean }[];
  assumptions: { id: string; text: string }[];
  questions: { id: string; question: string; options: string[]; default: string }[];
  /** Open errors and warnings and reviewers' findings (not waived), errors first; `shown` at most 10. */
  findings: { total: number; shown: string[] };
  /** The reviews run at this gate, from the schematic gate on (docs/design/reviewers.md §5). */
  review?: GateReview;
  /** Constraints reviewers proposed that are not in the ledger yet (docs/design/datasheet-reviewer.md §2); absent when none. */
  proposals?: number;
}

/** What a gate reviewed: each scope with its count of findings, those left (and why), the cost. Tokens absent: unknown. */
export interface GateReview {
  reviewed: { scope: string; findings: number }[];
  notReviewed: string[];
  stopped?: string;
  tokens?: number;
  ms: number;
}

const SNAPSHOT_LABELS: [Exclude<keyof GateSnapshot, 'gate'>, string, string?][] = [
  ['parts', 'parts'], ['nets', 'nets'], ['track_mm', 'track', ' mm'], ['vias', 'vias'],
  ['errors', 'errors'], ['warnings', 'warnings'], ['verified', 'spec verified'], ['violated', 'spec violated'],
];

/** The card at a gate, over all boards; `since`: the last gate's snapshot. */
export function gateCard(state: GateState, gate: GateName, since?: GateSnapshot, review?: GateReview): GateCard {
  const sc = state.scorecard;
  const sum = (k: 'errors' | 'warnings') => Object.values(sc.findings).reduce((n, f) => n + f[k], 0);
  const items = state.spec?.items ?? [];
  const snapshot: GateSnapshot = {
    gate,
    parts: state.summary.components.length,
    nets: state.summary.nets.length,
    track_mm: Math.round(sc.boards.reduce((n, b) => n + (b.track_mm ?? 0), 0)),
    vias: sc.boards.reduce((n, b) => n + (b.vias ?? 0), 0),
    errors: sum('errors'),
    warnings: sum('warnings'),
    verified: items.filter((i) => i.status === 'verified').length,
    violated: items.filter((i) => i.status === 'violated').length,
  };
  const proposals = state.diagnostics.filter((d) => !d.waivedBy && proposedConstraints(d).length).length;
  const open = state.diagnostics
    .filter((d) => !d.waivedBy && (d.severity === 'error' || d.severity === 'warning' || d.code.startsWith('REV.')))
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  return {
    gate,
    scorecard: sc,
    snapshot,
    ...(since
      ? { since: { gate: since.gate, changes: SNAPSHOT_LABELS.filter(([k]) => since[k] !== snapshot[k]).map(([k, label, unit = '']) => `${label} ${since[k]} → ${snapshot[k]}${unit}`) } }
      : {}),
    spec: items.map((i) => ({ id: i.id, text: i.text, status: i.status, assumed: i.assumed })),
    assumptions: items.filter((i) => i.assumed).map((i) => ({ id: i.id, text: i.text })),
    questions: items.filter((i) => i.assumed && i.asked).map((i) => ({ id: i.id, ...i.asked! })),
    findings: { total: open.length, shown: open.slice(0, 10).map((d) => `${d.code}${d.entities.length ? ` ${d.entities.join(',')}` : ''}: ${d.message}`) },
    ...(review ? { review } : {}),
    ...(proposals ? { proposals } : {}),
  };
}

/**
 * The constrain ops a finding proposes (a REV.DATASHEET finding's fix hint): what the Issues tab's "Add constraint"
 * applies as a changeset and the gate card counts. A finding whose constraint is in the ledger has none (the kernel
 * leaves it out). See docs/design/datasheet-reviewer.md §2.
 */
export function proposedConstraints(d: Pick<Diagnostic, 'fixHints'>): Extract<EditOp, { op: 'constrain' }>[] {
  return (d.fixHints ?? []).filter((h): h is Extract<EditOp, { op: 'constrain' }> => h.op === 'constrain');
}

/** "1 proposed constraint not yet accepted …", or nothing when none is waiting. */
export function proposalLine(c: GateCard): string[] {
  const n = c.proposals ?? 0;
  return n ? [`${plural(n, 'proposed constraint')} not yet accepted (Issues tab: Add constraint)`] : [];
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export const gateTitle = (c: GateCard) => `Gate ${GATES.indexOf(c.gate) + 1} of ${GATES.length}: ${c.gate}`;

/** The scorecard in one line: findings, parts and nets, each board. */
export function scoreLine(c: GateCard): string {
  const boards = c.scorecard.boards.map((b) => {
    const routing = b.routing === 'none' ? 'not routed' : b.routing === 'stale' ? 'routing out of date' : b.connections?.open ? `routed, ${b.connections.open} open` : 'routed';
    return `${b.name}: ${b.width_mm} × ${b.height_mm} mm, ${b.layers} layers, ${routing}`;
  });
  return [`${plural(c.snapshot.errors, 'error')}, ${plural(c.snapshot.warnings, 'warning')}`, `${c.snapshot.parts} parts, ${c.snapshot.nets} nets`, ...boards].join(' · ');
}

export function sinceLine(c: GateCard): string {
  if (!c.since) return 'First gate: nothing to compare with.';
  return `Since the ${c.since.gate} gate: ${c.since.changes.join(', ') || 'nothing changed'}`;
}

export function specLineOf(c: GateCard): string {
  if (!c.spec.length) return 'Spec: none written';
  const by = (['verified', 'violated', 'unverified', 'waived'] as const).map((s) => [s, c.spec.filter((i) => i.status === s).length] as const).filter(([, n]) => n);
  const assumed = c.spec.filter((i) => i.assumed).length;
  return `Spec: ${by.map(([s, n]) => `${n} ${s}`).join(', ')}${assumed ? ` (${assumed} assumed)` : ''}`;
}

const scopeName = (key: string) => (key === 'schematic:loose' ? 'Loose parts' : key.replace(/^schematic:(block:)?/, ''));

/** "Reviews since the last gate: 3 scopes, 1 finding, 14.2k tokens, 38 s", and the scopes left when it stopped. */
export function gateReviewLines(c: GateCard): string[] {
  const r = c.review;
  if (!r) return [];
  const n = r.reviewed.reduce((s, x) => s + x.findings, 0);
  const t = r.tokens === undefined ? 'tokens unknown' : r.tokens < 1000 ? `${r.tokens} tokens` : `${+(r.tokens / 1000).toFixed(1)}k tokens`;
  const head = r.reviewed.length || r.notReviewed.length ? `${plural(r.reviewed.length, 'scope')}, ${plural(n, 'finding')}, ${t}, ${+(r.ms / 1000).toFixed(1)} s` : 'none needed (every scope reviewed since it last changed)';
  const left = r.notReviewed.length ? [`Not reviewed${r.stopped ? ` (${r.stopped})` : ''}: ${r.notReviewed.map(scopeName).join(', ')}`] : [];
  return [`Reviews since the last gate: ${head}`, ...left];
}

export const questionLine = (q: GateCard['questions'][number]) => `"${q.question}" ${q.options.join(' | ')} (went on with ${q.default})`;

/** The card as text: what reach_gate answers the agent. */
export function gateText(c: GateCard): string {
  const section = (head: string, rows: string[]) => (rows.length ? [`${head}:`, ...rows.map((r) => `  ${r}`)] : [`${head}: none`]);
  return [
    gateTitle(c),
    `Scorecard: ${scoreLine(c)}`,
    sinceLine(c),
    specLineOf(c),
    ...c.spec.map((i) => `  ${i.id} ${i.status}${i.assumed ? ', assumed' : ''}: ${i.text}`),
    ...section('Assumptions', c.assumptions.map((a) => `${a.id} ${a.text}`)),
    ...section('Open questions', c.questions.map((q) => `${q.id} ${questionLine(q)}`)),
    ...gateReviewLines(c),
    ...proposalLine(c),
    ...section(`Open findings (${c.findings.total})`, [...c.findings.shown, ...(c.findings.total > c.findings.shown.length ? [`… ${c.findings.total - c.findings.shown.length} more (design_query get_diagnostics)`] : [])]),
  ].join('\n');
}
