// scripts/check-changelog-bullet.mjs: which paths are product code, and the script run in a scratch git repository.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '../../../scripts/check-changelog-bullet.mjs');
const { isProduct, unreleasedSection } = (await import(pathToFileURL(script).href)) as {
  isProduct: (p: string) => boolean;
  unreleasedSection: (md: string) => string | null;
};

const product = [
  'packages/kernel/src/explain.ts',
  'packages/schema/src/rules.ts',
  'packages/parts/src/library.ts',
  'packages/fab/src/csg/text.ts',
  'packages/agent/src/prompt.ts',
  'tools/server/src/config.ts',
  'apps/web/src/lib/kernel.worker.ts',
  'apps/web/index.html',
  'apps/web/public/favicon.svg',
  'packages/fab/fonts/LiberationSans-Bold.ttf',
  'docs/design/schematic.md',
  'docs/design/firmware.md',
  'site/index.html',
  'site/site.css',
];
const notProduct = [
  'packages/kernel/test/boardqueries.test.ts',
  'apps/web/test/boardClient.test.ts',
  'packages/fab/test/kicad/reference/README.md',
  'packages/agent/eval/tasks/led.twd.json',
  'packages/agent/eval/run.ts',
  'packages/kernel/bench/board.ts',
  'docs/ARCHITECTURE.md',
  'docs/design/layout.md',
  'CLAUDE.md',
  'README.md',
  'CHANGELOG.md',
  'scripts/changelog.mjs',
  '.github/workflows/ci.yml',
  'package-lock.json',
  'site/changelog.html',
  'site/README.md',
];

describe('isProduct', () => {
  it.each(product)('%s is product code', (p) => expect(isProduct(p)).toBe(true));
  it.each(notProduct)('%s is not', (p) => expect(isProduct(p)).toBe(false));
});

it('unreleasedSection takes the text up to the next release', () => {
  expect(unreleasedSection('# C\n\n## Unreleased\n\n- **A.**\n\n## 0.6.1 — 2026-11-01\n\n- old\n')).toBe('- **A.**');
  expect(unreleasedSection('# C\n\n## 0.6.1 — 2026-11-01\n')).toBeNull();
});

describe('check-changelog-bullet.mjs in a git repository', () => {
  let dir = '';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
  };
  const run = (): { out: string; code: number } => {
    try {
      return { out: execFileSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }), code: 0 };
    } catch (e) {
      const err = e as { stdout: string; stderr: string; status: number };
      return { out: err.stdout + err.stderr, code: err.status };
    }
  };
  /** One commit on main with a CHANGELOG and a source file, recorded as origin/main, and a branch from it. */
  const setup = (withOrigin = true) => {
    dir = mkdtempSync(join(tmpdir(), 'changelog-bullet-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    write('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## 0.1.0 — 2026-01-01\n\n- First.\n');
    write('packages/kernel/src/a.ts', 'export const a = 1;\n');
    commit('Start: first commit');
    if (withOrigin) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'work');
  };
  const bullet = () =>
    write('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n### Layout\n\n- **New.** Now.\n\n## 0.1.0 — 2026-01-01\n\n- First.\n');
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('fails naming the product file when there is no bullet, and passes with one', () => {
    setup();
    expect(run().code).toBe(0);
    write('packages/kernel/src/a.ts', 'export const a = 2;\n');
    commit('Kernel: change a');
    const { out, code } = run();
    expect(code).toBe(1);
    expect(out).toContain('packages/kernel/src/a.ts');
    expect(out).toContain('Changelog: none (<reason>)');
    bullet();
    commit('Changelog: add the bullet');
    expect(run().code).toBe(0);
  });
  it('passes when only a test and a doc changed', () => {
    setup();
    write('packages/kernel/test/a.test.ts', 'x\n');
    write('docs/design/layout.md', 'x\n');
    commit('Docs: notes');
    expect(run().code).toBe(0);
  });
  it('takes "Changelog: none (<reason>)" but not without a reason', () => {
    setup();
    write('packages/kernel/src/a.ts', 'export const b = 1;\n');
    commit('Kernel: rename a\n\nChangelog: none');
    expect(run().code).toBe(1);
    commit('Kernel: rename a\n\nChangelog: none (internal rename)');
    expect(run().code).toBe(0);
  });
  it('sees uncommitted changes', () => {
    setup();
    write('packages/kernel/src/b.ts', 'export const b = 1;\n');
    const { out, code } = run();
    expect(code).toBe(1);
    expect(out).toContain('packages/kernel/src/b.ts');
  });
  it('skips without origin/main', () => {
    setup(false);
    write('packages/kernel/src/a.ts', 'export const a = 2;\n');
    commit('Kernel: change a');
    const { out, code } = run();
    expect(code).toBe(0);
    expect(out).toContain('skipped');
  });
});
