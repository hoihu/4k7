/**
 * The agent's notes on 4k7 itself (the app_feedback tool): kept on this computer for every project
 * (~/.4k7/feedback), listed in Settings → Agent feedback, where the user copies them or opens a
 * GitHub issue from one. See docs/design/ai-loop.md §7.
 */
import { addFeedback, type AppFeedbackInput, type FeedbackNote, type FeedbackReport } from '@4k7/schema';
import { deleteFeedback, loadFeedback, saveFeedback } from './files.ts';

/** Newest report first. */
const sorted = (list: FeedbackNote[]) => [...list].sort((a, b) => (b.reports.at(-1)?.at ?? '').localeCompare(a.reports.at(-1)?.at ?? ''));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'note';

export class FeedbackLog {
  items = $state<FeedbackNote[]>([]);
  /** Notes a newer version of the app wrote; not loaded, left where they are. */
  newer = 0;

  async init() {
    const { items, newer } = await loadFeedback();
    this.newer = newer;
    // (notes made before the server answered stay)
    this.items = sorted([...this.items.filter((n) => !items.some((x) => x.id === n.id)), ...items]);
  }

  /**
   * Keep a note: a new one, or one more report on the note it repeats. It is in the list at once; a note
   * that could not be written to disk stays for this session, and the error is thrown for the caller to show.
   */
  async add(input: AppFeedbackInput, report: Omit<FeedbackReport, 'detail'>): Promise<FeedbackNote> {
    const note = addFeedback($state.snapshot(this.items) as FeedbackNote[], input, report, `${slug(input.title)}-${Date.now().toString(36)}`);
    this.items = sorted([...this.items.filter((n) => n.id !== note.id), note]);
    await saveFeedback(note);
    return note;
  }

  async remove(id: string) {
    this.items = this.items.filter((n) => n.id !== id);
    await deleteFeedback(id);
  }

  /** The user opened a GitHub issue from the note. */
  async issueOpened(id: string) {
    const note = this.items.find((n) => n.id === id);
    if (!note) return;
    const marked = { ...($state.snapshot(note) as FeedbackNote), issueAt: new Date().toISOString() };
    this.items = this.items.map((n) => (n.id === id ? marked : n));
    await saveFeedback(marked);
  }
}
