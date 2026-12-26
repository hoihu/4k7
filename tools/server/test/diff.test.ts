import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyDesign, type Design, type ProjectFile } from '@4k7/schema';
import { readDesignFile, runDiff } from '../src/diff.ts';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function design(value: string): Design {
  const d = emptyDesign('demo');
  d.nets = { n_1: { id: 'n_1', name: 'VIN', attrs: {} }, n_2: { id: 'n_2', name: 'GND', attrs: {} } };
  d.components = { c_1: { id: 'c_1', refdes: 'R1', part: 'generic:R', sheet: 's_1', params: { resistance: value }, pins: { '1': 'n_1', '2': 'n_2' }, noConnect: [] } };
  return d;
}

function files(a: unknown, b: unknown): [string, string] {
  dir = mkdtempSync(join(tmpdir(), '4k7-diff-'));
  const pa = join(dir, 'a.twd.json');
  const pb = join(dir, 'b.twd.json');
  writeFileSync(pa, typeof a === 'string' ? a : JSON.stringify(a));
  writeFileSync(pb, typeof b === 'string' ? b : JSON.stringify(b));
  return [pa, pb];
}

function run(args: string[]) {
  let out = '';
  let err = '';
  const code = runDiff(
    args,
    (s) => (out += s),
    (s) => (err += s),
  );
  return { code, out, err };
}

describe('4k7pcb diff', () => {
  it('prints the changes between two project files as text and as JSON', () => {
    const project: ProjectFile = { ...design('10k'), planStep: true, conversation: { messages: [] } as never };
    const [a, b] = files(project, design('4k7'));
    const text = run([a, b]);
    expect(text).toEqual({ code: 0, err: '', out: 'Parts (1)\n  ~ R1: resistance 10k → 4k7\n\n1 change.\n' });
    const json = run(['--json', a, b]);
    expect(json.code).toBe(0);
    const diff = JSON.parse(json.out);
    expect(diff).toMatchObject({ empty: false, parts: [{ change: 'changed', name: 'R1', fields: [{ field: 'resistance', from: '10k', to: '4k7' }] }] });
  });

  it('reads a design wrapped as { design }', () => {
    const [a, b] = files({ design: design('10k') }, design('10k'));
    expect(readDesignFile(a).components.c_1!.refdes).toBe('R1');
    expect(run([a, b])).toEqual({ code: 0, err: '', out: 'No changes.\n' });
    expect(JSON.parse(run([a, b, '--json']).out).empty).toBe(true);
  });

  it('fails with a message on a missing file or one that is no design', () => {
    const [a, b] = files('{"hello": 1}', 'not json');
    const good = join(dir, 'good.twd.json');
    writeFileSync(good, JSON.stringify(design('10k')));
    const missing = run([good, join(dir, 'gone.twd.json')]);
    expect(missing.code).toBe(1);
    expect(missing.out).toBe('');
    expect(missing.err).toMatch(/4k7pcb diff: .*gone\.twd\.json: no such file/);
    expect(run([a, a]).err).toMatch(/a\.twd\.json: not a 4k7 design/);
    expect(run([b, b]).err).toMatch(/b\.twd\.json: not JSON/);
    expect(run([a])).toMatchObject({ code: 2, err: 'Usage: 4k7pcb diff <a> <b> [--json]\n' });
  });

  it('runs from the command line', () => {
    const [a, b] = files(design('10k'), design('22k'));
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const ok = spawnSync(process.execPath, [cli, 'diff', a, b], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('~ R1: resistance 10k → 22k');
    const bad = spawnSync(process.execPath, [cli, 'diff', a, join(dir, 'nope.json')], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('no such file');
  });
});
