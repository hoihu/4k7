import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cleanFindings, faultTable, loadFaults, scoreFault } from '../eval/faults.ts';
import { faultsArgs } from '../eval/review-claude.ts';

// `npm run eval:faults -- --reviewer claude` (docs/design/reviewers.md §7) with a fake claude: no model runs.
const cli = fileURLToPath(new URL('../eval/faults-cli.ts', import.meta.url));
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', cli, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });

describe('eval:faults --reviewer claude', () => {
  it('parses the flag, the faults to run and the claude options after it', () => {
    expect(faultsArgs([])).toEqual({});
    expect(faultsArgs(['--reviewer', 'claude', '--model', 'sonnet', '--max-turns', '20'])).toEqual({ claude: ['--model', 'sonnet', '--max-turns', '20'] });
    expect(faultsArgs(['--faults', 'a,b', '--reviewer', 'claude'])).toEqual({ only: ['a', 'b'], claude: [] });
    expect(faultsArgs(['--faults', 'a'])).toEqual({ only: ['a'] });
    for (const bad of [['--reviewer', 'gpt'], ['--reviewer'], ['--model', 'x'], ['--faults']]) expect(faultsArgs(bad)).toHaveProperty('error');
    const r = run(['--reviewer', 'gpt']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/usage: npm run eval:faults -- \[--faults/);
  });

  // each scope's review is one fake claude run against the headless server: about 15 runs
  it.skipIf(process.platform === 'win32')('reviews each scope with claude through the headless server; its findings are scored as the scripted reviewer\'s, on two boards too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'faults-claude-'));
    try {
      const log = join(dir, 'log.jsonl');
      const fake = fileURLToPath(new URL('fake-review-claude.mjs', import.meta.url));
      const r = run(['--faults', 'divider-sets-3v0,button-to-rail,led-net-typo', '--reviewer', 'claude', '--model', 'x'], { CLAUDE_BIN: fake, FAKE_REVIEW_LOG: log });
      expect(r.stderr).toBe('');
      expect(r.stdout).toMatch(/^divider-sets-3v0\s+-\s+missed\s+found/m);
      expect(r.stdout).toMatch(/^button-to-rail\s+-\s+missed\s+found/m); // on the LED board of the two-board stack
      expect(r.stdout).toMatch(/^led-net-typo\s+ERC.SINGLE_PIN_NET\s+found\s+missed/m);
      expect(r.stdout).toMatch(/found by a check: 1 of 3; by a reviewer: 2 of 3; missed: 0/);
      expect(r.stdout).toContain('reviewer findings on the clean originals: 0');
      expect(r.stdout).toMatch(/button-to-rail: \d scopes, [\d.]+k tokens, [\d.]+ s: REV.SCHEMATIC SW1,net:BTN/);
      expect(r.stdout).toMatch(/reviews: \d+ scopes, [\d.]+k tokens, [\d.]+ s in total/);
      expect(r.status).toBe(0);

      const runs = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { scope: string; model: string; system: string; tools: string[]; results: string[] });
      expect(runs.length).toBeGreaterThan(5);
      for (const x of runs) {
        expect(x.model).toBe('x');
        expect(x.system).toMatch(/\S/); // the task text of review-schematic.md
        expect(x.tools).toContain('report_finding');
        expect(x.tools).not.toContain('design_edit');
      }
      const button = runs.filter((x) => x.results.length === 2);
      expect(button.map((x) => x.scope)).toEqual(['schematic:block:LEDs and button']);
      expect(button[0]!.results[0]).toMatch(/^Refused \(OUT_OF_SCOPE\)/);
      expect(button[0]!.results[1]).toMatch(/^Recorded/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('prints unknown for tokens a run did not report', () => {
    const score = { id: 'f', expected: [], check: 'missed' as const, reviewer: 'missed' as const, new_codes: [], review: { scopes: 1, findings: [], tokens: null, ms: 1200 } };
    const table = faultTable([score], [], [{ base: 'b', scopes: 2, findings: [], tokens: 3000, ms: 100 }]);
    expect(table).toContain('  f: 1 scopes, unknown tokens, 1.2 s');
    expect(table).toMatch(/reviews: 3 scopes, unknown tokens, 1\.3 s in total/);
  });

  // the whole run, as CI's npm run eval:faults: about 4 s, past the default 5 s beside the other test files
  it('prints the same table as before without the flag', () => {
    const faults = loadFaults();
    const r = run([]);
    expect(r.stdout).toBe(`${faultTable(faults.map(scoreFault), cleanFindings(faults))}\n`);
    expect(r.status).toBe(0);
  }, 60_000);
});
