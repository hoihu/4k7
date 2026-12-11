/**
 * The reminder to note what got in the way (app_feedback): at the third tool call of a run that
 * failed or was refused, once, the result the agent reads ends with it. An agent busy with its task
 * does not think of the note by itself; a run that goes smoothly is never reminded.
 * See docs/design/ai-loop.md §7.
 */
import { TOOL_NAMES } from '@4k7/schema';

/** Failed calls in a run before the reminder comes. */
export const FRICTION_AFTER = 3;

export const FRICTION_HINT =
  `[4k7] This is the third call of this run that failed or was refused. If 4k7 was in your way in any of them, rather than the call being wrong ` +
  `(a refusal that does not say what to change, an answer you could not act on, an op that is missing), note it with ${TOOL_NAMES.feedback}, one call per thing, and go on with the task.`;

export class Friction {
  #failed = 0;
  #said = false;

  /** A new run. */
  reset(): void {
    this.#failed = 0;
    this.#said = false;
  }

  /** What to add to a tool result the agent reads: the reminder at the run's third failure, else nothing. A note made by itself settles it. */
  hint(tool: string, isError: boolean): string {
    if (tool === TOOL_NAMES.feedback) {
      if (!isError) this.#said = true;
      return '';
    }
    if (!isError || this.#said || ++this.#failed < FRICTION_AFTER) return '';
    this.#said = true;
    return `\n\n${FRICTION_HINT}`;
  }
}
