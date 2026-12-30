/**
 * A reviewer's finding and its evidence: what a read-only reviewer run reports, checked at the
 * boundary by the kernel (checkFinding). See docs/design/reviewers.md §2.
 */
import { z } from 'zod';
import { QueryOp } from './ops.ts';
import { CalcCall, TOOL_NAMES, agentTools, schemaOf, type AgentEngine, type ToolDefinition } from './tools.ts';

/** The query ops a reviewer may not use: they compute a lot, read other projects or depend on the session (get_diff). */
export const REVIEW_QUERY_EXCLUDED = ['try_placements', 'suggest_moves', 'list_blocks', 'get_diff'] as const satisfies readonly QueryOp['op'][];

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
  /** REV.DATASHEET only: a constraint the finding proposes, turned into a fix hint, never written. See docs/design/datasheet-reviewer.md §2. */
  constraint: z
    .object({
      kind: z.literal('near'),
      a: z.string().min(1).describe('The part to keep close ("C1"); it has a pin on the pin\'s net'),
      b: z.string().min(1).describe('The IC this review reads the datasheet of ("U1")'),
      pin: z.string().min(1).describe('A pin of b ("VIN" or its number)'),
      max_mm: z.number().describe('The datasheet\'s distance in mm, more than 0 and at most 50; "as close as possible" with no number: 3'),
      quote: z.string().trim().min(1).max(300).optional().describe('The datasheet\'s sentence, word for word'),
    })
    .optional()
    .describe('Datasheet reviews only, for layout advice that names a part and a distance to a pin of the IC: proposed to the user as a near constraint, with the page of the datasheet evidence on b'),
});
export type FindingInput = z.infer<typeof FindingInput>;

export const ReviewFinding = FindingInput.extend({
  /** REV.<KIND>: the reviewer's kind, REV.SCHEMATIC first. */
  code: z.string().regex(/^REV\.[A-Z_]+$/),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/** A reviewer run as the design keeps it, by scope key (Design.reviews). See docs/design/reviewers.md §3. */
export interface ReviewRecord {
  kind: 'schematic' | 'datasheet';
  /** What was reviewed: a block by title, a mate by id, the loose parts, the whole design, or one IC by component id (datasheet). */
  scope: { block: string } | { mate: string } | { loose: true } | { design: true } | { part: string };
  /** The scope's fingerprint when the run started: the record is fresh while it is the scope's now. */
  fingerprint: string;
  findings: ReviewFinding[];
  /** What the run cost, when known; tokens absent: unknown (an external agent, reviewers.md §9 question 6). */
  cost?: { tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number }; ms: number; engine: 'app' | 'chat' | 'cli' | 'eval' };
  model?: string;
}

/** The tools a reviewer reads with: design_query (without the excluded ops), calc, read_datasheet and the pictures. */
const REVIEW_READ_TOOLS: string[] = [TOOL_NAMES.query, TOOL_NAMES.calc, TOOL_NAMES.datasheet, TOOL_NAMES.image, TOOL_NAMES.boardImage];

/**
 * A reviewer run's tools (docs/design/reviewers.md §2): the read-only design tools as agentTools gives
 * them for the engine, design_query without REVIEW_QUERY_EXCLUDED, and report_finding. Nothing that edits.
 */
export function reviewerTools(engine: AgentEngine): ToolDefinition[] {
  const excluded = REVIEW_QUERY_EXCLUDED as readonly string[];
  const queries = z.discriminatedUnion('op', QueryOp.options.filter((o) => !excluded.includes(o.shape.op.value)) as unknown as [typeof QueryOp.options[number]]);
  return [
    ...agentTools(engine)
      .filter((t) => REVIEW_READ_TOOLS.includes(t.name))
      .map((t) => (t.name === TOOL_NAMES.query ? { ...t, input_schema: schemaOf(queries) } : t)),
    {
      name: TOOL_NAMES.reportFinding,
      description:
        'Report one finding of this review: severity (warning or info), a message of one to three sentences (what is wrong and what follows from it), ' +
        'the entities it is about ("U1", "U1.VSNS", "net:FB"; at least one in the scope) and the evidence: datasheet pages, design_query and calc calls and ' +
        'pictures this run read, ran or was shown, exactly as called. Answers recorded, or a refusal that says what to fix.',
      input_schema: schemaOf(FindingInput),
    },
  ];
}
