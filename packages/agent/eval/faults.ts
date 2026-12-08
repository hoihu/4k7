/**
 * Seeded faults (ROADMAP Q6): a golden design with one fault planted by ordinary ops, and whether a
 * check finds it. See docs/design/seeded-faults.md.
 */
import { readFileSync } from 'node:fs';
import type { Design, Diagnostic, EditOp } from '@4k7/schema';
import { boardList, Kernel } from '@4k7/kernel';
import { reviewScope, staleScopes, type RecordReviewOp } from '../src/review.ts';
import { runKernelTool, unknownTool } from '../src/tools.ts';
import type { Provider } from '../src/types.ts';
import { kernelPort, type EvalTask } from './run.ts';

/** One entry of `eval/faults/faults.json`. */
export interface SeededFault {
  id: string;
  /** A golden task in `eval/tasks/`: the base is its design with its scripted solution applied. */
  base: string;
  /** The fault in the user's words. */
  description: string;
  /** Ops that lay out the base's board(s) first (set_board, set_fab_profile, route …), as their own transaction: the clean original is the base laid out. */
  layout?: EditOp[];
  /** The ops that plant it, applied in one transaction on the solved base. */
  plant: EditOp[];
  /** The planted parts, pins or nets ("U3.SDA", "C1", "net:QSPI_SS"): a finding that names entities must name one of these (or a pin of a part). */
  at?: string[];
  /** The codes that should catch it, and the result we get today ('missed': no check finds it; `why` says what is lacking). */
  expect: { codes: string[]; result: 'found' | 'missed'; why?: string; reviewer?: 'found' | 'missed' };
}

export interface FaultScore {
  id: string;
  expected: string[];
  /** 'found by a check' when a new error or warning with an expected code names the planted entity. */
  check: 'found' | 'missed';
  /** 'found by a reviewer' when a new REV.* finding names the planted entity (the same rule); 'not run' without a reviewer. */
  reviewer: 'found' | 'missed' | 'not run';
  /** The codes of every new error or warning the fault brought, matched or not. */
  new_codes: string[];
  /** With a reviewer: the scopes reviewed again after planting, the new REV.* findings ("code entities"), scored or not, and their cost. */
  review?: Reviewed;
}

/** Reviews of a design: how many scopes, the REV.* findings they left open, tokens (in, cache, out) and time. */
export interface Reviewed {
  scopes: number;
  findings: string[];
  /** null when a run did not report its tokens (a claude run without a result). */
  tokens: number | null;
  ms: number;
}

/** A reviewer for the eval: a model for each scope it reviews, on a fault's base (`fault` absent on the clean original); `stop` ends what it started. */
export type Reviewer = (on: { base: string; fault?: string; scope: string }) => Provider & { stop?: () => Promise<void> };


const tasks = new URL('./tasks/', import.meta.url);
const faultsFile = new URL('./faults/faults.json', import.meta.url);
const json = <T>(url: URL) => JSON.parse(readFileSync(url, 'utf8')) as T;

export const loadFaults = (): SeededFault[] => json<SeededFault[]>(faultsFile);

/**
 * A golden task's design with its scripted design_edit transactions applied, then `layout` if given: the
 * clean original. Each board is then routed where it asks to be and its copper kept, as the app does.
 */
export function solvedBase(base: string, layout?: EditOp[]): Kernel {
  const task = json<EvalTask>(new URL(base, tasks));
  const kernel = new Kernel(task.design ? json<Design>(new URL(task.design, tasks)) : undefined);
  for (const turn of task.script ?? [])
    for (const b of turn) {
      if (b.type !== 'tool_use' || b.name !== 'design_edit') continue;
      const r = kernel.transact(b.input);
      if (r.status === 'rejected') throw new Error(`${base}: its scripted solution was rejected`);
    }
  if (layout) {
    const r = kernel.transact({ summary: 'lay out the board', ops: layout });
    if (r.status === 'rejected') throw new Error(`${base}: its layout was rejected: ${JSON.stringify(r.rejection)}`);
    for (const { id } of boardList(kernel.draftDesign())) {
      const copper = kernel.board({}, id).newCopper;
      if (copper) kernel.keepCopper(copper);
    }
  }
  return kernel;
}

/** Open errors and warnings (not waived): the design's, and each board's own DRC (its shorts are in the design's already, as on the scorecard). */
export const findings = (kernel: Kernel): Diagnostic[] => {
  const own = boardList(kernel.draftDesign()).flatMap(({ id }) => kernel.board({}, id).diagnostics.filter((d) => d.code !== 'DRC.SHORT' && d.code !== 'DRC.CLEARANCE'));
  return [...kernel.diagnostics(), ...own].filter((d) => d.severity !== 'info' && !d.waivedBy && !isRev(d));
};
const key = (d: Diagnostic) => `${d.code}|${d.entities.join(',')}`;
const isRev = (d: Diagnostic) => d.code.startsWith('REV.');
const names = (d: Diagnostic, at: string[]) =>
  !d.entities.length || d.entities.some((e) => at.some((a) => e === a || e.startsWith(`${a}.`) || e === `net:${a}`));

export const scoreFault = (fault: SeededFault): FaultScore => scoreIn(fault, solvedBase(fault.base, fault.layout));

/** Plants the fault in the kernel of the clean original and scores the checks. */
function scoreIn(fault: SeededFault, kernel: Kernel): FaultScore {
  const before = new Set(findings(kernel).map(key));
  const r = kernel.transact({ summary: `plant ${fault.id}`, ops: fault.plant });
  if (r.status === 'rejected') throw new Error(`${fault.id}: planting was rejected: ${JSON.stringify(r)}`);
  const fresh = findings(kernel).filter((d) => !before.has(key(d)));
  const hit = fresh.some((d) => fault.expect.codes.includes(d.code) && names(d, fault.at ?? []));
  return { id: fault.id, expected: fault.expect.codes, check: hit ? 'found' : 'missed', reviewer: 'not run', new_codes: [...new Set(fresh.map((d) => d.code))] };
}

const baseKey = (f: SeededFault) => `${f.base}|${JSON.stringify(f.layout ?? null)}`;
const baseName = (f: SeededFault) => (f.layout ? `${f.base} laid out` : f.base);
const named = (d: Diagnostic) => `${d.code} ${d.entities.join(',')}`;

/** Errors and warnings on each distinct clean base (a base with a layout counts as another one): findings a correct design should not have. */
export function cleanFindings(faults: SeededFault[]): { base: string; codes: string[] }[] {
  const bases = new Map<string, SeededFault>();
  for (const f of faults) bases.set(baseKey(f), bases.get(baseKey(f)) ?? f);
  return [...bases.values()].map((f) => ({ base: baseName(f), codes: findings(solvedBase(f.base, f.layout)).map(named) }));
}

const doc = (name: string) => readFileSync(new URL(`../../../docs/design/${name}.md`, import.meta.url), 'utf8');
const TASK = { schematic: doc('review-schematic'), datasheet: doc('review-datasheet') };

/** Reviews the scopes that are stale or missing (all, on the clean original) and records them in one transaction. */
async function review(kernel: Kernel, reviewer: Reviewer, base: string, fault?: string): Promise<{ ops: RecordReviewOp[]; tokens: number | null; ms: number }> {
  const design = kernel.draftDesign();
  const port = kernelPort(kernel);
  const ops: RecordReviewOp[] = [];
  for (const key of staleScopes(design)) {
    const provider = reviewer({ base, scope: key, ...(fault ? { fault } : {}) });
    try {
      ops.push(await reviewScope(design, key, { provider, exec: async (name, input) => (await runKernelTool(port, name, input)) ?? unknownTool(name), task: TASK, diagnostics: kernel.diagnostics(), engine: 'eval' }));
    } finally {
      await provider.stop?.();
    }
  }
  record(kernel, ops);
  const t = (op: RecordReviewOp) => Object.values(op.cost?.tokens ?? {}).reduce((a, b) => a + b, 0);
  // a review counts no tokens only when its model reported none: unknown, not 0
  return { ops, tokens: ops.some((op) => !t(op)) ? null : ops.reduce((n, op) => n + t(op), 0), ms: ops.reduce((n, op) => n + (op.cost?.ms ?? 0), 0) };
}
function record(kernel: Kernel, ops: RecordReviewOp[]): void {
  const r = ops.length ? kernel.transact({ summary: 'record the reviews', ops }) : null;
  if (r?.status === 'rejected') throw new Error(`recording the reviews was rejected: ${JSON.stringify(r.rejection)}`);
}

/**
 * Scores the faults with a reviewer as well (docs/design/reviewers.md §7): each clean original is reviewed
 * once, scope by scope, and its REV.* findings are wrong ones; after planting, only the scopes whose
 * fingerprint changed are reviewed again.
 */
export async function reviewFaults(faults: SeededFault[], reviewer: Reviewer): Promise<{ scores: FaultScore[]; clean: (Reviewed & { base: string })[] }> {
  const clean = new Map<string, Reviewed & { base: string; ops: RecordReviewOp[] }>();
  const scores: FaultScore[] = [];
  for (const f of faults) {
    const kernel = solvedBase(f.base, f.layout);
    let c = clean.get(baseKey(f));
    if (c) record(kernel, c.ops);
    else {
      const r = await review(kernel, reviewer, f.base);
      clean.set(baseKey(f), (c = { base: baseName(f), scopes: r.ops.length, findings: kernel.diagnostics().filter(isRev).map(named), ...r }));
    }
    const before = new Set(kernel.diagnostics().filter(isRev).map(key));
    const score = scoreIn(f, kernel);
    const r = await review(kernel, reviewer, f.base, f.id);
    const fresh = kernel.diagnostics().filter((d) => isRev(d) && !before.has(key(d)));
    scores.push({ ...score, reviewer: fresh.some((d) => names(d, f.at ?? [])) ? 'found' : 'missed', review: { scopes: r.ops.length, findings: fresh.map(named), tokens: r.tokens, ms: r.ms } });
  }
  return { scores, clean: [...clean.values()].map(({ ops: _, ...c }) => c) };
}

/** The compact table `npm run eval:faults` prints. */
export function faultTable(scores: FaultScore[], clean: { base: string; codes: string[] }[], reviews?: (Reviewed & { base: string })[]): string {
  const rows = [['fault', 'expected', 'check', 'reviewer', 'new findings'], ...scores.map((s) => [s.id, s.expected.join(' ') || '-', s.check, s.reviewer, s.new_codes.join(' ') || '-'])];
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd());
  const found = scores.filter((s) => s.check === 'found').length;
  const byReviewer = reviews ? `${scores.filter((s) => s.reviewer === 'found').length} of ${scores.length}` : 'not run';
  const missed = scores.filter((s) => s.check !== 'found' && s.reviewer !== 'found').length;
  const wrong = clean.reduce((n, c) => n + c.codes.length, 0);
  const cost = (r: Reviewed) => `${r.scopes} scopes, ${r.tokens === null ? 'unknown' : `${(r.tokens / 1000).toFixed(1)}k`} tokens, ${(r.ms / 1000).toFixed(1)} s`;
  const all = [...(reviews ?? []), ...scores.flatMap((s) => (s.review ? [s.review] : []))];
  const total = all.reduce<Reviewed>((t, r) => ({ scopes: t.scopes + r.scopes, findings: [], tokens: t.tokens === null || r.tokens === null ? null : t.tokens + r.tokens, ms: t.ms + r.ms }), { scopes: 0, findings: [], tokens: 0, ms: 0 });
  return [
    ...lines,
    '',
    `found by a check: ${found} of ${scores.length}; by a reviewer: ${byReviewer}; missed: ${missed}`,
    `findings on the clean originals: ${wrong}`,
    ...clean.filter((c) => c.codes.length).map((c) => `  ${c.base}: ${c.codes.join('; ')}`),
    ...(reviews
      ? [
          `reviewer findings on the clean originals: ${reviews.reduce((n, r) => n + r.findings.length, 0)}`,
          ...reviews.filter((r) => r.findings.length).map((r) => `  ${r.base}: ${r.findings.join('; ')}`),
          'reviews after planting:',
          ...scores.flatMap((s) => (s.review ? [`  ${s.id}: ${cost(s.review)}${s.review.findings.length ? `: ${s.review.findings.join('; ')}` : ''}`] : [])),
          `reviews: ${cost(total)} in total`,
        ]
      : []),
  ].join('\n');
}
