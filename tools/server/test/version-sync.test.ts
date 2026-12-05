// The release bumps `version` in package.json; package-lock.json must carry the same version (npm ci does not check it).
// See CLAUDE.md, Release.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = join(import.meta.dirname, '../../..');
const read = (file: string) => JSON.parse(readFileSync(join(repo, file), 'utf8'));

describe('package-lock.json version', () => {
  it("equals package.json's version", () => {
    const want = read('package.json').version as string;
    const lock = read('package-lock.json');
    const fix = 'run `npm install --package-lock-only` (or `npm version <v> --no-git-tag-version`) so the lock follows';
    expect(lock.version, `package-lock.json version is ${lock.version}, package.json has ${want}: ${fix}`).toBe(want);
    expect(lock.packages[''].version, `package-lock.json packages[""].version is ${lock.packages[''].version}, package.json has ${want}: ${fix}`).toBe(want);
  });
});
