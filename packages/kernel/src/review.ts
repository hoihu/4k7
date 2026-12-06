/**
 * The boundary check of a reviewer's finding: every entity in the design, at least one in the run's
 * scope, every piece of evidence one the run saw. It does not judge whether the finding is right.
 * See docs/design/reviewers.md §2.
 */
import { BoardImageInput, CalcCall, FindingInput, ImageInput, QueryOp, REVIEW_QUERY_EXCLUDED, type Design, type Evidence, type Rejection, type ReviewFinding } from '@4k7/schema';
import { canonicalJson } from './canonical.ts';
import { cardOf, closest, findComponent, findNet, pinLabel, RejectError, resolvePins } from './doc.ts';
import { formatZod } from './kernel.ts';

/** What the run reviews: the ids of its parts (a block's, a mate's connectors, or every part). */
export interface ReviewScope {
  parts: string[];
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
    const key = (x: { entities: string[]; message: string }) => canonicalJson([[...x.entities].sort(), x.message]);
    if (run.reported.some((r) => key(r) === key({ entities, message: f.message }))) {
      return refuse('FINDING_REPEATED', 'This run reported the same finding already. Report something new, or stop.');
    }
    return { ok: true, finding: { code: run.code, severity: f.severity, message: f.message, entities, evidence } };
  } catch (e) {
    if (e instanceof RejectError) return { ok: false, refusal: e.rejection };
    throw e;
  }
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
