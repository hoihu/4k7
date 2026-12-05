// Lints the subjects of the commits on this branch that are not on origin/main (run by `npm run verify`).
//   node scripts/check-commits.mjs
// A subject is `<Area>: <what changed>` (CLAUDE.md, Conventions), or `Version x.y.z` for a release. Merge commits are
// exempt. The casing of <what changed> is not checked. The check only reads; it never rewrites a commit.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const AREA = /^[A-Z][A-Za-z0-9 ./&-]*: \S/;
const VERSION = /^Version \d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Why `subject` breaks the convention, or null when it keeps it. */
export function subjectProblem(subject) {
  if (VERSION.test(subject)) return null;
  if (!AREA.test(subject)) return 'not "<Area>: <what changed>" (Area starts with a capital and holds letters, digits, spaces, . / - &)';
  if (subject.trimEnd().endsWith('.')) return 'ends with a period';
  return null;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function main() {
  try {
    git('rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main');
  } catch {
    console.log('check-commits: skipped, there is no origin/main to compare with');
    return 0;
  }
  const base = git('merge-base', 'HEAD', 'origin/main');
  const log = git('log', '--no-merges', '--format=%h %s', `${base}..HEAD`);
  const bad = log ? log.split('\n').filter((line) => subjectProblem(line.slice(line.indexOf(' ') + 1))) : [];
  if (bad.length === 0) return 0;
  console.error('check-commits: these commit subjects are not "<Area>: <what changed>":');
  for (const line of bad) console.error(`  ${line}`);
  console.error(
    'Reword with git rebase -i or git commit --amend (unpushed commits only) to "<Area>: <what changed>", ' +
      'e.g. "Layout: keep tracks off the keep-out". Merge commits and "Version x.y.z" are exempt.',
  );
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exitCode = main();
