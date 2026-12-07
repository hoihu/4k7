/**
 * A reviewer's finding and its evidence: what a read-only reviewer run reports, checked at the
 * boundary by the kernel (checkFinding). See docs/design/reviewers.md §2.
 */
import { z } from 'zod';
import { QueryOp } from './ops.ts';
import { CalcCall } from './tools.ts';

/** The query ops a reviewer may not use: they compute a lot or read other projects. */
export const REVIEW_QUERY_EXCLUDED = ['try_placements', 'suggest_moves', 'list_blocks'] as const satisfies readonly QueryOp['op'][];

export const Evidence = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('datasheet'), part: z.string().min(1).describe('A component of the design ("U1")'), page: z.number().int().positive() }).describe('A page of a fitted part\'s datasheet, read with read_datasheet'),
  z.object({ kind: z.literal('query'), query: QueryOp }).describe('A design_query the app can run again'),
  z.object({ kind: z.literal('calc'), call: CalcCall, result: z.record(z.string(), z.unknown()).optional() }).describe('A calc call; the result kept is the one the run got'),
  z.object({ kind: z.literal('picture'), tool: z.enum(['get_schematic_image', 'get_board_image']), input: z.record(z.string(), z.unknown()) }).describe('A picture the run was shown'),
]);
export type Evidence = z.infer<typeof Evidence>;

/** What the model reports (report_finding); the run sets the code. */
export const FindingInput = z.object({
  /** A reviewer reports warning or info, never error: errors are the kernel's. */
  severity: z.enum(['warning', 'info']),
  message: z.string().trim().min(1).max(400).describe('One to three sentences: what is wrong and what follows from it'),
  entities: z.array(z.string().min(1)).min(1).describe('What it is about: "U1", "U1.GPIO9", "net:LED"'),
  evidence: z.array(Evidence).min(1).describe('Why it is so'),
});
export type FindingInput = z.infer<typeof FindingInput>;

export const ReviewFinding = FindingInput.extend({
  /** REV.<KIND>: the reviewer's kind, REV.SCHEMATIC first. */
  code: z.string().regex(/^REV\.[A-Z_]+$/),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/** A reviewer run as the design keeps it, by scope key (Design.reviews). See docs/design/reviewers.md §3. */
export interface ReviewRecord {
  kind: 'schematic';
  /** What was reviewed: a block by title, a mate by id, the loose parts, or the whole design. */
  scope: { block: string } | { mate: string } | { loose: true } | { design: true };
  /** The scope's fingerprint when the run started: the record is fresh while it is the scope's now. */
  fingerprint: string;
  findings: ReviewFinding[];
  /** What the run cost, when known. */
  cost?: { tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }; ms: number; engine: 'app' | 'chat' | 'cli' | 'eval' };
  model?: string;
}
