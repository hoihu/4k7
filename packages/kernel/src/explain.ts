/**
 * design_query explain for a part, a part's values, a net or a constraint: why it is here and why this value, from what the design records
 * and nothing else (docs/design/agent-workflows.md §6). Read-only: it reads the design, the commits
 * the kernel keeps for undo and the spec's evaluation, and changes none of them.
 */
import type { Component, Constraint, Design, Diagnostic, ExplainAnswer, ExplainConstraintAnswer, ExplainNetAnswer, ExplainValueAnswer, HistoryEntry, Net, SpecAnswer } from '@4k7/schema';
import { boardList, boardOf, multiBoard, settingsOf } from './boards.ts';
import { describeConstraint, sameValue } from './netops.ts';
import { cardOf, datasheetPage, netMembers, valueOf } from './doc.ts';
import { matePairs, pinLabel } from './mates.ts';
import { entityTarget, partsCounted, type SpecFacts } from './spec.ts';

/** A commit: the design before and after it. A pending change has no entry. */
export interface Commit {
  entry: HistoryEntry | null;
  summary: string;
  before: Design;
  after: Design;
}

/** What a commit did to component `id`: added, changed (and how), or nothing. */
function changeOf(id: string, x: Commit): Pick<ExplainAnswer['history'][number], 'change' | 'what'> | null {
  const a = x.before.components[id];
  const b = x.after.components[id];
  if (!b) return null;
  if (!a) return { change: 'added' };
  const what: string[] = [];
  if (a.refdes !== b.refdes) what.push(`refdes ${a.refdes} → ${b.refdes}`);
  if (a.part !== b.part) what.push(`part ${a.part} → ${b.part}`);
  for (const k of [...new Set([...Object.keys(a.params), ...Object.keys(b.params)])].sort()) {
    if (a.params[k] !== b.params[k]) what.push(`${k} ${a.params[k] ?? '(none)'} → ${b.params[k] ?? '(none)'}`);
  }
  if (!!a.dnp !== !!b.dnp) what.push(b.dnp ? 'not fitted (DNP)' : 'fitted again');
  return what.length ? { change: 'changed', what } : null;
}

/** A pin by component id and number as the agent reads it ("U3.VDD"). */
function pinText(d: Design, compId: string, n: string): string {
  const c = d.components[compId];
  return c ? pinLabel(c, cardOf(d, c.part), n) : `${compId}.${n}`;
}

/**
 * What the design records about net `id`, by the set_net names (and set_impedance's rules on the
 * boards), as text: the facts whose changes and current values explain reports.
 */
function netFacts(d: Design, id: string): Map<string, string> {
  const n = d.nets[id];
  const out = new Map<string, string>();
  if (!n) return out;
  const a = n.attrs;
  const board = (b: string) => boardList(d).find((x) => x.id === b)?.name ?? b;
  if (a.voltage !== undefined) out.set('voltage', String(a.voltage));
  if (a.external) out.set('external', 'true');
  if (a.power) out.set('power', 'true');
  if (a.maxCurrent !== undefined) out.set('max_current', String(a.maxCurrent));
  if (a.loads?.length) out.set('loads', a.loads.map((l) => `${l.pins.map((p) => pinText(d, l.componentId, p)).join('+')} ${l.amps} A${l.scenario ? ` (${l.scenario})` : ''}`).join(', '));
  if (a.trackWidth !== undefined) out.set('track_mm', String(a.trackWidth));
  for (const [b, mm] of Object.entries(a.boardTrackWidths ?? {})) out.set(`track_mm on ${board(b)}`, String(mm));
  if (a.drawAs) out.set('draw_as', a.drawAs);
  if (a.routeFirst) out.set('route_first', 'true');
  if (a.layer) out.set('layer', a.layer);
  if (a.needs?.length) out.set('needs', a.needs.join(', '));
  for (const b of boardList(d)) {
    for (const z of settingsOf(d, b.id)?.impedance ?? []) {
      if (!z.nets.includes(id)) continue;
      const pair = z.nets.length > 1 ? ` differential, pair ${z.nets.map((x) => d.nets[x]?.name ?? x).join(' / ')}` : '';
      out.set(`impedance ${z.id}${multiBoard(d) ? ` on ${b.name}` : ''}`, `${z.ohms} Ω${pair}${z.label ? ` (${z.label})` : ''}`);
    }
  }
  return out;
}

/** What a commit did to net `id`: created it, renamed it or changed its facts, or nothing. */
function netChangeOf(id: string, x: Commit): Pick<ExplainAnswer['history'][number], 'change' | 'what'> | null {
  const a = x.before.nets[id];
  const b = x.after.nets[id];
  if (!b) return null;
  if (!a) return { change: 'added' };
  const what: string[] = [];
  if (a.name !== b.name) what.push(`renamed ${a.name} → ${b.name}`);
  const fa = netFacts(x.before, id);
  const fb = netFacts(x.after, id);
  for (const k of new Set([...fa.keys(), ...fb.keys()])) if (fa.get(k) !== fb.get(k)) what.push(`${k} ${fa.get(k) ?? '(none)'} → ${fb.get(k) ?? '(none)'}`);
  return what.length ? { change: 'changed', what } : null;
}

/** A regular expression matching `name` as a word of a text. */
const wordOf = (name: string) => new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_])`);

/** The history entries of a subject from what each commit did to it. */
function historyOf(commits: Commit[], changeOf: (x: Commit) => Pick<ExplainAnswer['history'][number], 'change' | 'what'> | null): ExplainAnswer['history'] {
  const history: ExplainAnswer['history'] = [];
  for (const x of commits) {
    const ch = changeOf(x);
    if (!ch) continue;
    const e = x.entry;
    history.push({ entry: e?.id ?? null, change: e ? ch.change : 'pending', summary: x.summary, by: e?.by ?? null, time: e?.time ?? null, ...(ch.what ? { what: ch.what } : {}) });
  }
  return history;
}

/**
 * design_query explain { net }: the commits that created, renamed it or changed its attributes, each
 * attribute with the accepted commit that last set it, the spec items, ledger entries and waivers
 * that name it, its boards and the mates that carry it. Arguments as explainPart's.
 */
export function explainNet(d: Design, n: Net, commits: Commit[], spec: { answer: SpecAnswer } | null): ExplainNetAnswer {
  const name = n.name;
  const history = historyOf(commits, (x) => netChangeOf(n.id, x));
  // per fact: the last accepted commit that set it (a pending change sets nothing yet)
  const setBy = new Map<string, number>();
  for (const x of commits) {
    if (!x.entry) continue;
    const fa = netFacts(x.before, n.id);
    for (const [k, v] of netFacts(x.after, n.id)) if (fa.get(k) !== v) setBy.set(k, x.entry.id);
  }
  const attrs = [...netFacts(d, n.id)].map(([attr, value]) => ({ attr, value, set_by: setBy.get(attr) ?? null }));
  const word = wordOf(name);
  const items: ExplainAnswer['spec'] = [];
  for (const it of spec?.answer.items ?? []) {
    const stored = d.spec?.[it.id];
    if (!stored) continue;
    const verifiers = it.verify.filter((_, i) => {
      const v = stored.verify[i]!;
      if (v.kind === 'measure') return v.net === n.id;
      if (v.kind === 'check') return (v.entities ?? []).includes(`net:${n.id}`);
      return false;
    });
    const inText = word.test(it.text);
    if (inText || verifiers.length) items.push({ id: it.id, text: it.text, status: it.status, assumed: it.assumed, in_text: inText, verifiers });
  }
  const ledger = Object.values(d.ledger)
    .map((k) => ({ id: k.id, text: describeConstraint(d, k), strength: k.strength, by: k.source.type, ...(k.source.quote ? { quote: k.source.quote } : {}) }))
    .filter((k) => word.test(k.text) || (k.quote !== undefined && word.test(k.quote)));
  const waivers = Object.values(d.waivers)
    .filter((w) => w.entities.includes(`net:${name}`))
    .map((w) => ({ id: w.id, code: w.code, reason: w.reason, by: w.by }));
  const mates: ExplainNetAnswer['mates'] = [];
  for (const m of Object.values(d.mates ?? {})) {
    const a = d.components[m.a];
    const b = d.components[m.b];
    if (!a || !b) continue;
    const pins = matePairs(d, m).pairs.filter(([pa, pb]) => a.pins[pa] === n.id || b.pins[pb] === n.id).map(([pa, pb]) => `${pinText(d, a.id, pa)}↔${pinText(d, b.id, pb)}`);
    if (pins.length) mates.push({ id: m.id, a: a.refdes, b: b.refdes, kind: m.kind, pins });
  }
  const on = new Set((netMembers(d).get(n.id) ?? []).map((m) => boardOf(d, m.comp)));
  const notRecorded = [
    !history.some((h) => h.change === 'added') && `no accepted changeset in this session's history created ${name} (the history starts when the project is opened)`,
    !attrs.length && `no attribute is set on ${name} (set_net)`,
    !items.length && `no spec item names or verifies ${name}${d.spec ? '' : ' (the design has no spec)'}`,
    !ledger.length && `no ledger entry names ${name}`,
    !waivers.length && `no waiver names ${name}`,
    multiBoard(d) && !mates.length && `no mate carries ${name}`,
  ].filter((x): x is string => !!x);
  return {
    net: name,
    ...(multiBoard(d) ? { boards: boardList(d).filter((b) => on.has(b.id)).map((b) => b.name) } : {}),
    history,
    attrs,
    spec: items,
    ledger,
    waivers,
    mates,
    not_recorded: notRecorded,
  };
}

/**
 * `commits`: the accepted ones oldest first, then the pending change if there is one. `spec`: the
 * evaluated spec and the facts it read, or null when the design has none.
 */
export function explainPart(d: Design, c: Component, commits: Commit[], spec: { answer: SpecAnswer; facts: SpecFacts } | null): ExplainAnswer {
  const ref = c.refdes;
  const card = cardOf(d, c.part);
  const history = historyOf(commits, (x) => changeOf(c.id, x));
  // spec items: their text names the refdes, a check verifier names the part, or a part verifier counts it
  const word = wordOf(ref);
  const items: ExplainAnswer['spec'] = [];
  for (const it of spec?.answer.items ?? []) {
    const stored = d.spec?.[it.id];
    if (!stored) continue;
    const verifiers = it.verify.filter((_, i) => {
      const v = stored.verify[i]!;
      if (v.kind === 'check') return (v.entities ?? []).some((e) => entityTarget(e).comp === c.id);
      if (v.kind === 'part') return partsCounted(v, spec!.facts).some((p) => p.refdes === ref);
      if (v.kind === 'measure') return v.part === c.id;
      return false;
    });
    const inText = word.test(it.text);
    if (inText || verifiers.length) items.push({ id: it.id, text: it.text, status: it.status, assumed: it.assumed, in_text: inText, verifiers });
  }
  const ledger = Object.values(d.ledger)
    .filter((k) => k.a === c.id || k.b === c.id)
    .map((k) => ({ id: k.id, text: describeConstraint(d, k), strength: k.strength, by: k.source.type, ...(k.source.quote ? { quote: k.source.quote } : {}) }));
  const waivers = Object.values(d.waivers)
    .filter((w) => w.entities.some((e) => e === ref || e.startsWith(`${ref}.`)))
    .map((w) => ({ id: w.id, code: w.code, reason: w.reason, by: w.by }));
  const block = d.description?.blocks.find((b) => b.components.includes(c.id))?.title ?? null;
  const notRecorded = [
    !history.some((h) => h.change === 'added') && `no accepted changeset in this session's history added ${ref} (the history starts when the project is opened)`,
    !items.length && `no spec item names or counts ${ref}${d.spec ? '' : ' (the design has no spec)'}`,
    !ledger.length && `no ledger entry names ${ref}`,
    !waivers.length && `no waiver names ${ref}`,
    !block && `${ref} is in no functional block (describe)`,
    !card && `the part card ${c.part} is not in the design`,
  ].filter((x): x is string => !!x);
  return {
    ref,
    part: c.part,
    value: valueOf(d, c),
    sheet: d.sheets[c.sheet]?.name ?? c.sheet,
    ...(multiBoard(d) ? { board: boardList(d).find((b) => b.id === boardOf(d, c))?.name ?? boardOf(d, c) } : {}),
    block,
    history,
    spec: items,
    ledger,
    waivers,
    card: card ? { provenance: card.provenance, ...(card.datasheet ? { datasheet: card.datasheet } : {}) } : null,
    not_recorded: notRecorded,
  };
}

/** What a commit did to the values (params) of component `id`: set them when it added it, changed them, or nothing. */
function valueChangeOf(id: string, x: Commit): Pick<ExplainAnswer['history'][number], 'change' | 'what'> | null {
  const a = x.before.components[id];
  const b = x.after.components[id];
  if (!b) return null;
  const keys = [...new Set([...Object.keys(a?.params ?? {}), ...Object.keys(b.params)])].sort();
  if (!a) return { change: 'added', ...(keys.length ? { what: keys.map((k) => `${k} ${b.params[k]}`) } : {}) };
  const what = keys.filter((k) => a.params[k] !== b.params[k]).map((k) => `${k} ${a.params[k] ?? '(none)'} → ${b.params[k] ?? '(none)'}`);
  return what.length ? { change: 'changed', what } : null;
}

/**
 * design_query explain { value }: a part's values (its params, by their set_param names) with the
 * accepted changeset that last set each, the changesets that set and changed them, and the ledger
 * entries (param) and spec items (by their text) that name them, from explainPart's matching.
 * Arguments as explainPart's. A param set with a calc call (set_param/add_part calc) lists it as the op gave it;
 * the kernel did not run it, and says whether its result holds the value set.
 */
export function explainValue(d: Design, c: Component, commits: Commit[], spec: { answer: SpecAnswer; facts: SpecFacts } | null): ExplainValueAnswer {
  const ref = c.refdes;
  const part = explainPart(d, c, commits, spec);
  const history = historyOf(commits, (x) => valueChangeOf(c.id, x));
  // per param: the last accepted commit that set it or the calc call behind it (a pending change sets nothing yet)
  const setBy = new Map<string, number>();
  for (const x of commits) {
    if (!x.entry) continue;
    const a = x.before.components[c.id];
    const b = x.after.components[c.id];
    for (const [k, v] of Object.entries(b?.params ?? {})) {
      if (a?.params[k] !== v || JSON.stringify(a?.calc?.[k]) !== JSON.stringify(b?.calc?.[k])) setBy.set(k, x.entry.id);
    }
  }
  // the calc call the op gave, as given: matches says whether its result holds the value set (33k from a calc that said 31.6k: false)
  const params = Object.keys(c.params).sort().map((param) => {
    const value = c.params[param]!;
    const calc = c.calc?.[param];
    return {
      param, value, set_by: setBy.get(param) ?? null,
      ...(calc ? { calc: { ...calc, matches: Object.values(calc.result).some((r) => sameValue(String(r), value)) } } : {}),
    };
  });
  const noCalc = params.filter((p) => !p.calc).map((p) => p.param);
  const items = part.spec.filter((x) => x.in_text);
  const ledger = part.ledger.filter((x) => d.ledger[x.id]?.kind === 'param');
  const notRecorded = [
    !params.length && `${ref} carries no value of its own (set_param); its value is its part card's`,
    params.length && !history.some((h) => h.entry !== null) && `no accepted changeset in this session's history set ${ref}'s values (the history starts when the project is opened)`,
    !items.length && `no spec item names ${ref}${d.spec ? '' : ' (the design has no spec)'}`,
    !ledger.length && `no ledger entry fixes a value of ${ref} (constrain param)`,
    noCalc.length && `no calculator call is recorded behind ${ref}'s ${noCalc.length === params.length ? 'values (none was given with set_param or add_part calc)' : noCalc.join(', ')}`,
  ].filter((x): x is string => !!x);
  return {
    ref,
    value: part.value,
    ...(part.board !== undefined ? { board: part.board } : {}),
    params,
    history,
    spec: items,
    ledger,
    not_recorded: notRecorded,
  };
}

/**
 * The subject a constraint is about, as constrain replaces an older entry on it (netops.ts): two
 * entries with the same subject cannot stand side by side. null: a note, which replaces nothing.
 */
function subjectOf(k: Constraint): string | null {
  const pair = [k.a, k.b].sort().join(',');
  switch (k.kind) {
    case 'left_of': case 'right_of': return `h|${pair}`;
    case 'above': case 'below': return `v|${pair}`;
    case 'near': return `near|${pair}`;
    case 'param': return `param|${k.a}|${k.key}`;
    case 'arrangement': return `arrangement|${k.a}|${k.value === 'mirrored' || k.value === 'unmirrored'}`;
    case 'room': case 'sch_block': return `${k.kind}|${k.key}|${k.sheet ?? ''}`;
    case 'sch_position': return `sch_position|${k.a}|${k.aUnit ?? ''}`;
    case 'note': return null;
    default: return `${k.kind}|${k.a}`;
  }
}

/** Constraint `id`'s history: what each commit did to it, after that of the entries it replaced. */
function constraintHistory(id: string, commits: Commit[], seen = new Set<string>()): ExplainAnswer['history'] {
  seen.add(id);
  const born = commits.find((x) => x.after.ledger[id] && !x.before.ledger[id]);
  const k = born?.after.ledger[id];
  const subject = k && subjectOf(k);
  // entries the commit that added it removed, on the same subject: replaced by it
  const replaced = subject ? Object.values(born!.before.ledger).filter((o) => !born!.after.ledger[o.id] && subjectOf(o) === subject && !seen.has(o.id)) : [];
  const earlier = replaced.flatMap((o) => constraintHistory(o.id, commits, seen));
  const own = historyOf(commits, (x) => {
    const b = x.after.ledger[id];
    if (!b) return null;
    const a = x.before.ledger[id];
    if (!a) {
      return replaced.length && x === born
        ? { change: 'changed', what: replaced.map((o) => `replaces ${o.id}: ${describeConstraint(x.before, o)} → ${describeConstraint(x.after, b)}`) }
        : { change: 'added' };
    }
    const ta = describeConstraint(x.before, a);
    const tb = describeConstraint(x.after, b);
    const what = [...(ta !== tb ? [`${ta} → ${tb}`] : []), ...(a.strength !== b.strength ? [`${a.strength} → ${b.strength}`] : [])];
    return what.length ? { change: 'changed', what } : null;
  });
  return [...earlier, ...own];
}

/**
 * design_query explain { constraint }: the ledger entry, its source, the changesets that added or
 * changed it (and the entries it replaced), what it is about, and the spec items, waivers and
 * findings naming it. `diagnostics`: the design's findings now. Arguments otherwise as explainNet's.
 */
export function explainConstraint(d: Design, k: Constraint, commits: Commit[], spec: { answer: SpecAnswer } | null, diagnostics: Diagnostic[]): ExplainConstraintAnswer {
  const id = k.id;
  const text = describeConstraint(d, k);
  const multi = multiBoard(d);
  const boardName = (b: string) => boardList(d).find((x) => x.id === b)?.name ?? b;
  const history = constraintHistory(id, commits);
  const parts = [...new Set([k.a, k.b, k.rel].filter((x): x is string => !!x))]
    .map((c) => d.components[c])
    .filter((c): c is Component => !!c)
    .map((c) => ({ ref: c.refdes, ...(multi ? { board: boardName(boardOf(d, c)) } : {}) }));
  const pins = (k.kind === 'belongs' || k.kind === 'near') && k.b && k.key ? [pinText(d, k.b, k.key)] : [];
  // the nets its words name, as explainNet finds the ledger entries naming a net
  const members = netMembers(d);
  const nets = Object.values(d.nets)
    .filter((n) => wordOf(n.name).test(text) || (k.source.quote !== undefined && wordOf(n.name).test(k.source.quote)))
    .map((n) => ({ name: n.name, ...(multi ? { boards: boardList(d).filter((b) => (members.get(n.id) ?? []).some((m) => boardOf(d, m.comp) === b.id)).map((b) => b.name) } : {}) }));
  const word = wordOf(id);
  const items: ExplainAnswer['spec'] = [];
  for (const it of spec?.answer.items ?? []) {
    const stored = d.spec?.[it.id];
    if (!stored) continue;
    const verifiers = it.verify.filter((_, i) => {
      const v = stored.verify[i]!;
      return v.kind === 'check' && (v.entities ?? []).includes(id);
    });
    const inText = word.test(it.text);
    if (inText || verifiers.length) items.push({ id: it.id, text: it.text, status: it.status, assumed: it.assumed, in_text: inText, verifiers });
  }
  const waivers = Object.values(d.waivers)
    .filter((w) => w.entities.includes(id))
    .map((w) => ({ id: w.id, code: w.code, reason: w.reason, by: w.by }));
  const findings = diagnostics
    .filter((x) => x.entities.includes(id))
    .map((x) => ({ code: x.code, severity: x.severity, message: x.message, ...(x.waivedBy ? { waived_by: x.waivedBy } : {}) }));
  const notRecorded = [
    !history.some((h) => h.change === 'added') && `no accepted changeset in this session's history added ${id} (the history starts when the project is opened)`,
    k.source.quote === undefined && `no quote: the words ${id} comes from are not recorded`,
    !k.source.datasheet && 'no datasheet page or spec item is recorded as its source (a ledger entry records who set it and their words)',
    !parts.length && `${id} is on no part`,
    !nets.length && `no net is named by ${id}`,
    !items.length && `no spec item names or verifies ${id}${d.spec ? '' : ' (the design has no spec)'}`,
    !waivers.length && `no waiver names ${id}`,
    !findings.length && `no finding names ${id}`,
  ].filter((x): x is string => !!x);
  return {
    constraint: id,
    kind: k.kind,
    text,
    strength: k.strength,
    domain: k.domain,
    ...(k.value !== undefined ? { value: k.value } : {}),
    ...(k.maxMm !== undefined ? { max_mm: k.maxMm } : {}),
    by: k.source.type,
    ...(k.source.quote !== undefined ? { quote: k.source.quote } : {}),
    ...(k.source.datasheet ? { datasheet: datasheetPage(d, k) } : {}),
    history,
    parts,
    pins,
    nets,
    ...(k.key !== undefined && (k.kind === 'room' || k.kind === 'sch_block') ? { block: k.key } : {}),
    ...(k.sheet !== undefined ? { sheet: d.sheets[k.sheet]?.name ?? k.sheet } : {}),
    spec: items,
    waivers,
    findings,
    not_recorded: notRecorded,
  };
}
