/**
 * Seeded faults (ROADMAP Q6): a golden design with one fault planted by ordinary ops, and whether a
 * check finds it. See docs/design/seeded-faults.md.
 */
import { readFileSync } from 'node:fs';
import type { Design, Diagnostic, EditOp } from '@4k7/schema';
import { boardList, Kernel } from '@4k7/kernel';
import type { EvalTask } from './run.ts';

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
  expect: { codes: string[]; result: 'found' | 'missed'; why?: string };
}

export interface FaultScore {
  id: string;
  expected: string[];
  /** 'found by a check' when a new error or warning with an expected code names the planted entity. */
  check: 'found' | 'missed';
  /** Reviewers are not run yet (ROADMAP A3). */
  reviewer: 'not run';
  /** The codes of every new error or warning the fault brought, matched or not. */
  new_codes: string[];
}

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
  return [...kernel.diagnostics(), ...own].filter((d) => d.severity !== 'info' && !d.waivedBy);
};
const key = (d: Diagnostic) => `${d.code}|${d.entities.join(',')}`;
const names = (d: Diagnostic, at: string[]) =>
  !d.entities.length || d.entities.some((e) => at.some((a) => e === a || e.startsWith(`${a}.`) || e === `net:${a}`));

export function scoreFault(fault: SeededFault): FaultScore {
  const kernel = solvedBase(fault.base, fault.layout);
  const before = new Set(findings(kernel).map(key));
  const r = kernel.transact({ summary: `plant ${fault.id}`, ops: fault.plant });
  if (r.status === 'rejected') throw new Error(`${fault.id}: planting was rejected: ${JSON.stringify(r)}`);
  const fresh = findings(kernel).filter((d) => !before.has(key(d)));
  const hit = fresh.some((d) => fault.expect.codes.includes(d.code) && names(d, fault.at ?? []));
  return { id: fault.id, expected: fault.expect.codes, check: hit ? 'found' : 'missed', reviewer: 'not run', new_codes: [...new Set(fresh.map((d) => d.code))] };
}

/** Errors and warnings on each distinct clean base (a base with a layout counts as another one): findings a correct design should not have. */
export function cleanFindings(faults: SeededFault[]): { base: string; codes: string[] }[] {
  const bases = new Map<string, SeededFault>();
  for (const f of faults) bases.set(`${f.base}|${JSON.stringify(f.layout ?? null)}`, bases.get(`${f.base}|${JSON.stringify(f.layout ?? null)}`) ?? f);
  return [...bases.values()].map((f) => {
    const kernel = solvedBase(f.base, f.layout);
    return { base: f.layout ? `${f.base} laid out` : f.base, codes: findings(kernel).map((d) => `${d.code} ${d.entities.join(',')}`) };
  });
}

/** The compact table `npm run eval:faults` prints. */
export function faultTable(scores: FaultScore[], clean: { base: string; codes: string[] }[]): string {
  const rows = [['fault', 'expected', 'check', 'reviewer', 'new findings'], ...scores.map((s) => [s.id, s.expected.join(' ') || '-', s.check, s.reviewer, s.new_codes.join(' ') || '-'])];
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd());
  const found = scores.filter((s) => s.check === 'found').length;
  const wrong = clean.reduce((n, c) => n + c.codes.length, 0);
  return [
    ...lines,
    '',
    `found by a check: ${found} of ${scores.length}; by a reviewer: not run; missed: ${scores.length - found}`,
    `findings on the clean originals: ${wrong}`,
    ...clean.filter((c) => c.codes.length).map((c) => `  ${c.base}: ${c.codes.join('; ')}`),
  ].join('\n');
}
