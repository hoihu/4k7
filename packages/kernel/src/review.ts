/**
 * The boundary check of a reviewer's finding: every entity in the design, at least one in the run's
 * scope, every piece of evidence one the run saw. It does not judge whether the finding is right.
 * See docs/design/reviewers.md §2.
 */
import { BoardImageInput, CalcCall, FindingInput, ImageInput, QueryOp, REVIEW_QUERY_EXCLUDED, ReviewFinding, type Design, type Diagnostic, type EditOp, type Evidence, type OpResult, type Rejection, type ReviewRecord } from '@4k7/schema';
import { hash } from './board.ts';
import { boardNameOf, boardOf, multiBoard } from './boards.ts';
import { canonicalJson, stableJson } from './canonical.ts';
import { applyWaivers, cardOf, closest, findComponent, findNet, isGroundNet, natCmp, netMembers, pinLabel, reject, RejectError, resolvePins, type PinHandle } from './doc.ts';
import { formatZod } from './kernel.ts';
import { blockAssignment } from './layout.ts';

/** What the run reviews: the ids of its parts (a block's, a mate's connectors, or every part). */
export interface ReviewScope {
  parts: string[];
  /** What it is; a datasheet scope's `{ part }` is the IC whose datasheet the run reads. */
  scope?: ReviewRecord['scope'];
}

/** A scope as reviewScopes lists it: its record key ("schematic:block:Power in"), what it is, its boards and its fingerprint. */
export interface ReviewScopeEntry extends ReviewScope {
  key: string;
  scope: ReviewRecord['scope'];
  /** The ids of its parts' boards, in the order of its parts. */
  boards: string[];
  fingerprint: string;
}

/**
 * The design's review scopes (docs/design/reviewers.md §4): a scope per functional block (with the
 * parts the layout guesses into it), one for the parts in no block, one per mate; a design without
 * blocks is one design scope. Each part is in one block or loose scope, whatever its board. After them
 * a datasheet scope per IC whose card has a datasheet (docs/design/datasheet-reviewer.md §2): the IC and
 * the parts sharing a non-ground net with it, within its block when it is in one.
 */
export function reviewScopes(d: Design): ReviewScopeEntry[] {
  const inBlock = new Map<string, string[]>();
  for (const s of Object.values(d.sheets).sort((a, b) => a.order - b.order)) {
    for (const b of blockAssignment(d, s.id)?.blocks ?? []) inBlock.set(b.title, [...(inBlock.get(b.title) ?? []), ...b.ids]);
  }
  const placed = new Set([...inBlock.values()].flat());
  const rest = Object.keys(d.components).filter((id) => !placed.has(id)).sort((a, b) => natCmp(d.components[a]!.refdes, d.components[b]!.refdes));
  const scopes: Omit<ReviewScopeEntry, 'boards' | 'fingerprint'>[] = inBlock.size
    ? [...[...inBlock].map(([title, parts]) => ({ key: `schematic:block:${title}`, scope: { block: title }, parts })), ...(rest.length ? [{ key: 'schematic:loose', scope: { loose: true as const }, parts: rest }] : [])]
    : [{ key: 'schematic:design', scope: { design: true }, parts: rest }];
  for (const m of Object.values(d.mates ?? {})) scopes.push({ key: `schematic:mate:${m.id}`, scope: { mate: m.id }, parts: [m.a, m.b].filter((id) => d.components[id]) });
  const members = netMembers(d);
  const byRefdes = (a: string, b: string) => natCmp(d.components[a]!.refdes, d.components[b]!.refdes);
  for (const c of Object.values(d.components).sort((a, b) => natCmp(a.refdes, b.refdes))) {
    const card = cardOf(d, c.part);
    if (card?.category !== 'ic' || !card.datasheet) continue;
    const block = [...inBlock.values()].find((ids) => ids.includes(c.id));
    const near = new Set<string>();
    for (const n of new Set(Object.values(c.pins))) {
      if (d.nets[n] && isGroundNet(d.nets[n])) continue;
      for (const m of members.get(n) ?? []) if (m.comp.id !== c.id && (!block || block.includes(m.comp.id))) near.add(m.comp.id);
    }
    scopes.push({ key: `datasheet:part:${c.id}`, scope: { part: c.id }, parts: [c.id, ...[...near].sort(byRefdes)] });
  }
  return scopes.map((s) => {
    const mate = 'mate' in s.scope ? d.mates![s.scope.mate]! : undefined;
    const doc = 'part' in s.scope ? (cardOf(d, d.components[s.scope.part]!.part)?.provenance.document ?? null) : null;
    const extra = mate ? { kind: mate.kind, cable: mate.cable ?? null, map: mate.map ?? null } : 'part' in s.scope ? { document: doc } : null;
    return { ...s, boards: [...new Set(s.parts.map((id) => boardOf(d, d.components[id]!)))], fingerprint: fingerprint(d, s.parts, extra) };
  });
}

/**
 * A scope's fingerprint: its circuit only, canonical, hashed (FNV-1a, 8 hex digits). Its parts (card
 * and its hash, params, dnp, no-connect marks, board), the net of each pin, each net's name and
 * attributes and the other parts' pins on it, the spec items naming its parts or nets. Where things
 * stand on a sheet or a board is not in it. See docs/design/reviewers.md §3.
 */
function fingerprint(d: Design, parts: string[], extra: unknown): string {
  const ids = new Set(parts);
  const members = netMembers(d);
  const nets = new Set(parts.flatMap((id) => Object.values(d.components[id]!.pins)));
  const name = (id: string) => d.nets[id]?.name ?? id;
  const comps = parts.map((id) => {
    const c = d.components[id]!;
    return { id, part: c.part, card: hash(stableJson(cardOf(d, c.part) ?? null)), params: c.params, dnp: !!c.dnp, nc: [...c.noConnect].sort(), board: boardOf(d, c), pins: Object.fromEntries(Object.entries(c.pins).map(([p, n]) => [p, name(n)])) };
  });
  const netList = [...nets].map((id) => ({
    name: name(id),
    attrs: d.nets[id]?.attrs ?? {},
    outside: (members.get(id) ?? []).filter((m) => !ids.has(m.comp.id)).map((m) => `${m.comp.refdes}.${m.pin.name}`).sort(),
  }));
  const names = (e: string) => ids.has(e.split('.')[0]!) || (e.startsWith('net:') && nets.has(e.slice(4)));
  const spec = Object.values(d.spec ?? {}).filter((q) => q.verify.some((v) => (v.kind === 'measure' && !!v.net && nets.has(v.net)) || (v.kind === 'check' && !!v.entities?.some(names))));
  const by = <T>(k: (x: T) => string) => (a: T, b: T) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0);
  return hash(stableJson({ comps: comps.sort(by((c) => c.id)), nets: netList.sort(by((n) => n.name)), spec: spec.sort(by((q) => q.id)), extra }));
}

/** True for a datasheet scope's key (docs/design/datasheet-reviewer.md §2). */
export const isDatasheetScope = (key: string) => key.startsWith('datasheet:');

/** The code of a scope's findings, by its kind: REV.DATASHEET on a datasheet scope, REV.SCHEMATIC on the others. */
export const reviewCode = (key: string) => (isDatasheetScope(key) ? 'REV.DATASHEET' : 'REV.SCHEMATIC');

/** get_review_scopes: each scope with its kind, its parts by refdes, on several boards its boards by name, and its record: fresh, stale or missing. */
export function reviewScopesAnswer(d: Design) {
  const multi = multiBoard(d);
  return {
    scopes: reviewScopes(d).map((s) => {
      const r = d.reviews?.[s.key];
      const review = !r ? 'missing' : r.fingerprint === s.fingerprint ? 'fresh' : 'stale';
      return {
        key: s.key,
        kind: isDatasheetScope(s.key) ? ('datasheet' as const) : ('schematic' as const),
        ...('part' in s.scope ? { part: d.components[s.scope.part]!.refdes } : s.scope),
        parts: s.parts.map((id) => d.components[id]!.refdes).sort(natCmp),
        ...(multi ? { boards: s.boards.map((b) => boardNameOf(d, b)) } : {}),
        fingerprint: s.fingerprint,
        review,
        ...(review === 'fresh' ? { findings: r!.findings.length } : {}),
        ...(r?.cost ? { cost: r.cost } : {}),
      };
    }),
    note: "Each part is in one block scope (guessed ones included) or in the loose parts; each mate is a scope of its own. A fingerprint changes with its scope's circuit (parts, values, cards, nets, boards), not with where symbols or footprints stand. review: fresh (its findings are in get_diagnostics), stale (changed since it was reviewed; its findings are not listed) or missing (never reviewed). kind datasheet: one IC with its datasheet and the parts on its nets (ground left out); its fingerprint also holds the datasheet document. Its findings are REV.DATASHEET, read against that datasheet (get_guide review_datasheet).",
  };
}

/**
 * The findings of the fresh records (their fingerprint is the scope's now) as diagnostics, with their
 * evidence and marked where a waiver covers them; a stale record's are left out, and come back when
 * undo brings its scope back. See docs/design/reviewers.md §3. A finding's proposed constraint is its
 * fix hint, a `constrain` op; once the ledger holds it the finding is left out
 * (docs/design/datasheet-reviewer.md §2).
 */
export function reviewDiagnostics(d: Design): Diagnostic[] {
  if (!d.reviews) return [];
  const now = new Map(reviewScopes(d).map((s) => [s.key, s.fingerprint]));
  const out: Diagnostic[] = Object.entries(d.reviews)
    .filter(([key, r]) => now.get(key) === r.fingerprint)
    .flatMap(([, r]) =>
      r.findings.flatMap((f) => {
        const hint = f.constraint && proposal(d, f);
        if (hint === null) return [];
        return [{ code: f.code, severity: f.severity, message: f.message, entities: [...f.entities], evidence: structuredClone(f.evidence), ...(hint ? { fixHints: [hint] } : {}) }];
      }),
    );
  applyWaivers(d, out);
  return out;
}

/**
 * A finding's proposed near constraint as a `constrain` op, with the page of its datasheet evidence on
 * b; null when the ledger holds it already (same a, b and pin, a limit no larger); undefined when its
 * parts or pin are no longer in the design.
 */
function proposal(d: Design, f: ReviewFinding): EditOp | null | undefined {
  const k = f.constraint!;
  const a = findComponent(d, k.a);
  const b = findComponent(d, k.b);
  if (!a || !b) return undefined;
  let pin: string;
  try {
    pin = resolvePins(d, `${b.refdes}.${k.pin}`)[0]!.pin.number;
  } catch (e) {
    if (e instanceof RejectError) return undefined;
    throw e;
  }
  if (Object.values(d.ledger).some((c) => c.kind === 'near' && c.a === a.id && c.b === b.id && c.key === pin && (c.maxMm ?? 3) <= k.max_mm)) return null;
  const page = f.evidence.find((e) => e.kind === 'datasheet' && findComponent(d, e.part)?.id === b.id) as { page: number } | undefined;
  if (!page) return undefined;
  return { op: 'constrain', kind: 'near', a: a.refdes, b: b.refdes, pin: k.pin, max_mm: k.max_mm, strength: 'soft', from: { part: b.refdes, page: page.page }, ...(k.quote ? { quote: k.quote } : {}) };
}

/**
 * record_review: a run's findings for one scope, each through the boundary check against the design
 * and the scope, with its own evidence as what the run saw (the run checked that when it was
 * reported). Replaces the scope's record and drops the records of scopes that are gone.
 */
export function recordReview(d: Design, op: Extract<EditOp, { op: 'record_review' }>): OpResult {
  const scopes = reviewScopes(d);
  const s = scopes.find((x) => x.key === op.scope);
  if (!s) reject({ code: 'REF_UNKNOWN', message: `No review scope "${op.scope}"; get_review_scopes lists them.`, candidates: closest(op.scope, scopes.map((x) => x.key)) });
  const findings: ReviewFinding[] = [];
  op.findings.forEach((input, i) => {
    const code = ReviewFinding.shape.code.safeParse(input.code);
    if (!code.success) reject({ code: 'INVALID_OP', message: `Finding ${i + 1}: code must be REV.<KIND>, e.g. REV.SCHEMATIC.` });
    const ev = (FindingInput.shape.evidence.safeParse(input.evidence).data ?? []) as Evidence[];
    const seen: ReviewSeen = {
      pages: ev.flatMap((e) => (e.kind === 'datasheet' ? [{ part: e.part, page: e.page }] : [])),
      queries: ev.flatMap((e) => (e.kind === 'query' ? [e.query] : [])),
      calcs: ev.flatMap((e) => (e.kind === 'calc' ? [{ call: e.call, result: e.result ?? {} }] : [])),
      pictures: ev.flatMap((e) => (e.kind === 'picture' ? [{ tool: e.tool, input: e.input }] : [])),
    };
    const r = checkFinding(d, input, { code: code.data, scope: s, seen, reported: findings });
    if (!r.ok) reject({ ...r.refusal, message: `Finding ${i + 1}: ${r.refusal.message}` });
    findings.push(r.finding);
  });
  const kept = new Set(scopes.map((x) => x.key));
  const reviews: Record<string, ReviewRecord> = Object.fromEntries(Object.entries(d.reviews ?? {}).filter(([key]) => kept.has(key)));
  reviews[s.key] = { kind: isDatasheetScope(s.key) ? 'datasheet' : 'schematic', scope: s.scope, fingerprint: op.fingerprint, findings, ...(op.cost ? { cost: op.cost } : {}), ...(op.model ? { model: op.model } : {}) };
  d.reviews = reviews;
  const stale = op.fingerprint !== s.fingerprint ? ' (the scope has changed since: stale)' : '';
  return { op: op.op, effect: `recorded the review of ${s.key}: ${findings.length} finding${findings.length === 1 ? '' : 's'}${stale}`, ids: [s.key] };
}

/** What the run read, ran and was shown; the run keeps only calls that answered without an error. */
export interface ReviewSeen {
  pages: { part: string; page: number }[];
  queries: unknown[];
  calcs: { call: unknown; result: Record<string, unknown> }[];
  pictures: { tool: 'get_schematic_image' | 'get_board_image'; input: unknown }[];
}

export type Refusal = Omit<Rejection, 'opIndex'>;
export type FindingCheck = { ok: true; finding: ReviewFinding } | { ok: false; refusal: Refusal };

export function checkFinding(d: Design, input: unknown, run: { code: string; scope: ReviewScope; seen: ReviewSeen; reported: ReviewFinding[] }): FindingCheck {
  // the code fits the scope's kind: a datasheet scope's findings are REV.DATASHEET, the others' are not
  const part = run.scope.scope && 'part' in run.scope.scope ? run.scope.scope.part : undefined;
  if (part !== undefined && run.code !== 'REV.DATASHEET') return refuse('INVALID_OP', `${run.code} does not fit this scope: it is the datasheet review of ${d.components[part]?.refdes ?? part}, whose findings are REV.DATASHEET.`);
  if (part === undefined && run.code === 'REV.DATASHEET') return refuse('INVALID_OP', 'REV.DATASHEET does not fit this scope: it is reported on a datasheet scope (one IC, datasheet:part:…), and this is a schematic scope, whose findings are REV.SCHEMATIC.');
  const kind = (input as { constraint?: { kind?: unknown } } | null)?.constraint?.kind;
  if (kind !== undefined && kind !== 'near') return refuse('CONSTRAINT_INVALID', `constraint: kind ${JSON.stringify(kind)} is not proposed by a reviewer; only near (a part kept within max_mm of a pin of the IC). Report other advice as an info finding with its page.`);
  const parsed = FindingInput.safeParse(input);
  if (!parsed.success) return refuse('INVALID_OP', `${formatZod(parsed.error.issues)}. Report severity (warning or info), a message of at most 400 characters, at least one entity and one piece of evidence.`);
  const f = parsed.data;
  const scope = new Set(run.scope.parts);
  try {
    const named = f.entities.map((e) => entity(d, e, scope));
    if (!named.some((n) => n.inScope)) {
      const parts = run.scope.parts.map((id) => d.components[id]?.refdes ?? id).join(', ');
      return refuse('OUT_OF_SCOPE', `None of ${f.entities.join(', ')} is in this review's scope (${parts}). Name at least one of its parts, their pins or nets.`);
    }
    const entities = named.map((n) => n.name);
    const evidence = f.evidence.map((e) => resolve(d, e, run.seen));
    const constraint = f.constraint && proposed(d, f.constraint, run, evidence);
    const key = (x: { entities: string[]; message: string }) => canonicalJson([[...x.entities].sort(), x.message]);
    if (run.reported.some((r) => key(r) === key({ entities, message: f.message }))) {
      return refuse('FINDING_REPEATED', 'This run reported the same finding already. Report something new, or stop.');
    }
    return { ok: true, finding: { code: run.code, severity: f.severity, message: f.message, entities, evidence, ...(constraint ? { constraint } : {}) } };
  } catch (e) {
    if (e instanceof RejectError) return { ok: false, refusal: e.rejection };
    throw e;
  }
}

/**
 * A finding's proposed near constraint, checked as `constrain` would check it and against the run: b is
 * the scope's IC, a has a pin on the pin's net, both on one board, max_mm in (0, 50], and the finding
 * has datasheet evidence on b. Kept with a and b by refdes and the pin as given.
 * See docs/design/datasheet-reviewer.md §2.
 */
function proposed(d: Design, k: NonNullable<FindingInput['constraint']>, run: { code: string; scope: ReviewScope }, evidence: Evidence[]): NonNullable<ReviewFinding['constraint']> {
  if (run.code !== 'REV.DATASHEET') fail('CONSTRAINT_INVALID', `constraint: only a datasheet review (REV.DATASHEET) proposes a constraint, not ${run.code}. Leave it out and say in the message what should be done.`);
  const ic = run.scope.scope && 'part' in run.scope.scope ? d.components[run.scope.scope.part] : undefined;
  const b = findComponent(d, k.b);
  if (!ic || !b || b.id !== ic.id) fail('CONSTRAINT_INVALID', `constraint: b must be the IC this review reads the datasheet of${ic ? ` (${ic.refdes})` : ''}, not "${k.b}".`, ic ? [ic.refdes] : undefined);
  const a = findComponent(d, k.a);
  if (!a) fail('REF_UNKNOWN', `constraint: no component "${k.a}".`, closest(k.a, Object.values(d.components).map((x) => x.refdes)));
  if (a.id === b.id) fail('CONSTRAINT_INVALID', `constraint: a and b are the same component (${b.refdes}).`);
  let pins: PinHandle[];
  try {
    pins = resolvePins(d, `${b.refdes}.${k.pin}`);
  } catch (e) {
    if (e instanceof RejectError) fail('PIN_UNKNOWN', `constraint: ${e.rejection.message.replace(/\.$/, '')}: pin must be a pin of ${b.refdes}.`, e.rejection.candidates);
    throw e;
  }
  if (pins.length > 1) fail('PIN_UNKNOWN', `constraint: ${b.refdes}.${k.pin} is ${pins.length} pins (${pins.map((h) => h.pin.number).join(', ')}): give the number of the one ${a.refdes} is kept near.`, pins.map((h) => `${b.refdes}.${h.pin.number}`));
  const net = b.pins[pins[0]!.pin.number];
  if (!net || !Object.values(a.pins).includes(net)) {
    fail('CONSTRAINT_INVALID', `constraint: ${a.refdes} has no pin on ${pinLabel(pins[0]!)}'s net${net ? ` (${d.nets[net]?.name ?? net})` : ''}: a part is kept near a pin it shares a net with.`);
  }
  const ba = boardOf(d, a);
  const bb = boardOf(d, b);
  if (ba !== bb) fail('BOARD_INVALID', `constraint: ${a.refdes} is on board "${boardNameOf(d, ba)}", ${b.refdes} on board "${boardNameOf(d, bb)}": parts near each other are on one board.`);
  if (!(k.max_mm > 0 && k.max_mm <= 50)) fail('CONSTRAINT_INVALID', `constraint: max_mm ${k.max_mm} is outside (0, 50] mm. Give the datasheet's distance; "as close as possible" with no number is 3.`);
  if (!evidence.some((e) => e.kind === 'datasheet' && e.part === b.refdes)) fail('CONSTRAINT_INVALID', `constraint: give the page of ${b.refdes}'s datasheet this comes from as datasheet evidence (part ${b.refdes}).`);
  return { kind: 'near', a: a.refdes, b: b.refdes, pin: k.pin, max_mm: k.max_mm, ...(k.quote ? { quote: k.quote } : {}) };
}

const refuse = (code: Refusal['code'], message: string, candidates?: string[]): FindingCheck => ({ ok: false, refusal: { code, message, ...(candidates ? { candidates } : {}) } });

function fail(code: Refusal['code'], message: string, candidates?: string[]): never {
  throw new RejectError({ code, message, ...(candidates ? { candidates } : {}) });
}

/** "U1", "U1.GPIO9" or "net:LED", as the design names it, and whether it is in the scope. */
function entity(d: Design, e: string, scope: Set<string>): { name: string; inScope: boolean } {
  if (e.startsWith('net:')) {
    const net = findNet(d, e.slice(4));
    if (!net) fail('NET_UNKNOWN', `No net "${e.slice(4)}".`, closest(e.slice(4), Object.values(d.nets).map((n) => n.name)));
    const inScope = Object.values(d.components).some((c) => scope.has(c.id) && Object.values(c.pins).includes(net.id));
    return { name: `net:${net.name}`, inScope };
  }
  if (e.includes('.')) {
    const pin = resolvePins(d, e)[0]!;
    return { name: pinLabel(pin), inScope: scope.has(pin.comp.id) };
  }
  const c = findComponent(d, e);
  if (!c) {
    const net = findNet(d, e);
    fail('REF_UNKNOWN', net ? `No component "${e}"; for the net write "net:${net.name}".` : `No component "${e}".`, closest(e, Object.values(d.components).map((x) => x.refdes)));
  }
  return { name: c.refdes, inScope: scope.has(c.id) };
}

/** The evidence as kept, or a refusal: it must resolve in the design and be something the run saw. */
function resolve(d: Design, e: Evidence, seen: ReviewSeen): Evidence {
  const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
  if (e.kind === 'datasheet') {
    const c = findComponent(d, e.part);
    if (!c) fail('EVIDENCE_UNRESOLVED', `"${e.part}" is not a component of the design; name the part whose datasheet you read.`, closest(e.part, Object.values(d.components).map((x) => x.refdes)));
    if (!cardOf(d, c.part)?.datasheet) fail('EVIDENCE_UNRESOLVED', `${c.refdes} (${c.part}) has no datasheet; give other evidence.`);
    if (!seen.pages.some((p) => p.page === e.page && findComponent(d, p.part)?.part === c.part)) {
      fail('EVIDENCE_UNRESOLVED', `This run did not read page ${e.page} of ${c.refdes}'s datasheet; read it with read_datasheet first.`);
    }
    return { kind: 'datasheet', part: c.refdes, page: e.page };
  }
  if (e.kind === 'query') {
    if ((REVIEW_QUERY_EXCLUDED as readonly string[]).includes(e.query.op)) fail('EVIDENCE_UNRESOLVED', `A reviewer may not use ${e.query.op}; give a query you ran.`);
    if (!seen.queries.some((q) => same(QueryOp.safeParse(q).data, e.query))) {
      fail('EVIDENCE_UNRESOLVED', `This run did not run that ${e.query.op}, or it answered with an error; run it with design_query first.`);
    }
    return e;
  }
  if (e.kind === 'calc') {
    const ran = seen.calcs.find((x) => same(CalcCall.safeParse(x.call).data, e.call));
    if (!ran) fail('EVIDENCE_UNRESOLVED', `This run did not make that calc call, or it failed; run it with calc first.`);
    return { kind: 'calc', call: e.call, result: ran.result };
  }
  const schema = e.tool === 'get_schematic_image' ? ImageInput : BoardImageInput;
  const want = schema.safeParse(e.input);
  if (!want.success || !seen.pictures.some((p) => p.tool === e.tool && same(schema.safeParse(p.input).data, want.data))) {
    fail('EVIDENCE_UNRESOLVED', `This run was not shown that picture (${e.tool} with that input); call ${e.tool} first.`);
  }
  return e;
}
