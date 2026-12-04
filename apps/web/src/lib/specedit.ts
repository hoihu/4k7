/**
 * The user's own edits in the inspector's Spec tab, as the ops the app sends through userEdit (so they are
 * undoable and in History like any edit of the user's): add an item (text only, unverified: the agent gives
 * it verifiers on its next turn), change an item's text (its verifiers stay), remove an item, tick or untick
 * its manual verifier (specify done, which sets every manual verifier of the item: there is no op for one of
 * several), confirm an assumed item (specify with its id only: a user's specify makes the item theirs). A new
 * item has no id in the op: specify without id adds one and the kernel gives it a fresh id. Any user specify
 * of an assumed item confirms it, a tick too. Answering a queued question (an assumed item that carries the
 * agent's question) is the user's specify too, through answerQuestion (docs/design/agent-workflows.md §5). See
 * docs/design/spec.md §7.
 */
import { answerQuestion, type EditOp, type SpecAnswer, type SpecVerifier } from '@4k7/schema';

export type SpecAction =
  | { kind: 'add'; text: string }
  | { kind: 'edit'; id: string; text: string; was: string }
  | { kind: 'remove'; id: string; was: string }
  | { kind: 'tick'; id: string; was: string; verifier: SpecVerifier['kind']; done: boolean }
  | { kind: 'confirm'; id: string; was: string; assumed: boolean }
  | { kind: 'answer'; item: Pick<SpecAnswer['items'][number], 'id' | 'assumed' | 'asked'>; answer: string };

/** What to send for an action; an error to show for text that cannot be an item; null when nothing changed. */
export function specEdit(a: SpecAction): { summary: string; ops: EditOp[] } | { error: string } | null {
  if (a.kind === 'remove') return { summary: `Spec: remove "${a.was}"`, ops: [{ op: 'remove_spec', id: a.id }] };
  if (a.kind === 'tick') {
    if (a.verifier !== 'manual') return { error: 'Only a check by hand can be ticked: the others are worked out from the design.' };
    return { summary: a.done ? `Spec: ticked "${a.was}"` : `Spec: tick taken back on "${a.was}"`, ops: [{ op: 'specify', id: a.id, done: a.done }] };
  }
  if (a.kind === 'answer') return answerQuestion(a.item, a.answer);
  if (a.kind === 'confirm') return a.assumed ? { summary: `Spec: confirm "${a.was}"`, ops: [{ op: 'specify', id: a.id }] } : null;
  const text = a.text.trim();
  if (text.length < 3) return { error: 'Write what the product must do: one statement that can be true or false.' };
  if (a.kind === 'add') return { summary: `Spec: add "${text}"`, ops: [{ op: 'specify', text }] };
  if (text === a.was.trim()) return null;
  return { summary: `Spec: "${a.was}" → "${text}"`, ops: [{ op: 'specify', id: a.id, text }] };
}
