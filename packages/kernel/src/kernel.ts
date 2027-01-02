/**
 * The design kernel: committed design + agent working copy (draft), transactions,
 * proposals (changesets), history. Synchronous and deterministic; the web app runs it
 * in a Web Worker.
 */
import {
  GuideTopic,
  QueryOp,
  Transaction,
  emptyDesign,
  type Component,
  type Design,
  type BoardSettings,
  type DesignSummary,
  type Scorecard,
  type LabelView,
  type Diagnostic,
  type DiagnosticCounts,
  type HistoryEntry,
  type Proposal,
  type Rejection,
  type OptimizeScope,
  type SchematicView,
  type ScopeInfo,
  type ScopeOutcome,
  type TransactionResult,
  type BoardPlace,
  type BoardView,
  type BringUpPlan,
  type DescriptionView,
  type SheetView,
  type StoredCopper,
  type SchematicRule,
  PAGE,
  boardSummary,
  diagnosticsAnswer,
  type DrcFilter,
  resolveChecks,
  type CheckSettings,
  DEFAULT_BOARD,
  countDiagnostics,
  fabPresets,
  fabSummary,
  trackWidthFor,
  viaCurrentFor,
  viasForCurrent,
  enclosureAnswer,
  enclosureGraphicsInfo,
  boardStackup,
  COPPER_ORDER,
  type SymbolView,
  type SpecAnswer,
  type SpecItem,
  type SpecVerifier,
  type FocusHint,
  type Track,
  type Via,
  padHasPin,
} from '@4k7/schema';
import { packageChoice, packageOf, packageOptions, searchParts } from '@4k7/parts';
import { applyOp } from './apply.ts';
import { describeConstraint } from './netops.ts';
import { descriptionView } from './sheetops.ts';
import { diagKey, runChecks, sortDiagnostics } from './checks.ts';
import { crossChecks } from './xcheck.ts';
import { cableLengths, stackCollisions } from './stackfit.ts';
import { computeHunks, constraintFocus, mergeHunks } from './diff.ts';
import { RejectError, applyWaivers, cardOf, clone, closest, componentsSorted, findComponent, findNet, gcNets, gcParts, isGroundNet, isPowerNet, natCmp, netMembers, paramsOf, queryError, valueOf, workCopy } from './doc.ts';
import { Memo, drawingInputs, reviewInputs, specInputs } from './derive.ts';
import { evaluateSpec, specFacts, statusLine, type SpecFacts, type SpecResult } from './spec.ts';
import { specify } from './specops.ts';
import { syncDrawing, viewOf } from './drawing.ts';
import { keepForcedNets } from './netdraw.ts';
import { blockAssignment } from './layout.ts';
import { reviewDiagnostics, reviewScopesAnswer } from './review.ts';
import { bulkCaps, copperKey, powerPads, layoutBoard, placedOf, planePlan, routerCopperIds } from './board.ts';
import { bulkCapPads, copperDrc, padDrop } from './drc.ts';
import { currentCheck, currentMapAnswer, currentRise, layerCopper } from './current.ts';
import { powerTreeAnswer } from './powertree.ts';
import { pinMapAnswer } from './pinmap.ts';
import { explainConstraint, explainNet, explainPart, explainValue, type Commit } from './explain.ts';
import { scorecard } from './scorecard.ts';
import { bringUpPlan } from './bringup.ts';
import type { RouteProgress } from './router.ts';
import type { ImportSources } from './importops.ts';
import { HELPER_TX_MS, annotateChecks, drawsCopper, followParts, movesParts, relayBroken, type HelperHooks } from './copperops.ts';
import { canonicalJson, migrate } from './canonical.ts';
import { MIN_FREE, circuitSignature, guardOp, measure, positions, resolveScope, ripple, widenScope, type ResolvedScope } from './scope.ts';
import { schematicChecks } from './schcheck.ts';
import { tryPlacements } from './trial.ts';
import { blockView } from './blocklayout.ts';
import { orientationOf, type Orientation } from './boardops.ts';
import { suggestMoves } from './suggest.ts';
import { neighbourhood, type Centre } from './neighbourhood.ts';
import { REGION_MAX_MM, regionAscii } from './regionascii.ts';
import { regionSvg } from './regionsvg.ts';
import { netQuality } from './netquality.ts';
import { boardChanges, type Look } from './changes.ts';
import { impedanceText, resolveRule } from './lines.ts';
import { lineBoard } from './lineops.ts';
import { padsAtPose } from './placer.ts';
import { ruleText } from './userrules.ts';
import { spiceNetlist } from './spice.ts';
import { benchDeck } from './simulate.ts';
import { tolerancesAnswer } from './tolerance.ts';
import { BoardAmbiguousError, boardFor, boardList, boardOf, commitFocus, exportNets, findBoard, focusBoard, multiBoard, ownTrackWidth, settingsOf } from './boards.ts';
import { cableTable, matePairs, pairsText, type CableEntry } from './mates.ts';
import { assemblyOf } from './assembly.ts';
import { blocksOfProject, boardOfProject, designFromText } from './reuse.ts';
import { diffDesigns, diffRows, FIRST_BOARD, formatDesignDiff, type DesignDiff, type DiffRow } from '@4k7/schema';
import { diffOverlay, rowHunks, type DiffOverlay, type Side } from './diffoverlay.ts';
import { opBoard } from './apply.ts';

/**
 * What Kernel.compare holds the working copy against (the older side, `a`): the pending changeset
 * (committed against the draft), the design as opened, a history step by its HistoryEntry id (`step`:
 * the design after that commit instead of now, "what did this step do"), or a saved design given as
 * its file's text. See docs/design/diff-overlay.md §3.
 */
export type CompareAgainst = 'pending' | 'opened' | { history: number; step?: boolean } | { file: string };

/** A comparison as the app draws and lists it: the word diff, its rows, and the canvas items. */
export interface Comparison {
  diff: DesignDiff;
  rows: DiffRow[];
  overlay: DiffOverlay;
  /** Pending only: the changeset hunk that carries each row (rowHunks), so a hunk switched off hides its marks. */
  hunks?: Record<string, string>;
}

interface Analysis {
  view: SchematicView;
  diagnostics: Diagnostic[];
}

export interface KernelState {
  /** The design the UI shows: the draft while a proposal is pending, else committed. */
  view: SchematicView;
  diagnostics: Diagnostic[];
  counts: DiagnosticCounts;
  proposal: Proposal | null;
  ledger: { id: string; text: string; strength: 'hard' | 'soft'; quote?: string; status: string; focus?: FocusHint }[];
  history: HistoryEntry[];
  canUndo: boolean;
  canRedo: boolean;
  /** The commit redo would re-apply, or null. (The one undo would take back is `history[0]`.) */
  nextRedo: HistoryEntry | null;
  summary: DesignSummary;
  /** The design description (describe), or null while none is written. */
  description: DescriptionView | null;
  /** The boards (id, name), first board first: one unless the design has several (add_board). */
  boards: { id: string; name: string }[];
  /** The spec with each item's status (get_spec), or null while the design has none. See docs/design/spec.md. */
  spec: SpecAnswer | null;
  /** Each review scope as get_review_scopes lists it, with its record's cost; empty while the design has no record (reviewers.md §5). */
  reviews: ReturnType<typeof reviewScopesAnswer>['scopes'];
}

/** The SCH checks read the drawing and nothing of the board: a part moved there leaves them as they were. */
const schematicFindings = new Memo<Diagnostic[]>('schematic checks', 4);
/**
 * Whether a transaction is committed at once rather than left pending for the user to accept: one of
 * record_review ops only (a reviewer's findings change no circuit), while nothing else is pending (else
 * the record joins that change, whose working copy it reviewed). See docs/design/reviewers.md §3.
 */
export function commitsAtOnce(ops: readonly { op: string }[], nothingPending: boolean): boolean {
  return nothingPending && ops.length > 0 && ops.every((o) => o.op === 'record_review');
}

/** The spec's status, by its items, the waivers and the facts its verifiers read (spec.ts). */
const specResults = new Memo<SpecResult>('spec', 8);
/** The findings of the fresh reviewer runs, by the records and the scopes' circuit (review.ts). */
const reviewResults = new Memo<Diagnostic[]>('reviews', 8);
/** get_copper on the router's copper lists at most this many tracks and this many vias (a routed board has hundreds). */
const ROUTER_COPPER_CAP = 100;

/** What the app read for a query (Kernel.query): the agent's guides by topic (each design doc as it is), and the stored projects as for transact. */
export interface QueryContext {
  guides?: Partial<Record<GuideTopic, string>>;
  sources?: ImportSources;
}

/** get_guide: the guide's design doc without its header for people (title and status lines). */
function guideAnswer(topic: unknown, guides?: QueryContext['guides']): unknown {
  const t = GuideTopic.safeParse(topic);
  if (!t.success) return { error: `No guide ${JSON.stringify(topic ?? null)}. Guides: ${GuideTopic.options.join(', ')}.`, guides: GuideTopic.options };
  const doc = guides?.[t.data];
  if (doc === undefined) return { error: `The ${t.data} guide was not handed to the kernel: the app (or the eval) passes the guides with get_guide.` };
  return doc.replace(/^#[^\n]*\n+(>[^\n]*\n)+\n*/, '');
}

export class Kernel {
  private committed: Design;
  private draft: Design;
  private cache = new WeakMap<Design, Analysis>();
  /** Each design's boards as laid out (routing included), by board id. */
  private boardViews = new WeakMap<Design, Map<string, BoardView>>();
  /** Each design's board focuses (boards.ts) the views are computed from, by board id. */
  private focuses = new WeakMap<Design, Map<string, Design>>();
  /** Bumped whenever the working copy changes (not by copper kept as a cache): what the route helper's results are for. */
  private rev = 0;
  private undoStack: { design: Design; entry: HistoryEntry }[] = [];
  /** Commits taken back by undo, newest last; any new commit clears it. */
  private redoStack: { design: Design; entry: HistoryEntry }[] = [];
  private history: HistoryEntry[] = [];
  private historySeq = 1;
  private pendingSummaries: string[] = [];
  /** The design as opened (constructor, load), and each board's working copy at the last get_changes on it, by board id: what get_changes compares with. */
  private opened: Design;
  private looks = new Map<string, Design>();
  /** The Optimize area while the agent works on it, with the state it started from. */
  private scoped: { sc: ResolvedScope; sheet: SheetView; pos: Map<string, readonly number[]>; circuit: string } | null = null;
  /** The SCH checks with the levels they run at (setChecks); the shipped levels until the user changes them. */
  private rules: Record<string, SchematicRule> = resolveChecks();

  constructor(design?: Design) {
    this.committed = design ? migrate(clone(design)) : emptyDesign();
    syncDrawing(this.committed);
    this.draft = this.committed;
    this.opened = this.committed;
  }

  /* ------------------------------ analysis -------------------------------- */

  private analyse(d: Design): Analysis {
    let a = this.cache.get(d);
    if (!a) {
      const view = viewOf(d);
      // (copies: the waivers are marked on them)
      const sch = schematicFindings.get(`${JSON.stringify(this.rules)}|${drawingInputs(d)}|${JSON.stringify(d.drawing ?? null)}`, () => schematicChecks(d, view, this.rules)).map((x) => ({ ...x }));
      applyWaivers(d, sch);
      a = { view, diagnostics: sortDiagnostics([...runChecks(d, view.constraintStatus, view.constraintWhy), ...crossChecks(d), ...sch]) };
      this.cache.set(d, a);
    }
    return a;
  }

  /** The user's levels and limits for the SCH checks (null = the shipped ones). Every analysis is redone. */
  setChecks(checks: CheckSettings | null): void {
    this.rules = resolveChecks(checks);
    this.cache = new WeakMap();
  }

  private invalidate(d: Design) {
    this.cache.delete(d);
    this.boardViews.delete(d);
    this.focuses.delete(d);
  }

  /** Board `id` of `d` as a design of its own (boards.ts), kept for the views: not to change. */
  private focus(d: Design, id: string = FIRST_BOARD): Design {
    if (!multiBoard(d)) return d;
    let m = this.focuses.get(d);
    if (!m) this.focuses.set(d, (m = new Map()));
    let f = m.get(id);
    if (!f) m.set(id, (f = focusBoard(d, id)));
    return f;
  }

  private viewOfBoard(d: Design, id: string): BoardView | undefined {
    return this.boardViews.get(d)?.get(id);
  }

  private keepView(d: Design, id: string, b: BoardView) {
    let m = this.boardViews.get(d);
    if (!m) this.boardViews.set(d, (m = new Map()));
    m.set(id, b);
  }

  /** The design's boards (id, name), first board first. */
  boardList(): { id: string; name: string }[] {
    return boardList(this.draft).map((b) => ({ id: b.id, name: b.name }));
  }

  /** The working copy as a design (for the board worker, which computes the board separately). */
  draftDesign(): Design {
    return clone(this.draft);
  }

  /** The working copy's part cards. */
  draftParts(): Design['parts'] {
    return clone(this.draft.parts);
  }

  /** The working copy and its revision, together (for the route helper's worker: see HelperHooks.rev). */
  draftSnapshot(): { design: Design; rev: number } {
    return { design: clone(this.draft), rev: this.rev };
  }

  /** The working copy's bring-up sheet, for the design document (bringup.ts): one of the whole design, all its boards. */
  bringUp(): BringUpPlan {
    return bringUpPlan(this.draft);
  }

  /** The working copy's cable table, for the design document: each cable and wire mate pin to pin (mates.ts). */
  cableTable(): CableEntry[] {
    return cableTable(this.draft);
  }

  /** Placement only (fast): parts, outline, ratsnest and placement checks. */
  boardPlacement(board: string = FIRST_BOARD): BoardView {
    return placedOf(this.focus(this.draft, board));
  }

  /** Where every board of the working copy stands (stacked by its mates, else beside), first board first. See docs/design/multi-board.md §6. */
  assembly(): BoardPlace[] {
    return assemblyOf(this.draft, new Map(boardList(this.draft).map((b) => [b.id, this.boardPlacement(b.id)])));
  }

  /** What the board worker lays the board from (layoutBoard): to send on, not to change. */
  boardRequest(board: string = FIRST_BOARD): { design: Design; placed: BoardView } {
    const f = this.focus(this.draft, board);
    return { design: f, placed: placedOf(f) };
  }

  /**
   * Every board of the working copy for the KiCad export, first board first: its name, the board as
   * routed where computing it routes nothing (else placed, without copper), its nets' power and own
   * widths (exportNets), and its schematic as drawn from its focus (with one board, the schematic
   * shown). See docs/design/kicad-export.md §7.
   */
  exportBoards(): { id: string; name: string; board: BoardView; nets: { power: string[]; widths: Record<string, number> }; schematic: SchematicView }[] {
    return boardList(this.draft).map(({ id, name }) => {
      const f = this.focus(this.draft, id);
      return { id, name, board: this.routedNow(this.draft, id) ?? placedOf(f), nets: exportNets(f), schematic: this.analyse(f).view };
    });
  }

  /**
   * The working copy's board where it is routed and computing it routes nothing (copper kept for
   * this placement, or drawn): for queries that read the copper.
   */
  private routedNow(d: Design, id: string = FIRST_BOARD): BoardView | undefined {
    const had = this.viewOfBoard(d, id);
    const f = this.focus(d, id);
    const b = had ?? (d === this.draft && (f.board?.drawn || (f.board?.copper && f.board.copper.key === copperKey(f))) ? this.board({}, id) : undefined);
    return b?.routing === 'done' ? b : undefined;
  }

  /**
   * The board DRC's copper-to-copper findings (pads, tracks, vias and pours of two nets touching or
   * too close), for get_diagnostics: from the copper where it is routed or drawn, else from the
   * placement (pads that touch). The board's other findings are the layout's. See docs/design/layout.md.
   */
  /** One code's findings of each board (get_diagnostics code: a board finding), from the copper where it is routed or drawn, else the placement. */
  private boardFindings(d: Design, code: string): Diagnostic[] {
    return boardList(d).flatMap(({ id }) => (this.routedNow(d, id) ?? placedOf(this.focus(d, id))).diagnostics.filter((x) => x.code === code));
  }

  private copperShorts(d: Design): Diagnostic[] {
    return boardList(d).flatMap(({ id }) => {
      const b = this.routedNow(d, id) ?? placedOf(this.focus(d, id));
      return b.diagnostics.filter((x) => x.code === 'DRC.SHORT' || x.code === 'DRC.CLEARANCE');
    });
  }

  /**
   * A board of `d` routed for its placement, as routedNow has it for the working copy (the board as
   * routed, or laid from its drawn copper or the copper stored for this placement, which routes
   * nothing), for any design: what the spec reads (spec.ts). Else undefined.
   */
  private routedFor(d: Design, id: string): BoardView | undefined {
    let b = this.viewOfBoard(d, id);
    if (!b) {
      const f = this.focus(d, id);
      if (!(f.board?.drawn || (f.board?.copper && f.board.copper.key === copperKey(f)))) return undefined;
      b = layoutBoard(f, placedOf(f));
      this.keepView(d, id, b);
    }
    return b.routing === 'done' ? b : undefined;
  }

  /** The spec's status and findings, or null when the design has no spec. See docs/design/spec.md. */
  private specOf(d: Design): SpecResult | null {
    if (!d.spec) return null;
    const facts = this.specFactsOf(d, d.spec);
    return specResults.get(specInputs(d, facts), () => evaluateSpec(d.spec!, d.waivers, facts));
  }

  /** What the verifiers of `spec` read on `d` (spec.ts), whether or not `spec` is the design's own. */
  private specFactsOf(d: Design, spec: Record<string, SpecItem>): SpecFacts {
    const stack = Object.values(spec).some((it) => it.verify.some((v) => v.kind === 'check' && v.code.startsWith('ASM.')));
    return specFacts(spec === d.spec ? d : { ...d, spec }, {
      findings: () => [...this.analyse(d).diagnostics, ...(stack ? this.assemblyChecks(d) : [])],
      placed: (id) => placedOf(this.focus(d, id)),
      routed: (id) => this.routedFor(d, id),
    });
  }

  /**
   * Spec items that are not the design's, given as specify gives them (nets, boards and parts by name),
   * evaluated on the working copy as its own items would be, without its waivers: the eval's expected
   * items, held against the design whatever spec the agent wrote (docs/design/spec.md §9). An item the
   * design cannot take (a net or board it does not have, a verifier specify refuses) comes back with
   * status 'rejected' and the rejection's message.
   */
  checkSpec(items: { text: string; verify: SpecVerifier[] }[]): { text: string; status: SpecAnswer['items'][number]['status'] | 'rejected'; why?: string }[] {
    const d = this.draft;
    // specify stores the items (names to ids, its checks) on a scratch copy of the design
    const scratch = clone(d);
    delete scratch.spec;
    const ids = items.map((it) => {
      try {
        return { id: specify(scratch, { op: 'specify', text: it.text, verify: it.verify }, 'user').ids![0]! };
      } catch (e) {
        if (e instanceof RejectError) return { why: e.rejection.message };
        throw e;
      }
    });
    const answer = scratch.spec ? evaluateSpec(scratch.spec, {}, this.specFactsOf(d, scratch.spec)).answer : undefined;
    return items.map((it, i) => {
      const r = ids[i]!;
      if (!('id' in r)) return { text: it.text, status: 'rejected', why: r.why };
      const a = answer!.items.find((x) => x.id === r.id)!;
      const why = a.verify.find((v) => v.result === 'fails') ?? a.verify.find((v) => v.result === 'unknown');
      return { text: it.text, status: a.status, ...(a.status !== 'verified' ? { why: why?.why ?? 'nothing verifies it' } : {}) };
    });
  }

  /**
   * The design's findings as the schematic's analysis has them, with the spec's (SPEC.*) and the fresh
   * reviews' (REV.*): what the transactions, the proposal, the summary and state() count. A design
   * without a spec or reviews: the analysis's.
   */
  private findings(d: Design): Diagnostic[] {
    const a = this.analyse(d).diagnostics;
    const spec = this.specOf(d);
    const rev = d.reviews ? reviewResults.get(reviewInputs(d), () => reviewDiagnostics(d)) : [];
    const more = [...(spec?.findings ?? []), ...rev].map((x) => ({ ...x, entities: [...x.entities] }));
    return more.length ? sortDiagnostics([...a, ...more]) : a;
  }

  /**
   * What a transaction counts and compares before and after: the design's findings and, as
   * get_diagnostics lists them, the board's copper shorts and the assembly's checks. A short the
   * transaction made is in its `introduced` and its error count. The copper findings are the
   * placement's (pads, drawn tracks and vias, stubs; `quickShorts`): the pours are filled round the
   * copper later and never clash, and filling them here would take as long as the edit.
   */
  private counted(d: Design): Diagnostic[] {
    const more = [...boardList(d).flatMap(({ id }) => quickShorts(this.focus(d, id))), ...this.assemblyChecks(d)];
    return more.length ? sortDiagnostics([...this.findings(d), ...more.map((x) => ({ ...x, entities: [...x.entities] }))]) : this.findings(d);
  }

  /**
   * The copper findings at the parts whose footprint an edit changed (a value that sizes a part up
   * picks a bigger package), on a board whose copper is current: the land against the tracks and
   * vias already there. The transaction's own checks are the schematic's; without this an edit that
   * puts a pad over a via reported nothing until the board was looked at again. Not new ones only:
   * of `before`'s board where it was routed too. See docs/design/layout.md.
   */
  private landFindings(before: Design, work: Design): Diagnostic[] {
    const grown = Object.values(work.components).filter((c) => {
      const was = before.components[c.id];
      const card = cardOf(work, c.part);
      const cardWas = was && cardOf(before, was.part);
      if (!was || !card || !cardWas) return false;
      const [now, then] = [packageOf(card, c.params, work.packageDefaults), packageOf(cardWas, was.params, before.packageDefaults)];
      // (or set_footprint changed its pads under the same name: a pad widened)
      return now?.name !== then?.name || JSON.stringify(now?.pads) !== JSON.stringify(then?.pads);
    });
    if (!grown.length) return [];
    return boardList(work).flatMap(({ id }) => {
      const f = this.focus(work, id);
      const mine = grown.filter((c) => f.components[c.id]);
      if (!mine.length || !f.board || !(f.board.drawn || (f.board.copper && f.board.copper.key === copperKey(f)))) return [];
      const b = layoutBoard(f, placedOf(f));
      this.keepView(work, id, b);
      if (b.routing !== 'done') return [];
      const refs = new Set(mine.map((c) => c.refdes));
      const at = (x: Diagnostic) => (x.code === 'DRC.SHORT' || x.code === 'DRC.CLEARANCE' || x.code === 'DRC.VIA_IN_PAD' || x.code === 'DRC.VIA_IN_PAD_FILL') && !x.waivedBy && x.entities.some((e) => refs.has(e));
      const had = new Set((this.routedNow(before, id)?.diagnostics ?? []).filter(at).map(diagKey));
      return b.diagnostics.filter((x) => at(x) && !had.has(diagKey(x)));
    });
  }

  /** The board of the working copy: placement, routing and DRC (computed on demand, cached). `follow` follows the routing, if it routes (see layoutBoard). */
  board(follow: { onProgress?: (p: RouteProgress) => void; onBest?: (c: StoredCopper) => void } = {}, id: string = FIRST_BOARD): BoardView {
    const d = this.draft;
    let b = this.viewOfBoard(d, id);
    if (!b) {
      const f = this.focus(d, id);
      b = layoutBoard(f, placedOf(f), follow);
      this.keepView(d, id, b);
    }
    return b;
  }

  /**
   * Keep copper routed elsewhere (the board worker) with the designs it was routed for: the
   * working copy, and the committed design if its board is the same. A cache, not a change.
   * Returns whether the committed design took it (then it should be saved).
   */
  keepCopper(copper: StoredCopper): boolean {
    let committed = false;
    for (const d of this.draft === this.committed ? [this.draft] : [this.draft, this.committed]) {
      for (const { id } of boardList(d)) {
        const s = settingsOf(d, id);
        if (!s || copperKey(this.focus(d, id)) !== copper.key) continue;
        s.copper = copper; // (the focus shares the settings: it has the copper too)
        this.boardViews.get(d)?.delete(id);
        if (d === this.committed) committed = true;
      }
    }
    return committed;
  }

  /* ---------------------------- transactions ------------------------------ */

  /**
   * Validate and apply a transaction to the working copy (or dry-run it). `by`: who asked for it,
   * the agent unless the app says the user. `helper`: the route helper's results computed elsewhere
   * `sources`: what the app read outside the design: the stored projects of its import_block and import_board ops, the KiCad footprints its use_kicad_footprint ops name by lib id (importops.ts).
   * `sources`: the stored projects the app read for its import_block and import_board ops (importops.ts).
   */
  transact(input: unknown, by: 'user' | 'agent' = 'agent', helper?: HelperHooks, sources?: ImportSources): TransactionResult {
    const parsed = Transaction.safeParse(input);
    if (!parsed.success) {
      return this.rejected({ opIndex: indexOfIssue(parsed.error.issues), code: 'INVALID_OP', message: formatZod(parsed.error.issues) }, false);
    }
    const tx = parsed.data;
    if (helper?.rev !== undefined && helper.rev !== this.rev) {
      return this.rejected({ opIndex: 0, code: 'STALE', message: 'The design changed while the route helper searched; search again on it as it is now.' }, !!tx.dry_run);
    }
    const before = this.counted(this.draft);
    const work = workCopy(this.draft);
    const results = [];
    // drawn copper, per board: what each op drew, edited or moved, checked once the transaction is applied
    const drawn = new Map<string, Map<number, string[]>>();
    const drawnOn = (b: string) => drawn.get(b) ?? drawn.set(b, new Map()).get(b)!;
    // per board, the drawn copper the moves touched (and the tracks they stretched): what of it the
    // helper laid and the moves broke is laid again once all ops are applied; `at`: the last such op
    const movedOn = new Map<string, { ids: Set<string>; stretched: Set<string>; at: number }>();
    const deadline = Date.now() + HELPER_TX_MS;
    // per board, the placement after the last op that may move parts (copper ops in between do not move any)
    const placedNow = new Map<string, BoardView>();
    // per board, the parts on it when the transaction began: a part added or placed from parked in it drags no copper (followParts)
    const atStart = new Map<string, Set<string>>();
    const freshOn = (b: string, now: BoardView) => {
      let was = atStart.get(b);
      if (!was) {
        was = new Set(boardList(this.draft).some((x) => x.id === b) ? placedOf(focusBoard(this.draft, b)).parts.filter((p) => !p.parked).map((p) => p.componentId) : []);
        atStart.set(b, was);
      }
      return new Set(now.parts.filter((p) => !was.has(p.componentId)).map((p) => p.componentId));
    };
    for (let i = 0; i < tx.ops.length; i++) {
      const op = tx.ops[i]!;
      try {
        if (this.scoped) guardOp(work, op, this.scoped.sc);
        // (drawn copper follows the parts an op moves: on its board, or on every board for an op on the design)
        const target = opBoard(work, op);
        const on = target ? [target] : boardList(work).map((b) => b.id);
        const placed = new Map<string, BoardView>();
        for (const b of boardList(work)) if (!settingsOf(work, b.id)?.drawn) placedNow.delete(b.id);
        if (movesParts(op)) for (const b of on) if (settingsOf(work, b)?.drawn) placed.set(b, placedNow.get(b) ?? placedOf(focusBoard(work, b)));
        const r = applyOp(work, op, by, { index: i, deadline, ...(helper ? { helper } : {}), ...(sources ? { sources } : {}) });
        for (const [b, before] of placed) {
          const f = focusBoard(work, b);
          const now = placedOf(f);
          placedNow.set(b, now);
          const fo = followParts(f, before, now, freshOn(b, before));
          commitFocus(work, b, f);
          // parts the op left on top of each other or off the board (drawn copper: the placement is frozen, nothing gives way)
          const clash = newPlacementErrors(before, now);
          if (fo?.note) r.effect += `; ${fo.note}`;
          if (clash.length) r.effect += `; placement: ${clash.slice(0, 3).map((x) => `error ${x.code}: ${x.message}`).join(' ')}${clash.length > 3 ? ` (+${clash.length - 3} more: get_board)` : ''} (nothing gives way while the copper is drawn: place one of them clear)`;
          if (fo) {
            drawnOn(b).set(i, fo.ids);
            if ((op as { reroute?: boolean }).reroute !== false) {
              const m = movedOn.get(b) ?? movedOn.set(b, { ids: new Set(), stretched: new Set(), at: i }).get(b)!;
              for (const id of fo.ids) m.ids.add(id);
              for (const id of fo.stretched) m.stretched.add(id);
              m.at = i;
            }
          }
        }
        if (!placed.size && drawsCopper(op)) for (const b of on) if (settingsOf(work, b)?.drawn) drawnOn(b).set(i, (r.ids ?? []).filter((id) => /^[tv]\d+$/.test(id)));
        results.push(r);
      } catch (e) {
        if (e instanceof RejectError) return this.rejected({ opIndex: i, ...e.rejection }, !!tx.dry_run);
        throw e;
      }
    }
    gcNets(work);
    gcParts(work);
    syncDrawing(work);
    keepForcedNets(work);
    // what the helper laid and the moves broke: taken up and laid again (as two route ops after the last op, per board: relayBroken)
    let k = 0;
    for (const [b, m] of movedOn) {
      const index = tx.ops.length + 2 * k++;
      if (!settingsOf(work, b)?.drawn) continue;
      try {
        const f = focusBoard(work, b);
        const re = relayBroken(f, m, { index, deadline, ...(helper ? { helper } : {}) });
        commitFocus(work, b, f);
        if (re) results[m.at]!.effect += `; ${re.note}`;
      } catch (e) {
        if (e instanceof RejectError) return this.rejected({ opIndex: m.at, ...e.rejection }, !!tx.dry_run);
        throw e;
      }
    }
    for (const [b, m] of drawn) {
      const f = focusBoard(work, b);
      annotateChecks(f, results, m);
      commitFocus(work, b, f);
    }
    if (this.scoped && circuitSignature(work) !== this.scoped.circuit) {
      return this.rejected({ opIndex: tx.ops.length - 1, code: 'OUT_OF_SCOPE', message: 'This would change the circuit (parts, values or connections). Optimize only changes how an area is drawn.' }, !!tx.dry_run);
    }
    const analysed = this.analyse(work);
    const after = this.counted(work);
    // a spec item's status as it stands after the transaction (docs/design/spec.md §4)
    const spec = this.specOf(work);
    if (spec) for (const r of results) if (r.op === 'specify' && r.ids?.[0]) r.effect += `; now ${statusLine(spec, r.ids[0]) ?? 'gone'}`;
    const land = this.landFindings(this.draft, work);
    const atOnce = !tx.dry_run && commitsAtOnce(tx.ops, this.draft === this.committed);
    if (atOnce) {
      this.commitNow(work, tx.summary, by);
    } else if (!tx.dry_run) {
      this.draft = work;
      this.rev++;
      this.pendingSummaries.push(tx.summary);
    }
    const beforeKeys = new Set(before.filter((x) => !x.waivedBy).map(diagKey));
    const afterKeys = new Set(after.filter((x) => !x.waivedBy).map(diagKey));
    const diff = this.diffSummary(work);
    return {
      status: 'ok',
      dryRun: !!tx.dry_run,
      results,
      diff,
      counts: countDiagnostics(after),
      introduced: [...after.filter((x) => !x.waivedBy && !beforeKeys.has(diagKey(x))), ...land],
      resolved: before.filter((x) => !x.waivedBy && !afterKeys.has(diagKey(x))),
      ...(this.scoped ? { scope: this.scopeOutcome(analysed.view) } : {}),
      ...(atOnce ? { committed: true as const } : {}),
    };
  }

  /* ---------------------------- optimize scope ---------------------------- */

  /**
   * Restrict the agent to an area (Optimize) until `setScope(null)`: edits that move parts outside
   * it, or change the circuit, are refused, and every result reports ripple and measures.
   */
  setScope(scope: OptimizeScope | null): ScopeInfo | { error: string } | null {
    if (!scope) {
      this.scoped = null;
      return null;
    }
    const view = this.analyse(this.draft).view;
    let sc = resolveScope(this.draft, view, scope);
    if ('error' in sc) return sc;
    if (sc.free.size < MIN_FREE) {
      // zoomed onto a wire or a label: work on the parts the view is about
      const wide = widenScope(this.draft, view, scope);
      const again = wide ? resolveScope(this.draft, view, wide) : null;
      if (!again || 'error' in again || again.free.size < MIN_FREE) {
        return { error: 'There are no parts or connections in this view to optimize. Move the view over some parts.' };
      }
      again.info.widened = { asked: scope.rect };
      sc = again;
    }
    const sheet = view.sheets.find((x) => x.id === sc.scope.sheet)!;
    this.scoped = { sc, sheet, pos: positions(sheet), circuit: circuitSignature(this.draft) };
    return sc.info;
  }

  private scopeOutcome(view: SchematicView): ScopeOutcome {
    const s = this.scoped!;
    const sheet = view.sheets.find((x) => x.id === s.sc.scope.sheet);
    return {
      ripple: sheet ? ripple(s.sheet, s.pos, sheet, s.sc) : [],
      measures: sheet ? measure(sheet, s.sc.nets, s.sc.free) : s.sc.info.measures,
      baseline: s.sc.info.measures,
    };
  }

  private rejected(r: Rejection, dryRun: boolean): TransactionResult {
    return {
      status: 'rejected',
      dryRun,
      results: [],
      rejection: r,
      diff: this.diffSummary(this.draft),
      counts: countDiagnostics(this.counted(this.draft)),
      introduced: [],
      resolved: [],
    };
  }

  private diffSummary(d: Design) {
    const hunks = d === this.committed ? [] : computeHunks(this.committed, d);
    const pick = (c: string) => hunks.filter((h) => h.change === c).map((h) => h.title);
    return { added: pick('add'), removed: pick('remove'), changed: pick('change') };
  }

  /* ------------------------------ proposals ------------------------------- */

  /** What is pending. (With nothing pending the working copy is the committed design: an edit works on a copy, so neither changes under the other.) */
  private hunks() {
    return this.draft === this.committed ? [] : computeHunks(this.committed, this.draft);
  }

  hasPending(): boolean {
    return this.hunks().length > 0;
  }

  proposal(): Proposal | null {
    const hunks = this.hunks();
    if (!hunks.length) return null;
    return {
      hunks,
      before: countDiagnostics(this.findings(this.committed)),
      after: countDiagnostics(this.findings(this.draft)),
    };
  }

  /** Commit the pending changes. `hunkIds` selects a subset; omitted = all. */
  accept(hunkIds?: string[], by: 'user' | 'agent' = 'agent', summary?: string): { entry: HistoryEntry | null; notes: string[] } {
    const hunks = this.hunks();
    if (!hunks.length) return { entry: null, notes: [] };
    const ids = new Set(hunkIds ?? hunks.map((h) => h.id));
    const selected = hunks.filter((h) => ids.has(h.id));
    let next: Design;
    let notes: string[] = [];
    if (selected.length === hunks.length) {
      next = this.draft;
    } else {
      ({ design: next, notes } = mergeHunks(this.committed, this.draft, ids));
      syncDrawing(next);
      keepForcedNets(next);
    }
    const entry: HistoryEntry = {
      id: this.historySeq++,
      summary: summary ?? (this.pendingSummaries.join('; ') || 'Edit'),
      by,
      time: new Date().toISOString(),
      hunks: selected.length,
    };
    this.undoStack.push({ design: this.committed, entry });
    this.redoStack = [];
    this.history.push(entry);
    this.committed = next;
    this.draft = next;
    this.rev++;
    this.pendingSummaries = [];
    return { entry, notes };
  }

  /** Commit a transaction's working copy as one history step, without a changeset to accept (commitsAtOnce). */
  private commitNow(next: Design, summary: string, by: 'user' | 'agent'): void {
    const entry: HistoryEntry = { id: this.historySeq++, summary, by, time: new Date().toISOString(), hunks: computeHunks(this.committed, next).length };
    this.undoStack.push({ design: this.committed, entry });
    this.redoStack = [];
    this.history.push(entry);
    this.committed = next;
    this.draft = next;
    this.rev++;
  }

  reject(): void {
    this.draft = this.committed;
    this.rev++;
    this.pendingSummaries = [];
  }

  undo(): HistoryEntry | null {
    const last = this.undoStack.pop();
    if (!last) return null;
    this.redoStack.push({ design: this.committed, entry: last.entry });
    this.committed = last.design;
    this.draft = last.design;
    this.rev++;
    this.pendingSummaries = [];
    this.history = this.history.filter((h) => h.id !== last.entry.id);
    return last.entry;
  }

  redo(): HistoryEntry | null {
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push({ design: this.committed, entry: next.entry });
    this.committed = next.design;
    this.draft = next.design;
    this.rev++;
    this.pendingSummaries = [];
    this.history.push(next.entry);
    return next.entry;
  }

  /** The accepted commits oldest first with the design before and after each, then the pending change if any (explain). */
  private commits(): Commit[] {
    const out: Commit[] = this.undoStack.map((u, i) => ({ entry: u.entry, summary: u.entry.summary, before: u.design, after: this.undoStack[i + 1]?.design ?? this.committed }));
    if (this.draft !== this.committed) out.push({ entry: null, summary: this.pendingSummaries.join('; ') || 'Edit', before: this.committed, after: this.draft });
    return out;
  }

  /* ------------------------------- comparison ----------------------------- */

  /** The last file compared with, parsed: a second look at the same file lays nothing out again. */
  private compared: { text: string; design: Design } | null = null;

  /**
   * The working copy (or, for `step`, the design after that commit) compared with an older version:
   * its DesignDiff, the rows of the list and the overlay the canvases draw. Each side's views are
   * the kernel's own (schematic, placement, stored copper: nothing is routed). A file that cannot be
   * read is refused with the reason, migrate's own for a format it does not read.
   * See docs/design/diff-overlay.md §3 ("Where it runs, and big boards").
   */
  compare(against: CompareAgainst): Comparison | { error: string } {
    const pair = this.comparePair(against);
    if ('error' in pair) return pair;
    const [a, b] = pair;
    const diff = diffDesigns(a, b);
    const overlay = diff.empty ? { items: [], copperUnknown: [], collapsed: [] } : diffOverlay(diff, this.side(a), this.side(b));
    const rows = diffRows(diff);
    if (against !== 'pending') return { diff, rows, overlay };
    const ids = new Set([...rows.map((r) => r.row), ...overlay.items.map((i) => i.row)]);
    return { diff, rows, overlay, hunks: rowHunks(a, b, ids, this.hunks().map((h) => h.id)) };
  }

  /** The two designs of a comparison: older, newer. */
  private comparePair(against: CompareAgainst): [Design, Design] | { error: string } {
    if (against === 'pending') return [this.committed, this.draft];
    if (against === 'opened') return [this.opened, this.draft];
    if ('history' in against) {
      const i = this.undoStack.findIndex((u) => u.entry.id === against.history);
      if (i < 0) return { error: `No history step ${against.history}. Steps: ${this.undoStack.map((u) => u.entry.id).join(', ') || 'none'}.` };
      return [this.undoStack[i]!.design, against.step ? (this.undoStack[i + 1]?.design ?? this.committed) : this.draft];
    }
    if (this.compared?.text !== against.file) {
      try {
        const design = designFromText(against.file);
        syncDrawing(design);
        this.compared = { text: against.file, design };
      } catch (e) {
        return { error: `The file could not be read: ${(e as Error).message}.` };
      }
    }
    return [this.compared!.design, this.draft];
  }

  /**
   * get_diff: the word diff of the working copy against an earlier version, through comparePair as
   * Kernel.compare takes it (no overlay); formatDesignDiff's text, or the DesignDiff with `json`.
   * A project is read from `sources` like a file. See docs/design/diff-overlay.md §3 ("Agent").
   */
  private diffAnswer(against: Extract<QueryOp, { op: 'get_diff' }>['against'], json: boolean, sources?: ImportSources): unknown {
    let pair: ReturnType<Kernel['comparePair']>;
    if (against === 'opened' || against === 'committed') pair = this.comparePair(against === 'committed' ? 'pending' : 'opened');
    else if ('history' in against) {
      if (!this.undoStack.some((u) => u.entry.id === against.history)) {
        const steps = this.undoStack.map(({ entry: h }) => `${h.id}: ${h.summary}`);
        return queryError(`No history step ${against.history}: ${steps.length ? 'the steps of this session, oldest first, are listed in candidates' : 'nothing has been accepted since the design was opened'}.`, 'INVALID_OP', steps);
      }
      pair = this.comparePair(against);
    } else {
      if (!sources) return { error: 'No projects folder: the app is not connected to the 4k7 server.' };
      const text = sources.files[against.project];
      if (!sources.projects.includes(against.project) || text === undefined) {
        const projects = [...sources.projects].sort(natCmp);
        return queryError(`No project "${against.project}" in the projects folder.`, 'PROJECT_UNKNOWN', closest(against.project, projects), { projects });
      }
      pair = this.comparePair({ file: text });
      if ('error' in pair) return { error: pair.error.replace('The file', against.project) };
    }
    if ('error' in pair) return pair;
    const diff = diffDesigns(...pair);
    return json ? diff : diff.empty ? 'No differences: the design is the same as then.' : formatDesignDiff(diff);
  }

  /** One side of a comparison: its sheets as drawn (the analysis's where it has run) and a Look of each board. */
  private side(d: Design): Side {
    return { design: d, sheets: (this.cache.get(d)?.view ?? viewOf(d)).sheets, boards: new Map(boardList(d).map(({ id }) => [id, this.lookAt(d, id)])) };
  }

  /** A simulation bench's deck on the working copy (the simulate tool's first half; docs/design/simulator.md §3). */
  simulateDeck(bench: unknown): ReturnType<typeof benchDeck> {
    return benchDeck(this.draft, bench as Parameters<typeof benchDeck>[1]);
  }

  /* -------------------------------- queries ------------------------------- */

  /**
   * `ctx`: what the app read for the queries that need more than the design: `guides` for get_guide,
   * `sources` (the stored projects, as for transact) for list_blocks and get_board { project }. See docs/design/ops-api.md §7.
   */
  query(input: unknown, ctx: QueryContext = {}): unknown {
    // a topic there is no guide for: every guide there is, not the schema's complaint
    if ((input as { op?: unknown })?.op === 'get_guide') return guideAnswer((input as { topic?: unknown }).topic, ctx.guides);
    const parsed = QueryOp.safeParse(input);
    if (!parsed.success) return { error: formatZod(parsed.error.issues) };
    const q = parsed.data;
    const all = this.draft;
    // another project's board, as stored (reuse.ts): its board names one of that project's boards
    if (q.op === 'get_board' && q.project !== undefined) {
      if (!ctx.sources) return { error: 'No projects folder: the app is not connected to the 4k7 server.' };
      return boardOfProject(q.project, ctx.sources.files[q.project], ctx.sources.projects, q.board, q.drc);
    }
    if (q.op === 'get_diff') return this.diffAnswer(q.against, !!q.json, ctx.sources);
    // a board query reads one board: the design as if it were the only one
    let bid = FIRST_BOARD;
    const onBoard = q.op === 'get_board' || q.op === 'get_block' || q.op === 'get_copper' || q.op === 'get_neighbourhood' || q.op === 'get_region_ascii' || q.op === 'get_region_svg' || q.op === 'get_net_quality' || q.op === 'get_changes' || q.op === 'get_current_map' || q.op === 'try_placements' || q.op === 'suggest_moves' || q.op === 'get_fab_profiles';
    // these answer for every board when none is named; the others ask which
    const everyBoard = q.op === 'get_board' || q.op === 'get_fab_profiles' || q.op === 'get_changes';
    if (onBoard) {
      const ref = (q as { board?: string }).board;
      if (ref !== undefined) {
        const b = findBoard(all, ref);
        if (!b) {
          const boards = boardList(all).map((x) => x.name);
          return queryError(`No board "${ref}".`, 'BOARD_UNKNOWN', closest(ref, boards), { boards });
        }
        bid = b.id;
      } else if (multiBoard(all) && !everyBoard) {
        // as an edit does: the board of the parts it names, else of the nets it names when they are
        // on one board (boardFor). get_board and get_fab_profiles without board answer for every board, below.
        try {
          bid = boardFor(all, q as { op: string; board?: string });
        } catch (e) {
          if (!(e instanceof RejectError)) throw e;
          const boards = boardList(all).map((x) => x.name);
          // parts or nets on several boards: boardFor says which; naming nothing: the query's own words
          const nothing = !(e instanceof BoardAmbiguousError) || e.named === 'nothing';
          const error = nothing ? `The design has ${boards.length} boards: say which with board.` : e.rejection.message;
          return queryError(error, 'BOARD_AMBIGUOUS', boards, { boards });
        }
      }
    }
    if (q.op === 'get_board' && (q as { board?: string }).board === undefined && multiBoard(all)) {
      const at = new Map(this.assembly().map((p) => [p.board, p]));
      return {
        boards: boardList(all).map((b) => {
          const { board: _b, name: _n, ...place } = at.get(b.id)!;
          return { board: b.name, id: b.id, assembly: place, ...this.boardAnswer(all, b.id, q.drc, q.brief) };
        }),
        assembly_frame: 'the first board\'s: x right, y down from its top-left corner, z up from its top surface (mm); a board\'s point (u, v) is at rot·(flipped ? −u : u, v) + (x, y)',
      };
    }
    const d = onBoard ? this.focus(all, bid) : all;
    switch (q.op) {
      case 'get_summary':
        return this.summary(d);
      case 'get_scorecard':
        return this.scorecard();
      case 'find': {
        const t = (q.text ?? '').toLowerCase();
        const comps = componentsSorted(d)
          .filter((c) => {
            const card = cardOf(d, c.part);
            if (q.category && card?.category !== q.category) return false;
            if (!t) return true;
            return [c.refdes, c.part, valueOf(d, c), ...Object.values(c.pins).map((n) => d.nets[n]?.name ?? '')]
              .some((s) => s.toLowerCase().includes(t));
          })
          .map((c) => ({ refdes: c.refdes, part: c.part, value: valueOf(d, c) }));
        const nets = Object.values(d.nets)
          .filter((n) => !t || n.name.toLowerCase().includes(t))
          .map((n) => n.name)
          .sort(natCmp);
        return { components: comps, nets };
      }
      case 'get_component': {
        const c = findComponent(d, q.ref);
        if (!c) return queryError(`No component ${q.ref}`, 'REF_UNKNOWN', closest(q.ref!, Object.values(d.components).map((x) => x.refdes)));
        const card = cardOf(d, c.part);
        const side = Object.values(d.ledger).some((k) => k.kind === 'layer' && k.a === c.id && k.value === 'bottom') ? 'bottom' : 'top';
        return {
          refdes: c.refdes,
          part: c.part,
          description: card?.description,
          category: card?.category,
          params: c.params,
          ...(c.dnp ? { dnp: true } : {}),
          ...(card?.padOnly ? { padOnly: true } : {}),
          /** The board side it is mounted on (a layer constraint; top unless told otherwise). */
          side,
          /** Every parameter this component may carry (the card's and the universal lcsc), for editors. */
          specs: card ? paramsOf(card) : {},
          ...(card && packageOptions(card).length ? { package: { ...packageChoice(card, c.params, d.packageDefaults), options: packageOptions(card) } } : {}),
          pins: card?.pins.map((p) => ({
            pin: p.number,
            name: p.name,
            type: p.type,
            net: c.pins[p.number] ? d.nets[c.pins[p.number]!]?.name : c.noConnect.includes(p.number) ? '(no-connect)' : null,
          })),
          constraints: Object.values(d.ledger).filter((k) => k.a === c.id || k.b === c.id).map((k) => ({ id: k.id, text: describeConstraint(d, k), strength: k.strength })),
          ...this.componentPads(d, c, side, q),
        };
      }
      case 'explain': {
        const given = [q.ref, q.net, q.constraint, q.value].filter((x) => x !== undefined).length;
        if (given !== 1) {
          return queryError(`explain takes one subject: ref (a part, e.g. "U1"), value (a part's values, e.g. "R1"), net (a net, e.g. "+3V3") or constraint (a ledger entry, e.g. "k_12"), ${given ? 'not several' : 'got none'}.`, 'INVALID_OP', []);
        }
        if (q.constraint !== undefined) {
          const k = d.ledger[q.constraint];
          if (!k) return queryError(`No constraint ${q.constraint}`, 'REF_UNKNOWN', closest(q.constraint, Object.keys(d.ledger).sort(natCmp)));
          return explainConstraint(d, k, this.commits(), d.spec ? { answer: this.specOf(d)!.answer } : null, this.diagnostics());
        }
        if (q.net !== undefined) {
          const n = findNet(d, q.net);
          if (!n) return queryError(`No net ${q.net}`, 'NET_UNKNOWN', closest(q.net, Object.values(d.nets).map((x) => x.name).sort(natCmp)));
          return explainNet(d, n, this.commits(), d.spec ? { answer: this.specOf(d)!.answer } : null);
        }
        const ref = (q.ref ?? q.value)!;
        const c = findComponent(d, ref);
        if (!c) return queryError(`No component ${ref}`, 'REF_UNKNOWN', closest(ref, Object.values(d.components).map((x) => x.refdes)));
        if (q.value !== undefined) return explainValue(d, c, this.commits(), d.spec ? { answer: this.specOf(d)!.answer, facts: this.specFactsOf(d, d.spec) } : null);
        return explainPart(d, c, this.commits(), d.spec ? { answer: this.specOf(d)!.answer, facts: this.specFactsOf(d, d.spec) } : null);
      }
      case 'get_net': {
        const n = findNet(d, q.net);
        if (!n) {
          const nets = Object.values(d.nets).map((x) => x.name).sort(natCmp);
          return queryError(`No net ${q.net}`, 'NET_UNKNOWN', closest(q.net, nets), { nets });
        }
        const members = netMembers(d).get(n.id) ?? [];
        const pins = members.map((m) => `${m.comp.refdes}.${m.pin.name} (${m.pin.type})`);
        // several boards: the board facts below are those of the board of its first pin
        const on = [...new Set(members.map((m) => boardOf(d, m.comp)))];
        const nbid = on[0] ?? FIRST_BOARD;
        const nd = this.focus(d, nbid);
        const onBoards = multiBoard(d) ? { boards: on.map((id) => d.boards![id]!.name), board_facts_for: d.boards![nbid]!.name } : {};
        // the track it gets on a board: its own width there, else the rules' power or signal width
        const rules = (nd.board ?? DEFAULT_BOARD).rules;
        const kind = isGroundNet(n) ? 'ground' : isPowerNet(n) ? 'supply' : 'signal';
        const widthOn = (f: Design) => {
          const own = ownTrackWidth(f, n);
          const r = (f.board ?? DEFAULT_BOARD).rules;
          return { width_mm: own?.mm ?? (kind === 'signal' ? r.track : r.powerTrack), why: own ? `set for this net${own.board ? ` on ${own.board}` : ''}` : kind === 'signal' ? 'signal width (rules)' : 'power width (rules)' };
        };
        const { width_mm: width, why } = widthOn(nd);
        // on several boards: each board's
        const byBoard = on.length > 1 ? on.map((id) => ({ board: d.boards![id]!.name, ...widthOn(this.focus(d, id)) })) : undefined;
        // the width its current needs, per layer: each layer's copper from the stack-up, at the board's allowed heating
        const settings = nd.board ?? DEFAULT_BOARD;
        const stack = boardStackup(settings);
        const copper = layerCopper({ layers: COPPER_ORDER[settings.layers], stackup: stack });
        const rise = currentRise(rules);
        const amps = n.attrs.maxCurrent;
        const track = {
          width_mm: width,
          why,
          ...(byBoard ? { by_board: byBoard } : {}),
          ...(amps ? { suggested_mm: Object.fromEntries(Object.entries(copper).map(([l, um]) => [l, trackWidthFor(amps, rise, um)])), for_current_a: amps, copper_um: copper, rise_c: rise } : {}),
          rules: { signal_mm: rules.track, power_mm: rules.powerTrack },
          ...(n.attrs.routeFirst ? { routed_first: true } : {}),
          ...(n.attrs.layer ? { keeps_to: n.attrs.layer } : {}),
        };
        // how its copper on the board carries that current (get_current_map has the pieces)
        const routedNow = this.routedNow(d, nbid);
        const checked = routedNow ? (routedNow.current ?? currentCheck(nd, routedNow)).nets.find((x) => x.netId === n.id) : undefined;
        const current = {
          status: !amps && !checked ? 'unknown' : !routedNow ? 'not checked: not routed yet' : (checked?.status ?? 'no copper yet'),
          ...(checked && checked.status !== 'unknown' ? { basis: checked.basis } : {}),
          ...(checked?.worst !== undefined ? { worst_ratio: checked.worst } : {}),
          ...(checked?.loads !== undefined ? { loads_a: checked.loads } : {}),
          ...(checked?.unplaced !== undefined ? { unplaced_a: checked.unplaced } : {}),
          rise_c: rise,
          note: !amps && !checked
            ? 'No max_current: the current check cannot tell whether its copper carries its current. Set it on a net that carries real current.'
            : checked?.basis === 'split'
              ? 'Split: each track and via is checked for its share of the loads stated (set_net loads), plus what of max_current no load places (over: too small for its share). get_current_map lists the pieces.'
              : `Every track and every via that is the only way between two layers is checked for all of max_current (unverified: some copper carries less; whether that much flows there is not known: say what the pins draw with set_net loads).${checked?.why ? ` Loads not split: ${checked.why}.` : ''} get_current_map lists the pieces.`,
        };
        // the vias its pads drop onto its plane with: one each, those the agent placed (add_vias drop)
        const perVia = viaCurrentFor(rules.viaDrill);
        const drops = (nd.board?.vias ?? []).filter((g) => g.kind === 'drop' && g.netId === n.id);
        const asked = drops.map((g) => {
          const c = d.components[g.pad!.componentId];
          const amps = g.amps ?? n.attrs.maxCurrent;
          return { pad: `${c?.refdes ?? '?'}.${g.pad!.number}`, vias: g.offsets?.length ?? 0, ...(amps ? { for_a: amps, wants: viasForCurrent(amps, g.drill ?? rules.viaDrill) } : {}), group: g.id };
        });
        // the bulk caps' pads on it that drop onto its plane, as DRC.BULK_CAP_VIAS counts them
        const bulk = routedNow
          ? bulkCapPads(routedNow, bulkCaps(nd, routedNow))
              .filter((x) => x.pad.netId === n.id)
              .map((x) => ({ pad: `${x.part.refdes}.${x.pad.number}`, cap: x.cap.value, vias: x.vias, ...(x.vias ? { stub_mm: Math.round(x.stub * 10) / 10 } : {}), for_a: x.cap.amps, wants: x.cap.want, ...(x.short ? { short: true } : {}) }))
          : [];
        // the other pads its current flows through (inductors, regulators' in/out pins, connectors' supply pins): listed, not checked
        const power = routedNow
          ? powerPads(nd, routedNow).flatMap((x) => {
              const part = routedNow.parts.find((p) => p.refdes === x.ref);
              const pad = part?.pads.find((q) => q.number === x.pad);
              const drop = part && pad?.netId === n.id ? padDrop(routedNow, part, pad, x.want) : undefined;
              return drop ? [{ pad: `${x.ref}.${x.pad}`, part: x.kind, vias: drop.vias, ...(drop.vias ? { stub_mm: Math.round(drop.stub * 10) / 10 } : {}), for_a: x.amps, wants: x.want, ...(drop.short ? { short: true } : {}) }] : [];
            })
          : [];
        const vias = {
          plane_vias: {
            each_pad: 1,
            ...(asked.length ? { asked_for: asked } : {}),
            ...(bulk.length ? { bulk_caps: bulk } : {}),
            ...(power.length ? { power_pads: power } : {}),
            per_via_a: Math.round(perVia * 10) / 10,
            ...(n.attrs.maxCurrent ? { for_max_current: viasForCurrent(n.attrs.maxCurrent, rules.viaDrill) } : {}),
            note: 'Each pad drops onto its plane with one via of the router\'s. On the pads the current flows through (trace the path: where it comes in, the regulator or switch, the inductor, the bulk and output caps, where it goes out, and the ground return of each), place as many as that current needs yourself (bulk_caps and power_pads list the pads on such a path with the count wanted; power_pads is not checked): add_vias kind drop (ref, pad, at: each via\'s centre, in a row right beside the pad on the side facing away from the part, half a via plus the clearance off its edge; each gets its own short stub to the pad), then look at them (get_board_image region round the pad). Not on pads no current to speak of flows through (a switch, an LED, a pull-up, an IC\'s logic pins).',
          },
        };
        // a line at a set impedance: its rule worked out for the board
        const rule = nd.board?.impedance?.find((r) => r.nets.includes(n.id));
        const impedance = rule ? { impedance: impedanceText(resolveRule(rule, lineBoard(nd)), (id) => d.nets[id]?.name ?? id) } : {};
        return { id: n.id, name: n.name, kind, attrs: n.attrs, pins, ...onBoards, track, current, ...impedance, ...vias };
      }
      case 'get_diagnostics': {
        // a board finding asked for by its code (DRC.FAB_HOLE_SPACING, say) that the design's own list
        // does not carry: from each board as get_board has it, routing nothing
        const own = this.diagnostics();
        const code = q.code;
        const more = code?.startsWith('DRC.') && !own.some((x) => x.code === code) ? this.boardFindings(all, code) : [];
        return diagnosticsAnswer([...own, ...more], q);
      }
      case 'get_current_map': {
        const b = this.routedNow(all, bid);
        if (!b) return { routed: false, note: 'The board is not routed (or its routing is out of date): route it first, then ask again.' };
        return currentMapAnswer(d, b, q);
      }
      case 'get_power_tree':
        return powerTreeAnswer(d);
      case 'get_review_scopes':
        return reviewScopesAnswer(d);
      case 'get_tolerances':
        return tolerancesAnswer(d, q.board);
      case 'get_netlist':
        return spiceNetlist(d, q);
      case 'get_pinmap':
        return pinMapAnswer(d, q.ref, q.format);
      case 'get_fab_profiles': {
        // one board (or the one named): its layers and profile; several and none named: each board's
        const current = (s: BoardSettings | undefined) => {
          const cur = s?.fab;
          return cur ? { id: cur.id, summary: fabSummary(cur), origin: cur.origin, source: cur.source, limits: cur.limits, ...(cur.notes?.length ? { notes: cur.notes } : {}) } : ('none' as const);
        };
        const how = (layers: string) =>
          `set_fab_profile preset: "jlcpcb" (or a tier id above); a bare house takes the tier for ${layers} (Eurocircuits: 6C; any pattern class 3–9 with drill class A–E works, e.g. "eurocircuits/5C"). For another manufacturer, or newer numbers, read its capabilities page and import: house, tier, source_url, checked and limits in mm; never guess a number.`;
        const presets = fabPresets().map((p) => ({ id: p.id, house: p.house, tier: p.tier, layers: p.layers, summary: fabSummary(p), source: p.source.url, checked: p.source.checked }));
        if (!multiBoard(all)) return { current: current(d.board), presets, how: how(`this board's ${d.board?.layers ?? 2} layers`) };
        if ((q as { board?: string }).board === undefined) {
          return {
            boards: boardList(all).map((b) => ({ board: b.name, id: b.id, layers: settingsOf(all, b.id)?.layers ?? 2, current: current(settingsOf(all, b.id)) })),
            presets,
            how: `${how('each board\'s layers')} The boards of a design go to one house, a tier of it per board: set_fab_profile without board sets every board, with board one board's tier.`,
          };
        }
        const layers = d.board?.layers ?? 2;
        return { board: all.boards![bid]!.name, layers, current: current(d.board), presets, how: how(`this board's ${layers} layers`) };
      }
      case 'get_schematic': {
        // what the agent needs to place parts: each page's paper and where every symbol stands on it
        const view = this.analyse(d).view;
        const r = (v: number) => Math.round(v);
        /** The pin a label stands on ("U1.3"), if any, and its page. */
        const where = (s: SheetView, l: LabelView) => {
          const sym = s.symbols.find((x) => x.pins.some((p) => p.x === l.x && p.y === l.y));
          const pin = sym?.pins.find((p) => p.x === l.x && p.y === l.y);
          const pg = s.pages.find((p) => l.x >= p.rect.x && l.x <= p.rect.x + p.rect.w && l.y >= p.rect.y && l.y <= p.rect.y + p.rect.h) ?? s.pages[0]!;
          return { pin: sym && pin ? `${sym.refdes}${sym.unit ?? ''}.${pin.name === pin.number ? pin.number : pin.name}` : undefined, pg };
        };
        const forced = Object.values(d.nets).filter((n) => n.attrs.drawAs).map((n) => ({ net: n.name, draw_as: n.attrs.drawAs }));
        return {
          coordinates: 'mils from the top-left corner of the page\'s paper, x to the right, y down; a symbol\'s x/y is its centre',
          labels_note: 'net labels; auto: true is a connection your drawing does not show, labelled by the kernel until you wire it (wire) or label it (label)',
          supplies_note: 'supply symbols; auto: true is one the kernel draws at pins your drawing leaves loose, one for neighbouring pins on one supply (on a wire along their ends, shown but not stored). move_supply or label makes it yours',
          symbols_note: 'mirrored: true is how the symbol stands now (its left pins on the right; a two-pin part with pin 1 at the bottom or, lying, on the right); to swap it, give place_symbol mirror the opposite of this. rotated: degrees clockwise from how it is usually drawn (place_symbol rotate), lying: a two-pin part lying (place_symbol orient). text_user_placed: the user put its name or value where they stand. With texts: true, name and value say where its text stands (place_text moves them): y is the baseline, anchor which part of the text stands at x',
          drawing_area: { margin: PAGE.margin, title_block: `${PAGE.title} high, at the bottom` },
          pages: view.sheets.flatMap((s) =>
            s.pages.map((p) => ({ page: p.number, sheet: s.name, name: p.name, w: p.rect.w, h: p.rect.h, ...(p.oversized ? { oversized: true } : {}), drawn: d.drawing?.[s.id] ? 'as you arranged it' : 'by the auto-layout, afresh after every change' })),
          ),
          ...this.schematicBlocks(d, view),
          symbols: view.sheets.flatMap((s) =>
            s.symbols.map((sym) => {
              const cx = sym.bbox.x + sym.bbox.w / 2;
              const cy = sym.bbox.y + sym.bbox.h / 2;
              const p = s.pages.find((pg) => cx >= pg.rect.x && cx <= pg.rect.x + pg.rect.w && cy >= pg.rect.y && cy <= pg.rect.y + pg.rect.h) ?? s.pages[0]!;
              const text = (t: SymbolView['refPos']) => ({ x: r(t.x - p.rect.x), y: r(t.y - p.rect.y), anchor: t.anchor });
              return { ref: `${sym.refdes}${sym.unit ?? ''}`, page: p.number, x: r(cx - p.rect.x), y: r(cy - p.rect.y), w: sym.bbox.w, h: sym.bbox.h, ...(sym.rotation ? { lying: true } : {}), ...(sym.rotated ? { rotated: sym.rotated } : {}), ...(sym.mirrored ? { mirrored: true } : {}), ...(sym.by ? { user_placed: true } : {}), ...(sym.textBy ? { text_user_placed: true } : {}), ...(q.texts ? { name: text(sym.refPos), value: text(sym.valuePos) } : {}) };
            }),
          ),
          // net labels, at the pin they sit on; auto: a connection the drawing does not show yet
          labels: view.sheets.flatMap((s) =>
            s.labels
              .filter((l) => l.kind === 'net')
              .map((l) => {
                const { pin, pg } = where(s, l);
                const at = pin ?? `page ${pg.number} (${r(l.x - pg.rect.x)}, ${r(l.y - pg.rect.y)})`;
                return { net: l.text, at, dir: l.dir, ...(l.auto ? { auto: true } : {}) };
              }),
          ),
          // supply symbols, where they stand (move_supply)
          supplies: view.sheets.flatMap((s) =>
            s.labels
              .filter((l) => l.kind !== 'net')
              .map((l) => {
                const { pin, pg } = where(s, l);
                return { net: l.text, page: pg.number, x: r(l.x - pg.rect.x), y: r(l.y - pg.rect.y), ...(pin ? { at: pin } : {}), ...(l.auto ? { auto: true } : {}) };
              }),
          ),
          ...(forced.length ? { forced_nets: forced } : {}),
        };
      }
      case 'get_copper': {
        const b = this.board({}, bid);
        const nets = q.nets ? new Set(q.nets.map((n) => findNet(d, n)?.id ?? n)) : null;
        const r = q.rect;
        const inRect = (x: number, y: number) => !r || (x >= r.x_mm && y >= r.y_mm && x <= r.x_mm + r.width_mm && y <= r.y_mm + r.height_mm);
        const ref = (a?: { componentId: string; pad: string }) => (a ? `${d.components[a.componentId]?.refdes ?? a.componentId}.${a.pad}` : undefined);
        const name = (id: string) => d.nets[id]?.name ?? id;
        const pts = (p: number[]) => Array.from({ length: p.length / 2 }, (_, i) => [p[2 * i]!, p[2 * i + 1]!]);
        // a rectangle (draw_rect: one straight piece along x or y, square at both ends): its corners [x0, y0, x1, y1]
        const rectOf = (t: Track) => {
          const [ax, ay, bx, by] = t.pts as [number, number, number, number];
          if (t.pts.length !== 4 || t.caps?.[0] !== 'square' || t.caps[1] !== 'square' || (ax !== bx && ay !== by)) return undefined;
          const [hx, hy] = ay === by ? [0, t.width / 2] : [t.width / 2, 0];
          return [Math.min(ax, bx) - hx, Math.min(ay, by) - hy, Math.max(ax, bx) + hx, Math.max(ay, by) + hy].map((v) => Math.round(v * 1000) / 1000);
        };
        if (!b.drawn) {
          // the router's copper, read-only, by the ids the takeover would give it (docs/design/layout.md)
          const ids = routerCopperIds(d, placedOf(d), b);
          const tracks = ids.tracks
            .filter(([t]) => (!nets || nets.has(t.netId)) && t.pts.some((v, i) => i % 2 === 0 && inRect(v, t.pts[i + 1]!)))
            .map(([t, id]) => ({ id, net: name(t.netId), layer: t.layer, width: t.width, pts: pts(t.pts) }));
          const vid = new Map(ids.vias);
          const vias = b.vias.filter((v) => (!nets || nets.has(v.netId)) && inRect(v.x, v.y)).map((v) => ({ ...(vid.has(v) ? { id: vid.get(v) } : { group: v.group }), net: name(v.netId), at: [v.x, v.y], drill: v.drill, size: v.pad }));
          const more = Math.max(0, tracks.length - ROUTER_COPPER_CAP) + Math.max(0, vias.length - ROUTER_COPPER_CAP);
          return {
            copper: `the router's, read-only: ids as set_copper_mode drawn keep: true would give them (to edit it, take it over with that; route again and they may change)${b.routing === 'done' ? '' : '. Not routed for this placement: route first'}`,
            total: { tracks: b.tracks.length, vias: b.vias.length },
            tracks: tracks.slice(0, ROUTER_COPPER_CAP),
            vias: vias.slice(0, ROUTER_COPPER_CAP),
            ...(more ? { more: `${more} more not listed (${tracks.length} tracks, ${vias.length} vias match): narrow with nets or rect` } : {}),
          };
        }
        return {
          tracks: b.drawn.tracks
            .filter((t) => (!nets || nets.has(t.netId)) && t.pts.some((v, i) => i % 2 === 0 && inRect(v, t.pts[i + 1]!)))
            .map((t) => ({ id: t.id, net: name(t.netId), layer: t.layer, width: t.width, pts: pts(t.pts), ...(t.caps ? { caps: t.caps } : {}), ...(rectOf(t) ? { rect: rectOf(t) } : {}), ...(t.fill ? { polygon: pts(t.pts.slice(0, -2)) } : {}), ...(t.from ? { from: ref(t.from) } : {}), ...(t.to ? { to: ref(t.to) } : {}), ...(t.by ? { by: t.by } : {}) })),
          vias: b.drawn.vias.filter((v) => (!nets || nets.has(v.netId)) && inRect(v.x, v.y)).map((v) => ({ id: v.id, net: name(v.netId), at: [v.x, v.y], drill: v.drill, size: v.pad, ...(v.fill ? { fill: v.fill } : {}), ...(v.by ? { by: v.by } : {}) })),
        };
      }
      case 'get_neighbourhood': {
        // the centre: a pad, a track or via by id, or a point (docs/design/ops-api.md)
        const b = this.board({}, bid);
        const name = (id: string) => d.nets[id]?.name ?? id;
        const copper = copperWithIds(d, b);
        let centre: Centre;
        let at: Record<string, unknown>;
        if (q.ref !== undefined) {
          const found = padOfRef(d, b, q.ref, q.pad, true);
          if ('error' in found) return found;
          const { part, pad } = found as { part: BoardView['parts'][number]; pad: BoardView['parts'][number]['pads'][number] };
          centre = { kind: 'pad', part: part.refdes, pad };
          at = { pad: `${part.refdes}.${pad.number}`, ...(pad.netId ? { net: name(pad.netId) } : {}), at: [pad.x, pad.y] };
        } else if (q.id !== undefined) {
          const t = copper.tracks.find(([, id]) => id === q.id);
          const v = copper.vias.find(([, id]) => id === q.id);
          if (t) centre = { kind: 'track', id: q.id, track: t[0] };
          else if (v) centre = { kind: 'via', id: q.id, via: v[0] };
          else return queryError(`No track or via ${q.id}`, 'REF_UNKNOWN', closest(q.id, [...copper.tracks.map(([, id]) => id), ...copper.vias.flatMap(([, id]) => (id ? [id] : []))]));
          at = t ? { track: q.id, net: name(t[0].netId), layer: t[0].layer } : { via: q.id, net: name(v![0].netId), at: [v![0].x, v![0].y] };
        } else if (q.x_mm !== undefined && q.y_mm !== undefined) {
          centre = { kind: 'point', x: q.x_mm, y: q.y_mm };
          at = { at: [q.x_mm, q.y_mm] };
        } else return { error: 'get_neighbourhood needs a centre: ref and pad, id (a track or via), or x_mm and y_mm.' };
        const r = q.r_mm ?? 3;
        return {
          ...(multiBoard(all) ? { board: boardList(all).find((x) => x.id === bid)?.name } : {}),
          centre: at,
          r_mm: r,
          ...(q.layer ? { layer: q.layer } : {}),
          ...(b.routing === 'done' ? {} : { copper: 'the router\'s copper is not routed for this placement: route first (pads, courtyards and keep-outs are listed)' }),
          ...neighbourhood(b, copper, centre, r, q.layer, name),
        };
      }
      case 'get_region_ascii':
      case 'get_region_svg': {
        // a raster, or a vector SVG, of a small region (docs/design/ops-api.md)
        const b = this.board({}, bid);
        let area: [number, number, number, number];
        if (q.rect) area = [q.rect.x_mm, q.rect.y_mm, q.rect.x_mm + q.rect.width_mm, q.rect.y_mm + q.rect.height_mm];
        else if (q.ref !== undefined) {
          const found = padOfRef(d, b, q.ref, undefined, false);
          if ('error' in found) return found;
          const c = found.pad ?? found.part;
          const r = q.r_mm ?? 1.5;
          area = [c.x - r, c.y - r, c.x + r, c.y + r];
        } else return { error: `${q.op} needs a region: rect, or ref (a part or pad) with r_mm.` };
        if (area[2] - area[0] > REGION_MAX_MM + 1e-9 || area[3] - area[1] > REGION_MAX_MM + 1e-9) return { error: `The region is at most ${REGION_MAX_MM} × ${REGION_MAX_MM} mm: give a smaller rect (get_board_image shows a larger one).` };
        if (q.layer && !b.layers.includes(q.layer)) return { error: `The board has no layer ${q.layer}: it has ${b.layers.join(', ')}.` };
        const name = (id: string) => d.nets[id]?.name ?? id;
        return {
          ...(multiBoard(all) ? { board: boardList(all).find((x) => x.id === bid)?.name } : {}),
          ...(q.ref !== undefined ? { around: q.ref } : {}),
          ...(b.routing === 'done' || b.drawn ? {} : { copper: `the router's copper is not routed for this placement: route first (pads, courtyards and keep-outs are ${q.op === 'get_region_svg' ? 'drawn' : 'shown'})` }),
          ...(q.op === 'get_region_ascii'
            ? regionAscii(b, copperWithIds(d, b), area, q.layer ?? 'F.Cu', q.cell_mm ?? 0.1, name)
            : regionSvg(b, copperWithIds(d, b), area, q.layer, name)),
        };
      }
      case 'get_net_quality': {
        // per net: length, detour, vias, bends, jogs, staircases, findings (docs/design/ops-api.md)
        const b = this.board({}, bid);
        const name = (id: string) => d.nets[id]?.name ?? id;
        const unknown = (q.nets ?? []).filter((n) => !findNet(d, n));
        if (unknown.length) return queryError(`No net ${unknown.join(', ')}`, 'NET_UNKNOWN', closest(unknown[0]!, Object.values(d.nets).map((n) => n.name)));
        const nets = q.nets ? new Set(q.nets.map((n) => findNet(d, n)!.id)) : null;
        return {
          ...(multiBoard(all) ? { board: boardList(all).find((x) => x.id === bid)?.name } : {}),
          ...(b.routing === 'done' ? {} : { copper: 'the router\'s copper is not routed for this placement: route first' }),
          ...netQuality(b, copperWithIds(d, b), nets, (n) => !!d.nets[n] && !isPowerNet(d.nets[n]!), name),
        };
      }
      case 'get_changes': {
        // what changed on a board since the last look (docs/design/ops-api.md); every board when none is named
        const ids = q.board === undefined && multiBoard(all) ? boardList(all).map((b) => b.id) : [bid];
        const answers = ids.map((id) => {
          const base = q.since === 'opened' ? this.opened : q.since === 'committed' ? this.committed : (this.looks.get(id) ?? this.opened);
          this.looks.set(id, all);
          const name = (n: string) => all.nets[n]?.name ?? base.nets[n]?.name ?? n;
          const before = boardList(base).some((b) => b.id === id) ? this.lookAt(base, id) : null;
          return { ...(multiBoard(all) ? { board: boardList(all).find((x) => x.id === id)?.name } : {}), ...boardChanges(before, this.lookAt(all, id), name) };
        });
        return q.board === undefined && multiBoard(all) ? { boards: answers } : answers[0];
      }
      case 'get_board':
        return this.boardAnswer(all, bid, q.drc, q.brief);
      case 'get_block': {
        // the board as get_board reads it: drawn copper as it is, else the routing kept for this placement
        const routed = d.board?.drawn ? this.board({}, bid) : (this.viewOfBoard(all, bid) ?? this.routedNow(all, bid));
        return blockView(d, routed ?? this.boardPlacement(bid), q);
      }
      case 'try_placements':
        return tryPlacements(d, this.analyse(all).view, q.candidates, !!q.route, this.viewOfBoard(all, bid), q.explore !== false);
      case 'suggest_moves':
        return suggestMoves(d, this.analyse(all).view, this.board({}, bid), q);
      case 'get_description':
        return descriptionView(d) ?? { description: null, hint: 'No description yet: write one with design_edit describe (overview and blocks).', parts: componentsSorted(d).map((c) => c.refdes) };
      case 'get_ledger':
        return Object.values(d.ledger).map((k) => ({ id: k.id, text: describeConstraint(d, k), strength: k.strength, quote: k.source.quote }));
      case 'get_spec':
        return this.specOf(d)?.answer ?? { counts: { verified: 0, violated: 0, unverified: 0, waived: 0, assumed: 0 }, items: [], hint: 'No spec yet: write what the product must do with design_edit specify, one item per statement that can be true or false.' };
      case 'search_parts':
        return searchParts(q.text, Object.values(d.parts)).slice(0, 12).map((p) => ({
          id: p.id,
          description: p.description,
          package: p.package,
          params: Object.keys(p.params),
        }));
      case 'get_part': {
        // the schema's refine holds one of them present
        const id = (q.id ?? q.ref ?? q.text)!;
        const p = cardOf(d, id);
        return p ?? queryError(`No part ${id}`, 'PART_UNKNOWN', searchParts(id).slice(0, 5).map((x) => x.id));
      }
      // the app answers these with the board's facts and the guide; the kernel alone knows the design's part
      case 'get_enclosure':
        return enclosureAnswer({ brief: d.enclosure?.brief ?? null, script: d.enclosure?.script ?? null, graphics: enclosureGraphicsInfo(d.enclosure?.graphics) }, q);
      // another project's blocks: only a project the folder lists was read (docs/design/ops-api.md §7)
      case 'list_blocks':
        if (!ctx.sources) return { error: 'No projects folder: the app is not connected to the 4k7 server.' };
        return blocksOfProject(q.project, ctx.sources.files[q.project], ctx.sources.projects);
    }
  }

  /**
   * get_component's pads: at the pose asked for, else where the part stands on its board now, else
   * (not on the board: parked or no placement) its offsets from its centre at rot 0. See docs/design/ops-api.md.
   */
  private componentPads(d: Design, c: Component, side: 'top' | 'bottom', q: { x_mm?: number; y_mm?: number; rot?: number; side?: 'top' | 'bottom' }) {
    const posed = q.x_mm !== undefined || q.y_mm !== undefined || q.rot !== undefined || q.side !== undefined;
    let pose = { x: q.x_mm ?? 0, y: q.y_mm ?? 0, rot: q.rot ?? 0, side: q.side ?? side };
    let frame = posed ? `at x ${pose.x}, y ${pose.y}, rot ${pose.rot}, ${pose.side}${q.x_mm === undefined && q.y_mm === undefined ? ': offsets from the centre' : ''}` : 'offsets from the centre at rot 0: not on the board';
    let orientation: Orientation | undefined;
    if (!posed) {
      const bid = boardOf(d, c);
      const placed = this.boardPlacement(bid).parts;
      const now = placed.find((p) => p.componentId === c.id);
      if (now && !now.parked) {
        pose = { x: now.x, y: now.y, rot: now.rot, side: now.side };
        frame = `on the board now${multiBoard(d) ? ` (${d.boards![bid]!.name})` : ''}: x ${now.x}, y ${now.y}, rot ${now.rot}, ${now.side}`;
        orientation = orientationOf(d, placed, now);
      }
    }
    const pads = padsAtPose(d, c, pose);
    if (!pads) return {};
    const card = cardOf(d, c.part);
    return {
      ...(orientation ? { orientation } : {}),
      pads_frame: `pad centres in mm, ${frame}`,
      pads: pads.map((p) => {
        const name = card?.pins.find((x) => x.number === p.number)?.name;
        return { pad: p.number, ...(name && name !== p.number ? { name } : {}), net: p.netId ? (d.nets[p.netId]?.name ?? null) : null, x_mm: p.x, y_mm: p.y };
      }),
    };
  }

  /** get_board for one board: routing is expensive, so the routed board where it has been computed, otherwise placement only (drawn copper routes nothing: always computed). */
  /** Board `id` of `d` for get_changes: as routed or drawn where that routes nothing, else its placement (copper unknown). */
  private lookAt(d: Design, id: string): Look {
    const f = this.focus(d, id);
    const routed = this.routedFor(d, id);
    const b = routed ?? placedOf(f);
    return { b, copper: routed ? copperWithIds(f, routed) : { tracks: [], vias: [] }, routed: !!routed };
  }

  private boardAnswer(all: Design, id: string, drc?: DrcFilter, brief = false) {
    const d = this.focus(all, id);
    // (the copper the design keeps for this placement too, as propose's checks read it: routedNow)
    const routed = d.board?.drawn ? this.board({}, id) : (this.viewOfBoard(all, id) ?? this.routedNow(all, id));
    const b = routed ?? this.boardPlacement(id);
    return brief ? boardSummary(b, !!routed, drc, true) : { ...boardSummary(b, !!routed, drc), plane_plan: planePlan(d, b) };
  }

  /**
   * The functional blocks as get_schematic shows them: per sheet each block's frame (page, centre
   * and size, in page mils), its parts, the parts the layout put with it (in no block yet), and
   * whether the agent placed it; the parts in no block at all.
   */
  private schematicBlocks(d: Design, view: SchematicView): Record<string, unknown> {
    if (!d.description?.blocks.length) {
      return { blocks_note: 'No functional blocks yet: group the parts with describe blocks (a title and the parts of each, in reading order). Each block is then drawn as one framed unit, wired inside, labels only for the nets that leave it; place_block moves one. get_guide topic "schematic" says how.' };
    }
    const r = Math.round;
    const ref = (id: string) => d.components[id]?.refdes ?? id;
    const blocks: Record<string, unknown>[] = [];
    const loose: string[] = [];
    for (const s of view.sheets) {
      const groups = blockAssignment(d, s.id);
      if (!groups) continue;
      loose.push(...groups.loose.map(ref));
      for (const b of groups.blocks) {
        const frames = (s.blocks ?? []).filter((f) => f.title === b.title || f.title === `${b.title} (continued)`);
        const where = frames.map((f) => {
          const cx = f.rect.x + f.rect.w / 2;
          const cy = f.rect.y + f.rect.h / 2;
          const pg = s.pages.find((p) => cx >= p.rect.x && cx <= p.rect.x + p.rect.w && cy >= p.rect.y && cy <= p.rect.y + p.rect.h) ?? s.pages[0]!;
          return { page: pg.number, x: r(cx - pg.rect.x), y: r(cy - pg.rect.y), w: f.rect.w, h: f.rect.h };
        });
        const placed = Object.values(d.ledger).some((k) => k.kind === 'sch_block' && k.key === b.title && k.sheet === s.id);
        blocks.push({
          block: b.title,
          sheet: s.name,
          ...(where.length === 1 ? where[0] : where.length ? { frames: where } : { frame: d.drawing?.[s.id] ? 'none: its parts do not stand together (place_block draws it afresh in one place)' : 'none' }),
          parts: b.ids.map(ref).sort(natCmp),
          ...(b.guessed.length ? { guessed: b.guessed.map(ref).sort(natCmp) } : {}),
          ...(placed ? { placed: true } : {}),
        });
      }
    }
    return {
      blocks_note: 'x/y: the centre of the block\'s frame (place_block moves it there); guessed: parts in no block that the layout drew with this one (describe puts them in a block for good); a block taller than a page continues on the next (frames)',
      blocks,
      ...(loose.length ? { not_in_a_block: loose.sort(natCmp) } : {}),
    };
  }

  summary(d: Design = this.draft): DesignSummary {
    const members = netMembers(d);
    const multi = multiBoard(d);
    const bname = (id: string) => d.boards?.[id]?.name ?? id;
    return {
      name: d.name,
      sheets: Object.values(d.sheets).sort((a, b) => a.order - b.order).map((s) => s.name),
      pages: this.analyse(d).view.sheets.reduce((n, s) => n + s.pages.length, 0),
      ...(multi
        ? {
            boards: boardList(d).map((b) => ({
              name: b.name,
              id: b.id,
              sheets: Object.values(d.sheets).filter((s) => (s.board && d.boards![s.board] ? s.board : FIRST_BOARD) === b.id).sort((x, y) => x.order - y.order).map((s) => s.name),
              parts: Object.values(d.components).filter((c) => boardOf(d, c) === b.id).length,
              ...stackOf(settingsOf(d, b.id)),
            })),
          }
        : {}),
      ...(d.mates && Object.keys(d.mates).length
        ? {
            mates: Object.values(d.mates).map((m) => {
              const { pairs, fit } = matePairs(d, m);
              return { id: m.id, a: d.components[m.a]?.refdes ?? '?', b: d.components[m.b]?.refdes ?? '?', kind: m.kind + (m.cable === 'reversed' ? ' (reversed)' : ''), pins: pairsText(d, m, pairs), ...(m.height_mm !== undefined ? { height_mm: m.height_mm } : {}), ...(fit ? { fit } : {}) };
            }),
          }
        : {}),
      components: componentsSorted(d).map((c) => ({ refdes: c.refdes, part: c.part, value: valueOf(d, c), sheet: d.sheets[c.sheet]?.name ?? '?', ...(multi ? { board: bname(boardOf(d, c)) } : {}) })),
      nets: Object.values(d.nets)
        .sort((a, b) => natCmp(a.name, b.name))
        .map((n) => {
          const on = multi ? [...new Set((members.get(n.id) ?? []).map((m) => bname(boardOf(d, m.comp))))] : [];
          return {
            name: n.name,
            pins: members.get(n.id)?.length ?? 0,
            ...(n.attrs.voltage !== undefined ? { voltage: n.attrs.voltage } : {}),
            ...(n.attrs.external ? { external: true } : {}),
            ...(on.length > 1 ? { boards: on } : {}),
          };
        }),
      counts: countDiagnostics(this.findings(d)),
      ledger: Object.keys(d.ledger).length,
      waivers: Object.keys(d.waivers).length,
      ...(d.spec ? { spec: { ...this.specOf(d)!.answer.counts } } : {}),
      ...(d.description ? { description: { blocks: d.description.blocks.length, undescribed: descriptionView(d)!.undescribed } } : {}),
      ...(d.valueSeries ? { valueSeries: { ...d.valueSeries } } : {}),
      ...(d.rules ? { rules: Object.values(d.rules).map((r) => ({ id: r.id, rule: ruleText(d, r) })) } : {}),
      // several boards: each board's stack-up and heating stand in its entry of boards, not here
      ...(multi ? {} : stackOf(d.board)),
    };
  }

  /**
   * Every diagnostic of the working copy, as get_diagnostics pages them: the schematic's and the
   * board's copper shorts, on every board, and the parts of a stack that run into each other. For callers that need the whole list (the app adds the
   * production files' findings, the eval scores the run).
   */
  diagnostics(): Diagnostic[] {
    const d = this.draft;
    return [...this.findings(d), ...this.copperShorts(d), ...this.assemblyChecks(d)];
  }

  /** The assembly's checks (ASM.*, docs/design/multi-board.md §6): the stack fit and the cable lengths. */
  private assemblyChecks(d: Design): Diagnostic[] {
    const views = new Map(boardList(d).map((b) => [b.id, placedOf(this.focus(d, b.id))]));
    return [...stackCollisions(d, views), ...cableLengths(d, views)];
  }

  /**
   * The working copy's scorecard (get_scorecard): the findings of diagnostics() and each board's own,
   * from the copper stored (or drawn) for its placement, else from the placement; it routes nothing.
   * See docs/design/scorecard.md.
   */
  scorecard(): Scorecard {
    const d = this.draft;
    const boards = boardList(d).map(({ id, name }) => {
      const routed = this.routedNow(d, id);
      const design = this.focus(d, id);
      return { id, name, design, view: routed ?? placedOf(design), routed: !!routed };
    });
    // (diagnostics() has each board's copper shorts already, from the same view)
    const own = boards.flatMap((b) => b.view.diagnostics.filter((x) => x.code !== 'DRC.SHORT' && x.code !== 'DRC.CLEARANCE'));
    return scorecard(d, { findings: [...this.diagnostics(), ...own], constraintStatus: this.analyse(d).view.constraintStatus, boards });
  }

  /** Everything the UI needs in one call. */
  state(): KernelState {
    const d = this.draft;
    const a = this.analyse(d);
    const diagnostics = this.findings(d);
    return {
      view: a.view,
      diagnostics,
      counts: countDiagnostics(diagnostics),
      proposal: this.proposal(),
      ledger: Object.values(d.ledger)
        .sort((x, y) => natCmp(x.id, y.id))
        .map((k) => {
          const focus = constraintFocus(d, k);
          return {
            id: k.id,
            text: describeConstraint(d, k),
            strength: k.strength,
            ...(k.source.quote ? { quote: k.source.quote } : {}),
            status: a.view.constraintStatus[k.id] ?? (k.kind === 'param' ? 'ok' : 'n/a'),
            ...(focus ? { focus } : {}),
          };
        }),
      history: [...this.history].reverse(),
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      nextRedo: this.redoStack.at(-1)?.entry ?? null,
      summary: this.summary(d),
      description: descriptionView(d),
      boards: this.boardList(),
      spec: this.specOf(d)?.answer ?? null,
      reviews: d.reviews ? reviewScopesAnswer(d).scopes : [],
    };
  }

  /* ------------------------------ persistence ----------------------------- */

  exportDesign(): string {
    return canonicalJson(this.committed);
  }

  committedDesign(): Design {
    return clone(this.committed);
  }

  load(design: Design): void {
    this.committed = migrate(clone(design));
    syncDrawing(this.committed);
    this.draft = this.committed;
    this.rev++;
    this.undoStack = [];
    this.redoStack = [];
    this.history = [];
    this.pendingSummaries = [];
    this.scoped = null;
    this.opened = this.committed;
    this.looks.clear();
    this.compared = null;
  }

  rename(name: string): void {
    this.committed.name = name;
    this.draft.name = name;
    this.rev++;
    this.invalidate(this.committed);
    this.invalidate(this.draft);
  }
}

/* --------------------------------- helpers -------------------------------- */

/**
 * The part and pad a query names: ref "U1" with pad, or "U1.3" (the pad's number or its pin's name).
 * Without a pad, the part alone unless `needPad`.
 */
function padOfRef(d: Design, b: BoardView, ref: string, padName: string | undefined, needPad: boolean) {
  type Part = BoardView['parts'][number];
  const [head, tail] = ref.includes('.') && padName === undefined ? [ref.slice(0, ref.indexOf('.')), ref.slice(ref.indexOf('.') + 1)] : [ref, padName];
  const c = findComponent(d, head);
  if (!c) return queryError(`No component ${head}`, 'REF_UNKNOWN', closest(head, Object.values(d.components).map((x) => x.refdes)));
  const part = b.parts.find((p) => p.componentId === c.id);
  if (!part) return queryError(`${c.refdes} is not on the board (no footprint)`, 'REF_UNKNOWN', []);
  if (tail === undefined) return needPad ? queryError(`Say which pad of ${c.refdes} with pad`, 'PIN_UNKNOWN', part.pads.map((p) => p.number)) : { part, pad: undefined };
  const pad = part.pads.find((p) => padHasPin(p, tail)) ?? part.pads.find((p) => padHasPin(p, cardOf(d, c.part)?.pins.find((x) => x.name.toUpperCase() === tail.toUpperCase())?.number ?? ''));
  if (!pad) return queryError(`${c.refdes} has no pad ${tail}`, 'PIN_UNKNOWN', closest(tail, part.pads.map((p) => p.number)));
  return { part, pad } as { part: Part; pad: Part['pads'][number] | undefined };
}

const isShort = (x: Diagnostic) => x.code === 'DRC.SHORT' || x.code === 'DRC.CLEARANCE';
const shortsOf = new WeakMap<BoardView, Diagnostic[]>();

/**
 * A board's copper shorts as its placement has them, without filling the pours: pads that touch
 * and, with drawn copper, its tracks and vias against the pads and each other (Kernel.counted).
 */
function quickShorts(f: Design): Diagnostic[] {
  const b = placedOf(f);
  let out = shortsOf.get(b);
  if (!out) {
    out = b.diagnostics.filter(isShort);
    if (b.drawn) {
      const more = copperDrc(b).filter(isShort);
      applyWaivers(f, more);
      out = [...out, ...more];
    }
    shortsOf.set(b, out);
  }
  return out;
}

const PLACEMENT_ERRORS = new Set(['DRC.COURTYARD_OVERLAP', 'DRC.OFF_BOARD', 'DRC.EDGE_CLEARANCE', 'DRC.CUTOUT_OVERLAP']);

/** The placement errors (parts overlapping, off the board, too near the edge or a cutout) `now` has and `before` had not. */
function newPlacementErrors(before: BoardView, now: BoardView): Diagnostic[] {
  const had = new Set(before.diagnostics.filter((x) => PLACEMENT_ERRORS.has(x.code)).map(diagKey));
  return now.diagnostics.filter((x) => PLACEMENT_ERRORS.has(x.code) && x.severity === 'error' && !x.waivedBy && !had.has(diagKey(x)));
}

type Issue = { path: PropertyKey[]; message: string };

export function formatZod(issues: Issue[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

function indexOfIssue(issues: Issue[]): number {
  const p = issues[0]?.path;
  return p && p[0] === 'ops' && typeof p[1] === 'number' ? p[1] : -1;
}

/** A board's stack-up in effect and its allowed heating when not the default: what calc works on (summary). */
function stackOf(s: BoardSettings | undefined): Pick<DesignSummary, 'stackup' | 'currentRise'> {
  const { name, copper, dielectric, mask } = boardStackup(s ?? DEFAULT_BOARD);
  return { stackup: { name, copper, dielectric, ...(mask ? { mask } : {}) }, ...(s?.rules.currentRise ? { currentRise: s.rules.currentRise } : {}) };
}

/** A board's copper with the ids get_copper gives it: drawn copper's own, the router's as a takeover would number it. */
function copperWithIds(d: Design, b: BoardView): { tracks: [Track, string][]; vias: [Via, string | undefined][] } {
  if (b.drawn) return { tracks: b.drawn.tracks.map((t) => [t, t.id]), vias: b.drawn.vias.map((v) => [v, v.id]) };
  const ids = routerCopperIds(d, placedOf(d), b);
  const vid = new Map(ids.vias);
  return { tracks: ids.tracks, vias: b.vias.map((v) => [v, vid.get(v)]) };
}
