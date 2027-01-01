/**
 * The structural lint of P2's decks (docs/design/simulation-netlist.md §4), extended to a bench's lines
 * (docs/design/simulator.md §4): sources and loads, one analysis, and a .save whose vectors name what the deck has.
 */
import type { SpiceNetlist } from '../src/index.ts';

const VALUE = /^-?\d+(\.\d+)?(e-?\d+)?(t|g|meg|k|m|u|n|p|f)?$/;
const TERMINALS: Record<string, number> = { R: 2, C: 2, L: 2, D: 2, V: 2, I: 2, Q: 3, M: 4 };
/** A trailing comment: the tolerance, an override's nominal, or both. */
const COMMENT = / ; (set, nominal (none|\S+)( \+\/-[\d.]+ % (stated|series|default))?|\+\/-[\d.]+ % (stated|series|default))$/;
const MODEL = /^\.model (dm_[a-z0-9_]+) D \(IS=\d\.\d{4}e-\d+ N=(2|1\.8|1\.05)\)$/;
/** A card's .model line (set_model): its name and type. */
const CARD_MODEL = /^\.model (\S+) (D|NPN|PNP|NMOS|PMOS)\b/i;

const V = String(VALUE).slice(2, -2);
/** What follows a source's nodes: DC, DC with AC, PULSE (7 values), SIN (3). */
const SOURCE = new RegExp(`^(DC ${V}( AC ${V})?|PULSE\\((${V} ){6}${V}\\)|SIN\\(${V} ${V} ${V}\\))$`);
const ANALYSIS = new RegExp(`^(\\.op|\\.tran ${V} ${V}( ${V})?|\\.ac dec \\d+ ${V} ${V})$`);
const SAVE = /^(v\(([a-z0-9_]+)\)|i\(([a-z0-9_]+)\)|@([a-z0-9_]+)\[i\])$/;

/** Our own reading of the SPICE subset the writer means to write; [] when the deck is as meant. */
export function lint(a: Pick<SpiceNetlist, 'text' | 'ports' | 'nodes'>): string[] {
  const bad: string[] = [];
  const lines = a.text!.trimEnd().split('\n');
  if (/[^\x20-\x7e\n]/.test(a.text!)) bad.push('not ASCII');
  if (!lines[0]!.startsWith('*')) bad.push('line 1 is not a comment (the title)');
  if (lines[lines.length - 1] !== '.end') bad.push('the last line is not .end');
  const names = new Set<string>();
  const uses = new Map<string, number>();
  const models = new Set<string>();
  const used = new Set<string>();
  // a card's subckt: its name and port count; its body is the vendor's, not ours to lint
  const subckts = new Map<string, number>();
  let depth = 0;
  let analyses = 0;
  const saves: string[] = [];
  for (const l of lines.slice(1, -1)) {
    if (l.startsWith('*') || l === '.options rshunt=1e12') continue;
    if (ANALYSIS.test(l)) { analyses++; continue; }
    if (l.startsWith('.save ')) { saves.push(...l.slice(6).split(' ')); continue; }
    const w = l.trim().split(/\s+/);
    if (/^\.subckt$/i.test(w[0]!)) {
      if (!depth) {
        const name = w[1]!.toLowerCase();
        if (subckts.has(name)) bad.push(`subckt twice: ${w[1]}`);
        const ports = w.slice(2);
        const end = ports.findIndex((p) => p.includes('=') || /^params:/i.test(p));
        subckts.set(name, end < 0 ? ports.length : end);
      }
      depth++;
      continue;
    }
    if (/^\.ends$/i.test(w[0]!)) { depth--; continue; }
    if (depth || l.startsWith('+')) continue;
    const m = MODEL.exec(l) ?? CARD_MODEL.exec(l);
    if (m) { const k = m[1]!.toLowerCase(); if (models.has(k)) bad.push(`model twice: ${m[1]}`); models.add(k); continue; }
    const at = l.indexOf(' ;');
    if (at >= 0 && !COMMENT.test(l.slice(at))) bad.push(`not a comment we write: ${l}`);
    const t = (at >= 0 ? l.slice(0, at) : l).split(' ');
    const n = t[0]![0] === 'X' ? subckts.get(t.at(-1)!.toLowerCase()) : TERMINALS[t[0]![0]!];
    if (t[0]![0] === 'X' && n === undefined) { bad.push(`subckt not defined before its use: ${l}`); continue; }
    if (!n) { bad.push(`unknown line: ${l}`); continue; }
    if (names.has(t[0]!.toLowerCase())) bad.push(`name twice: ${t[0]}`);
    names.add(t[0]!.toLowerCase());
    const source = 'VI'.includes(t[0]![0]!);
    const value = source ? '0' : t[n + 1];
    if (source ? !SOURCE.test(t.slice(n + 1).join(' ')) : t.length !== n + 2) bad.push(`not ${n} nodes and a value: ${l}`);
    if ('DQM'.includes(t[0]![0]!)) {
      if (!models.has(value!.toLowerCase())) bad.push(`model not defined before its use: ${l}`);
      used.add(value!.toLowerCase());
    } else if (t[0]![0] === 'X') used.add(value!.toLowerCase());
    else if (!value || !VALUE.test(value)) bad.push(`not a SPICE value: ${l}`);
    for (const node of t.slice(1, n + 1)) {
      if (!/^[a-z0-9_]+$/.test(node)) bad.push(`node ${node} is not [a-z0-9_]`);
      uses.set(node, (uses.get(node) ?? 0) + 1);
    }
  }
  const ports = new Set(a.ports.map((p) => p.node));
  for (const [node, k] of uses) if (k < 2 && node !== '0' && !ports.has(node) && !node.startsWith('nc_')) bad.push(`node ${node} on one terminal`);
  for (const n of a.nodes) if (!uses.has(n.node)) bad.push(`node ${n.node} (${n.net}) reached by no element`);
  for (const m of models) if (!used.has(m)) bad.push(`model ${m} used by no element`);
  for (const m of subckts.keys()) if (!used.has(m)) bad.push(`subckt ${m} used by no element`);
  if (depth) bad.push('a .subckt without its .ends');
  if (analyses > 1) bad.push(`${analyses} analyses`);
  for (const v of saves) {
    const m = SAVE.exec(v);
    if (!m) bad.push(`not a vector we save: ${v}`);
    else if (m[2] ? !uses.has(m[2]) : !names.has(m[3] ?? m[4]!)) bad.push(`.save of nothing in the deck: ${v}`);
  }
  if (saves.length && !analyses) bad.push('.save without an analysis');
  return bad;
}
