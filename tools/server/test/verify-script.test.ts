// `npm run verify` (package.json) runs every code check of CI's `check` job; this test notices when CI gains one it lacks.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const repo = join(import.meta.dirname, '../../..');

/** Steps of the `check` job that verify leaves to CI: installing, and the checks of the built package. */
const ciOnly = [/^npm ci$/, /^sudo apt-get /, /dist/, /^npm run check:package$/];

/** The `- run:` commands of the `check` job in ci.yml. */
function checkJobCommands(): string[] {
  const lines = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {2}check:\s*$/.test(l));
  expect(start, 'ci.yml has no `check` job').toBeGreaterThanOrEqual(0);
  const commands: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) break; // the next job
    const m = /^\s*- run:\s*(.+?)\s*$/.exec(line);
    if (m?.[1]) commands.push(m[1].replace(/^(["'])(.*)\1$/, '$2'));
  }
  return commands;
}

it('npm run verify runs every code check of the CI check job', () => {
  const verify: string = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).scripts.verify;
  const steps = verify.split('&&').map((s) => s.trim());
  const codeChecks = checkJobCommands().filter((c) => !ciOnly.some((re) => re.test(c)));
  expect(codeChecks).toContain('npm run typecheck');
  for (const command of codeChecks) {
    expect(steps, `CI's check job runs \`${command}\` but \`npm run verify\` does not: add it to "verify" in package.json`).toContain(command);
  }
});
