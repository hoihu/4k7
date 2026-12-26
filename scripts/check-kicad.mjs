// What KiCad itself makes of the KiCad export, which the tests (4k7's own reader) cannot tell. See
// docs/design/kicad-export.md §5. It exports golden boards (the buck on two and on four layers, and the two-board
// design joined by a cable) as the app does, then, for each board, with KiCad 10's command line:
//   - kicad-cli pcb drc --refill-zones: fails on a short or an unconnected item, lists KiCad's other findings
//     (silkscreen, courtyards: judged differently from 4k7) without failing on them;
//   - kicad-cli pcb export gerbers and drill, read back by 4k7 (fabread.ts) and held against the design's netlist
//     (netcheck.ts): the copper KiCad makes from the export joins what the design joins, and no more;
//   - kicad-cli sch export netlist on the root schematic: KiCad's nets are the design's, by their pins and by
//     their names (the names the board has, so Update PCB from Schematic renames nothing).
// Without kicad-cli on the PATH it says so and passes. Run by hand before a release, like check:codex.
//   node scripts/check-kicad.mjs [path/to/kicad-cli]      npm run check:kicad
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const bin = process.argv[2] ?? 'kicad-cli';
let version;
try {
  version = execFileSync(bin, ['version'], { encoding: 'utf8' }).trim();
} catch {
  console.log(`kicad-cli not found (${bin}): the KiCad checks are skipped. Install KiCad 10, or pass the path to kicad-cli.`);
  process.exit(0);
}
// 4k7's packages need TypeScript's transforms (parameter properties), not only its types stripped
if (!process.execArgv.includes('--experimental-transform-types')) {
  const r = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
console.log(`kicad-cli ${version}`);
const { boardNetDesign, checkFabSet, copperCheckText, kicadProject, readFabFiles } = await import('@4k7/fab');
const { buck, twoBoards } = await import('../packages/kernel/test/fixtures.ts');
const { focusBoard } = await import('@4k7/kernel');
const { child, children, read } = await import('../packages/fab/src/kicad/sexpr.ts');
if (!/^(\d+)/.test(version) || +version.match(/^(\d+)/)[1] < 10) console.log(`note: the export is written for KiCad 10; this is ${version}`);

let failures = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
};

function run(k, ops) {
  const r = k.transact({ summary: 'check-kicad', ops });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r).slice(0, 600));
  return k;
}

/** The golden designs, routed: name and kernel. */
const designs = [
  ['buck2', run(buck(), [{ op: 'route' }])],
  [
    'buck4',
    run(buck(), [
      { op: 'add_part', part: 'ti:LM358DR', refdes: 'U2' },
      { op: 'add_part', part: 'generic:C', refdes: 'C10', params: { capacitance: '100nF', voltage: '16V' } },
      { op: 'connect', pins: ['U2.V+', 'C10.1'], net: '+3V3' },
      { op: 'connect', pins: ['U2.GND', 'C10.2'], net: 'GND' },
      { op: 'connect', pins: ['U2.INA+', 'U2.OUTA', 'U2.INA-'], net: 'BUF' },
      { op: 'set_board', layers: 4 },
      { op: 'set_plane', layer: 'In2.Cu', net: '+12V' },
      { op: 'set_plane', layer: 'In2.Cu', net: '+3V3', under: ['U2'] },
      { op: 'route' },
    ]),
  ],
  ['two-boards', run(twoBoards(), [{ op: 'mate', a: 'J2', b: 'J3', kind: 'cable' }, { op: 'route', board: 'Main' }, { op: 'route', board: 'LED board' }])],
];

/** KiCad's DRC findings that mean the copper is wrong: everything else is listed, not failed on. */
const WRONG = new Set(['shorting_items', 'tracks_crossing', 'unconnected_items']);

/**
 * KiCad's netlist (kicadsexpr) against the design: each design net among the parts the schematic draws has a
 * net in KiCad of the same pins and the same name. KiCad's nets of pins on no design net (a pin left
 * unconnected) are not counted. Returns [ok, detail].
 */
function netlistDiff(netlist, design, schematic) {
  const drawn = new Set(schematic.sheets.flatMap((s) => s.symbols.map((x) => x.componentId)));
  const want = new Map();
  for (const c of Object.values(design.components)) {
    if (!drawn.has(c.id)) continue;
    for (const [pin, net] of Object.entries(c.pins)) want.set(net, [...(want.get(net) ?? []), `${c.refdes}.${pin}`]);
  }
  const wanted = new Map([...want].map(([id, pins]) => [pins.sort().join(' '), design.nets[id]?.name ?? id]));
  const got = new Map();
  for (const n of children(child(netlist, 'nets') ?? [], 'net')) {
    const pins = children(n, 'node').map((x) => `${child(x, 'ref')[1]}.${child(x, 'pin')[1]}`).sort().join(' ');
    got.set(pins, child(n, 'name')[1]);
  }
  const bad = [];
  for (const [pins, name] of wanted) {
    if (!got.has(pins)) bad.push(`${name}: no net of pins ${pins}`);
    else if (got.get(pins) !== name) bad.push(`${name}: named ${got.get(pins)} by KiCad`);
  }
  const onNets = new Set([...wanted.keys()].flatMap((p) => p.split(' ')));
  for (const [pins, name] of got) if (!wanted.has(pins) && pins.split(' ').some((p) => onNets.has(p))) bad.push(`${name}: pins ${pins} joined otherwise than in the design`);
  return [bad.length === 0, bad.slice(0, 5).join(' | ')];
}

const dir = mkdtempSync(join(tmpdir(), '4k7-kicad-'));
try {
  for (const [design, k] of designs) {
    const list = k.exportBoards();
    const boards = list.map((x) => ({ name: x.name, view: k.board({}, x.id), nets: x.nets, schematic: x.schematic }));
    for (const f of kicadProject(k.draftDesign(), boards, { version: 'check-kicad' }, design)) {
      mkdirSync(dirname(join(dir, f.name)), { recursive: true });
      writeFileSync(join(dir, f.name), f.content);
    }
    for (const [i, b] of boards.entries()) {
      const project = list.length > 1 ? `${design}-${b.name.replace(/[^\w.-]+/g, '_')}` : design;
      const folder = join(dir, `${project}-kicad`);
      const pcb = join(folder, `${project}.kicad_pcb`);
      const what = `${design}${list.length > 1 ? ` / ${b.name}` : ''}`;
      // KiCad's netlist of the schematic against the design's (this board's focus): the pins of each net, and its name
      const netfile = join(folder, `${project}.net`);
      try {
        execFileSync(bin, ['sch', 'export', 'netlist', '--format', 'kicadsexpr', '-o', netfile, join(folder, `${project}.kicad_sch`)], { stdio: 'pipe' });
        check(`${what}: KiCad's netlist of the schematic is the design's`, ...netlistDiff(read(readFileSync(netfile, 'utf8')), focusBoard(k.draftDesign(), list[i].id), b.schematic));
      } catch (e) {
        check(`${what}: KiCad reads the schematic and writes its netlist`, false, String(e.stderr ?? e.message).trim().split('\n')[0]);
      }

      if (b.view.unrouted.length) console.log(`note: ${what} leaves ${b.view.unrouted.length} connections unrouted; KiCad reports them as unconnected`);

      // KiCad's DRC with the zones filled, the board saved filled for the Gerbers
      const report = join(folder, 'drc.json');
      try {
        execFileSync(bin, ['pcb', 'drc', '--refill-zones', '--save-board', '--format', 'json', '--severity-all', '-o', report, pcb], { stdio: 'pipe' });
      } catch (e) {
        // (kicad-cli exits non-zero with --exit-code-violations only; anything else is a failure to read the board)
        check(`${what}: KiCad opens the board and runs its DRC`, false, String(e.stderr ?? e.message).trim().split('\n')[0]);
        continue;
      }
      const drc = JSON.parse(readFileSync(report, 'utf8'));
      const violations = [...(drc.violations ?? []), ...(drc.unconnected_items ?? []).map((v) => ({ ...v, type: v.type ?? 'unconnected_items' }))];
      const wrong = violations.filter((v) => WRONG.has(v.type));
      const open = wrong.filter((v) => v.type === 'unconnected_items').length;
      check(`${what}: KiCad's DRC finds no short and nothing unconnected`, wrong.length - Math.min(open, b.view.unrouted.length) === 0, wrong.slice(0, 5).map((v) => `${v.type}: ${v.description} (${(v.items ?? []).map((x) => x.description).join('; ')})`).join(' | '));
      const other = new Map();
      for (const v of violations.filter((v) => !WRONG.has(v.type))) other.set(v.type, (other.get(v.type) ?? 0) + 1);
      if (other.size) console.log(`     KiCad also reports (not failed on): ${[...other].map(([t, n]) => `${t} ×${n}`).join(', ')}`);

      // KiCad's Gerbers and drill, from the auxiliary origin (the outline's top-left), read back by 4k7
      const out = join(folder, 'gerbers');
      mkdirSync(out, { recursive: true });
      const layers = [...b.view.layers].join(',');
      try {
        execFileSync(bin, ['pcb', 'export', 'gerbers', '--use-drill-file-origin', '--layers', layers, '-o', `${out}/`, pcb], { stdio: 'pipe' });
        execFileSync(bin, ['pcb', 'export', 'drill', '--drill-origin', 'plot', '--excellon-units', 'mm', '-o', `${out}/`, pcb], { stdio: 'pipe' });
      } catch (e) {
        check(`${what}: KiCad writes Gerbers and drill`, false, String(e.stderr ?? e.message).trim().split('\n')[0]);
        continue;
      }
      const files = readdirSync(out).map((name) => ({ name, content: readFileSync(join(out, name), 'utf8') }));
      // the files' y is up from the origin at the top-left (KiCad's -y); 4k7's netlist has it up from the bottom-left
      const h = b.view.outline.h;
      const net = boardNetDesign(b.view);
      const down = { ...net, pads: net.pads.map((p) => ({ ...p, y: p.y - h })), vias: net.vias.map((v) => ({ ...v, y: v.y - h })), areas: net.areas?.map((a) => ({ ...a, box: [a.box[0], a.box[1] - h, a.box[2], a.box[3] - h] })) };
      const copper = checkFabSet(readFabFiles(files), down, { fresh: true });
      check(`${what}: KiCad's Gerbers join every net of the design and no two`, !!copper && copper.found === copper.total && !copper.findings.some((f) => f.kind === 'short' || f.kind === 'open' || f.kind === 'pad'), copper ? copperCheckText(copper, { max: 5 }) : 'no copper read back');
    }
  }
} finally {
  if (process.env.KEEP) console.log(`files kept in ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} check${failures === 1 ? '' : 's'} failed` : 'every check passed');
process.exit(failures ? 1 : 0);
