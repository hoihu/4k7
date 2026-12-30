// Agents follow the paths CLAUDE.md and docs/ name, and source comments point at design docs. When code moves those
// paths go stale silently; this test names each one that no longer exists. See CLAUDE.md, Design docs.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = join(import.meta.dirname, '../../..');

// Files a doc names before they are built, each with the roadmap id or doc section that plans it.
const PLANNED: Record<string, string> = {
  'docs/boards.md': 'docs/ROADMAP.md Q5, the board log',
  'docs/design/tolerances.md': 'docs/ROADMAP.md P1, in PR #542 (remove this line when it is merged)',
};

const PREFIXES = ['packages/', 'tools/', 'apps/', 'scripts/', 'docs/', 'site/', '.github/'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.svelte-kit']);

function walk(dir: string, keep: (file: string) => boolean, out: string[] = []): string[] {
  for (const e of readdirSync(join(repo, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(rel, keep, out); } else if (keep(e.name)) out.push(rel);
  }
  return out;
}

// Strips a trailing `:line`, `#anchor` and sentence punctuation.
const clean = (p: string) => p.replace(/#.*$/, '').replace(/(:\d+(-\d+)?)+$/, '').replace(/[.,;:)]+$/, '');
const buildOutput = (p: string) => p.split('/').some((s) => s === 'dist' || s === 'build');

/** Every path a file names, repo-relative, with the file that names it. */
function docRefs(): Array<[string, string]> {
  const refs: Array<[string, string]> = [];
  for (const doc of ['CLAUDE.md', ...walk('docs', (n) => n.endsWith('.md'))]) {
    const text = readFileSync(join(repo, doc), 'utf8');
    for (const [, token = ''] of text.matchAll(/`([^`\n]+)`/g)) {
      const word = token.trim().split(/\s+/)[0] ?? '';
      if (!PREFIXES.some((p) => word.startsWith(p)) || /[*<{]/.test(word)) continue;
      refs.push([clean(word), doc]);
    }
    for (const [, target = ''] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:|^#|^\//i.test(target)) continue; // external, in-page, absolute
      const path = clean(target);
      if (path) refs.push([relative(repo, join(repo, dirname(doc), path)).split('\\').join('/'), doc]);
    }
  }
  return refs.filter(([p]) => !buildOutput(p));
}

function sourceRefs(): Array<[string, string]> {
  const refs: Array<[string, string]> = [];
  const files = ['packages', 'tools', 'apps', 'scripts'].flatMap((d) => walk(d, (n) => /\.(ts|svelte|mjs)$/.test(n)));
  for (const file of files) {
    for (const [p] of readFileSync(join(repo, file), 'utf8').matchAll(/(?<![\w./-])docs\/[\w./-]*?\.md\b/g)) refs.push([p, file]);
  }
  return refs;
}

function missing(refs: Array<[string, string]>): string[] {
  const out = new Set<string>();
  for (const [path, by] of refs) if (!(path in PLANNED) && !existsSync(join(repo, path))) out.add(`${path} (named in ${by})`);
  return [...out];
}

const fix = 'fix the path, or add it to PLANNED in tools/server/test/doc-refs.test.ts if the file is planned';

describe('paths the docs name', () => {
  it('exist (CLAUDE.md and docs/**/*.md)', () => {
    const refs = docRefs();
    expect(refs.length).toBeGreaterThan(100);
    const miss = missing(refs);
    expect(miss, `missing paths: ${fix}:\n${miss.join('\n')}`).toEqual([]);
  });

  it('exist (docs/*.md named in source files)', () => {
    const refs = sourceRefs();
    expect(refs.length).toBeGreaterThan(100);
    const miss = missing(refs);
    expect(miss, `missing docs: ${fix}:\n${miss.join('\n')}`).toEqual([]);
  });

  it('PLANNED lists only files not yet built', () => {
    const built = Object.keys(PLANNED).filter((p) => existsSync(join(repo, p)));
    expect(built, `${built.join(', ')}: it exists now: remove it from PLANNED`).toEqual([]);
  });
});
