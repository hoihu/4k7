// scripts/check-commits.mjs: the subject rule, and the script run in a scratch git repository.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '../../../scripts/check-commits.mjs');
const { subjectProblem } = (await import(pathToFileURL(script).href)) as { subjectProblem: (s: string) => string | null };

const accepted = [
  'Docs: drop CLAUDE.md lines that restate the code',
  'Dev tooling: test that package-lock.json carries package.json\'s version',
  'Agent: record the calculator call behind a value',
  'Spec: answer the agent\'s queued questions in the Spec tab',
  'Inspector: a Why section for the selected part',
  'Checks: flag USB D+ and D- crossed between a connector and the chip',
  'Eval: seeded faults 16 to 20, completing the twenty',
  'Layout: vias in pads stay open unless someone asks for them filled and capped',
  'Fab files: ask the fab to fill and cap the vias in pads',
  'Gerber viewer: mark every file-check finding at its spot, and list the holes\' in view_gerbers',
  'Planes: join their own vias solid, like KiCad; pads keep thermal reliefs',
  'Combined BOM: list each cable and wire mate as a line after the parts',
  'CI: retrigger (flaky test)',
  'Version 0.6.1',
  'Version 1.0.0-rc.1',
];
const rejected = [
  'Retrigger CI',
  'ci: retrigger',
  'Add SEM.USB_DP_DM: warn',
  'design_query explain { value }: x',
  'Layout: fix.',
  'Layout:',
  'Layout: ',
  'layout: lower case',
  'fixed stuff',
  'Version 0.6',
];

describe('subjectProblem', () => {
  it.each(accepted)('accepts %s', (s) => expect(subjectProblem(s)).toBeNull());
  it.each(rejected)('rejects %s', (s) => expect(subjectProblem(s)).not.toBeNull());
});

describe('check-commits.mjs in a git repository', () => {
  let dir = '';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (subject: string) => git('commit', '-q', '--allow-empty', '-m', subject);
  const run = (): { out: string; code: number } => {
    try {
      return { out: execFileSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }), code: 0 };
    } catch (e) {
      const err = e as { stdout: string; stderr: string; status: number };
      return { out: err.stdout + err.stderr, code: err.status };
    }
  };
  /** A repository with one commit on main, recorded as origin/main, and a branch checked out from it. */
  const setup = (withOrigin = true) => {
    dir = mkdtempSync(join(tmpdir(), 'commits-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    commit('Start: first commit');
    if (withOrigin) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'work');
  };
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('fails naming the bad commit and not the good one', () => {
    setup();
    commit('Board: round the corners');
    commit('Retrigger CI');
    const { out, code } = run();
    expect(code).toBe(1);
    expect(out).toMatch(/[0-9a-f]+ Retrigger CI/);
    expect(out).not.toContain('round the corners');
    expect(out).toContain('Reword with git rebase -i');
  });
  it('passes good commits, a free-form merge commit, and an empty range', () => {
    setup();
    expect(run().code).toBe(0);
    commit('Layout: keep tracks off the keep-out');
    git('checkout', '-q', 'main');
    commit('Docs: something on main');
    git('checkout', '-q', 'work');
    git('merge', '-q', '--no-edit', '-m', "Merge remote-tracking branch 'origin/main' into work", 'main');
    expect(run().code).toBe(0);
  });
  it('skips without origin/main', () => {
    setup(false);
    commit('fixed stuff');
    const { out, code } = run();
    expect(code).toBe(0);
    expect(out).toContain('skipped');
  });
});
