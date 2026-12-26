import { describe, expect, it } from 'vitest';
import type { GateCard, Scorecard } from '@4k7/schema';
import { gateView } from '../src/lib/gatecard.ts';

const board = (name: string, routing: 'none' | 'done') => ({
  id: name, name, width_mm: 50, height_mm: 40, size_by: 'user' as const, layers: 2, parts: { top: 3, bottom: 0 }, routing,
  ...(routing === 'done' ? { connections: { nets: 4, routed: 4, open: 0 }, track_mm: 120, vias: 3 } : {}),
});
const scorecard: Scorecard = {
  findings: { ERC: { errors: 1, warnings: 2, infos: 0 } }, waived: 0, unknown: {},
  ledger: { hard: 0, soft: 0, violated: 0 }, parts: { fitted: 6, dnp: 0, cards: 4 },
  power: { rails: 2, over: 0, unknown: 0, hot: { count: 0 } },
  boards: [board('Main', 'done'), board('LED board', 'none')],
};
const card: GateCard = {
  gate: 'placement',
  scorecard,
  snapshot: { gate: 'placement', parts: 6, nets: 5, track_mm: 120, vias: 3, errors: 1, warnings: 2, verified: 1, violated: 0 },
  since: { gate: 'schematic', changes: ['parts 4 → 6', 'track 0 → 120 mm'] },
  spec: [
    { id: 's1', text: 'Runs from 12 V', status: 'verified', assumed: false },
    { id: 's2', text: '0603 caps', status: 'unverified', assumed: true },
  ],
  assumptions: [{ id: 's2', text: '0603 caps' }],
  questions: [{ id: 's2', question: 'Which package?', options: ['0402', '0603'], default: '0603' }],
  findings: { total: 3, shown: ['ERC.X U1: one', 'ERC.Y U2: two', 'ERC.Y U3: three'] },
};

describe('the gate card in the chat', () => {
  it('formats a card read-only: gate, scorecard, changes, spec, assumptions, questions, findings', () => {
    const v = gateView(card);
    expect(v.title).toBe('Gate 3 of 5: placement');
    expect(v.score).toBe('1 error, 2 warnings · 6 parts, 5 nets · Main: 50 × 40 mm, 2 layers, routed · LED board: 50 × 40 mm, 2 layers, not routed');
    expect(v.since).toBe('Since the schematic gate: parts 4 → 6, track 0 → 120 mm');
    expect(v.spec).toBe('Spec: 1 verified, 1 unverified (1 assumed)');
    expect(v.items).toEqual([
      { id: 's1', text: 'Runs from 12 V', status: 'verified', assumed: false },
      { id: 's2', text: '0603 caps', status: 'unverified', assumed: true },
    ]);
    expect(v.assumptions).toEqual(['0603 caps']);
    expect(v.questions).toEqual(['"Which package?" 0402 | 0603 (went on with 0603)']);
    expect(v.findings).toBe('3 open findings');
  });

  it('says so at the first gate and when nothing is open', () => {
    const v = gateView({ ...card, gate: 'architecture', since: undefined, spec: [], assumptions: [], questions: [], findings: { total: 0, shown: [] } });
    expect(v.title).toBe('Gate 1 of 5: architecture');
    expect(v.since).toBe('First gate: nothing to compare with.');
    expect(v.spec).toBe('Spec: none written');
    expect(v.findings).toBe('No open findings');
  });

  it('shows the reviews at the gate: their cost, tokens unknown when not counted, and the scopes left', () => {
    const v = gateView({ ...card, review: { reviewed: [{ scope: 'schematic:block:Power in', findings: 2 }], notReviewed: ['schematic:block:LEDs', 'schematic:mate:m_1'], stopped: "the run's budget ran out", ms: 38_000 } });
    expect(v.review).toEqual(['Reviews since the last gate: 1 scope, 2 findings, tokens unknown, 38 s', "Not reviewed (the run's budget ran out): LEDs, mate:m_1"]);
    expect(v.shown).toEqual(card.findings.shown);
    expect(gateView(card).review).toEqual([]);
  });

  it('counts the constraints reviewers proposed that are not accepted yet, and says nothing when none are', () => {
    expect(gateView({ ...card, proposals: 2 }).proposals).toEqual(['2 proposed constraints not yet accepted (Issues tab: Add constraint)']);
    expect(gateView({ ...card, proposals: 1 }).proposals).toEqual(['1 proposed constraint not yet accepted (Issues tab: Add constraint)']);
    expect(gateView(card).proposals).toEqual([]);
  });
});
