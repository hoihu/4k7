/**
 * `4k7pcb diff <a> <b> [--json]`: two saved versions of a design compared in words, for git and for
 * two project files side by side (ROADMAP X7). See packages/schema/src/diff.ts.
 */
import { readFileSync } from 'node:fs';
import { diffDesigns, formatDesignDiff, type Design } from '@4k7/schema';

/** A design read from a project file (`*.twd.json`, the design itself) or a `{ design }` wrapper. Throws with a message for the user. */
export function readDesignFile(path: string): Design {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new Error(code === 'ENOENT' ? `${path}: no such file` : `${path}: cannot be read (${code ?? String(e)})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${path}: not JSON, so not a 4k7 design`);
  }
  const obj = data as Record<string, unknown> | null;
  const d = (obj && typeof obj === 'object' && obj.design && typeof obj.design === 'object' ? obj.design : obj) as Record<string, unknown> | null;
  const isRecord = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isRecord(d) || !isRecord(d!.components) || !isRecord(d!.nets) || typeof d!.format !== 'number') throw new Error(`${path}: not a 4k7 design (no format, components or nets)`);
  return { parts: {}, sheets: {}, ledger: {}, waivers: {}, name: '', seq: 0, ...d } as Design;
}

/** Runs the command on its arguments (after `diff`); returns the exit code. */
export function runDiff(args: string[], out: (s: string) => void, err: (s: string) => void): number {
  const json = args.includes('--json');
  const files = args.filter((a) => a !== '--json');
  if (files.length !== 2 || files.some((f) => f.startsWith('-'))) {
    err('Usage: 4k7pcb diff <a> <b> [--json]\n');
    return 2;
  }
  let a: Design;
  let b: Design;
  try {
    a = readDesignFile(files[0]!);
    b = readDesignFile(files[1]!);
  } catch (e) {
    err(`4k7pcb diff: ${(e as Error).message}\n`);
    return 1;
  }
  const diff = diffDesigns(a, b);
  out(json ? `${JSON.stringify(diff, null, 2)}\n` : formatDesignDiff(diff));
  return 0;
}
