/**
 * Scores the seeded faults (eval/faults/faults.json) and prints a table: found by a check or missed.
 *
 *   npm run eval:faults
 *
 * Exits 1 when a fault's result is not the one it expects. See docs/design/seeded-faults.md.
 */
import { cleanFindings, faultTable, loadFaults, scoreFault } from './faults.ts';

const faults = loadFaults();
const scores = faults.map(scoreFault);
console.log(faultTable(scores, cleanFindings(faults)));
process.exit(scores.every((s, i) => s.check === faults[i]!.expect.result) ? 0 : 1);
