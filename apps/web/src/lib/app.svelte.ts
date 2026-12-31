/**
 * Application state (Svelte 5 runes). Owns the kernel worker, the agent and settings.
 */
import {
  Agent,
  ScriptedProvider,
  reviewStale,
  type RecordReviewOp,
  apiProblem,
  apiProvider,
  boardViewInfo,
  costUsd,
  fileFindingLines,
  formatDesignContext,
  optimizePrompt,
  runKernelTool,
  schematicViewInfo,
  unknownTool,
  GATE_GO_ON,
  autoCommits,
  modePolicy,
  budgetLine,
  Friction,
  runFeedback,
  type AgentEvent,
  type KernelPort,
  type Provider,
  type ToolOutcome,
} from '@4k7/agent';
import type { KernelState } from '@4k7/kernel';
import { tick } from 'svelte';
import { type BoardPlace, FIRST_BOARD, countDiagnostics, type DiagnosticCounts, RenderEnclosureInput, enclosureAnswer, type EnclosurePart, enclosureKey, scriptInlays, type EnclosureSettings, ArtworkInput, AttachmentInput, TOOL_NAMES, FEEDBACK_FROM_IMPORT, sameFeedback, HARNESSES, SERVER_ACCESS_KEY, DatasheetInput, BoardImageInput, SchematicPdfInput, GerberViewInput, mustFix, specRefusal, ImportPartInput, PendingImportInput, emptyDesign, ImageInput, ProposeInput, ProposePlanInput, WaitForReviewInput, QueryOp, boardSummary, diagnosticsAnswer, CONVERSATION_FORMAT, type Diagnostic, type BoardView, type SchematicView, type ToolContent, type Design, type ChatFile, type ChatItem, type Conversation, type ConversationSession, type FocusHint, type ProjectFile, type PaperId, type PartCard, type Rect, type RouteHelperResult, type ScopeInfo, type Scorecard, type TrackedPlan, type SpecAnswer, type TokenCount, type TransactionResult, type EnclosureViewInfo, type ViewInfo } from '@4k7/schema';
import { assemblyEnclosureFacts, copperCheckText, enclosureReadout, enclosureFacts, type PartSolids, fabSetText, mergeFindings, reportText, boardScad, type EnclosureFacts, type EnclosureReport } from '@4k7/fab';
import { renderScript } from './enclosureClient.ts';
import mechanicsGuide from '../../../../docs/design/mechanics.md?raw';
import costGuide from '../../../../docs/design/cost.md?raw';
import highSpeedGuide from '../../../../docs/design/high-speed.md?raw';
import boardsGuide from '../../../../docs/design/boards.md?raw';
import firmwareGuide from '../../../../docs/design/firmware.md?raw';
import schematicGuide from '../../../../docs/design/schematic.md?raw';
import layoutBlocksGuide from '../../../../docs/design/layout-blocks.md?raw';
import reviewSchematicGuide from '../../../../docs/design/review-schematic.md?raw';
import reviewDatasheetGuide from '../../../../docs/design/review-datasheet.md?raw';
import { server } from './server.svelte.ts';
import { currentChoice, effortLevels } from './models.ts';
import { createKernel } from './kernelClient.ts';
import { reviewBlocked, reviewEach, scopeTitle } from './reviewlines.ts';
import { FIRST_BOARD_NAME, type CompareAgainst, type Comparison, type ImportSources, type QueryContext } from '@4k7/kernel';
import { BoardClient, type BoardStage, type RouteProgress } from './boardClient.ts';
import { IngestState } from './ingest.svelte.ts';
import { PartImports } from './importPart.ts';
import { describeDatasheetPages, findDesignSections, getBuiltinPart } from '@4k7/parts';
import { ArtworkLibrary } from './artwork.svelte.ts';
import { FeedbackLog } from './feedback.svelte.ts';
import { SourcingState } from './app-sourcing.svelte.ts';
import { renderBoardPng, renderSchematicPng } from './snapshot.ts';
import { currentLegend, currentOverlayOn } from './currentMap.ts';
import { gerberViewer } from './gerberViewer.svelte.ts';
import { checkBoard } from './netcheckClient.ts';
import { FabWatch, fabRefusal } from './fabFindings.ts';
import { colourLegend, fabPicture } from './gerberDraw.ts';
import { sourcingTool } from './sourcing.ts';
import { kicadLibraryTool, type KicadLibraryPort } from './kicadLibrary.ts';
import { fabRefreshPrompt } from './fabRefresh.ts';
import {
  DEFAULT_SETTINGS,
  loadApiKey,
  loadSettings,
  saveApiKey,
  saveSettings,
  storageHealth,
  storagePersistent,
  type Settings,
} from './persist.ts';
import { disk, type ProjectEntry } from './disk.svelte.ts';
import { schematicPdfFileName } from './docfile.ts';
import { downloadFile } from './print.ts';
import { fitConversation, projectJson, readProject, restoredSessions } from './conversation.ts';
import { PLAN_STEP_OFF, PlanReview, changesetState } from './plan.ts';
import { addRecent, renameRecent } from './recentProjects.ts';
import { onShownBoard } from './shownBoard.ts';
import { chooseFocusView } from './focus.ts';
import { sameAgainst, shownCompare, type OpenCompare } from './compare.ts';
import { sheetOfNet } from './boardNet.ts';

/** The agent's guides (get_guide), each its design doc as it is: the kernel answers from them. */
const GUIDES: QueryContext['guides'] = { layout_blocks: layoutBlocksGuide, mechanics: mechanicsGuide, cost: costGuide, high_speed: highSpeedGuide, schematic: schematicGuide, boards: boardsGuide, firmware: firmwareGuide, review_schematic: reviewSchematicGuide, review_datasheet: reviewDatasheetGuide };
const REVIEW_TASKS = { schematic: reviewSchematicGuide, datasheet: reviewDatasheetGuide };

/** A tool's answer before the chat's label is put on it. */
type ToolResult = Omit<ToolOutcome, 'label' | 'detail'>;

/**
 * The local server's access key, from the app's address (http://localhost:7777/<access-key>, as the server
 * opens it). `?port=7778` names the server to try first when the app is served by another one.
 */
/** base64 of some bytes (in chunks: spreading a large array into String.fromCharCode overflows the stack). */
function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** pdf.js keeps an open PDF by key: a chat attachment's, from what it is. */
const chatPdfKey = (name: string, data: string) => `chat:${name}:${data.length}:${data.slice(-64)}`;

/** A region of a picture (fractions x0, y0, x1, y1) as a JPEG data URL, its long side `px` at most (and at most 2× the source). */
async function cropImage(url: string, box: [number, number, number, number], px: number): Promise<string> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const [x0, y0, x1, y1] = box;
  const sw = (x1 - x0) * img.naturalWidth;
  const sh = (y1 - y0) * img.naturalHeight;
  const scale = Math.min(px / Math.max(sw, sh, 1), 2);
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(sw * scale));
  out.height = Math.max(1, Math.round(sh * scale));
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = '#fff'; // transparent screenshots read as white paper
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, x0 * img.naturalWidth, y0 * img.naturalHeight, sw, sh, 0, 0, out.width, out.height);
  return out.toDataURL('image/jpeg', 0.9);
}

/**
 * In development: the access key of the server `npm run dev` started, which Vite gives this page
 * (apps/web/dev-access-key.ts). Null in the packaged app, or when no server has run from a checkout.
 */
async function devAccessKey(): Promise<string | null> {
  if (__PACKAGED__) return null;
  try {
    const r = await fetch('/__4k7/access-key', { cache: 'no-store' });
    const key = r.ok ? ((await r.json()) as { accessKey?: unknown }).accessKey : null;
    return typeof key === 'string' && SERVER_ACCESS_KEY.test(key) ? key : null;
  } catch {
    return null;
  }
}

const addressPath = /^\/([^/]+)\/?$/.exec(location.pathname)?.[1] ?? '';
const keyFromAddress = SERVER_ACCESS_KEY.test(addressPath) ? addressPath : null;
const portFromAddress = Number(new URLSearchParams(location.search).get('port')) || null;

/** How often to look for the server that keeps the files while it is not reachable. */
const DISK_RETRY_MS = 4000;

export type View = 'sch' | 'lay' | 'enc' | 'parts' | 'tools' | 'set';
export type InspectorTab = 'issues' | 'ledger' | 'spec' | 'history' | 'sel';

export type { ChatFile, ChatItem, Segment } from '@4k7/schema';

/** What the chat takes: pictures and PDFs, up to this size. */
export const CHAT_FILE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'];
const MAX_CHAT_FILE_BYTES = 20 * 1024 * 1024;

/** The API price of some token usage (0 for a model without a known price). */
export function tokenCost(t: TokenCount, fallbackModel: string): number {
  return costUsd(t.model ?? fallbackModel, { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite });
}

/**
 * The next frame, for a picture of what was just drawn. A browser gives a hidden tab no frames, and
 * a tool call that waited for one stood until the agent's call timed out (a board picture, 60 s):
 * so a short while at most (the DOM is up to date after tick() either way).
 */
const nextFrame = () =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, 250);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      done();
    });
  });

/** An op of a transaction, as far as the route helper's worker needs to know it (see transactEdit). */
type RouteAsk = { op?: string; nets?: string[]; from?: string; to?: string; fresh?: boolean; rect?: unknown; parts?: string[] };

/**
 * An enclosure render: its report, the facts it was measured against, and the board those are of
 * (the first board, with several: `boards` has every board where it stands).
 */
export interface EnclosureRender {
  report: EnclosureReport;
  facts: EnclosureFacts & { solids: PartSolids };
  board: BoardView;
  boards: { board: BoardView; at: BoardPlace }[] | null;
}

export interface FocusRequest {
  /** Monotonic sequence so clicking the same item again re-zooms to it. */
  seq: number;
  /** Row key (hunk id or `ledger:<id>`), for active styling in the review list. */
  key: string;
  /** Workspace the item focuses in. */
  target: 'sch' | 'lay';
  hint: FocusHint;
}

class AppState {
  view = $state<View>('sch');
  tab = $state<InspectorTab>('issues');
  k = $state<KernelState | null>(null);
  /** Part cards as the working copy has them (a footprint given in the design shows in Parts). */
  designParts = $state.raw<Record<string, PartCard>>({});
  chat = $state<ChatItem[]>([]);
  /** The project file keeps the conversation (the user opted in, per project). */
  keepConversation = $state(false);
  /** External agents show a plan before a larger task (propose_plan), kept in the project file (Settings → General → Plan step). */
  planStep = $state(false);
  /** The in-app agent's plan and its steps' status (propose_plan, update_plan), shown in the chat; forgotten with the conversation. */
  agentPlan = $state<TrackedPlan | null>(null);
  /** Earlier conversations the project file keeps (before the chat was cleared or the project reopened); the agent does not see them. */
  chatArchive = $state.raw<ConversationSession[]>([]);
  running = $state(false);
  /**
   * What the agent says it is working on (a design_edit's `stage`), shown over the Layout view while
   * it works; gone when its turn ends or it proposes. See docs/design/layout-blocks.md.
   */
  agentStage = $state<string | null>(null);
  /**
   * What the user wrote while the agent was working, not yet handed to it: each goes out with the
   * agent's next tool result (runTool), so they steer it without stopping it.
   */
  private midRunNotes: string[] = [];
  selection = $state<string[]>([]);
  /** Files waiting in the composer, sent with the next message. */
  attachments = $state<Omit<ChatFile, 'n'>[]>([]);
  /** Optimize: the area the agent is restricted to while it works on it. */
  scope = $state.raw<ScopeInfo | null>(null);
  /** The canvases on screen say which area they show (schematic: sheet mils, board: mm); null when closed. */
  visibleArea: { sch: (() => Rect | null) | null; board: (() => Rect | null) | null } = { sch: null, board: null };
  /** The Enclosure view says which cut through the box it shows (null: none, or closed). */
  enclosureCut: (() => EnclosureViewInfo | null) | null = null;
  /** What the user had on screen when they sent the message being answered (the agent may switch views meanwhile). */
  private turnView: ViewInfo | null = null;
  sheet = $state(0);
  hunkOff = $state<Record<string, boolean>>({});
  /** The spec_open text of each proposing chat item (by id), shown on its changeset card while it is pending; not saved. */
  specOpen = $state<Record<number, string>>({});
  /** The changeset hunk under the pointer (its id, `component:<id>`): its marks on the canvases thicken. */
  hoverHunk = $state<string | null>(null);
  /** Hovered changeset or ledger item's focus hint (gentle highlight, never moves the camera). */
  hoverFocus = $state.raw<FocusHint | null>(null);
  /** Active focus request from clicking a changeset or ledger row (zooms and highlights on schematic or layout). */
  focusRequest = $state.raw<FocusRequest | null>(null);
  private focusCounter = 0;
  showDiff = $state(true);
  chatOpen = $state(true);
  settings = $state<Settings>({ ...DEFAULT_SETTINGS });
  apiKey = $state('');
  spend = $state(0);
  /** The run budget's line while an in-app run with a limit goes on ('' otherwise). */
  budgetLine = $state('');
  lastModel = $state('');
  ready = $state(false);
  toast = $state<string | null>(null);
  input = $state('');
  persistent = $state<boolean | null>(null);
  /** The open project's file in the projects folder (its name without .twd.json); null until it is first saved. */
  projectId = $state<string | null>(null);
  /** The project files, newest first. */
  projects = $state.raw<ProjectEntry[]>([]);
  /** Changes not written to the project file (the server is not reachable). */
  unsaved = $state(false);
  /** Board view of the working copy, computed when the Layout view is open: of the board shown (`shownBoard`). */
  board = $state.raw<BoardView | null>(null);
  /**
   * The board the Layout view (and the Gerber viewer, the enclosure, the production files) shows,
   * by id: the first board unless the design has several and another is picked, by the user or by
   * the agent looking at one. See docs/design/multi-board.md.
   */
  shownBoard = $state(FIRST_BOARD);
  boardBusy = $state(false);
  boardStage = $state<BoardStage>('placed');
  /** What the board's checks found, once it is laid for the design as it is now (the header counts them with the schematic's). */
  boardCounts = $state<DiagnosticCounts | null>(null);
  /** The Layout view's list of checks is open. */
  checksOpen = $state(false);
  /** Routing under way (the copper laid so far is drawn over the placed board), else null. */
  routeProgress = $state.raw<RouteProgress | null>(null);
  /**
   * The current heat map in the layout view: the user's choice this session (null: not chosen, on
   * while a current finding is open), and a picture's forced setting (get_board_image overlay).
   * See currentMap.ts.
   */
  currentOverlay = $state<boolean | null>(null);
  overlayForce = $state<'current' | 'none' | null>(null);
  /**
   * The board's Changes layer (a pending changeset's marks, diffLayer.ts): the user's switch this
   * session, null while not switched (on whenever a changeset is pending). See docs/design/diff-overlay.md §3.
   */
  changesLayer = $state<boolean | null>(null);
  /**
   * The comparison open in the Compare panel (History → Compare, Compare with…), and its result for
   * the design as it is now (null while it is worked out). While a changeset is pending the canvases
   * show that instead and the comparison pauses (compare.ts shownCompare). See docs/design/diff-overlay.md §3.
   */
  comparing = $state.raw<OpenCompare | null>(null);
  compared = $state.raw<Comparison | null>(null);
  private compareSeq = 0;
  private boards = new BoardClient();
  /** The production files' netlist check of the routed board, FAB.* (fabFindings.ts): beside the board's own checks, not in them. */
  fabDiagnostics = $state.raw<Diagnostic[]>([]);
  private fab = new FabWatch(checkBoard, () => {
    this.fabDiagnostics = this.fab.current();
    if (this.boardCounts && this.boardCurrent) this.boardCounts = countDiagnostics(mergeFindings(this.board!.diagnostics, this.fabDiagnostics));
  });
  /** The route helper searching in its worker (drawn copper): what for, and the copper laid so far. */
  helperRun = $state.raw<{ what: string; progress: RouteProgress | null } | null>(null);
  private helperStop: (() => void) | null = null;
  /** The last enclosure render (the report, its pieces, the board facts it was measured against). */
  enclosure = $state.raw<EnclosureRender | null>(null);
  enclosureBusy = $state(false);
  /** The working copy's enclosure (brief and script), kept while the Enclosure view is open. */
  encDraft = $state.raw<EnclosureSettings | null>(null);
  /** Design revision (bumped on every refresh) and the revision the shown board was computed for. */
  private rev = 0;
  private boardRev = -1;

  private kernel = createKernel();
  /** Datasheet import (Parts view). */
  ingest = new IngestState(this.kernel, () => this.imports.settled());
  /** The import_part tool, queueing imports behind the one under way (extracted while it waits for review). */
  imports: PartImports<IngestState> = new PartImports(this.ingest, { spare: () => new IngestState(this.kernel, () => this.imports.settled()), flash: (m) => this.flash(m) });
  artwork = new ArtworkLibrary(this.kernel);
  /** What the agent noted about 4k7 itself (the app_feedback tool; Settings → Agent feedback). */
  feedback = new FeedbackLog();
  /** The last tool calls, oldest first, which a note carries along ("ok · query · get_board: 12/14 nets routed"). */
  private toolTrail: string[] = [];
  /** Reminds a coding agent once, in a run with failed calls, to note what got in its way (the in-app agent's loop has its own). */
  private friction = new Friction();
  /** Stock and cost checks at the chosen assembly house (Layout → Sourcing, the sourcing tool). */
  sourcing = new SourcingState(this.kernel, {
    k: () => this.k,
    settings: () => this.settings,
    designParts: () => this.designParts,
    board: () => this.board,
    userEdit: (summary, ops) => this.userEdit(summary, ops),
    updateSettings: (patch) => this.updateSettings(patch),
    send: (text, opts) => this.send(text, opts),
    flash: (m) => this.flash(m),
  });
  private agent!: Agent;
  private abort: AbortController | null = null;
  private seq = 1;
  private reviewWaiters: ((result: string) => void)[] = [];
  /** The plan an external agent proposed, waiting for the user (the plan step). */
  private plans = new PlanReview();
  /** The in-app agent is running (external agents must wait). */
  private inAppBusy = false;
  /** The files were read once the server was found (the project, libraries). */
  private diskLoaded = false;
  private diskTimer: ReturnType<typeof setTimeout> | null = null;
  private diskConnecting: Promise<void> | null = null;
  /** The last reason the project files could not be read, so a retry does not toast it again. */
  private diskLoadError: string | null = null;
  /** The design was renamed and its file not yet (the server was not reachable). */
  private renameFile = false;
  /** The name a new project's file takes when it is created: the file it was opened from (else the design's name). */
  private newFileName: string | undefined;
  /** Writes to the project files, one after the other (a new project's file is created once). */
  private writes: Promise<unknown> = Promise.resolve();
  /** The access key this tab started with: its address's, the dev server's (in development), or the one saved. */
  private startKey: string | null = null;
  /** A coding agent answering the app chat through the server: its session and the current run. */
  private agentSession: { harness: string; id: string } | null = null;
  private agentRun: { id: string; item: ChatItem } | null = null;

  async init() {
    this.settings = await loadSettings();
    this.apiKey = await loadApiKey(this.settings.api);
    this.agent = new Agent({ provider: this.makeProvider(), kernel: this.gatePort, fixBudget: this.settings.fixBudget, exec: (tool, input) => this.runTool(tool, input), mode: () => this.settings.mode, budget: () => ({ tokens: this.settings.budgetTokens ?? 0, seconds: (this.settings.budgetMinutes ?? 0) * 60 }), review: { design: () => this.kernel.draftDesign(), diagnostics: () => this.kernel.diagnostics(), task: REVIEW_TASKS, onRecord: (op) => this.recordReview(op) } });
    this.settingsChannel?.addEventListener('message', (e: MessageEvent<{ type: string; accessKey?: string }>) => {
      if (e.data?.type === 'server-held' && e.data.accessKey) server.heldElsewhere(e.data.accessKey);
      else void this.reloadSettings();
    });
    this.applyTheme();
    await this.kernel.setChecks($state.snapshot(this.settings.schematicChecks));
    await this.refresh();
    server.init(
      (tool, input) => this.handleServerCall(tool, input),
      (accessKey, port) => {
        // connecting to a server that can run a coding agent makes it the chat provider, unless an API is set up
        const usable = server.harnesses.filter((h) => h.available);
        const agent = this.noModel ? (usable.find((h) => h.id === this.settings.harness) ?? usable[0]) : undefined;
        if (accessKey !== this.settings.serverAccessKey || port !== this.settings.serverPort || agent) {
          void this.updateSettings({ serverAccessKey: accessKey, serverPort: port, ...(agent ? { provider: 'agent' as const, harness: agent.id } : {}) });
        }
        this.settingsChannel?.postMessage({ type: 'server-held', accessKey });
        if (agent) this.flash(`Connected: the chat now runs on your ${agent.name}`);
        if (disk.status !== 'ok') void this.connectDisk(accessKey, port);
      },
      () => {
        // the external agent went away: close its open activity block
        for (const c of this.chat) if (c.source && c.status === 'streaming') c.status = 'done';
        this.agentStage = null;
      },
      () => this.diagnostics(),
    );
    this.persistent = await storagePersistent();
    // the address's key wins; in development the one of the server `npm run dev` started (a key saved
    // from an earlier link can be another server's); else the saved one
    const accessKey = keyFromAddress ?? (await devAccessKey()) ?? this.settings.serverAccessKey;
    this.startKey = accessKey || null;
    if (accessKey) {
      // quiet unless a new address brought the key: the chat says what is wrong
      const silent = keyFromAddress !== accessKey || accessKey === this.settings.serverAccessKey;
      void server.connect(accessKey, { silent, preferPort: portFromAddress ?? this.settings.serverPort }).then((ok) => {
        if (!ok && !silent && server.error) this.flash(server.error);
      });
    }
    addEventListener('beforeunload', (e) => {
      if (this.unsaved) e.preventDefault();
    });
    await this.connectDisk();
    if (disk.status !== 'ok') this.flash(accessKey ? 'The 4k7 server is not running: nothing is saved until it is back.' : 'Open the app with the link the 4k7 server printed: nothing is saved without it.');
    this.ready = true;
  }

  /* ------------------------------ project files ----------------------------- */

  /**
   * Find the server that keeps the files (and keep looking while it is away). The first time, read
   * the project and the libraries; after an outage, write what could not be saved.
   */
  private connectDisk(accessKey?: string, port?: number): Promise<void> {
    this.diskConnecting ??= (async () => {
      if (this.diskTimer) clearTimeout(this.diskTimer);
      this.diskTimer = null;
      const ok = await disk.find(accessKey ?? this.startKey ?? this.settings.serverAccessKey, { sameOrigin: !!keyFromAddress, preferPort: port ?? portFromAddress ?? this.settings.serverPort });
      if (!ok) this.diskTimer = setTimeout(() => void this.connectDisk(), DISK_RETRY_MS);
      else if (!this.diskLoaded) await this.loadDisk();
      else if (this.unsaved) await this.persist();
    })().finally(() => (this.diskConnecting = null));
    return this.diskConnecting;
  }

  private async loadDisk() {
    try {
      this.projects = await disk.listProjects();
      // changes made before the server answered get a project of their own: no file is replaced
      if (!this.unsaved) {
        const id = this.projects.some((p) => p.id === this.settings.project) ? this.settings.project : this.projects[0]?.id;
        if (id) await this.openProject(id);
      }
      await this.ingest.init().catch((e: Error) => this.flash(`Could not load imported parts: ${e.message}`));
      await this.artwork.init().catch((e: Error) => this.flash(`Could not load the artwork library: ${e.message}`));
      await this.feedback.init().catch(() => {}); // (an older server keeps no notes)
      const newer = this.ingest.newer + this.artwork.newer;
      if (newer) this.flash(`${newer} saved ${newer === 1 ? 'library item was' : 'library items were'} written by a newer version of the app and not loaded`);
      await this.ingest.adoptParts(JSON.parse(await this.kernel.exportDesign()) as Design).catch(() => {});
      this.diskLoaded = true;
      this.diskLoadError = null;
    } catch (e) {
      // retried every few seconds: say it once, and again only when the reason changes
      const msg = `Could not read the project files: ${(e as Error).message}`;
      if (msg !== this.diskLoadError) this.flash(msg, 10000);
      this.diskLoadError = msg;
      this.diskTimer = setTimeout(() => void this.connectDisk(), DISK_RETRY_MS);
      return;
    }
    if (this.unsaved) await this.persist();
  }

  /** Open a project file. False (and the open project stays) when it cannot be read. */
  async openProject(id: string): Promise<boolean> {
    if (this.running) {
      this.flash('Wait for the agent to finish first.');
      return false;
    }
    this.flushConversation();
    // in the write queue: a save running now writes the design it exported to the file it belongs to
    const design = await this.queueWrite(async () => {
      try {
        const text = await disk.loadProject(id);
        if (text === undefined) {
          this.flash(`${id} is no longer in the projects folder.`);
          await this.refreshProjects();
          return null;
        }
        const { design: d, conversation, planStep } = readProject(JSON.parse(text) as ProjectFile);
        await this.kernel.load(d);
        this.projectId = id;
        this.unsaved = false;
        this.renameFile = false;
        this.restoreConversation(conversation);
        this.planStep = planStep;
        return d;
      } catch (e) {
        // a newer version's file, or a broken one: it is left as it is
        this.flash(`Could not open ${id}: ${(e as Error).message}. The file is left as it is.`);
        return null;
      }
    });
    if (!design) return false;
    this.agent.reset();
    this.agentPlan = null;
    this.chat = [];
    this.hunkOff = {};
    this.specOpen = {};
    this.clearFocus();
    this.closeCompare();
    this.rememberProject(id);
    await this.ingest.adoptParts(design).catch(() => {});
    await this.refresh();
    return true;
  }

  /** The conversation a project file keeps, as earlier conversations; the chat starts afresh, as the agent does. */
  private restoreConversation(c: Conversation | null) {
    this.keepConversation = !!c;
    this.chatArchive = restoredSessions(c);
    this.conversationOmitted = 0;
  }

  /** The conversation for the project file: the earlier ones and the chat. */
  private conversation(): Conversation {
    const chat = $state.snapshot(this.chat) as ChatItem[];
    return { format: CONVERSATION_FORMAT, sessions: [...this.chatArchive, ...(chat.length ? [{ items: chat }] : [])] };
  }

  /** Attachments the project file left out last time it was written (the user is told when it grows). */
  private conversationOmitted = 0;

  /** The design's file text: the design, and the conversation when the project keeps it. */
  private projectText(designJson: string): string {
    if (!this.keepConversation) return projectJson(designJson, null, this.planStep);
    const { conversation, omitted } = fitConversation(this.conversation());
    if (omitted > this.conversationOmitted) this.flash(`The conversation is large: the project file keeps its ${omitted} oldest attachment${omitted === 1 ? '' : 's'} by name only.`);
    this.conversationOmitted = omitted;
    return projectJson(designJson, conversation, this.planStep);
  }

  /** Turn the plan step on or off for this project (written to the project file). */
  async setPlanStep(on: boolean) {
    this.planStep = on;
    await this.persist();
    if (!this.unsaved) this.flash(on ? 'Agents now show a plan before a larger task in this project.' : 'The plan step is off for this project.');
  }

  /** The user accepts or rejects the plan an external agent proposed, with an optional comment. */
  decidePlan(accepted: boolean, comment = '') {
    this.plans.decide(accepted, comment);
    this.conversationChanged();
  }

  /** Keep the conversation in the project file, or (off) remove it from there. */
  async setKeepConversation(on: boolean) {
    this.keepConversation = on;
    if (!on) this.chatArchive = [];
    await this.persist();
    if (!this.unsaved) this.flash(on ? 'The conversation is now kept in the project file.' : 'The conversation was removed from the project file.');
  }

  /** The chat changed: write it to the project file soon, when the project keeps it (one write for a burst of changes). */
  private conversationChanged() {
    if (!this.keepConversation) return;
    if (this.conversationTimer) clearTimeout(this.conversationTimer);
    this.conversationTimer = setTimeout(() => {
      this.conversationTimer = null;
      void this.persist();
    }, 1500);
  }

  private conversationTimer: ReturnType<typeof setTimeout> | null = null;

  /** Write a conversation change still waiting, before another project replaces this one. */
  private flushConversation() {
    this.plans.drop();
    if (!this.conversationTimer) return;
    clearTimeout(this.conversationTimer);
    this.conversationTimer = null;
    void this.persist();
  }

  /** The project open now: opened first next time, and at the front of the recent projects. */
  private rememberProject(id: string) {
    if (this.settings.project === id && this.settings.recentProjects?.[0] === id) return;
    void this.updateSettings({ project: id, recentProjects: addRecent(this.settings.recentProjects, id) });
  }

  async refreshProjects() {
    this.projects = await disk.listProjects().catch(() => this.projects);
  }

  /** Show the projects folder in the file manager. */
  revealProjects() {
    disk.reveal().catch((e: Error) => this.flash(`Could not open the folder: ${e.message}`));
  }

  /** Run a write to the project files (or a switch to another project) after the ones before it. */
  private queueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn);
    this.writes = run.catch(() => {});
    return run;
  }

  /* -------------------------------- kernel -------------------------------- */

  async refresh() {
    this.rev++;
    // (in the Layout view they stay until the board is laid again, a moment later)
    if (this.view !== 'lay') this.boardCounts = null;
    const next = await this.kernel.state();
    const shown = this.k?.view.sheets[this.sheet]?.id;
    this.k = next;
    this.designParts = await this.kernel.designParts();
    const ids = new Set(this.k.proposal?.hunks.map((h) => h.id) ?? []);
    for (const id of Object.keys(this.hunkOff)) if (!ids.has(id)) delete this.hunkOff[id];
    // the sheet on screen stays when a sheet before it comes or goes; one that went leaves its place to its neighbour
    const at = this.k.view.sheets.findIndex((s) => s.id === shown);
    this.sheet = at >= 0 ? at : Math.max(0, Math.min(this.sheet, this.k.view.sheets.length - 1));
    void this.recompare();
    if (this.view === 'lay') void this.refreshBoard();
    if (this.view === 'enc') void this.refreshEnclosure();
    // the Gerber viewer shows this board's files: made again from the board as it is now
    if (this.view === 'tools' && gerberViewer.source !== 'files') void this.refreshBoard();
  }

  /** The Enclosure view: the working copy's brief and script, and the board they go with. */
  async refreshEnclosure() {
    this.encDraft = (await this.kernel.draftDesign()).enclosure ?? null;
    if (!this.board || this.boardRev !== this.rev) void this.refreshBoard();
  }

  /** The board anew: its placement from the kernel at once, then routing, pours and DRC in the board worker. */
  async refreshBoard() {
    const rev = this.rev;
    // a board that is gone (remove_board, undo) leaves its place to the first
    if (this.k && !this.k.boards.some((b) => b.id === this.shownBoard)) this.shownBoard = this.k.boards[0]?.id ?? FIRST_BOARD;
    const shownBoard = this.shownBoard;
    const request = await this.kernel.boardRequest(shownBoard).catch((e: Error) => {
      this.boardBusy = false;
      this.routeProgress = null;
      this.boardCounts = null;
      this.boards.fail();
      this.flash(`Board layout failed: ${e.message}`);
      return null;
    });
    if (!request) return;
    this.boardBusy = true;
    this.boardStage = 'placed';
    this.routeProgress = null;
    this.boards.compute(
      request.design,
      request.placed,
      (stage, board) => {
        if (shownBoard !== this.shownBoard) return; // another board was picked meanwhile
        this.routeProgress = null;
        const { newCopper, ...shown } = board;
        this.board = shown;
        this.boardStage = stage;
        this.fab.update(shown, stage === 'routed');
        if (stage === 'routed') {
          this.boardBusy = false;
          this.boardRev = rev;
          if (rev === this.rev) this.boardCounts = countDiagnostics(mergeFindings(board.diagnostics, this.fabDiagnostics));
          // routed here, not taken from the design: keep it, so it is not routed again
          if (newCopper) void this.keepCopper(newCopper);
        }
      },
      (msg) => {
        this.boardBusy = false;
        this.routeProgress = null;
        this.boardCounts = null;
        this.flash(`Board layout failed: ${msg}`);
      },
      (p) => (this.routeProgress = p),
    );
  }

  /**
   * Stop the routing under way and keep its best pass: the board then shows it, with what is
   * still open; Route runs it again from the start.
   */
  async stopRouting() {
    const best = this.boards.stop();
    this.routeProgress = null;
    this.boardBusy = false;
    if (!best) return;
    this.flash(best.passes ? `Routing stopped: kept the best pass, ${best.open.length} connection${best.open.length === 1 ? '' : 's'} open` : 'Routing stopped before its first pass finished');
    await this.keepCopper(best);
    await this.refreshBoard();
  }

  /**
   * Show another board of the design (by name or id) in the Layout view, laid anew. Returns an
   * error to tell the agent when there is no such board; nothing happens for the board shown.
   */
  async showBoard(ref: string | undefined): Promise<string | null> {
    if (ref === undefined || !this.k) return null;
    const b = this.findBoard(ref);
    if (!b) return `No board "${ref}". The design's boards: ${this.k.boards.map((x) => x.name).join(', ')}.`;
    if (b.id === this.shownBoard) return null;
    this.shownBoard = b.id;
    this.board = null;
    this.boardCounts = null;
    this.boardRev = -1;
    await this.refreshBoard();
    return null;
  }

  /** A board of the design by id or name (any case). */
  private findBoard(ref: string): { id: string; name: string } | undefined {
    const want = ref.trim().toLowerCase();
    return this.k?.boards.find((x) => x.id === ref) ?? this.k?.boards.find((x) => x.name.toLowerCase() === want);
  }

  /** An area the user looked at is on the board shown then: asked for another board, the area means nothing there. */
  private areaElsewhere(ref: string | undefined): string | null {
    const b = ref === undefined ? undefined : this.findBoard(ref);
    return b && b.id !== this.shownBoard ? `There is no area on board "${b.name}": the user was looking at board "${this.shownBoardName ?? this.shownBoard}". Leave area out for the whole board, or pass region.` : null;
  }

  /** The cable and wire mates with both ends, for the combined BOM's cable lines (cableTable in kernel/src/mates.ts). See docs/design/multi-board.md §4. */
  cableTable() {
    return this.kernel.cableTable();
  }

  /**
   * Every board where the assembly puts it, for the 3D view and the STEP file of a design of
   * several boards (null with one): the board shown as it is laid now, the others placed.
   */
  async assemblyBoards(): Promise<{ board: BoardView; at: BoardPlace }[] | null> {
    if ((this.k?.boards.length ?? 1) < 2) return null;
    const [places, views] = await Promise.all([this.kernel.assembly(), this.kernel.boardPlacements()]);
    return places.map((at, i) => ({ at, board: at.board === this.shownBoard && this.board ? this.board : views[i]! }));
  }

  /**
   * The design and every board of it for the KiCad export, first board first: the board shown as it
   * is laid now, the others as routed (else placed), each with its schematic. See docs/design/kicad-export.md §7.
   */
  async kicadBoards(): Promise<{ design: Design; boards: { name: string; view: BoardView; nets: { power: string[]; widths: Record<string, number> }; schematic: SchematicView }[] }> {
    const [design, boards] = await Promise.all([this.kernel.draftDesign(), this.kernel.exportBoards()]);
    return { design, boards: boards.map((x) => ({ name: x.name, view: x.id === this.shownBoard && this.board ? this.board : x.board, nets: x.nets, schematic: x.schematic })) };
  }

  /** The name of the board shown, when the design has several (else null). */
  get shownBoardName(): string | null {
    return this.k && this.k.boards.length > 1 ? (this.k.boards.find((b) => b.id === this.shownBoard)?.name ?? null) : null;
  }

  /** Keep copper the board worker routed with the design; saved when the committed design took it. */
  private async keepCopper(copper: NonNullable<BoardView['newCopper']>) {
    if (await this.kernel.keepCopper(copper)) await this.persist();
  }

  /** A try_placements query, run on a copy of the working design in a worker of its own (trial routing takes seconds). */
  private async trialQuery(query: unknown): Promise<unknown> {
    const design = await this.kernel.draftDesign();
    const worker = new Worker(new URL('./trial.worker.ts', import.meta.url), { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = (e: MessageEvent<{ result?: unknown; error?: string }>) => (e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.result));
        worker.onerror = (e) => reject(new Error(e.message || 'The placement trial failed.'));
        worker.postMessage({ design, query });
      });
    } finally {
      worker.terminate();
    }
  }

  /** The name the production files are written under. */
  get fabName(): string {
    const n = this.k?.summary.name;
    const name = n && n !== 'untitled' ? n : '4k7-board';
    // several boards: a set of files per board, named after it
    const board = this.shownBoardName;
    return board ? `${name}-${board.replace(/[^\w.-]+/g, '-')}` : name;
  }

  /** The board shown is the design as it is now, routed. */
  get boardCurrent(): boolean {
    return !this.boards.busy && !!this.board && this.boardStage === 'routed' && this.boardRev === this.rev;
  }

  /**
   * The routed board of the current design, for agents (computed if needed): of the board shown
   * when asked, even if another is picked while it is computed (that board is shown again).
   */
  private async routedBoard(): Promise<BoardView | null> {
    const want = this.shownBoard;
    for (let tries = 0; ; tries++) {
      if (this.shownBoard !== want) await this.showBoard(want);
      if (this.boardCurrent) return this.board;
      const next = this.boards.next();
      if (!this.boards.busy) void this.refreshBoard();
      const b = await next;
      if (this.shownBoard === want || tries >= 2) return this.shownBoard === want ? b : null;
    }
  }

  /** The kernel as the agent's gates read it: routing asked for is finished first (routeAsked). */
  private gatePort: KernelPort = { ...this.kernel.port, settle: () => this.routeAsked() };

  /**
   * Each board whose routing a route op asked for and whose copper is not kept yet, routed in the
   * board worker and its copper kept (the kernel's scorecard routes nothing), then the board shown
   * before is shown again: a gate's card counts the boards as routed. See docs/design/agent-workflows.md §5.
   */
  private async routeAsked(): Promise<void> {
    const was = this.shownBoard;
    const card = (await this.kernel.query({ op: 'get_scorecard' })) as Scorecard;
    for (const b of card.boards) {
      if (b.routing === 'done' || (await this.kernel.boardPlacement(b.id)).routing !== 'done') continue;
      if (!(await this.showBoard(b.id))) await this.routedBoard();
    }
    await this.showBoard(was);
  }

  /**
   * Run the working copy's enclosure script and measure what it makes, in a worker of its own
   * (docs/design/enclosure.md §5). Keeps the result for the Enclosure view and the pictures.
   */
  async renderEnclosure(): Promise<EnclosureRender | { error: string }> {
    const design = await this.kernel.draftDesign();
    const script = design.enclosure?.script;
    if (!script) return { error: 'There is no enclosure script yet: write one with design_edit set_enclosure_script.' };
    const at = await this.enclosureBoards();
    if (!at) return { error: 'The board could not be computed.' };
    const { facts } = at;
    this.enclosureBusy = true;
    try {
      const report = await renderScript({ facts, script, ...(design.enclosure?.brief ? { brief: design.enclosure.brief } : {}), ...(design.enclosure?.graphics ? { graphics: design.enclosure.graphics } : {}) });
      const out = { report, ...at };
      this.enclosure = out;
      return out;
    } catch (e) {
      return { error: `Rendering failed: ${(e as Error).message}` };
    } finally {
      this.enclosureBusy = false;
    }
  }

  /**
   * What the enclosure is built round: the board, or with several boards every board where it
   * stands, the first board the script's frame (docs/design/multi-board.md §6).
   */
  private async enclosureBoards(): Promise<Omit<EnclosureRender, 'report'> | null> {
    const all = await this.assemblyBoards().catch(() => null);
    if (all) {
      const mates = (this.k?.summary.mates ?? []).map((m) => ({ a: m.a, b: m.b, kind: m.kind, ...(m.height_mm !== undefined ? { height_mm: m.height_mm } : {}) }));
      const facts = assemblyEnclosureFacts(all.map((x) => ({ b: x.board, id: x.at.board, name: x.at.name, at: x.at })), mates);
      return { facts, board: all[0]!.board, boards: all };
    }
    const b = await this.routedBoard();
    return b ? { facts: enclosureFacts(b), board: b, boards: null } : null;
  }

  /** Pictures of the last render for the agent (render_enclosure). */
  private async enclosurePictures(req: RenderEnclosureInput, r: EnclosureRender): Promise<{ data: string; mimeType: string; title: string }[]> {
    const design = await this.kernel.draftDesign();
    try {
      const { enclosurePictures } = await import('./enclosure3d.ts');
      return await enclosurePictures({ board: r.board, ...(r.boards ? { boards: r.boards } : {}), facts: r.facts, pieces: r.report.pieces, findings: r.report.findings, openings: design.enclosure?.brief?.openings ?? [], inlays: scriptInlays(r.report.script) }, req);
    } catch (e) {
      this.flash(`Enclosure pictures failed: ${(e as Error).message}`);
      return [];
    }
  }

  /** board.scad for the working copy (a download, for a box of one's own in OpenSCAD). */
  async boardScadFile(): Promise<{ name: string; content: string } | null> {
    const design = await this.kernel.draftDesign();
    const b = await this.routedBoard();
    return b ? boardScad(b, design.name, design.enclosure?.brief, design.enclosure?.graphics) : null;
  }

  /** design_query get_enclosure: the brief, the script, the board as the script finds it and what it can call, the last render; in parts when it is long. */
  private async enclosureQuery(q: { part?: EnclosurePart | undefined; lines?: [number, number] | undefined }): Promise<Record<string, unknown>> {
    const design = await this.kernel.draftDesign();
    const at = await this.enclosureBoards();
    return enclosureAnswer(enclosureReadout(design.enclosure, at?.facts ?? null, this.enclosure), q);
  }

  get pendingCount() {
    return this.k?.proposal?.hunks.length ?? 0;
  }

  get acceptedCount() {
    return (this.k?.proposal?.hunks ?? []).filter((h) => !this.hunkOff[h.id]).length;
  }

  async accept() {
    const p = this.k?.proposal;
    if (!p) return;
    const ids = p.hunks.filter((h) => !this.hunkOff[h.id]).map((h) => h.id);
    const res = await this.kernel.accept(ids, 'user');
    this.markChangeset('accepted', `${ids.length} of ${p.hunks.length} committed as #${res.entry?.id ?? '?'}` + (res.notes.length ? ` · ${res.notes.join('; ')}` : ''));
    this.hunkOff = {};
    this.clearFocus();
    await this.persist();
    await this.refresh();
  }

  async reject() {
    await this.kernel.reject();
    this.markChangeset('rejected', 'Rejected. Tell the agent what to change.');
    this.hunkOff = {};
    this.clearFocus();
    this.conversationChanged();
    await this.refresh();
  }

  async undo() {
    const e = await this.kernel.undo();
    if (e) this.flash(`Undid #${e.id} ${e.summary}`);
    await this.persist();
    await this.refresh();
  }

  async redo() {
    const e = await this.kernel.redo();
    if (e) this.flash(`Redid #${e.id} ${e.summary}`);
    await this.persist();
    await this.refresh();
  }

  /**
   * The working copy compared with the pending changeset's base, the design as opened, a history
   * step or a saved file's text: the diff, its list rows and the overlay items, or why it could not
   * be compared. Worked out in the kernel worker. See docs/design/diff-overlay.md §3.
   */
  compare(against: CompareAgainst): Promise<Comparison | { error: string }> {
    return this.kernel.compare(against);
  }

  /** Open a comparison in the Compare panel; one that cannot be made (a file the kernel does not read) is refused with its reason. */
  async openCompare(o: OpenCompare | { error: string }): Promise<boolean> {
    if ('error' in o) {
      this.flash(o.error);
      return false;
    }
    // the same pair again: nothing to work out
    if (this.compared && sameAgainst(this.comparing?.against ?? null, o.against)) return true;
    const seq = ++this.compareSeq;
    const c = await this.compare(o.against);
    if (seq !== this.compareSeq) return false;
    if ('error' in c) {
      this.flash(c.error);
      return false;
    }
    this.comparing = o;
    this.compared = c;
    return true;
  }

  closeCompare() {
    this.compareSeq++;
    this.comparing = null;
    this.compared = null;
    this.hoverHunk = null;
  }

  /** The open comparison, worked out again for the design as it is now; not while a changeset is pending (it pauses). */
  private async recompare() {
    const o = this.comparing;
    if (!o || shownCompare(!!this.k?.proposal, o)?.paused) return;
    const seq = ++this.compareSeq;
    const c = await this.compare(o.against).catch((e: Error) => ({ error: e.message }));
    if (seq !== this.compareSeq) return;
    if ('error' in c) {
      // (a history step undone since)
      this.flash(`The comparison with ${o.label} was closed: ${c.error}`);
      this.closeCompare();
    } else this.compared = c;
  }

  /** The paper size of the schematic pages (A4, A3…). */
  setPaper(size: PaperId) {
    return this.userEdit(`Schematic paper ${size}`, [{ op: 'set_paper', size }]);
  }

  /** Take an empty sheet away (the × on its tab); Undo brings it back. */
  removeSheet(name: string) {
    return this.userEdit(`Remove sheet ${name}`, [{ op: 'remove_sheet', sheet: name }]);
  }

  /**
   * The user's KiCad libraries, read by the server, the working copy to check a footprint against, and the part
   * library a part from a KiCad symbol goes to: for the kicad_library tool and the Parts view's KiCad footprint
   * dialog. See docs/design/kicad-import.md §3.
   */
  kicadPort(): KicadLibraryPort {
    return {
      connected: () => disk.status === 'ok',
      libraries: () => disk.kicadLibraries(),
      search: (text, limit, kind) => disk.kicadSearch(text, limit, kind),
      footprint: (id) => disk.kicadFootprint(id),
      symbol: (id) => disk.kicadSymbol(id),
      design: () => this.kernel.draftDesign(),
      hasPart: (id) => !!getBuiltinPart(id) || this.ingest.library.some((p) => p.id === id),
      // saved and registered as a clean datasheet import is (IngestState.#store)
      addPart: (card) => this.ingest.update(card),
    };
  }

  /** A direct user edit (e.g. removing a ledger entry) commits immediately, attributed to the user. */
  async userEdit(summary: string, ops: unknown[]): Promise<boolean> {
    if (this.k?.proposal) {
      this.flash('Review the pending changes first.');
      return false;
    }
    // several boards: the user's board edits (a drag, the panel's tabs) are for the board shown; the manufacturer picker is for every board
    const onShown = onShownBoard(ops, this.k?.boards.length ?? 1, this.shownBoard);
    const r = await this.transactEdit({ summary, ops: onShown }, 'user');
    if (r.status !== 'ok') {
      this.flash(r.rejection?.message ?? 'Rejected');
      return false;
    }
    await this.kernel.accept(undefined, 'user', summary);
    await this.persist();
    await this.refresh();
    return true;
  }

  /** Mark a board check as intended ("not a problem"): a waiver, so it drops out of the checks and stays out. */
  waiveCheck(d: Diagnostic): Promise<boolean> {
    return this.userEdit(`Not a problem: ${d.code} on ${d.entities.join(', ')}`, [{ op: 'add_waiver', code: d.code, entities: d.entities, reason: 'Marked as intended in the layout checks' }]);
  }

  /** Bring a waived board check back. */
  restoreCheck(waiverId: string): Promise<boolean> {
    return this.userEdit(`Check back on (${waiverId})`, [{ op: 'remove_waiver', id: waiverId }]);
  }

  /**
   * Who lays the copper: the router, or the agent (drawn copper; `keep` starts from the router's
   * copper as it is). Back to the router drops the drawn copper (undo brings it back).
   */
  setCopperMode(mode: 'drawn' | 'router', keep = true): Promise<boolean> {
    const drawn = this.board?.drawn;
    if (mode === 'router' && drawn && !window.confirm(`Back to the router: the ${drawn.tracks.length} drawn tracks and ${drawn.vias.length} vias are dropped and the router lays the board again (Undo brings them back).`)) return Promise.resolve(false);
    return this.userEdit(mode === 'drawn' ? (keep ? 'Drawn copper, from the routing' : 'Drawn copper, empty') : 'Copper back to the router', [{ op: 'set_copper_mode', mode, ...(mode === 'drawn' ? { keep } : {}) }]);
  }

  /** Drawn copper: the route helper on every open connection, round what is drawn (`fresh`: its own copper laid again too). */
  routeOpen(fresh = false): Promise<boolean> {
    return this.userEdit(fresh ? "Lay the route helper's copper again" : 'Route the open connections', [{ op: 'route', ...(fresh ? { fresh: true } : {}) }]);
  }

  /** Drawn copper: ask the agent to lay it. */
  askToDraw() {
    const open = this.board?.unrouted.length ?? 0;
    void this.send(
      `The copper is yours to draw (drawn copper)${open ? `, ${open} connection${open === 1 ? '' : 's'} open` : ''}. Lay it as an engineer would: the paths that matter first (switching loops short and wide, the drops to the planes, return paths, sensitive signals away from noisy ones), then the route helper for the connections that do not matter, and look at each step with get_board_image. Finish with no open connections and no errors; say which warnings you keep and why.`,
      { shown: 'Draw the copper yourself' },
    );
  }

  /** Put a part on the bottom or the top side of the board (a layer constraint; top is the default, so none). */
  setSide(ref: string, side: 'top' | 'bottom'): Promise<boolean> {
    const old = (this.k?.ledger ?? []).filter((x) => x.text.startsWith(`layer(${ref}) =`)).map((x) => ({ op: 'remove_constraint', id: x.id }));
    return this.userEdit(`${ref} on the ${side} side`, [...old, ...(side === 'bottom' ? [{ op: 'constrain', kind: 'layer', a: ref, value: 'bottom' }] : [])]);
  }

  /** Every file attached in this conversation, #1 first. */
  private chatFiles(): ChatFile[] {
    return this.chat.flatMap((c) => c.files ?? []);
  }

  /** Add dropped, pasted or picked files to the composer (pictures and PDFs; anything else is refused with a note). */
  async attach(files: Iterable<File>) {
    for (const f of files) {
      if (!CHAT_FILE_TYPES.includes(f.type)) {
        this.flash(`${f.name}: the chat takes pictures (PNG, JPEG, WebP, GIF) and PDFs.`);
        continue;
      }
      if (f.size > MAX_CHAT_FILE_BYTES) {
        this.flash(`${f.name} is larger than ${MAX_CHAT_FILE_BYTES >> 20} MB.`);
        continue;
      }
      const name = f.name || `pasted.${f.type === 'application/pdf' ? 'pdf' : f.type.split('/')[1]}`;
      const buf = await f.arrayBuffer();
      const data = base64(new Uint8Array(buf));
      let pages: number | undefined;
      if (f.type === 'application/pdf') {
        try {
          const { openPdf, pageCount } = await import('./pdf.ts');
          pages = pageCount(await openPdf(chatPdfKey(name, data), buf));
        } catch (e) {
          this.flash(`Could not read ${name}: ${(e as Error).message}`);
          continue;
        }
      }
      this.attachments.push({ name, mime: f.type, data, ...(pages ? { pages } : {}) });
    }
  }

  /** The view_attachment tool: a file from the chat as a picture, whole or a region zoomed in. */
  private async viewAttachment(args: { n: number; page?: number; region?: [number, number, number, number] }): Promise<ToolResult> {
    const all = this.chatFiles();
    const f = all.find((x) => x.n === args.n);
    if (!f) return { content: all.length ? `There is no attachment #${args.n}; the conversation has #1 to #${all.length}.` : 'Nothing is attached in this conversation.', isError: true };
    const box = args.region ?? [0, 0, 1, 1];
    if (box[2] <= box[0] || box[3] <= box[1]) return { content: 'The region needs x1 > x0 and y1 > y0.', isError: true };
    const px = args.region ? 1600 : 1400;
    let src: string;
    let what = `#${f.n} ${f.name}`;
    if (f.pages) {
      const page = args.page ?? 1;
      if (page > f.pages) return { content: `${f.name} has ${f.pages} page${f.pages === 1 ? '' : 's'}.`, isError: true };
      const { openPdf, cropPage } = await import('./pdf.ts');
      const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
      src = await cropPage(await openPdf(chatPdfKey(f.name, f.data), bytes.buffer), page, box, px);
      what += `, page ${page} of ${f.pages}`;
    } else {
      src = await cropImage(`data:${f.mime};base64,${f.data}`, box, px);
    }
    if (args.region) what += ` (region ${args.region.join(', ')})`;
    return { content: `${what}.`, images: [{ data: src.slice(src.indexOf(',') + 1), mimeType: 'image/jpeg' }], isError: false };
  }

  /** The read_datasheet tool: page index, text search, or one page (text and picture). */
  private async readDatasheet(args: { part: string; page?: number; find?: string; region?: [number, number, number, number] }): Promise<ToolResult> {
    const text = (content: string, isError = false): ToolResult => ({ content, isError });
    let id = args.part;
    const comp = (await this.kernel.query({ op: 'get_component', ref: args.part })) as { part?: string };
    if (comp?.part) id = comp.part;
    const pending = this.ingest.card;
    const card =
      this.designParts[id] ??
      this.ingest.library.find((p) => p.id === id) ??
      getBuiltinPart(id) ??
      (pending && (pending.id === id || pending.mpn?.toLowerCase() === args.part.toLowerCase()) ? pending : undefined);
    if (!card) return text(`No part or component "${args.part}".`, true);
    let ds: Awaited<ReturnType<IngestState['datasheetFor']>>;
    try {
      ds = await this.ingest.datasheetFor(card, { download: true });
    } catch (e) {
      return text(`${card.id}'s datasheet could not be downloaded from ${card.datasheet}: ${(e as Error).message}.`, true);
    }
    if (!ds) return text(`${card.id} has no datasheet: neither a stored PDF nor a link.`, true);
    const { openPdf, pageText, pageCount, cropPage } = await import('./pdf.ts');
    let doc: Awaited<ReturnType<typeof openPdf>>;
    try {
      doc = await openPdf(ds.hash, ds.data);
    } catch (e) {
      return text(`${card.id}'s datasheet ${ds.name} starts like a PDF but cannot be opened (${(e as Error).message}): it is damaged or was cut short. Ask the user to download it in a browser and attach it.`, true);
    }
    const n = pageCount(doc);
    // the card's page numbers were read from the file it was imported from
    const other = card.provenance.document?.startsWith('sha256:') && card.provenance.document !== `sha256:${ds.hash}`;
    const caveat = other ? ' (downloaded from its link: not the file the part was imported from, so the page numbers on the card may be off)' : '';
    if (args.page) {
      if (args.page > n) return text(`The datasheet has ${n} pages.`, true);
      const body = await pageText(doc, args.page);
      const src = await cropPage(doc, args.page, args.region ?? [0, 0, 1, 1], args.region ? 1600 : 1400);
      return {
        isError: false,
        content: `${card.id} datasheet, page ${args.page} of ${n}${args.region ? ` (region ${args.region.join(', ')})` : ''}${caveat}:\n${body}`,
        images: [{ data: src.slice(src.indexOf(',') + 1), mimeType: 'image/jpeg' }],
      };
    }
    const pages = await Promise.all(Array.from({ length: n }, (_, i) => pageText(doc, i + 1)));
    if (args.find) {
      const q = args.find.toLowerCase();
      const hits = pages.flatMap((t, i) => {
        const line = t.split('\n').find((l) => l.toLowerCase().includes(q));
        return line ? [`p.${i + 1}: ${line.slice(0, 160)}`] : [];
      });
      return text(hits.length ? hits.join('\n') : `"${args.find}" is not in the datasheet text (drawings may hold it as a picture: read the page).`);
    }
    const index = pages.map((t, i) => `p.${i + 1}: ${t.split('\n').find((l) => l.trim().length > 3)?.slice(0, 100) ?? '(no text: a picture)'}`);
    const known = describeDatasheetPages({
      ...(card.provenance.page ? { pinout: [card.provenance.page] } : {}),
      ...(card.packageInfo?.page ? { package: [card.packageInfo.page] } : {}),
      ...card.datasheetPages,
    });
    const headings = findDesignSections(pages);
    return text(
      [
        `${card.id} datasheet ${ds.name}, ${n} pages${caveat}.`,
        !pages.some((t) => t.trim()) && 'It has no text layer, likely a scanned PDF: read its pages (page: n) as pictures; find cannot search it.',
        known && `Noted at import: ${known}.`,
        headings.length && `Design sections (by heading): ${headings.map((h) => `p.${h.page} ${h.heading}`).join(' · ')}.`,
        'Pages:',
        ...index,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  async queryNet(net: string): Promise<unknown> {
    return this.kernel.query({ op: 'get_net', net });
  }

  async queryComponent(ref: string): Promise<unknown> {
    return this.kernel.query({ op: 'get_component', ref });
  }

  /** Why a part is here, where its values or a net come from (design_query explain): the Inspector's "Why" section. */
  async queryExplain(ref: string, subject: 'ref' | 'net' | 'value' = 'ref'): Promise<unknown> {
    return this.kernel.query({ op: 'explain', [subject]: ref });
  }

  /** Every band in the design (design_query get_tolerances): the Spec tab's band lines and the Why's circuits. */
  async queryTolerances(): Promise<unknown> {
    return this.kernel.query({ op: 'get_tolerances' });
  }

  private markChangeset(state: 'accepted' | 'rejected', note: string) {
    const item = [...this.chat].reverse().find((c) => c.changeset?.state === 'pending');
    if (item) item.changeset = changesetState(item.changeset, state, note);
    const waiters = this.reviewWaiters.splice(0);
    for (const w of waiters) w(state === 'accepted' ? `accepted: ${note}` : 'rejected by the user. Ask them what to change.');
  }

  /** What this tab reports about itself (Settings → Diagnostics, and to the server log). */
  diagnostics() {
    return {
      origin: location.origin,
      build: __BUILD_ID__,
      userAgent: navigator.userAgent,
      provider: this.settings.provider === 'agent' ? this.settings.harness : `${this.settings.api}${this.apiProblem ? ` (${this.apiProblem})` : ''}`,
      storage: disk.status === 'ok' ? storageHealth : `project files: server ${disk.status}`,
      persistent: this.persistent,
    };
  }

  /** The functional block the agent's stage names (its title in the text, the longest that fits), or null. */
  get stageBlock(): { title: string; refs: string[] } | null {
    const stage = this.agentStage?.toLowerCase();
    if (!stage) return null;
    const hit = (this.k?.description?.blocks ?? []).filter((b) => stage.includes(b.title.toLowerCase())).sort((a, z) => z.title.length - a.title.length)[0];
    return hit ? { title: hit.title, refs: hit.refs } : null;
  }

  /* ---------------------------- external agents ---------------------------- */

  /** The chat item that collects an external agent's activity; one per burst of work. */
  private externalItem(): ChatItem {
    if (this.agentRun) return this.agentRun.item; // tool calls of the chat turn in progress
    const agent = server.agent ?? 'External agent';
    const last = this.chat[this.chat.length - 1];
    if (last?.role === 'agent' && last.source === agent && last.status === 'streaming') return last;
    this.chat.push({ id: this.seq++, role: 'agent', at: new Date().toISOString(), source: agent, segments: [], status: 'streaming' });
    return this.chat[this.chat.length - 1]!;
  }

  /**
   * Run one agent tool. The in-app agent and the coding agents through the server share this executor;
   * how a turn starts and ends (get_context, propose, wait_for_review, ask_user) is up to each.
   */
  async runTool(tool: string, input: unknown): Promise<ToolOutcome> {
    if (tool === TOOL_NAMES.feedback) return this.feedbackTool(input);
    const out = await this.runDesignTool(tool, input);
    const stage = tool === 'design_edit' && !out.isError ? (input as { stage?: unknown } | null)?.stage : undefined;
    if (typeof stage === 'string' && stage.trim()) this.agentStage = stage.trim();
    // what the user wrote meanwhile goes with this result (not to a reviewer's run)
    if (this.midRunNotes.length && this.reviewing === null && typeof out.content === 'string') {
      const notes = this.midRunNotes.splice(0);
      out.content += `\n\n<user_message>\n${notes.join('\n\n')}\n</user_message>\nThe user wrote this while watching you work: it is about what they see now (the design as you have left it). Do what it asks before you go on, and say in a sentence what you changed.`;
    }
    this.toolTrail = [...this.toolTrail, `${out.isError ? 'failed' : 'ok'} · ${out.label}${out.detail && out.detail !== 'ok' ? `: ${out.detail}` : ''}`.replace(/\s+/g, ' ').slice(0, 220)].slice(-8);
    return out;
  }

  /**
   * app_feedback: the agent's note on 4k7 itself, kept with who made it, the app's version and the tool
   * calls before it. See docs/design/ai-loop.md §7.
   */
  private feedbackTool(input: unknown): Promise<ToolOutcome> {
    // the datasheet importer's note (the server says so): what goes with it is the import's log, not the design tools' calls
    const importing = (input as { from?: unknown } | null)?.from === FEEDBACK_FROM_IMPORT ? this.imports.extracting : null;
    const noted = 'Noted about 4k7: ';
    return runFeedback(input, async (note) => {
      // the second pass of one import reads the same datasheet and finds the same thing: one report, not two
      if (importing?.log.some((l) => l.startsWith(noted) && sameFeedback({ title: l.slice(noted.length), area: note.area }, note))) {
        return this.feedback.items.find((n) => sameFeedback(n, note))?.count ?? 1;
      }
      const h = this.harness;
      const agent = importing
        ? 'datasheet import (Claude Code)'
        : this.inAppBusy
          ? `${this.settings.api} ${this.apiChoice.model}`.trim()
          : this.agentRun
            ? `${h.name} ${this.settings.harnessModels[h.id] ?? ''}`.trim()
            : (server.agent ?? 'an external agent');
      const calls = importing ? [`import of ${importing.request?.mpn ?? 'a part'}, pass ${importing.pass}`, ...importing.log.slice(-7)] : this.toolTrail;
      const kept = this.feedback.add(note, { at: new Date().toISOString(), agent, version: __APP_VERSION__, calls });
      importing?.log.push(`${noted}${note.title}`);
      this.flash(`${importing ? 'The datasheet import' : 'The agent'} noted something about 4k7 (Settings → Agent feedback)`);
      return (await kept).count;
    });
  }

  private async runDesignTool(tool: string, input: unknown): Promise<ToolOutcome> {
    const fail = (label: string, detail: string): ToolOutcome => ({ content: detail, isError: true, label, detail });
    const first = (t: string) => t.split('\n')[0]!;
    switch (tool) {
      case 'design_query': {
        if ((input as { op?: string })?.op === 'try_placements') {
          try {
            const out = (await this.trialQuery(input)) as { error?: string; options?: { name: string; error?: string }[] };
            if (out.error) return fail('query · try_placements', out.error);
            const best = out.options?.find((o) => !o.error);
            return { content: JSON.stringify(out), isError: false, label: 'query · try_placements', detail: `${out.options?.length ?? 0} option(s)${best ? `, best: ${best.name}` : ''}` };
          } catch (e) {
            return fail('query · try_placements', (e as Error).message);
          }
        }
        // (it routes each try for a moment: off the kernel worker too)
        if ((input as { op?: string })?.op === 'suggest_moves') {
          try {
            const out = (await this.trialQuery(input)) as { error?: string; suggestions?: { change: string; closes: number }[]; tried?: number };
            if (out.error) return fail('query · suggest_moves', out.error);
            const best = out.suggestions?.[0];
            return { content: JSON.stringify(out), isError: false, label: 'query · suggest_moves', detail: best ? `${out.suggestions!.length} suggestion(s), best: ${best.change} (closes ${best.closes})` : `none of ${out.tried ?? 0} tries closes a connection` };
          } catch (e) {
            return fail('query · suggest_moves', (e as Error).message);
          }
        }
        if ((input as { op?: string })?.op === 'get_enclosure') {
          const q = QueryOp.safeParse(input);
          if (!q.success || q.data.op !== 'get_enclosure') return fail('query · get_enclosure', q.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') ?? 'not get_enclosure');
          const out = await this.enclosureQuery(q.data);
          if (typeof out.error === 'string') return fail('query · get_enclosure', out.error);
          const part = q.data.part;
          return { content: JSON.stringify(out), isError: false, label: 'query · get_enclosure', detail: (out.open_questions as string[] | undefined)?.length ? 'questions open' : part ? `${part}${out.lines ? ` lines ${(out.lines as number[]).join('–')} of ${out.total_lines}` : ''}` : out.read ? 'overview' : 'ok' };
        }
        if ((input as { op?: string })?.op !== 'get_board') break;
        const q = QueryOp.safeParse(input);
        if (!q.success || q.data.op !== 'get_board') return fail('query · get_board', q.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') ?? 'not get_board');
        // several boards and none named: the kernel lists them all (placement, and what is routed);
        // another project's board: the kernel reads it as stored, the view stays as it is
        const asked = q.data.board;
        if ((asked === undefined && (this.k?.boards.length ?? 1) > 1) || q.data.project !== undefined) break;
        const notThere = await this.showBoard(asked);
        if (notThere) return fail('query · get_board', notThere);
        // routed in the board worker, so the kernel stays responsive
        const b = await this.routedBoard();
        if (!b) return fail('query · get_board', 'The board could not be computed.');
        return { content: JSON.stringify(boardSummary(b, true, q.data.drc, q.data.brief)), isError: false, label: 'query · get_board', detail: `${b.stats.routed}/${b.stats.nets} nets routed` };
      }
      case 'sourcing':
        return sourcingTool(input, { stock: (boards, h) => this.sourcing.checkStock(boards, h), cost: (boards, h) => this.sourcing.checkCost(boards, h), values: (boards, h) => this.sourcing.checkValues(boards, h) }, this.sourcing.house);
      // the user's KiCad libraries, read by the server; show against reads the working copy, changes nothing
      case 'kicad_library':
        return kicadLibraryTool(input, this.kicadPort());
      case 'import_part': {
        const args = ImportPartInput.safeParse(input);
        if (!args.success) return fail('import', args.error.message);
        const out = await this.imports.run(args.data);
        return { ...out, label: `import · ${args.data.mpn}`, detail: first(out.content) };
      }
      case 'artwork': {
        const args = ArtworkInput.safeParse(input);
        if (!args.success) return fail('artwork', args.error.message);
        try {
          return await this.artworkTool(args.data);
        } catch (e) {
          return fail(`artwork · ${args.data.action}`, (e as Error).message);
        }
      }
      case 'pending_import': {
        const args = PendingImportInput.safeParse(input);
        if (!args.success) return fail('import review', args.error.message);
        const out = await this.ingest.agentEdit(args.data);
        if (args.data.action === 'save' && !out.isError) this.flash(first(out.text));
        return { content: out.text, isError: out.isError, label: `import review · ${args.data.action}`, detail: first(out.text).slice(0, 120) };
      }
      case 'read_datasheet': {
        const args = DatasheetInput.safeParse(input);
        if (!args.success) return fail('datasheet', args.error.message);
        const out = await this.readDatasheet(args.data);
        return { ...out, label: `datasheet · ${args.data.part}${args.data.page ? ` p.${args.data.page}` : args.data.find ? ` "${args.data.find}"` : ''}`, detail: out.isError ? first(out.content) : 'ok' };
      }
      case 'view_attachment': {
        const args = AttachmentInput.safeParse(input ?? {});
        if (!args.success) return fail('attachment', args.error.message);
        const out = await this.viewAttachment(args.data);
        return { ...out, label: `attachment · #${args.data.n}${args.data.page ? ` p.${args.data.page}` : ''}${args.data.region ? ' (zoom)' : ''}`, detail: out.isError ? first(out.content) : 'ok' };
      }
      case 'get_schematic_image': {
        const parsed = ImageInput.safeParse(input ?? {});
        if (!parsed.success) return fail('schematic image', parsed.error.message);
        const args = parsed.data;
        if (this.view !== 'sch') {
          this.view = 'sch';
          await tick();
        }
        const sheets = this.k?.view.sheets ?? [];
        if (args.sheet) {
          const i = sheets.findIndex((s) => s.name.toLowerCase() === args.sheet!.toLowerCase());
          if (i >= 0) this.sheet = i;
          await tick();
        }
        // one page: frame on its paper (pages are numbered through the whole design)
        let frame: Rect | undefined;
        const seen = this.turnView ?? this.currentView();
        if (args.area && this.scope) {
          const i = sheets.findIndex((s) => s.id === this.scope!.scope.sheet);
          if (i >= 0) this.sheet = i;
          await tick();
          frame = this.scope.scope.rect;
        } else if (args.area && seen?.view === 'schematic') {
          const i = sheets.findIndex((s) => s.name === seen.sheetName);
          if (i >= 0) this.sheet = i;
          await tick();
          frame = seen.rect;
        } else if (args.area) {
          return fail('schematic image', 'There is no area: the user was not looking at the schematic. Leave area out for the whole sheet, or pass page.');
        } else if (args.page !== undefined) {
          const i = sheets.findIndex((s) => s.pages.some((p) => p.number === args.page));
          if (i < 0) return fail('schematic image', `There is no page ${args.page}: the design has ${sheets.reduce((n, s) => n + s.pages.length, 0)} page(s).`);
          this.sheet = i;
          await tick();
          frame = sheets[i]!.pages.find((p) => p.number === args.page)!.rect;
        }
        await nextFrame();
        const img = await renderSchematicPng(args.width, frame);
        const shown = sheets[this.sheet];
        return {
          content: !frame && shown && shown.pages.length > 1 ? `Sheet ${shown.name} is ${shown.pages.length} pages: ${shown.pages.map((p) => `${p.number} ${p.name}`).join('; ')}. Pass page: n to see one at full size.` : '',
          images: [img],
          isError: false,
          label: 'schematic image',
          detail: `${args.width}px${args.area && frame ? ' · the area' : frame ? ` · page ${args.page}` : ''}`,
        };
      }
      case 'export_schematic_pdf': {
        const parsed = SchematicPdfInput.safeParse(input ?? {});
        if (!parsed.success) return fail('schematic PDF', parsed.error.message);
        const r = await this.schematicPdf(true);
        return { content: r.text, isError: !r.ok, label: 'schematic PDF', detail: first(r.text).slice(0, 120) };
      }
      case 'render_enclosure': {
        const parsed = RenderEnclosureInput.safeParse(input ?? {});
        if (!parsed.success) return fail('enclosure', parsed.error.message);
        const r = await this.renderEnclosure();
        if ('error' in r) return fail('enclosure', r.error);
        const errors = r.report.findings.filter((f) => f.severity === 'error').length;
        const images = r.report.pieces.length ? await this.enclosurePictures(parsed.data, r) : [];
        return {
          content: reportText(r.report, r.facts) + (images.length ? `\nPictures: ${images.map((i) => i.title).join('; ')}.` : ''),
          images: images.map(({ title: _t, ...img }) => img),
          isError: false,
          label: 'enclosure render',
          detail: errors ? `${errors} finding(s)` : r.report.findings.length ? 'warnings' : 'clean',
        };
      }
      case 'get_board_image': {
        const parsed = BoardImageInput.safeParse(input ?? {});
        if (!parsed.success) return fail('board image', parsed.error.message);
        const args = parsed.data;
        const seen = this.turnView ?? this.currentView();
        if (args.area && seen?.view !== 'board') return fail('board image', 'There is no area: the user was not looking at the board. Leave area out for the whole board, or pass region.');
        const elsewhere = args.area ? this.areaElsewhere(args.board) : null;
        if (elsewhere) return fail('board image', elsewhere);
        const noBoard = await this.showBoard(args.board);
        if (noBoard) return fail('board image', noBoard);
        if (this.view !== 'lay') {
          this.view = 'lay';
          await tick();
        }
        // the picture shows the routing, so it waits for it (a big board takes a while)
        const b = await this.routedBoard();
        if (!b) return fail('board image', 'The board could not be computed.');
        await tick();
        await nextFrame();
        const m = Math.max(b.outline.w, b.outline.h) * 0.04 + 1;
        const region = args.region ? { x: Math.min(args.region[0], args.region[2]), y: Math.min(args.region[1], args.region[3]), w: Math.abs(args.region[2] - args.region[0]), h: Math.abs(args.region[3] - args.region[1]) } : null;
        if (region && (region.w < 0.5 || region.h < 0.5)) return fail('board image', 'The region is too small: give x0, y0, x1, y1 in mm at least 0.5 mm apart.');
        const frame = args.area && seen?.view === 'board' ? seen.rect : (region ?? { x: -m, y: -m, w: b.outline.w + 2 * m, h: b.outline.h + 2 * m });
        // the heat map as asked for this picture (else as the layout view shows it)
        const heat = !!b.current && currentOverlayOn(b.diagnostics, this.currentOverlay, args.overlay ?? null);
        if (args.overlay) {
          this.overlayForce = args.overlay;
          await tick();
          await nextFrame();
        }
        try {
          const img = await renderBoardPng(args.width, frame);
          return {
            content:
              `${b.outline.w} × ${b.outline.h} mm, ${b.routing === 'done' ? `${b.stats.routed}/${b.stats.nets} nets routed${b.ratsnest.length ? `, ${b.ratsnest.length} connection(s) open (thin straight lines)` : ''}` : 'not routed (thin straight lines: the connections to route)'}.` +
              (heat ? ` ${currentLegend(b.current!.riseC)}` : ''),
            images: [img],
            isError: false,
            label: 'board image',
            detail: `${args.width}px${args.area ? ' · the area' : region ? ' · region' : ''}${heat ? ' · current' : ''}`,
          };
        } catch (e) {
          return fail('board image', (e as Error).message);
        } finally {
          this.overlayForce = null;
        }
      }
      case 'view_gerbers': {
        const parsed = GerberViewInput.safeParse(input ?? {});
        if (!parsed.success) return fail('Gerber viewer', parsed.error.message);
        const args = parsed.data;
        const seen = this.turnView ?? this.currentView();
        if (args.area && seen?.view !== 'gerbers') return fail('Gerber viewer', 'There is no area: the user was not looking at the Gerber viewer. Leave area out for the whole board, or pass region.');
        const elsewhere = args.area ? this.areaElsewhere(args.board) : null;
        if (elsewhere) return fail('Gerber viewer', elsewhere);
        const noBoard = await this.showBoard(args.board);
        if (noBoard) return fail('Gerber viewer', noBoard);
        const gv = gerberViewer;
        if (args.files === 'open' && !gv.set) return fail('Gerber viewer', 'Nothing is open in the Gerber viewer: files "board" makes this board\'s production files.');
        // files the user opened stay as they are; this board's (or its panel's) are made anew from the board as it is now
        const files = args.files && args.files !== 'open' ? args.files : gv.source === 'files' ? 'open' : (gv.source ?? 'board');
        if (files !== 'open') {
          // made from the board as it is now, routed (a big board takes a while); the viewer (opened
          // first) makes them from the same board
          const routed = await this.routedBoard();
          if (this.view !== 'tools') {
            this.view = 'tools';
            await tick();
          }
          const b = this.boardCurrent ? this.board! : routed;
          if (!b) return fail('Gerber viewer', 'The board could not be computed.');
          if (files === 'panel' && !b.panel) return fail('Gerber viewer', 'The board has no panel: design_edit set_panel makes one.');
          gv.fromBoard(b, this.fabName, files === 'panel');
        }
        // this board's files count from its bottom-left corner, y up
        const height = gv.boardHeight;
        // (the text and the picture from this one set, whatever the viewer makes meanwhile)
        const set = gv.set!;
        const named = (f: { name: string; layer: { id: string } }, l: string) => f.layer.id.toLowerCase() === l.toLowerCase() || f.name.toLowerCase() === l.toLowerCase();
        const unknown = (args.layers ?? []).filter((l) => !set.files.some((f) => named(f, l)));
        if (args.layers) {
          if (unknown.length === args.layers.length) return fail('Gerber viewer', `No layer ${args.layers.join(', ')}: the layers are ${set.files.map((f) => f.layer.id).join(', ')}.`);
          gv.hidden = Object.fromEntries(set.files.filter((f) => !args.layers!.some((l) => named(f, l))).map((f) => [f.layer.id, true]));
        }
        if (args.side) gv.below = args.side === 'bottom';
        const r = args.region;
        const region = r ? { x: Math.min(r[0], r[2]), y: Math.min(r[1], r[3]), w: Math.abs(r[2] - r[0]), h: Math.abs(r[3] - r[1]) } : null;
        if (region && (region.w < 0.2 || region.h < 0.2)) return fail('Gerber viewer', 'The region is too small: give x0, y0, x1, y1 in mm at least 0.2 mm apart.');
        const frame = args.area && seen?.view === 'gerbers' ? seen.rect : (region ?? gv.whole());
        if (!frame) return fail('Gerber viewer', 'The files draw nothing.');
        // the user sees what the agent looks at
        gv.show(frame);
        if (this.view !== 'tools') {
          this.view = 'tools';
          await tick();
        }
        const shown = set.files.filter((f) => !gv.hidden[f.layer.id]);
        const mm = (v: number) => Math.round(v * 100) / 100;
        const off = set.files.filter((f) => !shown.includes(f)).map((f) => f.layer.id);
        // the netlist check of the files (in its worker; about half a second on a big board)
        let checkText: string;
        try {
          const check = await gv.checked();
          checkText = check
            ? `${copperCheckText(check, { max: 20 })}\n(${gv.against === 'netlist' ? 'Held against the netlist (IPC-D-356) that came with the files' : 'Held against this board'}: the copper read back from the files, joined through the plated holes. A finding is in the files themselves, whatever the board view shows: fix its cause in the design, then look again.)`
            : `Netlist check: ${gv.checkNote || 'not run'}`;
        } catch (e) {
          checkText = `Netlist check failed: ${(e as Error).message}`;
        }
        try {
          const img = fabPicture(shown, frame, gv.below, args.width);
          return {
            content: [
              fabSetText(set),
              checkText,
              ...fileFindingLines(gv.holeFindings),
              `Shown: ${shown.map((f) => f.layer.id).join(', ') || 'no layer'}${off.length ? ` (switched off: ${off.join(', ')})` : ''}${unknown.length ? `; not open: ${unknown.join(', ')}` : ''}; seen from ${gv.below ? 'below, mirrored left to right' : 'the top'}; x ${mm(frame.x)}–${mm(frame.x + frame.w)}, y ${mm(frame.y)}–${mm(frame.y + frame.h)} mm${height !== null ? ` (the files' coordinates, y up from the ${gv.source === 'panel' ? 'panel' : 'board'}'s bottom-left corner: ${gv.source === 'panel' ? 'panel' : 'board'} y = ${height} − file y)` : " (the files' coordinates, y up)"}.`,
              `Colours: ${colourLegend(shown)}.`,
            ].join('\n'),
            images: [img],
            isError: false,
            label: 'Gerber viewer',
            detail: `${files === 'open' ? gv.title : files}${region ? ' · region' : args.area ? ' · the area' : ''}`,
          };
        } catch (e) {
          return fail('Gerber viewer', (e as Error).message);
        }
      }
    }
    return (await runKernelTool(this.editPort, tool, input)) ?? unknownTool(tool);
  }

  /** The kernel as the agent's tools reach it: an edit asking the route helper runs in its worker first (transactEdit). */
  private editPort: KernelPort = {
    ...this.kernel.port,
    transact: async (tx) => {
      const r = await this.transactEdit(tx);
      if (r.committed) await this.persist(); // a review record, committed at once (reviewers.md §3)
      return r;
    },
    // the production files' findings of the board as it is now, beside the kernel's, paged with them
    query: async (q) => {
      const out = await this.kernel.query(q, await this.queryContext(q));
      if ((q as { op?: string })?.op !== 'get_diagnostics' || (out && typeof out === 'object' && 'error' in out) || !this.boardCurrent) return out;
      const fab = await this.fab.settled();
      if (!fab.length) return out;
      const parsed = QueryOp.parse(q);
      return diagnosticsAnswer(mergeFindings(await this.kernel.diagnostics(), fab), parsed.op === 'get_diagnostics' ? parsed : {});
    },
    // get_context: the same findings as get_diagnostics above
    snapshot: async () => {
      const snap = await this.kernel.port.snapshot();
      const fab = this.boardCurrent ? await this.fab.settled() : [];
      if (!fab.length) return snap;
      const diagnostics = mergeFindings(snap.diagnostics, fab);
      return { ...snap, diagnostics, counts: countDiagnostics(diagnostics) };
    },
  };

  /**
   * A transaction for the kernel. One that asks the route helper on drawn copper (route nets /
   * from, to) searches in a worker first, so the kernel stays responsive and the user sees the
   * copper fill in and may stop it; the kernel then applies the transaction with what the helper
   * found (the same copper, without routing again). So does one that turns out to need the helper:
   * a move that breaks copper the helper laid, which is then laid again (the kernel refuses it with
   * HELPER_NEEDED instead of searching itself). Everything else goes straight to the kernel.
   */
  private async transactEdit(tx: unknown, by?: 'user'): Promise<TransactionResult> {
    const ops = (tx as { ops?: RouteAsk[] })?.ops;
    const sources = await this.readSources(tx);
    if (!Array.isArray(ops)) return this.kernel.transact(tx, by, undefined, undefined, sources);
    if (!ops.some((o) => o?.op === 'route')) {
      const r = await this.kernel.transact(tx, by, undefined, undefined, sources, true);
      if (r.rejection?.code !== 'HELPER_NEEDED') return r;
    }
    // one at a time (the agent may send two at once): each starts from the design the one before left
    const run = this.helperQueue.then(() => this.transactHelped(tx, by, ops, sources));
    this.helperQueue = run.catch(() => {});
    return run;
  }
  private helperQueue: Promise<unknown> = Promise.resolve();

  /** What the kernel needs beyond the design to answer query `q`: the guides for get_guide, the projects list_blocks, get_board { project } and get_diff { against: { project } } read. */
  private async queryContext(q: unknown): Promise<QueryContext | undefined> {
    if ((q as { op?: string })?.op === 'get_guide') return { guides: GUIDES };
    const sources = await this.readSources(q);
    return sources ? { sources } : undefined;
  }

  /**
   * What an input names outside the design, for the kernel: the stored projects of a list_blocks or get_board
   * query's project and of a transaction's import_block and import_board ops, only ids the projects folder lists
   * (docs/design/ops-api.md §7); and the KiCad footprints a transaction's use_kicad_footprint ops name by lib id,
   * read by the server (docs/design/kicad-import.md §3). Undefined without the server (the kernel then says so).
   */
  private async readSources(input: unknown): Promise<ImportSources | undefined> {
    const i = input as { op?: string; project?: unknown; ops?: { op?: string; project?: unknown; footprint?: unknown }[] };
    const ops = Array.isArray(i?.ops) ? i.ops : [];
    const diffOf = i?.op === 'get_diff' ? (i as { against?: { project?: unknown } }).against?.project : undefined;
    const named = i?.op === 'list_blocks' || (i?.op === 'get_board' && i.project !== undefined) ? [i.project] : diffOf !== undefined ? [diffOf] : ops.filter((o) => o?.op === 'import_block' || o?.op === 'import_board').map((o) => o.project);
    const ids = [...new Set(named.map((x) => String(x ?? '')))];
    const libIds = [...new Set(ops.filter((o) => o?.op === 'use_kicad_footprint' && typeof o.footprint === 'string').map((o) => o.footprint as string))];
    if ((!ids.length && !libIds.length) || disk.status !== 'ok') return undefined;
    const projects = ids.length ? (await disk.listProjects()).map((p) => p.id) : [];
    const files: Record<string, string> = {};
    for (const id of ids.filter((x) => projects.includes(x))) {
      const text = await disk.loadProject(id).catch(() => undefined);
      if (text !== undefined) files[id] = text;
    }
    if (!libIds.length) return { projects, files };
    const kicad: NonNullable<ImportSources['kicad']> = {};
    for (const id of libIds) {
      const got = await disk.kicadFootprint(id).catch((e: Error) => ({ error: `the 4k7 server could not read it (${e.message})` }));
      kicad[id] = got ?? { error: 'this 4k7 server does not read KiCad libraries (update it)' };
    }
    return { projects, files, kicad };
  }

  private async transactHelped(tx: unknown, by: 'user' | undefined, ops: RouteAsk[], sources?: ImportSources): Promise<TransactionResult> {
    const what = ops.filter((o) => o?.op === 'route').map((o) => (o.nets?.length ? o.nets.join(', ') : o.from ? `${o.from} → ${o.to}` : o.fresh && (o.rect || o.parts?.length) ? (o.parts?.length ? `at ${o.parts.join(', ')}` : 'in the area') : 'every open connection') + (o.fresh ? ', its own copper again' : '')).join('; ') || 'the copper the move broke';
    // the results are laid only on the working copy they were found for; changed meanwhile (a drag,
    // an undo), the helper searches again on it, a few times, then the kernel routes itself
    for (let attempt = 0; attempt < 3; attempt++) {
      const { design, rev } = await this.kernel.draftSnapshot();
      const drawn = !!design.board?.drawn || Object.values(design.boards ?? {}).some((e) => e.settings?.drawn);
      if (!drawn && !ops.some((o) => o?.op === 'set_copper_mode')) return this.kernel.transact(tx, by, undefined, undefined, sources);
      // (the copper a move broke is laid again as two more route steps per board, after the last op)
      const after = Array.from({ length: 2 * (1 + Object.keys(design.boards ?? {}).length) }, (_, k) => ops.length + k);
      const run = await this.runHelper(design, tx, by ?? 'agent', sources, [...ops.flatMap((o, i) => (o?.op === 'route' ? [i] : [])), ...after], what);
      if (!run) return this.kernel.transact(tx, by, undefined, undefined, sources);
      const r = await this.kernel.transact(tx, by, run.results, rev, sources);
      if (r.rejection?.code !== 'STALE') return r;
      if (run.stopped) return { ...r, rejection: { ...r.rejection, message: 'The route helper was stopped, and the design changed while it searched: nothing was laid. Route again.' } };
    }
    return this.kernel.transact(tx, by, undefined, undefined, sources);
  }

  /**
   * The route helper of a transaction in its worker: the results by op index (null if the worker
   * failed: the kernel then routes itself). Stop keeps the best the running op had found and
   * nothing for the route ops not started.
   */
  private runHelper(design: Design, tx: unknown, by: 'user' | 'agent', sources: ImportSources | undefined, routeOps: number[], what: string): Promise<{ results: Record<number, RouteHelperResult>; stopped: boolean } | null> {
    return new Promise((resolve) => {
      const worker = new Worker(new URL('./helper.worker.ts', import.meta.url), { type: 'module' });
      const results: Record<number, RouteHelperResult> = {};
      let best: { op: number; result: RouteHelperResult } | null = null;
      const end = (out: Record<number, RouteHelperResult> | null, stopped = false) => {
        worker.terminate();
        this.helperRun = null;
        this.helperStop = null;
        resolve(out ? { results: out, stopped } : null);
      };
      this.helperRun = { what, progress: null };
      this.helperStop = () => {
        const out = { ...results };
        for (const i of routeOps) out[i] ??= i === best?.op ? { ...best.result, stopped: true } : { tracks: [], vias: [], open: [], passes: 0, stopped: true };
        this.flash(best?.result.passes ? `Route helper stopped: kept what it had found (${best.result.tracks.length} tracks, ${best.result.vias.length} vias)` : 'Route helper stopped before its first pass ended: nothing laid');
        end(out, true);
      };
      worker.onmessage = (e: MessageEvent<{ progress?: RouteProgress; best?: { op: number; result: RouteHelperResult }; done?: { op: number; result: RouteHelperResult }; finished?: { results: Record<number, RouteHelperResult> }; error?: string }>) => {
        const m = e.data;
        if (m.progress) this.helperRun = { what, progress: m.progress };
        else if (m.best) best = m.best;
        else if (m.done) results[m.done.op] = m.done.result;
        else if (m.finished) end(m.finished.results);
        else if (m.error) end(null);
      };
      worker.onerror = () => end(null);
      worker.postMessage({ design, tx, by, sources });
    });
  }

  /** Stop the route helper: what it found by then is laid (see runHelper). */
  stopHelper() {
    this.helperStop?.();
  }

  /** The artwork tool: the saved silkscreen graphics. */
  private async artworkTool(a: ArtworkInput): Promise<ToolOutcome> {
    const ok = (label: string, detail: string, content: string): ToolOutcome => ({ content, isError: false, label: `artwork · ${label}`, detail });
    const fail = (content: string): ToolOutcome => ({ content, isError: true, label: `artwork · ${a.action}`, detail: content });
    switch (a.action) {
      case 'list': {
        const items = this.artwork.items;
        return ok('list', `${items.length} saved`, items.length ? items.map((x) => `- "${x.name}": ${x.w} × ${x.h} mm, ${x.mode === 'fill' ? 'filled' : `outlines ${x.line} mm`}, ${x.polys.length} figure(s)${x.source ? ` (from ${x.source})` : ''}`).join('\n') : 'The artwork library is empty.');
      }
      case 'save': {
        const design = await this.kernel.draftDesign();
        // every board's graphics (several boards: the graphic ids are per board, the first found)
        const all = [...(design.board?.graphics ?? []), ...Object.values(design.boards ?? {}).flatMap((e) => e.settings?.graphics ?? [])];
        const g = all.find((x) => x.id.toUpperCase() === a.graphic.toUpperCase());
        if (!g) return fail(`No silkscreen graphic "${a.graphic}" on the board (${all.map((x) => x.id).join(', ') || 'none'}).`);
        const saved = await this.artwork.saveGraphic(g, a.name.trim());
        this.flash(`Saved "${saved.name}" to the artwork library`);
        return ok('save', `${g.id} as "${saved.name}"`, `Saved ${g.id} as "${saved.name}" (${saved.w} × ${saved.h} mm). Place it with add_graphic artwork: "${saved.name}".`);
      }
      case 'rename': {
        const x = this.artwork.find(a.name);
        if (!x) return fail(`No saved artwork "${a.name}".`);
        await this.artwork.rename(x.id, a.to.trim());
        return ok('rename', `"${a.name}" → "${a.to}"`, `Renamed "${a.name}" to "${a.to}".`);
      }
      case 'delete': {
        const x = this.artwork.find(a.name);
        if (!x) return fail(`No saved artwork "${a.name}".`);
        await this.artwork.remove(x.id);
        return ok('delete', `"${x.name}"`, `Deleted "${x.name}" from the library; boards that use it keep their copy.`);
      }
    }
  }

  /** Execute one tool call forwarded by the local server: the turn tools here, the design tools in runTool. */
  async handleServerCall(tool: string, input: unknown): Promise<{ isError: boolean; content: ToolContent[] }> {
    const text = (t: string, isError = false) => ({ isError, content: [{ type: 'text' as const, text: t }] });
    if (tool === 'submit_part') return this.imports.extracting.submit(input); // datasheet import, not a design change
    // the importer's note on 4k7 itself: no design change either, so it neither waits for the in-app agent nor shows in the chat
    if (tool === TOOL_NAMES.feedback && (input as { from?: unknown } | null)?.from === FEEDBACK_FROM_IMPORT) {
      const out = await this.feedbackTool(input);
      return text(out.content, out.isError);
    }
    if (this.inAppBusy) return text('The in-app agent is working on this design right now. Try again when it has finished.', true);

    // the activity block is created lazily, so waiting for review does not open a new one
    let current: ChatItem | null = null;
    const item = () => (current ??= this.externalItem());
    const log = (label: string, ok: boolean, detail: string) => item().segments.push({ type: 'tool', label, ok, detail });

    switch (tool) {
      case 'get_context': {
        this.friction.reset(); // a request starts with it
        const snap = await this.editPort.snapshot();
        const p = this.k?.proposal;
        const pending = p ? `\n<pending_changeset hunks="${p.hunks.length}">${p.hunks.map((h) => `${h.change} ${h.title}`).join('; ')}</pending_changeset>` : '';
        log('context', true, `${snap.summary.components.length} parts · ${snap.counts.errors}E ${snap.counts.warnings}W`);
        return text(formatDesignContext({ ...snap, selection: this.selection, scope: this.scope, view: this.turnView ?? this.currentView(), rules: this.settings.schematicNotes, layoutRules: this.settings.layoutNotes, enclosureRules: this.settings.enclosureNotes }) + pending + `\nautonomy: ${this.settings.mode}\nplan_step: ${this.planStep ? 'on' : 'off'}`);
      }
      case 'propose': {
        const args = ProposeInput.safeParse(input);
        if (!args.success) return text(args.error.message, true);
        await this.refresh();
        const p = this.k?.proposal;
        if (!p) return text('Nothing to propose: the working copy has no changes.', true);
        const errors = this.k!.diagnostics.filter(mustFix);
        if (errors.length) {
          log('propose', false, `refused: ${errors.length} open error(s)`);
          return text(
            `Refused: the design has ${errors.length} open error(s). Fix them (or waive intended ones with a reason) first:\n` +
              errors.map((d) => `- ${d.code} ${d.entities.join(',')}: ${d.message}`).join('\n'),
            true,
          );
        }
        // a violated spec item is fixed, waived, or named in spec_open (docs/design/spec.md §5)
        const spec = specRefusal(this.k!.spec, args.data.spec_open);
        if (spec) {
          log('propose', false, `refused: ${spec.count} violated spec item(s)`);
          return text(spec.text, true);
        }
        // drawn copper: the hard rules (errors of the copper DRC) hold; warnings are the agent's call
        const draftDesign = await this.kernel.draftDesign();
        const shownBefore = this.shownBoard;
        // the board shown before is shown again, also after a refusal
        try {
          for (const { id: boardId, name: boardName } of this.k?.boards ?? [{ id: FIRST_BOARD, name: FIRST_BOARD_NAME }]) {
            const draftBoard = boardId === FIRST_BOARD ? draftDesign.board : draftDesign.boards?.[boardId]?.settings;
            const boardHunk = p.hunks.some((h) => h.id === (boardId === FIRST_BOARD ? 'board:board' : `board:${boardId}`));
            if (!draftBoard?.routed && !draftBoard?.drawn) continue;
            // each board in turn, shown while it is checked (several boards: say which)
            await this.showBoard(boardId);
            const on = (this.k?.boards.length ?? 1) > 1 ? ` (board "${boardName}": pass board "${boardName}" to its tools)` : '';
            if (boardHunk && draftBoard?.drawn) {
              const b = await this.routedBoard();
              const hard = (b?.diagnostics ?? []).filter((x) => x.severity === 'error' && !x.waivedBy && x.code !== 'DRC.UNROUTED');
              if (hard.length) {
                log('propose', false, `refused: ${hard.length} hard copper rule(s)`);
                return text(`Refused: the drawn copper${on} breaks ${hard.length} hard rule(s). Fix them (get_board_image region shows the spot; get_copper lists the copper by id):\n` + hard.slice(0, 20).map((x) => `- ${x.code}${x.at ? ` at ${x.at.x.toFixed(2)}, ${x.at.y.toFixed(2)}` : ''}: ${x.message}`).join('\n'), true);
              }
            }
            // the routed board's production files read back clean (FAB.*, kept beside the board's own checks): errors are fixed, not waived
            if (draftBoard?.routed || draftBoard?.drawn) {
              await this.routedBoard();
              const fab = fabRefusal(await this.fab.settled());
              if (fab) {
                log('propose', false, `refused: ${fab.count} production-file finding(s)`);
                return text(on ? `${fab.text}\n(This is board "${boardName}".)` : fab.text, true);
              }
            }
            // a routed board is routed completely, or the agent says why not
            if (boardHunk && !args.data.open_connections?.trim()) {
              const b = await this.routedBoard();
              if (b?.routing === 'done' && b.unrouted.length) {
                log('propose', false, `refused: ${b.unrouted.length} open connection(s)`);
                const name = (id: string) => b.netNames[id] ?? id;
                return text(
                  `Refused${on}: ${b.drawn ? 'the drawn copper leaves' : 'the board is routed but'} ${b.unrouted.length} connection(s) ${b.drawn ? '' : 'are '}open, and a board with an open connection does not work. ${b.drawn ? 'Draw them' : 'Make room and route again'} (get_board lists them with what blocks them; get_board_image region shows the spot):\n` +
                    b.unrouted.slice(0, 12).map((u) => `- ${name(u.netId)} ${u.from} → ${u.to}${u.blockedBy?.length ? `, blocked by ${u.blockedBy.map(name).join(', ')}` : u.enclosed ? ', closed off' : u.plane ? `, no room for the via to ${u.plane}` : ''}${u.near.length ? `, near ${u.near.join(', ')}` : ''}`).join('\n') +
                    '\nIf you cannot close them, propose with open_connections saying why and what the user could decide.',
                  true,
                );
              }
            }
          }
        } finally {
          await this.showBoard(shownBefore);
        }
        // a changed enclosure script (or its graphics) was rendered and its report is clean, or the agent says why not
        if (p.hunks.some((h) => h.id === 'enclosure:script' || h.id === 'enclosure:graphics') && !args.data.enclosure_findings?.trim()) {
          const enc = (await this.kernel.draftDesign()).enclosure;
          const script = enc?.script;
          const last = this.enclosure?.report;
          if (script && (!last || last.key !== enclosureKey(enc))) {
            log('propose', false, 'refused: enclosure not rendered');
            return text('Refused: the enclosure script or its graphics changed and have not been rendered since. Call render_enclosure and fix what its report says first.', true);
          }
          const errors = last?.findings.filter((f) => f.severity === 'error') ?? [];
          if (script && errors.length) {
            log('propose', false, `refused: ${errors.length} enclosure finding(s)`);
            return text(`Refused: the enclosure's last render has ${errors.length} finding(s):\n${errors.map((f) => `- ${f.code} ${f.message}`).join('\n')}\nFix them and render again; if you cannot, propose with enclosure_findings saying why and what the user could decide.`, true);
          }
        }
        const it = item();
        it.segments.push({ type: 'text', text: args.data.summary + (args.data.message ? `\n${args.data.message}` : '') + (args.data.open_connections ? `\nOpen connections: ${args.data.open_connections}` : '') + (args.data.enclosure_findings ? `\nEnclosure: ${args.data.enclosure_findings}` : '') + (args.data.spec_open ? `\nSpec open: ${args.data.spec_open}` : '') });
        if (this.agentRun?.item !== it) it.status = 'done';
        this.agentStage = null;
        it.changeset = { state: 'pending' };
        if (args.data.spec_open?.trim()) this.specOpen[it.id] = args.data.spec_open;
        else delete this.specOpen[it.id];
        this.conversationChanged();
        if (autoCommits(this.settings.mode, this.k!.diagnostics)) {
          await this.accept();
          return text(`Committed (autonomy commits clean changesets): ${p.hunks.length} changes.`);
        }
        this.flash(`${server.agent ?? 'External agent'} proposed ${p.hunks.length} changes`);
        return text(`Proposed ${p.hunks.length} changes for review. Call wait_for_review to get the user's decision.`);
      }
      case 'propose_plan': {
        if (!this.planStep) {
          log('plan', false, 'refused: the plan step is off');
          return text(PLAN_STEP_OFF, true);
        }
        const args = ProposePlanInput.safeParse(input);
        if (!args.success) return text(args.error.message, true);
        const it = item();
        const reply = this.plans.show(it, args.data);
        if (this.agentRun?.item !== it) it.status = 'done';
        this.conversationChanged();
        this.flash(`${server.agent ?? 'External agent'} proposed a plan of ${args.data.steps.length} steps`);
        return text(reply);
      }
      case 'reach_gate': {
        // the conversation's gates, shared with the in-app agent (docs/design/agent-workflows.md §5)
        const o = await this.agent.gates.reach(this.gatePort, input);
        if ('error' in o) return text(o.error, true);
        item().segments.push({ type: 'gate', card: o.card });
        this.conversationChanged();
        return text(modePolicy(this.settings.mode).stopAtGate ? o.text : `${o.text}\n${GATE_GO_ON}`);
      }
      case 'wait_for_review': {
        const args = WaitForReviewInput.parse(input ?? {});
        const plan = this.plans.wait(args.timeout_s);
        if (plan) return text(await plan);
        if (!this.k?.proposal) return text('Nothing is pending review.');
        const result = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => {
            this.reviewWaiters = this.reviewWaiters.filter((w) => w !== done);
            resolve('still pending: the user has not decided yet. Call wait_for_review again or continue talking to the user.');
          }, args.timeout_s * 1000);
          const done = (r: string) => {
            clearTimeout(timer);
            resolve(r);
          };
          this.reviewWaiters.push(done);
        });
        return text(result);
      }
    }
    if (tool === 'import_part') log('import', true, 'reading the datasheet…'); // takes minutes
    const out = await this.runTool(tool, input);
    log(out.label, !out.isError, out.detail);
    if (tool === 'design_edit') await this.refresh();
    this.conversationChanged();
    // (a reviewer's run has no app_feedback to be reminded of)
    const hint = this.reviewing === null ? this.friction.hint(tool, out.isError) : '';
    return {
      isError: out.isError,
      content: [...(out.images ?? []).map((i) => ({ type: 'image' as const, ...i })), ...(out.content || hint ? [{ type: 'text' as const, text: `${out.content}${hint}` }] : [])],
    };
  }

  /** Write the design to its project file (a new file the first time); without the server, mark it unsaved. */
  private persist(): Promise<void> {
    return this.queueWrite(async () => {
      const design = await this.kernel.exportDesign();
      await this.ingest.adoptParts(JSON.parse(design) as Design).catch(() => {});
      const json = this.projectText(design);
      if (disk.status !== 'ok' || !this.diskLoaded) {
        this.unsaved = true;
        if (disk.status !== 'connecting') void this.connectDisk();
        return;
      }
      try {
        if (this.projectId) await disk.saveProject(this.projectId, json);
        else {
          this.projectId = await disk.createProject(json, this.newFileName);
          this.newFileName = undefined;
          this.renameFile = false; // named after the design, or the file it came from, already
          this.rememberProject(this.projectId);
          await this.refreshProjects();
        }
        this.unsaved = false;
        if (this.renameFile) await this.renameProjectFile((JSON.parse(design) as Design).name);
      } catch (e) {
        this.unsaved = true;
        if (disk.status === 'ok') this.flash(`Saving failed: ${(e as Error).message}`);
        else void this.connectDisk();
      }
    });
  }

  /** The design document is being put together (the board may have to be routed first). */
  docBusy = $state(false);

  /**
   * The design document through the print dialog, or (`download`) as one HTML file: the description,
   * each block with its schematic and its place on the board, the spec, layout, assembly drawing, hand-assembly page, BOM, bring-up sheet, cable table and schematic pages.
   */
  async designDocument(download = false) {
    if (!this.k || this.docBusy) return;
    this.docBusy = true;
    try {
      const board = this.k.summary.components.length ? await this.routedBoard() : null;
      // the bring-up sheet is of the whole design (all boards, one power-up order), not of the board shown
      const bringUp = await this.kernel.bringUp().catch(() => null);
      const cables = await this.kernel.cableTable().catch(() => null);
      // the card of the design as it is now, with the copper just routed for it (it routes nothing itself)
      const scorecard = (await this.kernel.query({ op: 'get_scorecard' }).catch(() => null)) as Scorecard | null;
      // the spec as it is now, its board items read from the same copper (none: the section is left out)
      const spec = (await this.kernel.query({ op: 'get_spec' }).catch(() => null)) as SpecAnswer | null;
      // the hand-assembly page shows every board: the one shown as routed, the others placed
      const k0 = this.k;
      const boards =
        k0.boards.length > 1
          ? await Promise.all(k0.boards.map(async (x) => ({ name: x.name, board: x.id === this.shownBoard ? board : await this.kernel.boardPlacement(x.id).catch(() => null) })))
          : null;
      const { downloadDesignDocument, printDesignDocument } = await import('./designdoc.ts');
      const k = this.k;
      await (download ? downloadDesignDocument : printDesignDocument)({ name: k.summary.name, view: k.view, summary: k.summary, counts: k.counts, description: k.description, board, pending: !!k.proposal, bringUp, cables, scorecard, spec, boards });
    } catch (e) {
      this.flash(`The design document failed: ${(e as Error).message}`);
    } finally {
      this.docBusy = false;
    }
  }

  /** The schematic PDF is being written (the toolbar's button waits for it). */
  pdfBusy = $state(false);

  /**
   * The whole schematic as one vector PDF (every page of every sheet). The toolbar's button downloads
   * it; the agent's export_schematic_pdf (`toFolder`) has the server write it into the projects folder,
   * and downloads it only when there is no server. Answers what was written where, for the agent.
   */
  async schematicPdf(toFolder = false): Promise<{ text: string; ok: boolean }> {
    const k = this.k;
    if (!k) return { text: 'There is no design open.', ok: false };
    this.pdfBusy = true;
    try {
      const { schematicPdf } = await import('./schematicPdf.ts');
      const pdf = await schematicPdf(k.view, k.summary.name);
      const file = schematicPdfFileName(this.projectId ?? k.summary.name);
      let where: string | null = null;
      let why = 'the 4k7 server is not running';
      if (toFolder && disk.status === 'ok') {
        try {
          where = await disk.saveExport(file, pdf.bytes);
          if (!where) why = 'the 4k7 server is older and cannot write it';
        } catch (e) {
          why = `the server could not write it (${(e as Error).message})`;
        }
      }
      if (!where) downloadFile(new Blob([pdf.bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), file);
      const pages = pdf.pageList.map((p) => `${p.number} ${p.name}${k.view.sheets.length > 1 ? ` (sheet ${p.sheet})` : ''}`).join('; ');
      const missing = pdf.missing.length ? ` The font has no glyph for ${pdf.missing.map((c) => `"${c}" (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})`).join(', ')}: shown as an empty box.` : '';
      const text = where
        ? `Wrote ${where}: ${pdf.pages} page(s), ${k.view.paper} landscape. Pages: ${pages}.${missing}`
        : `${toFolder ? `Not written to the projects folder (${why}): the` : 'The'} browser downloads it as ${file} instead (the user's downloads folder): ${pdf.pages} page(s), ${k.view.paper} landscape. Pages: ${pages}.${missing}`;
      return { text, ok: true };
    } catch (e) {
      return { text: `The schematic PDF failed: ${(e as Error).message}`, ok: false };
    } finally {
      this.pdfBusy = false;
    }
  }

  /** Ask the agent to re-read the manufacturer page the board's fab limits came from, and import them again. */
  refreshFabLimits() {
    const fab = this.board?.fab;
    if (!fab) return;
    this.chatOpen = true;
    void this.send(fabRefreshPrompt(fab, new Date().toISOString().slice(0, 10)));
  }

  /** The project file's text (with the conversation when the project keeps it), for a copy elsewhere. */
  async exportJson(): Promise<string> {
    return this.projectText(await this.kernel.exportDesign());
  }

  /**
   * Open a design (a project file: with the conversation it keeps) as a new project: its own file, named
   * `fileName` (the file it was opened from) or else after the design; a number only when that name is taken.
   */
  async importDesign(file: ProjectFile, fileName?: string) {
    if (this.running) {
      this.flash('Wait for the agent to finish first.');
      return;
    }
    this.flushConversation();
    const { design: d, conversation, planStep } = readProject(file);
    await this.queueWrite(async () => {
      await this.kernel.load(d);
      this.projectId = null;
      this.newFileName = fileName;
      this.renameFile = false;
      this.restoreConversation(conversation);
      this.planStep = planStep;
    });
    this.agent.reset();
    this.agentPlan = null;
    this.chat = [];
    this.hunkOff = {};
    this.clearFocus();
    this.closeCompare();
    await this.persist();
    await this.refresh();
  }

  async newProject(name = 'untitled') {
    await this.importDesign(emptyDesign(name));
  }

  /** Rename the design, and its file after it (on the next save that reaches the server). */
  async renameProject(name: string) {
    await this.kernel.rename(name);
    this.renameFile = true;
    await this.persist();
    await this.refresh();
  }

  /** Name the open project's file after the design (in the write queue, after a save). */
  private async renameProjectFile(name: string) {
    const id = this.projectId;
    if (!id) return;
    try {
      this.projectId = await disk.renameProject(id, name);
      this.renameFile = false;
      if (this.projectId !== id) void this.updateSettings({ project: this.projectId, recentProjects: renameRecent(this.settings.recentProjects, id, this.projectId) });
      await this.refreshProjects();
    } catch (e) {
      this.flash(`The file keeps its name: ${(e as Error).message}`);
    }
  }

  /* -------------------------------- agent --------------------------------- */

  /** The API the chat uses when the provider is 'api': the service, its address, key and model. */
  get apiChoice() {
    const s = this.settings;
    return { service: s.api, baseURL: s.apiUrls[s.api] ?? '', apiKey: this.apiKey, model: s.apiModels[s.api] ?? '', effort: s.effort };
  }

  /** What the API setup still lacks ('no key', 'no model', 'no address'), or null. */
  get apiProblem() {
    return apiProblem(this.apiChoice);
  }

  private makeProvider(): Provider {
    if (this.settings.provider === 'api' && !this.apiProblem) return apiProvider(this.apiChoice);
    return new ScriptedProvider([], { fallback: 'No chat provider is set up. Connect a coding agent or set up an API in Settings.', label: 'No model' });
  }

  /** The Issues tab's review run: the scope under way ('' before the first), null when none runs. */
  reviewing = $state<string | null>(null);
  private reviewStop: AbortController | null = null;

  /** Why the Review button cannot run, or null (it needs the API or the coding agent the chat uses). */
  get reviewBlocked() {
    const h = this.harness;
    const agent = server.status !== 'connected' ? `${h.name} is not connected: start the server, or set up an API in Settings.` : h.available ? null : (h.reason ?? `This server cannot run ${h.name}.`);
    return reviewBlocked(this.settings.provider, this.apiProblem, agent);
  }

  /**
   * Review the stale and missing scopes (or `keys` again), one after another, on the chat's API and
   * model or its coding agent (a fresh run per scope on the server), each record committed at once.
   * Not counted in the chat's run budget; a review at a gate is (A3f). See docs/design/reviewers.md §5.
   */
  async review(keys?: string[]) {
    if (this.reviewing !== null || this.reviewBlocked) return;
    const stop = (this.reviewStop = new AbortController());
    this.reviewing = '';
    try {
      const onStart = (key: string) => (this.reviewing = key);
      const r = this.settings.provider === 'agent' ? await reviewEach(keys, () => this.kernel.draftDesign(), (key) => this.reviewByAgent(key, stop.signal), stop.signal, onStart) : await reviewStale({
        design: () => this.kernel.draftDesign(),
        diagnostics: () => this.kernel.diagnostics(),
        provider: this.agent.provider,
        exec: (tool, input) => this.runTool(tool, input),
        task: REVIEW_TASKS,
        ...(keys ? { keys } : {}),
        signal: stop.signal,
        onStart,
        onRecord: (op) => this.recordReview(op),
      });
      const gone = r.dropped ? this.k?.reviews.find((s) => s.key === r.dropped) : undefined;
      if (r.dropped) this.flash(`Review stopped: ${gone ? scopeTitle(gone) : r.dropped} was not finished and is not recorded.`);
    } catch (e) {
      this.flash(`Review stopped: ${(e as Error).message}`);
    } finally {
      this.reviewing = null;
      this.reviewStop = null;
    }
  }

  /** A scope's record, committed at once (by the Review button and at the in-app agent's gates). */
  private async recordReview(op: RecordReviewOp) {
    const t = await this.editPort.transact({ summary: `Review ${op.scope}`, ops: [op] });
    if (t.status !== 'ok') throw new Error(t.rejection?.message ?? 'the record was refused');
    await this.refresh();
  }

  stopReview() {
    this.reviewStop?.abort();
  }

  /** One scope reviewed by the chat's coding agent and model on the server, which records it; resolves when the run ends. */
  private reviewByAgent(scope: string, signal: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    const h = this.harness;
    const model = this.settings.harnessModels[h.id] ?? '';
    const effort = effortLevels(currentChoice(this.settings)) ? this.settings.harnessEfforts[h.id] : undefined;
    const id = crypto.randomUUID();
    const cancel = () => server.cancelChat(id);
    signal.addEventListener('abort', cancel, { once: true });
    return new Promise((resolve) => {
      const msg = { id, scope, ...(h.id !== 'claude-code' ? { harness: h.id } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      const sent = server.sendReview(msg, (e) => {
        if (e.kind !== 'done') return;
        signal.removeEventListener('abort', cancel);
        void this.refresh().then(() => resolve(e));
      });
      if (!sent) resolve({ ok: false, error: 'The server is not connected.' });
    });
  }

  /** The coding agent chosen for the chat. */
  get harness() {
    const id = this.settings.harness;
    return server.harnesses.find((h) => h.id === id) ?? { id, name: HARNESSES.find((h) => h.id === id)?.name ?? id, available: false };
  }

  get providerLabel() {
    if (this.settings.provider === 'agent') return this.harness.name;
    return this.agent?.provider.label ?? '';
  }

  /** An API chosen but not set up: there is nothing to chat with. */
  get noModel() {
    return this.settings.provider === 'api' && !!this.apiProblem;
  }

  /** What the user has on screen: the schematic sheet or the 2D board, and the area of it shown; the box cut open; the production files in the Gerber viewer. */
  currentView(): ViewInfo | null {
    if (this.view === 'enc') return this.enclosureCut?.() ?? null;
    if (this.view === 'tools') return gerberViewer.viewInfo();
    if (this.view === 'sch') {
      const sheet = this.k?.view.sheets[this.sheet];
      const rect = this.visibleArea.sch?.();
      return sheet && rect ? schematicViewInfo(sheet, rect) : null;
    }
    if (this.view === 'lay') {
      const rect = this.visibleArea.board?.();
      const board = this.shownBoardName;
      return this.board && rect ? { ...boardViewInfo(this.board, rect), ...(board ? { boardName: board } : {}) } : null;
    }
    return null;
  }

  /**
   * Optimize the zoomed area (`rect`, sheet coordinates): the kernel restricts the agent to it for
   * the length of the run, and it works as in any chat turn (the changeset waits for review).
   */
  async optimize(rect: Rect, goal?: string) {
    const sheet = this.k?.view.sheets[this.sheet];
    if (this.running || !sheet) return;
    const g = goal?.trim();
    const info = await this.kernel.setScope({ view: 'schematic', sheet: sheet.id, rect, ...(g ? { goal: g } : {}) });
    if (!info || 'error' in info) {
      this.flash(info ? info.error : 'Nothing to optimize here.');
      return;
    }
    this.scope = info;
    try {
      await this.send(optimizePrompt(info), { shown: `Optimize ${info.free.length} parts on ${info.sheetName}${info.widened ? ' (widened to what the wires lead to)' : ''}${g ? `: ${g}` : ''}`, scope: info });
    } finally {
      this.scope = null;
      await this.kernel.setScope(null);
    }
  }

  async send(text: string, opts: { shown?: string; scope?: ScopeInfo } = {}) {
    let trimmed = text.trim();
    if (!trimmed) return;
    if (this.running) {
      // while the agent works: a note it gets with its next tool result, shown in its turn
      this.midRunNotes.push(trimmed);
      this.chat[this.chat.length - 1]?.segments.push({ type: 'note', text: `You, while it works: ${trimmed}` });
      this.conversationChanged();
      return;
    }
    const files = opts.scope ? [] : this.attachments.map((f, i) => ({ ...f, n: this.chatFiles().length + i + 1 }));
    if (files.length) {
      this.attachments = [];
      const list = files.map((f) => `#${f.n} ${f.name} (${f.pages ? `a PDF, ${f.pages} page${f.pages === 1 ? '' : 's'}` : 'a picture'})`).join(', ');
      opts = { ...opts, shown: opts.shown ?? trimmed };
      trimmed += `\n\n[Attached: ${list}. Look at ${files.length === 1 ? 'it' : 'them'} with view_attachment.]`;
    }
    if (this.k?.proposal) {
      // New instructions while a proposal is pending: the agent keeps building on the same
      // working copy and the next turn shows the combined changeset.
      const pending = [...this.chat].reverse().find((c) => c.changeset?.state === 'pending');
      if (pending) pending.changeset = changesetState(pending.changeset, 'superseded', 'Continued below; review the combined changeset there.');
    }
    const refs = opts.scope ? [] : [...this.selection];
    this.turnView = opts.scope ? null : this.currentView();
    this.chat.push({ id: this.seq++, role: 'user', at: new Date().toISOString(), text: opts.shown ?? trimmed, refs, ...(files.length ? { files } : {}), segments: [], status: 'done' });
    for (const q of this.chat) for (const s of q.segments) if (s.type === 'question' && !s.answered) s.answered = opts.shown ?? trimmed;
    const viaAgent = this.settings.provider === 'agent';
    this.chat.push({ id: this.seq++, role: 'agent', at: new Date().toISOString(), segments: [], status: 'streaming', ...(viaAgent ? { source: this.harness.name } : {}) });
    const item = this.chat[this.chat.length - 1]!;

    this.running = true;
    try {
      if (viaAgent) {
        await this.runCodingAgent(trimmed, item);
      } else {
        this.inAppBusy = true;
        this.abort = new AbortController();
        await this.agent.run(trimmed, { selection: refs, scope: opts.scope ?? null, view: this.turnView, rules: this.settings.schematicNotes, layoutRules: this.settings.layoutNotes, enclosureRules: this.settings.enclosureNotes }, (e) => this.onEvent(item, e), this.abort.signal);
      }
    } catch (e) {
      item.segments.push({ type: 'error', text: (e as Error).message });
    } finally {
      item.status = 'done';
      this.running = false;
      this.inAppBusy = false;
      this.budgetLine = '';
      this.turnView = null;
      this.agentRun = null;
      this.agentStage = null;
      this.abort = null;
      // a note the agent never got (it finished first): back in the input, to send as a message
      if (this.midRunNotes.length) {
        this.input = [...this.midRunNotes.splice(0), this.input].filter(Boolean).join('\n');
        this.flash('The agent finished before it read your note: it is back in the input.');
      }
      await this.refresh();
      if (this.k?.proposal) {
        const step = viaAgent ? undefined : this.agent.proposalStep;
        item.changeset = { state: 'pending', ...(step ? { step } : {}) };
        if (autoCommits(this.settings.mode, this.k.diagnostics)) await this.accept();
      }
      this.conversationChanged();
    }
  }

  stop() {
    if (this.agentRun) server.cancelChat(this.agentRun.id);
    this.abort?.abort();
  }

  /** One chat turn answered by a coding agent on this computer (Claude Code, Copilot, Codex, OpenCode) through the server. */
  private async runCodingAgent(text: string, item: ChatItem): Promise<void> {
    const fail = (t: string) => item.segments.push({ type: 'error', text: t });
    const h = this.harness;
    if (server.status !== 'connected') {
      fail(
        server.problem === 'denied'
          ? `${h.name} is not connected: the server did not accept this tab's access key. Open the link it printed.`
          : __APP_RUN__
            ? `${h.name} is not connected. Open ${__SERVER_RUN__} again.`
            : `${h.name} is not connected. Start the server (${__SERVER_RUN__})${__PACKAGED__ ? ' and open the app with the link it prints' : ''}.`,
      );
      return;
    }
    if (!h.available) {
      fail(server.harnesses.length ? (h.reason ?? `This server cannot run ${h.name}.`) : `This server cannot run ${h.name} for the chat. Update the server (restart it).`);
      return;
    }
    const id = crypto.randomUUID();
    const model = this.settings.harnessModels[h.id] ?? '';
    const effort = effortLevels(currentChoice(this.settings)) ? this.settings.harnessEfforts[h.id] : undefined;
    // a conversation belongs to one agent: switching starts a new one
    if (this.agentSession?.harness !== h.id) this.agentSession = null;
    this.agentRun = { id, item };
    this.friction.reset();
    await new Promise<void>((resolve) => {
      const sent = server.sendChat(
        {
          id,
          text,
          session: this.agentSession?.id ?? null,
          // older servers know only Claude Code and take a missing harness for it
          ...(h.id !== 'claude-code' ? { harness: h.id } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          autonomy: this.settings.mode,
          web: this.settings.agentWeb,
        },
        (e) => {
          const last = item.segments[item.segments.length - 1];
          switch (e.kind) {
            case 'session':
              this.agentSession = { harness: h.id, id: e.session };
              break;
            case 'status':
              item.segments.push({ type: 'note', text: e.text });
              break;
            case 'text':
              if (last?.type === 'text') last.text += e.text;
              else if (e.text.trim()) item.segments.push({ type: 'text', text: e.text.replace(/^\s+/, '') });
              break;
            case 'thinking':
              if (last?.type === 'thinking') last.text += e.text;
              else item.segments.push({ type: 'thinking', text: e.text });
              break;
            case 'tokens':
              item.usage = { ...e.tokens, costUsd: tokenCost(e.tokens, model), exact: false };
              if (e.tokens.model) this.lastModel = e.tokens.model;
              break;
            case 'done': {
              if (e.session) this.agentSession = { harness: h.id, id: e.session };
              if (e.tokens || e.costUsd !== undefined) {
                const t = e.tokens ?? item.usage ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
                const cost = e.costUsd ?? tokenCost(t, model);
                item.usage = { ...t, costUsd: cost, exact: e.costUsd !== undefined };
                if (t.model) this.lastModel = t.model;
                this.spend += cost;
              }
              if (!e.ok && e.error) {
                // agents print API errors as their reply too: show them once, as an error
                const dup = item.segments.findLastIndex((x) => x.type === 'text' && x.text.trim() === e.error!.trim());
                if (dup >= 0) item.segments.splice(dup, 1);
                fail(e.error);
              }
              resolve();
              break;
            }
          }
        },
      );
      if (!sent) {
        fail('The server connection is not open.');
        resolve();
      }
    });
  }

  private onEvent(item: ChatItem, e: AgentEvent) {
    const last = item.segments[item.segments.length - 1];
    switch (e.type) {
      case 'text':
        if (last?.type === 'text') last.text += e.delta;
        else item.segments.push({ type: 'text', text: e.delta });
        break;
      case 'thinking':
        if (last?.type === 'thinking') last.text += e.delta;
        else item.segments.push({ type: 'thinking', text: e.delta });
        break;
      case 'tool':
        item.segments.push({ type: 'tool', label: e.label, ok: e.ok, detail: e.detail });
        if (e.name === 'design_edit') void this.refresh();
        break;
      case 'verify':
        item.segments.push({ type: 'verify', round: e.round, errors: e.errors, message: e.message, ...(e.review ? { review: true } : {}) });
        break;
      case 'question':
        item.segments.push({ type: 'question', question: e.question, options: e.options });
        break;
      case 'plan':
        this.agentPlan = e.plan;
        break;
      case 'gate':
        item.segments.push({ type: 'gate', card: e.card });
        break;
      case 'budget':
        this.budgetLine = budgetLine(e.limits, e.used);
        break;
      case 'usage':
        this.spend += costUsd(e.model ?? this.apiChoice.model, e.usage);
        if (e.model) this.lastModel = e.model;
        break;
      case 'done':
        if (e.reason === 'error' || e.reason === 'refusal' || e.reason === 'max_tokens' || e.reason === 'budget') {
          item.segments.push({ type: 'error', text: e.message ?? e.reason });
        } else if (e.reason === 'aborted') {
          item.segments.push({ type: 'error', text: 'Stopped.' });
        } else if (e.message) {
          item.segments.push({ type: 'error', text: e.message });
        }
        break;
    }
  }

  /* ------------------------------- settings ------------------------------- */

  /** Change settings; `apiKey` is the key of the API service chosen after the change. */
  async updateSettings(patch: Partial<Settings>, apiKey?: string) {
    const service = this.settings.api;
    const checks = this.settings.schematicChecks;
    this.settings = { ...this.settings, ...patch };
    await saveSettings(this.settings);
    if (apiKey !== undefined) {
      this.apiKey = apiKey.trim();
      await saveApiKey(this.settings.api, this.apiKey);
    } else if (this.settings.api !== service) {
      this.apiKey = await loadApiKey(this.settings.api); // each service has its own key
    }
    this.agent?.setProvider(this.makeProvider());
    this.applyTheme();
    if (this.settings.schematicChecks !== checks) await this.applyChecks();
    this.settingsChannel?.postMessage({ type: 'settings' });
  }

  /** Hands the check levels to the kernel, which re-runs the SCH checks on the open design. */
  private async applyChecks() {
    await this.kernel.setChecks($state.snapshot(this.settings.schematicChecks));
    await this.refresh();
  }

  /** Save (or with '' remove) the key of an API service, whether or not the chat uses it now. */
  async saveApiKeyFor(service: Settings['api'], key: string) {
    await saveApiKey(service, key.trim());
    if (service === this.settings.api) {
      this.apiKey = key.trim();
      this.agent?.setProvider(this.makeProvider());
    }
    this.settingsChannel?.postMessage({ type: 'settings' });
  }

  /** Tabs of the app tell each other about settings changes and who holds the server. */
  private settingsChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('4k7-settings') : null;

  private async reloadSettings() {
    const checks = JSON.stringify(this.settings.schematicChecks);
    this.settings = await loadSettings();
    this.apiKey = await loadApiKey(this.settings.api);
    this.agent?.setProvider(this.makeProvider());
    this.applyTheme();
    if (JSON.stringify(this.settings.schematicChecks) !== checks) await this.applyChecks();
  }

  /** A new conversation; with the project keeping it, this one stays in the project file. */
  clearChat() {
    this.plans.drop();
    this.agentSession = null;
    this.agent.reset();
    this.agentPlan = null;
    if (this.keepConversation && this.chat.length) this.chatArchive = [...this.chatArchive, { items: $state.snapshot(this.chat) as ChatItem[] }];
    this.chat = [];
    this.conversationChanged();
  }

  private applyTheme() {
    const t = this.settings.theme;
    if (t === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = t;
  }

  /* --------------------------------- misc --------------------------------- */

  /**
   * The net selected (its id), in the schematic or on the board: one selection for both views, so
   * the net picked in one is lit in the other. Its details are in the Selection tab and the
   * Layout view's panel. See docs/design/ui.md §4.
   */
  selectedNet = $state<string | null>(null);

  /** Select a net; selecting the selected one lets it go (`toggle`, a plain click) or keeps it (a double click). */
  selectNet(netId: string, toggle = true) {
    this.selection = [];
    this.selectedNet = toggle && this.selectedNet === netId ? null : netId;
    if (this.selectedNet) this.tab = 'sel';
  }

  /**
   * The user opens a view. With a net selected, the schematic comes up on a sheet that draws it and,
   * on a design of several boards, the layout on a board that carries it: what was selected in one
   * view is on screen in the other. (Not for the agent's own view changes: its pictures name their board.)
   */
  openView(view: View) {
    this.view = view;
    const net = this.selectedNet;
    if (!net || !this.k) return;
    if (view === 'sch') {
      const at = sheetOfNet(this.k.view.sheets, net, this.sheet);
      if (at !== null) this.sheet = at;
    } else if (view === 'lay' && this.k.boards.length > 1) {
      void this.queryNet(net)
        .then((r) => {
          const on = r && typeof r === 'object' && 'boards' in r ? (r as { boards: string[] }).boards : [];
          const shown = this.k?.boards.find((b) => b.id === this.shownBoard)?.name;
          if (this.selectedNet === net && this.view === 'lay' && on.length && !on.includes(shown ?? '')) return this.showBoard(on[0]);
        })
        .catch(() => {}); // the board shown stays: the net is lit where it is
    }
  }

  /** The row key currently focused from a changeset card or the ledger, if any. */
  get focusedKey(): string | null {
    return this.focusRequest?.key ?? null;
  }

  /** Zoom and highlight a changeset or ledger item on the schematic or layout (switching view/board if needed). */
  focusItem(key: string, hint: FocusHint) {
    const target = chooseFocusView(hint, this.view, this.board, this.shownBoard);
    this.hoverFocus = null;
    this.hoverHunk = null;
    this.focusRequest = { seq: ++this.focusCounter, key, target, hint };
    if (target === 'lay') {
      if (hint.board && hint.board !== this.shownBoard && this.k?.boards.some((b) => b.id === hint.board)) {
        this.shownBoard = hint.board;
        this.board = null;
        this.boardCounts = null;
        this.boardRev = -1;
        if (this.view === 'lay') void this.refreshBoard();
      }
      if (this.view !== 'lay') this.view = 'lay';
    } else if (this.view !== 'sch') {
      this.view = 'sch';
    }
  }

  clearFocus() {
    this.focusRequest = null;
  }

  clearSelection() {
    this.selection = [];
    this.selectedNet = null;
    this.clearFocus();
  }

  toggleSelect(refdes: string, additive: boolean) {
    this.selectedNet = null;
    if (additive) {
      this.selection = this.selection.includes(refdes) ? this.selection.filter((r) => r !== refdes) : [...this.selection, refdes];
    } else {
      this.selection = this.selection.length === 1 && this.selection[0] === refdes ? [] : [refdes];
    }
    if (this.selection.length === 1) this.tab = 'sel';
  }

  /* ----------------- hand editing in the schematic ------------------ */
  /* The gestures of the canvas issue the ops the agent uses, as the user's own edit: undoable,
     validated like any op, and marked as the user's decision where the drawing keeps one. */

  /** Move or turn a symbol (place_symbol): the wires it had are drawn again, round what is there. */
  placeSymbol(ref: string, spot: { page: number; x: number; y: number }, look: { orient?: 'upright' | 'lying'; mirror?: boolean; rotate?: 0 | 90 | 180 | 270 } = {}): Promise<boolean> {
    const what = look.orient ? `Turn ${ref} ${look.orient === 'lying' ? 'lying' : 'upright'}` : look.rotate !== undefined ? `Turn ${ref} to ${look.rotate}°` : look.mirror !== undefined ? `Mirror ${ref}` : `Move ${ref}`;
    return this.userEdit(what, [{ op: 'place_symbol', ref, ...spot, ...look, rewire: true }]);
  }

  /** Move a part's name or value (place_text): only the text moves, and it stays the user's. */
  placeText(ref: string, at: { name?: { x: number; y: number }; value?: { x: number; y: number } }): Promise<boolean> {
    return this.userEdit(`Move ${ref}'s ${[at.name ? 'name' : '', at.value ? 'value' : ''].filter(Boolean).join(' and ')}`, [{ op: 'place_text', ref, ...at }]);
  }

  /** Point a net label another way round its pin (label). */
  labelAt(pin: string, net: string, dir: 'left' | 'right' | 'up' | 'down'): Promise<boolean> {
    return this.userEdit(`Label ${net} ${dir} at ${pin}`, [{ op: 'label', pin, dir }]);
  }

  /** Move a supply symbol on its page (move_supply): a wire joins it to what it stood on. */
  moveSupply(net: string, from: { page: number; x: number; y: number }, to: { x: number; y: number }): Promise<boolean> {
    return this.userEdit(`Move the ${net} symbol`, [{ op: 'move_supply', ...from, to: { x: to.x, y: to.y } }]);
  }

  /** Take one drawn wire or net label away (erase at a point); the connection shows as an automatic label if nothing else does. */
  eraseDrawn(what: 'wire' | 'label', net: string, at: { page: number; x: number; y: number }): Promise<boolean> {
    return this.userEdit(`Erase ${what}${net ? ` of ${net}` : ''}`, [{ op: 'erase', at: [{ ...at, what }] }]);
  }

  /** Remove parts from the design (remove), after asking: it changes the circuit, not only the drawing. */
  async removeParts(refs: string[]): Promise<boolean> {
    if (!refs.length) return false;
    if (!window.confirm(`Remove ${refs.join(', ')} from the design? ${refs.length === 1 ? 'Its' : 'Their'} connections go with ${refs.length === 1 ? 'it' : 'them'} (Undo brings ${refs.length === 1 ? 'it' : 'them'} back).`)) return false;
    const ok = await this.userEdit(`Remove ${refs.join(', ')}`, refs.map((ref) => ({ op: 'remove', ref })));
    if (ok) this.selection = this.selection.filter((r) => !refs.includes(r));
    return ok;
  }

  /** A message under the top bar for a few seconds (`ms`: longer, for one that must be read). */
  flash(msg: string, ms = 3500) {
    this.toast = msg;
    setTimeout(() => {
      if (this.toast === msg) this.toast = null;
    }, ms);
  }
}

export const app = new AppState();
