// What ngspice itself makes of the SPICE netlist, which the lint in spice.test.ts (our own reading of SPICE) cannot
// tell. See docs/design/simulation-netlist.md §4. For each golden deck of spice.test.ts it appends the check's own
// sources and a .control block (op, print all, quit: the shipped deck has none), runs `ngspice -b` and fails on
// an error or warning line, on a node of the deck's node map that ngspice does not solve, or on a value off the
// expected one: FB 0.80526 V on the buck divider, ADC_IN 1 V on the anti-alias filter, the LED's current on the
// curve of its fitted IS and N (1e-4 relative, the LED 1 %).
// Without ngspice on the PATH it says so and passes, except in CI (CI=true), where that is a failure.
//   node scripts/check-ngspice.mjs [path/to/ngspice]      npm run check:ngspice
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bin = process.argv[2] ?? 'ngspice';
let version;
try {
  version = execFileSync(bin, ['-v'], { encoding: 'utf8' }).match(/ngspice-[\w.+-]+/)?.[0] ?? 'ngspice';
} catch {
  if (process.env.CI) console.log(`FAIL ngspice not found (${bin}): CI installs it, so the check fails here.`);
  else console.log(`ngspice not found (${bin}): the ngspice checks are skipped. Install ngspice, or pass the path to it.`);
  process.exit(process.env.CI ? 1 : 0);
}
console.log(version);

const goldens = new URL('../packages/kernel/test/spice/__snapshots__/', import.meta.url);
// The fitted LED's point is at 25 °C (spice.ts); ngspice's default is 27 °C for both
const TEMP = '.options tnom=25 temp=25';
const vt = (1.380649e-23 * 298.15) / 1.602176634e-19;
const near = (got, want, rel = 1e-4) => Math.abs(got - want) <= rel * Math.abs(want);

/** Each golden, the check's own lines, and what its solution must be: [what, ok, detail] for a solution and the deck. */
const decks = [
  ['anti-alias.cir', ['V_test amp_out 0 DC 1'], (v) => [['ADC_IN 1 V', near(v.adc_in, 1), `${v.adc_in} V`]]],
  ['buck-divider.cir', [], (v) => [['FB 0.80526 V', near(v.fb, 0.80526), `${v.fb} V`]]],
  ['buck-output-filter.cir', [], () => []],
  [
    'led.cir',
    [],
    (v, deck) => {
      const [, is, n] = /\.model dm_d1 D \(IS=(\S+) N=(\S+)\)/.exec(deck);
      const i = (v.p3v3 - v.led) / 68;
      const fit = Number(is) * Math.expm1(v.led / (Number(n) * vt));
      return [['LED current on its fitted curve', near(i, fit, 0.01), `${(i * 1e3).toFixed(3)} mA at ${v.led} V, fit ${(fit * 1e3).toFixed(3)} mA`]];
    },
  ],
  ['two-board.cir', [], () => []],
];

let failures = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
};

const dir = mkdtempSync(join(tmpdir(), '4k7-ngspice-'));
try {
  for (const [name, lines, expect] of decks) {
    const deck = readFileSync(new URL(name, goldens), 'utf8');
    const body = deck.trimEnd().split('\n');
    if (body.pop() !== '.end') check(`${name}: ends with .end`, false);
    const file = join(dir, name);
    writeFileSync(file, [...body, ...lines, TEMP, '.control', 'op', 'print all', 'quit', '.endc', '.end', ''].join('\n'));
    const r = spawnSync(bin, ['-b', file], { encoding: 'utf8' });
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    const bad = out.split('\n').filter((l) => /error|^\s*warning/i.test(l));
    check(`${name}: ngspice reads and solves it`, r.status === 0 && bad.length === 0, bad.slice(0, 5).join(' | ') || (r.status ? `exit ${r.status}` : ''));
    const v = Object.fromEntries([...out.matchAll(/^(\S+) = (\S+)$/gm)].map(([, k, x]) => [k, Number(x)]));
    const nodes = [...deck.matchAll(/^\* node (\S+) =/gm)].map((m) => m[1]).filter((x) => x !== '0');
    const missing = nodes.filter((x) => !Number.isFinite(v[x]));
    check(`${name}: every node of its map solved`, missing.length === 0, missing.length ? `missing ${missing.join(' ')}` : nodes.map((x) => `${x} ${v[x]}`).join(', '));
    for (const c of expect(v, deck)) check(`${name}: ${c[0]}`, c[1], c[2]);
  }
} finally {
  if (process.env.KEEP) console.log(`files kept in ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} check${failures === 1 ? '' : 's'} failed` : 'every check passed');
process.exit(failures ? 1 : 0);
