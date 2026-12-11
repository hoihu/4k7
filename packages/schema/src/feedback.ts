/**
 * The agent's notes on 4k7 itself (the app_feedback tool): where the tool got in its way while it
 * worked on a design. They are kept on the user's computer and shown in Settings → Agent feedback;
 * nothing leaves it unless the user opens an issue from a note. See docs/design/ai-loop.md §7.
 */
import { z } from 'zod';

export const FEEDBACK_KINDS = ['bug', 'missing', 'unclear', 'slow', 'idea'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_AREAS = ['schematic', 'placement', 'routing', 'checks', 'parts', 'sourcing', 'fab', 'enclosure', 'tools', 'other'] as const;
export type FeedbackArea = (typeof FEEDBACK_AREAS)[number];

export const AppFeedbackInput = z.object({
  title: z
    .string()
    .trim()
    .min(8)
    .max(140)
    .describe('One line a developer of 4k7 understands without seeing this design: what got in your way, e.g. "route answers no path for a net between two pads 3 mm apart, without saying what blocks it"'),
  kind: z
    .enum(FEEDBACK_KINDS)
    .describe(
      'bug: 4k7 did something wrong (a wrong check, a broken drawing, a result that contradicts another). missing: there is no op or lookup for what you needed. ' +
        'unclear: a refusal, result or description you could not act on. slow: it worked, but took many calls, a workaround or a long wait. idea: it works, and would be better another way',
    ),
  area: z.enum(FEEDBACK_AREAS).describe('What it is about; tools: the tool descriptions, schemas and guides themselves'),
  detail: z
    .string()
    .trim()
    .min(20)
    .max(2500)
    .describe(
      'What you were doing, the call you made (the op and its arguments, shortened), what came back, and what would have helped: the answer, the op or the wording you wished for. ' +
        'Enough for a developer to see it again on another design',
    ),
});
export type AppFeedbackInput = z.infer<typeof AppFeedbackInput>;

/**
 * Where a note comes from, which the server adds to the call it forwards to the tab (`from`: the kind of
 * run, its McpMode). The agent does not give it: the tab reads it beside the note, 'ingest' being the
 * datasheet importer.
 */
export const FEEDBACK_FROM_IMPORT = 'ingest';

/** One time a note was made: what the agent wrote, and what the app adds (who, which version, the tool calls before it). */
export interface FeedbackReport {
  /** ISO time. */
  at: string;
  detail: string;
  /** Who noted it: the coding agent or the API and model. */
  agent: string;
  /** The app's version. */
  version: string;
  /** The tool calls before the note, oldest first: "ok · query · get_board: 12/14 nets routed". */
  calls: string[];
}

/** A note as it is kept: one per thing; noting it again adds a report. */
export interface FeedbackNote {
  id: string;
  title: string;
  kind: FeedbackKind;
  area: FeedbackArea;
  /** How often it was noted (reports keeps only the newest FEEDBACK_REPORTS_KEPT). */
  count: number;
  /** Oldest first. */
  reports: FeedbackReport[];
  /** When the user opened a GitHub issue from it (ISO time). */
  issueAt?: string;
}

export const FEEDBACK_REPORTS_KEPT = 5;
/** Where a note becomes an issue. */
export const FEEDBACK_ISSUES_URL = 'https://github.com/hoihu/4k7/issues/new';
/** A browser and GitHub take an address of about 8,000 characters; the issue's text is cut to fit. */
const ISSUE_URL_MAX = 7000;

/** Words that say nothing about what a title is about. */
const FILLER = new Set('the and for not does did doesn with without what which that this its are was has have had from into when where while why how any all can cannot could should would say says saying said tell tells telling than then but one'.split(' '));
const words = (title: string) => new Set((title.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((w) => !FILLER.has(w)));

/**
 * Whether two notes are about the same thing: the same area, and titles that share most of the words
 * that carry meaning (six in ten of the words of both together). The agent does not see earlier notes,
 * so it words the same annoyance a little differently each time.
 */
export function sameFeedback(a: Pick<FeedbackNote, 'title' | 'area'>, b: Pick<FeedbackNote, 'title' | 'area'>): boolean {
  if (a.area !== b.area) return false;
  const [x, y] = [words(a.title), words(b.title)];
  if (!x.size || !y.size) return a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared) >= 0.6;
}

/**
 * A note added to the ones kept: a new one, or one more report on the note it repeats (which keeps its
 * title and its newest reports). Returns the note to store; `notes` is not changed.
 */
export function addFeedback(notes: FeedbackNote[], input: AppFeedbackInput, report: Omit<FeedbackReport, 'detail'>, id: string): FeedbackNote {
  const r: FeedbackReport = { ...report, detail: input.detail };
  const known = notes.find((n) => sameFeedback(n, input));
  if (!known) return { id, title: input.title, kind: input.kind, area: input.area, count: 1, reports: [r] };
  return { ...known, count: known.count + 1, reports: [...known.reports, r].slice(-FEEDBACK_REPORTS_KEPT) };
}

const day = (iso: string) => iso.slice(0, 10);
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** A note as Markdown, for the clipboard and the issue: the newest report in full, the earlier ones after it. */
export function feedbackMarkdown(note: FeedbackNote, opts: { heading?: boolean } = {}): string {
  const last = note.reports.at(-1);
  const earlier = note.reports.slice(0, -1).reverse();
  const lines: string[] = [];
  if (opts.heading) lines.push(`## ${note.title}`, '');
  lines.push(`Noted by the agent while it worked on a design: ${note.kind}, ${note.area}, noted ${times(note.count)}.`, '');
  if (last) {
    lines.push(last.detail, '');
    if (last.calls.length) lines.push('The tool calls before it:', ...last.calls.map((c) => `- ${c}`), '');
  }
  for (const r of earlier) lines.push(`Earlier (${day(r.at)}, ${r.agent}): ${r.detail}`, '');
  if (last) lines.push(`4k7 ${last.version} · ${last.agent} · ${day(last.at)}`);
  return lines.join('\n').trim();
}

/** Every note as one Markdown text (the notes file a developer hands to a coding agent), most often noted first. */
export function feedbackFile(notes: FeedbackNote[]): string {
  const sorted = [...notes].sort((a, b) => b.count - a.count);
  return ['# What got in the agent\'s way in 4k7', '', ...sorted.flatMap((n) => [feedbackMarkdown(n, { heading: true }), ''])].join('\n').trim() + '\n';
}

/** The address that opens GitHub's new-issue form filled in with the note; the user reads and submits it there. */
export function feedbackIssueUrl(note: FeedbackNote): string {
  const url = (body: string) => `${FEEDBACK_ISSUES_URL}?${new URLSearchParams({ title: note.title, body, labels: 'agent-feedback' })}`;
  let body = feedbackMarkdown(note);
  // (cut by what the address has too much of; encoded text is longer than the text, so more than once)
  while (url(body).length > ISSUE_URL_MAX && body.length > 200) {
    const over = url(body).length - ISSUE_URL_MAX;
    body = `${body.slice(0, Math.max(200, body.length - Math.ceil(over / 2) - 20)).trimEnd()}\n\n[cut]`;
  }
  return url(body);
}
