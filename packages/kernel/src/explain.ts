/**
 * design_query explain for a part: why it is here and why this value, from what the design records
 * and nothing else (docs/design/agent-workflows.md §6). Read-only: it reads the design, the commits
 * the kernel keeps for undo and the spec's evaluation, and changes none of them.
 */
import type { Component, Design, ExplainAnswer, HistoryEntry, SpecAnswer } from '@4k7/schema';
import { boardList, boardOf, multiBoard } from './boards.ts';
import { describeConstraint } from './netops.ts';
import { cardOf, valueOf } from './doc.ts';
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

/**
 * `commits`: the accepted ones oldest first, then the pending change if there is one. `spec`: the
 * evaluated spec and the facts it read, or null when the design has none.
 */
export function explainPart(d: Design, c: Component, commits: Commit[], spec: { answer: SpecAnswer; facts: SpecFacts } | null): ExplainAnswer {
  const ref = c.refdes;
  const card = cardOf(d, c.part);
  const history: ExplainAnswer['history'] = [];
  for (const x of commits) {
    const ch = changeOf(c.id, x);
    if (!ch) continue;
    const e = x.entry;
    history.push({ entry: e?.id ?? null, change: e ? ch.change : 'pending', summary: x.summary, by: e?.by ?? null, time: e?.time ?? null, ...(ch.what ? { what: ch.what } : {}) });
  }
  // spec items: their text names the refdes, a check verifier names the part, or a part verifier counts it
  const word = new RegExp(`(^|[^A-Za-z0-9_])${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_])`);
  const items: ExplainAnswer['spec'] = [];
  for (const it of spec?.answer.items ?? []) {
    const stored = d.spec?.[it.id];
    if (!stored) continue;
    const verifiers = it.verify.filter((_, i) => {
      const v = stored.verify[i]!;
      if (v.kind === 'check') return (v.entities ?? []).some((e) => entityTarget(e).comp === c.id);
      if (v.kind === 'part') return partsCounted(v, spec!.facts).some((p) => p.refdes === ref);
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
