/**
 * The headless eval's native engine: ngspice on the PATH, run in batch on a deck in a temp dir
 * (`SPICE_ASCIIRAWFILE=1 ngspice -b -r out.raw deck.cir`), its raw file read by the kernel's readRaw. Killed past
 * its limit, which runBench turns into SIM_TIMEOUT. See docs/design/simulator.md §3, "The engine in the app".
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRaw, type EngineResult, type SpiceEngine } from '@4k7/kernel';

const found = new Map<string, SpiceEngine | undefined>();

/** The native engine when `bin` runs (`bin -v`), else undefined; asked once per binary. */
export function findNgspice(bin = 'ngspice'): SpiceEngine | undefined {
  if (!found.has(bin)) {
    const v = spawnSync(bin, ['-v'], { encoding: 'utf8', timeout: 5000 });
    const version = !v.error && /ngspice-[\w.]+/.exec(v.stdout ?? '')?.[0];
    found.set(bin, version ? ngspiceEngine(bin, `${version} (native)`) : undefined);
  }
  return found.get(bin);
}

const stopped = (name: string, message: string) => Object.assign(new Error(message), { name });

/** ngspice at `bin` as a SpiceEngine. It rejects only when it cannot run or is stopped; ngspice's own errors are in the log. */
export function ngspiceEngine(bin: string, name: string): SpiceEngine {
  return {
    name,
    run(deck, { signal, timeoutMs }) {
      const dir = mkdtempSync(join(tmpdir(), '4k7-ngspice-'));
      const [cir, raw] = [join(dir, 'deck.cir'), join(dir, 'out.raw')];
      writeFileSync(cir, deck);
      const t0 = Date.now();
      return new Promise<EngineResult>((resolve, reject) => {
        const child = spawn(bin, ['-b', '-r', raw, cir], { cwd: dir, env: { ...process.env, SPICE_ASCIIRAWFILE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
        let log = '';
        let why: Error | undefined;
        child.stdout.on('data', (b: Buffer) => (log += b));
        child.stderr.on('data', (b: Buffer) => (log += b));
        const stop = (e: Error) => {
          why ??= e;
          child.kill('SIGKILL');
        };
        const timer = setTimeout(() => stop(stopped('TimeoutError', `ngspice ran past ${timeoutMs} ms`)), timeoutMs);
        const onAbort = () => stop(signal?.reason instanceof Error ? signal.reason : stopped('AbortError', 'stopped'));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
        // settles once the process is gone (or never started), so the temp dir goes with it
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          try {
            if (why) return reject(why);
            let text = '';
            try {
              text = readFileSync(raw, 'utf8');
            } catch {
              // no raw file: ngspice refused the deck, and the log says why
            }
            const plots = text ? readRaw(text) : [];
            if ('error' in plots) return reject(new Error(plots.error));
            resolve({ vectors: plots[0]?.vectors ?? [], log, ms: Date.now() - t0 });
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        };
        child.on('error', (e) => {
          why ??= e;
          if (child.pid === undefined) finish();
        });
        child.on('close', finish);
      });
    },
  };
}
