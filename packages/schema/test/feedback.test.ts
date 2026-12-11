import { describe, expect, it } from 'vitest';
import { AppFeedbackInput, FEEDBACK_REPORTS_KEPT, FEEDBACK_TOOL, MCP_INSTRUCTIONS, addFeedback, agentTools, feedbackFile, feedbackIssueUrl, feedbackMarkdown, ingestPrompt, ingestTools, reviewerTools, sameFeedback, type FeedbackNote } from '../src/index.ts';

const input = (over: Partial<AppFeedbackInput> = {}): AppFeedbackInput => ({
  title: 'route answers no path for a net without saying what blocks it',
  kind: 'unclear',
  area: 'routing',
  detail: 'Routing net SWDIO with design_edit route { nets: ["SWDIO"] } answered "no path". Nothing says which part or track is in the way.',
  ...over,
});
const report = (at = '2026-12-11T10:00:00.000Z') => ({ at, agent: 'Claude Code', version: '0.7.0', calls: ['ok · query · get_board: 12/14 nets routed', 'failed · edit · 1 ops · Route SWDIO: no path'] });

describe('app_feedback', () => {
  it('is a tool of every engine that designs, and of no reviewer', () => {
    for (const engine of ['app', 'chat', 'cli'] as const) {
      expect(agentTools(engine).filter((t) => t.name === 'app_feedback')).toEqual([FEEDBACK_TOOL]);
      expect(reviewerTools(engine).map((t) => t.name)).not.toContain('app_feedback');
    }
    expect([...(FEEDBACK_TOOL.input_schema as { required: string[] }).required].sort()).toEqual(['area', 'detail', 'kind', 'title']);
    // the guide every engine gets says when to use it
    expect(MCP_INSTRUCTIONS).toContain('note it with app_feedback');
  });

  it('is a tool of the datasheet importer too, worded for an import', () => {
    const tools = ingestTools();
    expect(tools.map((t) => t.name)).toEqual(['submit_part', 'app_feedback']);
    const note = tools[1]!;
    expect(note.input_schema).toEqual(FEEDBACK_TOOL.input_schema);
    expect(note.description).toContain('datasheet import');
    expect(note.description).not.toContain('router');
    expect(ingestPrompt()).toContain('the tools mcp__4k7__submit_part and mcp__4k7__app_feedback. Nothing else.');
    expect(ingestPrompt()).toContain('note it with mcp__4k7__app_feedback');
  });

  it('refuses a note that says too little', () => {
    expect(AppFeedbackInput.safeParse(input()).success).toBe(true);
    expect(AppFeedbackInput.safeParse(input({ title: 'router' })).success).toBe(false);
    expect(AppFeedbackInput.safeParse(input({ detail: 'it is bad' })).success).toBe(false);
    expect(AppFeedbackInput.safeParse({ ...input(), kind: 'rant' }).success).toBe(false);
  });

  it('takes two wordings of one annoyance for the same note, within an area', () => {
    const a = input();
    expect(sameFeedback(a, input({ title: 'Route answers "no path" for a net, without saying what blocks it.' }))).toBe(true);
    expect(sameFeedback(a, input({ title: 'route answers no path for a net and does not say what blocks it' }))).toBe(true);
    expect(sameFeedback(a, input({ title: 'get_board lists DRC errors without the coordinates of each' }))).toBe(false);
    expect(sameFeedback(a, input({ area: 'placement' }))).toBe(false);
  });

  it('adds a report to the note it repeats and keeps the newest few', () => {
    let notes: FeedbackNote[] = [];
    const add = (i: AppFeedbackInput, at: string) => {
      const n = addFeedback(notes, i, report(at), `id-${notes.length}`);
      notes = [...notes.filter((x) => x.id !== n.id), n];
      return n;
    };
    expect(add(input(), '2026-12-01T00:00:00.000Z')).toMatchObject({ id: 'id-0', count: 1, kind: 'unclear', area: 'routing' });
    for (let d = 2; d <= 7; d++) add(input({ detail: `Seen again on day ${d}, on another board with the same answer.` }), `2026-12-0${d}T00:00:00.000Z`);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ id: 'id-0', count: 7, title: input().title });
    expect(notes[0]!.reports).toHaveLength(FEEDBACK_REPORTS_KEPT);
    expect(notes[0]!.reports.at(-1)!.detail).toContain('day 7');
    expect(notes[0]!.reports[0]!.detail).toContain('day 3');
    add(input({ title: 'no op sets the width of one track segment', kind: 'missing' }), '2026-12-08T00:00:00.000Z');
    expect(notes.map((n) => n.count).sort()).toEqual([1, 7]);
  });

  it('writes a note as Markdown: the newest report, its tool calls, the earlier ones, who and when', () => {
    const first = addFeedback([], input(), report('2026-12-01T09:00:00.000Z'), 'a');
    const note = addFeedback([first], input({ detail: 'Again on a four-layer board: "no path" for a net with a free layer under it.' }), { ...report('2026-12-11T10:00:00.000Z'), agent: 'anthropic claude-opus' }, 'b');
    const md = feedbackMarkdown(note, { heading: true });
    expect(md.split('\n')[0]).toBe(`## ${input().title}`);
    expect(md).toContain('unclear, routing, noted twice.');
    expect(md).toContain('- failed · edit · 1 ops · Route SWDIO: no path');
    expect(md).toContain('Earlier (2026-12-01, Claude Code): Routing net SWDIO');
    expect(md.split('\n').at(-1)).toBe('4k7 0.7.0 · anthropic claude-opus · 2026-12-11');
    expect(md.indexOf('Again on a four-layer board')).toBeLessThan(md.indexOf('Earlier ('));

    const other = addFeedback([], input({ title: 'no op sets the width of one track segment', kind: 'missing' }), report(), 'c');
    const file = feedbackFile([other, note]);
    expect(file.startsWith('# ')).toBe(true);
    // the one noted most often comes first
    expect(file.indexOf(`## ${note.title}`)).toBeLessThan(file.indexOf(`## ${other.title}`));
  });

  it("opens GitHub's issue form with the note filled in, cut to what an address takes", () => {
    const note = addFeedback([], input(), report(), 'a');
    const url = new URL(feedbackIssueUrl(note));
    expect(url.origin + url.pathname).toBe('https://github.com/hoihu/4k7/issues/new');
    expect(url.searchParams.get('title')).toBe(note.title);
    expect(url.searchParams.get('body')).toBe(feedbackMarkdown(note));

    const long = addFeedback([], input({ detail: 'ä→ '.repeat(800) }), { ...report(), calls: Array.from({ length: 8 }, (_, i) => `ok · call ${i} ${'x'.repeat(200)}`) }, 'b');
    const cut = feedbackIssueUrl(long);
    expect(cut.length).toBeLessThanOrEqual(7000);
    expect(new URL(cut).searchParams.get('body')!.endsWith('[cut]')).toBe(true);
  });
});
