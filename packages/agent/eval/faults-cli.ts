/**
 * Scores the seeded faults (eval/faults/faults.json) and prints a table: found by a check or missed.
 *
 *   npm run eval:faults
 *   npm run eval:faults -- [--faults <id>,<id>…] --reviewer claude [claude options, e.g. --model sonnet]
 *
 * With `--reviewer claude` each review is run by claude -p (CLAUDE_BIN, default claude on the PATH) and
 * spends on the user's model: by hand only, never in CI (docs/design/reviewers.md §7).
 * Exits 1 when a fault's check result is not the one it expects. See docs/design/seeded-faults.md.
 */
import { cleanFindings, faultTable, loadFaults, reviewFaults, scoreFault } from './faults.ts';
import { claudeReviewer, faultsArgs } from './review-claude.ts';

const args = faultsArgs(process.argv.slice(2));
if ('error' in args) {
  console.error(args.error);
  process.exit(2);
}
const faults = loadFaults().filter((f) => !args.only || args.only.includes(f.id));
if (args.only && faults.length !== args.only.length) {
  console.error(`unknown fault in --faults; the faults: ${loadFaults().map((f) => f.id).join(', ')}`);
  process.exit(2);
}
const { scores, clean } = args.claude ? await reviewFaults(faults, claudeReviewer(args.claude)) : { scores: faults.map(scoreFault), clean: undefined };
console.log(faultTable(scores, cleanFindings(faults), clean));
// a real reviewer's results are printed, never failed on: expect.reviewer is the scripted reviewer's
process.exit(scores.every((s, i) => s.check === faults[i]!.expect.result) ? 0 : 1);
