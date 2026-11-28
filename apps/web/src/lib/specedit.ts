/**
 * The user's own edits in the inspector's Spec tab, as the ops the app sends through userEdit (so they are
 * undoable and in History like any edit of the user's): add an item (text only, unverified: the agent gives
 * it verifiers on its next turn), change an item's text (its verifiers stay), remove an item. A new item has
 * no id in the op: specify without id adds one and the kernel gives it a fresh id. See docs/design/spec.md §7.
 */
import type { EditOp } from '@4k7/schema';

export type SpecAction = { kind: 'add'; text: string } | { kind: 'edit'; id: string; text: string; was: string } | { kind: 'remove'; id: string; was: string };

/** What to send for an action; an error to show for text that cannot be an item; null when nothing changed. */
export function specEdit(a: SpecAction): { summary: string; ops: EditOp[] } | { error: string } | null {
  if (a.kind === 'remove') return { summary: `Spec: remove "${a.was}"`, ops: [{ op: 'remove_spec', id: a.id }] };
  const text = a.text.trim();
  if (text.length < 3) return { error: 'Write what the product must do: one statement that can be true or false.' };
  if (a.kind === 'add') return { summary: `Spec: add "${text}"`, ops: [{ op: 'specify', text }] };
  if (text === a.was.trim()) return null;
  return { summary: `Spec: "${a.was}" → "${text}"`, ops: [{ op: 'specify', id: a.id, text }] };
}
