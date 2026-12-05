// scripts/changelog.mjs --check on a copy of CHANGELOG.md with one mistake planted in ## Unreleased.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = join(import.meta.dirname, '../../..');
const script = join(repo, 'scripts/changelog.mjs');

/** Runs the check on the repository's files with `## Unreleased` replaced by `unreleased`; its output and exit code. */
function check(unreleased: string): { out: string; code: number } {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-'));
  mkdirSync(join(dir, 'site'));
  copyFileSync(join(repo, 'package.json'), join(dir, 'package.json'));
  copyFileSync(join(repo, 'site/changelog.html'), join(dir, 'site/changelog.html'));
  const md = readFileSync(join(repo, 'CHANGELOG.md'), 'utf8');
  const start = md.indexOf('## Unreleased');
  const end = md.search(/^## \d/m);
  writeFileSync(join(dir, 'CHANGELOG.md'), `${md.slice(0, start)}## Unreleased\n\n${unreleased}\n\n${md.slice(end)}`);
  try {
    const out = execFileSync(process.execPath, [script, '--check'], { env: { ...process.env, CHANGELOG_ROOT: dir }, stdio: 'pipe' });
    return { out: out.toString(), code: 0 };
  } catch (e) {
    const err = e as { stderr: Buffer; status: number };
    return { out: err.stderr.toString(), code: err.status };
  }
}

describe('changelog --check on ## Unreleased', () => {
  it('passes entries with a bold lead, continued on indented lines', () => {
    expect(check('### Schematic\n\n- **A thing changed.** Before it did not\n  and now it does.\n\n### Fixes\n\n- **A fix.** Since 0.7.0.').code).toBe(0);
  });
  it('fails a heading that appears twice', () => {
    expect(check('### Fixes\n\n- **A.** a\n\n### Fixes\n\n- **B.** b').out).toMatch(/"### Fixes" is already a heading in ## Unreleased/);
  });
  it('fails an entry without a bold lead', () => {
    expect(check('### Fixes\n\n- A fix without a lead.').out).toMatch(/starts with a bold lead sentence/);
  });
  it('fails a plain paragraph line', () => {
    expect(check('### Fixes\n\nSome paragraph.\n\n- **A.** a').out).toMatch(/has only "### <Area>" headings/);
  });
  it('fails an empty heading and an area without entries', () => {
    expect(check('### \n\n- **A.** a').out).toMatch(/names its area/);
    expect(check('### Fixes\n\n### Layout\n\n- **A.** a').out).toMatch(/needs at least one "- " entry/);
  });
});
