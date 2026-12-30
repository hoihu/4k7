<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { assemblyStep, boardFingerprint, boardNetDesign, boardStep, combinedBom, fabFiles, kicadProject, mergeFindings, panelFabFiles, zip, type BoardFilesCheck, type FabStamp } from '@4k7/fab';
  import { checkExport } from '../netcheckClient.ts';
  import { fabExportWarning } from '../fabExportWarning.ts';
  import { FIRST_BOARD, planeNames, userPlaced, whose, type Diagnostic, type CopperLayer, type HousePlacement } from '@4k7/schema';
  import { app } from '../app.svelte.ts';
  import { resolveBoardFocus, type BoardFocus } from '../focus.ts';
  import { boardNet, listParts, netSummary, padCount, pinLabel, pinNames } from '../boardNet.ts';
  import Board3DView from './Board3DView.svelte';
  import BoardCanvas from './BoardCanvas.svelte';
  import type { TopView } from '../three-body.ts';
  import Chat from './Chat.svelte';
  import Splitter from './Splitter.svelte';
  import FabRules from './FabRules.svelte';
  import Sourcing from './Sourcing.svelte';
  import { lineBlocks } from '@4k7/parts';
  import PanelCanvas from './PanelCanvas.svelte';
  import PanelSetup from './PanelSetup.svelte';
  import { HEAT, UNKNOWN_COLOUR, currentOverlayOn } from '../currentMap.ts';
  import { diffLayer } from '../diffLayer.ts';
  import ComparePanel from './ComparePanel.svelte';
  import type { Comparison } from '@4k7/kernel';

  /** Layout workspace: agent chat, the board, and a panel with checks, layers and outputs. */
  $effect(() => {
    void app.refreshBoard();
  });

  const b = $derived(app.board);
  // while it routes (or the route helper searches, drawn copper): the board with the copper laid so far
  const helper = $derived(app.helperRun);
  const prog = $derived(app.routeProgress ?? helper?.progress ?? null);
  // (the heat map goes with the routed copper: not with the copper laid so far)
  const shown = $derived(b && prog ? { ...b, tracks: prog.tracks, vias: prog.vias, current: undefined } : b);
  /**
   * The block the agent is working on, as a frame on the board: the box of its parts' courtyards,
   * without the ones standing far from the rest (a test point at the edge).
   */
  const stageFrame = $derived.by(() => {
    const blk = app.stageBlock;
    if (!blk || !shown) return null;
    const refs = new Set(blk.refs);
    // (the block's parts on the board: those not placed yet stand beside it)
    const parts = shown.parts.filter((p) => refs.has(p.refdes) && !p.parked);
    if (!parts.length) return null;
    const mid = (v: number[]) => [...v].sort((a, z) => a - z)[Math.floor(v.length / 2)]!;
    const cx = mid(parts.map((p) => p.x));
    const cy = mid(parts.map((p) => p.y));
    const far = Math.max(8, 3 * mid(parts.map((p) => Math.hypot(p.x - cx, p.y - cy))));
    const near = parts.filter((p) => Math.hypot(p.x - cx, p.y - cy) <= far);
    const x0 = Math.min(...near.map((p) => p.courtyard.x)) - 0.5;
    const y0 = Math.min(...near.map((p) => p.courtyard.y)) - 0.5;
    const x1 = Math.max(...near.map((p) => p.courtyard.x + p.courtyard.w)) + 0.5;
    const y1 = Math.max(...near.map((p) => p.courtyard.y + p.courtyard.h)) + 0.5;
    return { title: blk.title, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  });
  const secs = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
  let show = $state<Record<string, boolean>>({ board: true, 'F.Cu': true, 'In1.Cu': true, 'In2.Cu': true, 'B.Cu': true, silk: true, courtyard: false, ratsnest: true, placement: false, dims: true });
  let hotNet = $state<string | null>(null);
  let mode = $state<'2d' | '3d' | 'panel'>('2d');
  // switching views: the 3D view starts from the 2D view's area and flies into 3D; back, it flies
  // to straight above and the 2D view takes over that area. The 2D view stays up until 3D is drawn.
  let canvas2d: BoardCanvas | undefined = $state();
  let view3d: Board3DView | undefined = $state();
  let from2d = $state<TopView | null>(null);
  // the agent is told which area of the board the user is looking at (the 2D view; not the 3D one or the panel)
  $effect(() => {
    app.visibleArea.board = () => (mode === '2d' ? (canvas2d?.getVisibleRect() ?? null) : null);
    return () => (app.visibleArea.board = null);
  });
  let show2d = $state(true);
  let switching = false;
  // several boards: the 3D view shows them all, where the assembly puts them
  let assembly = $state.raw<Awaited<ReturnType<typeof app.assemblyBoards>>>(null);
  $effect(() => {
    if (mode !== '3d') return;
    void b;
    void app.k;
    let gone = false;
    void app.assemblyBoards().then((a) => {
      if (!gone) assembly = a;
    }).catch(() => (assembly = null));
    return () => (gone = true);
  });
  function to3d() {
    if (mode === '3d' || switching) return;
    from2d = mode === '2d' ? (canvas2d?.getView() ?? null) : null;
    show2d = true;
    mode = '3d';
  }
  async function to2d() {
    if (mode === '2d' || switching) return;
    if (mode === 'panel') {
      mode = '2d';
      show2d = true;
      return;
    }
    switching = true;
    const v = await view3d?.flyToTop();
    if (v) canvas2d?.setView(v);
    show2d = true;
    mode = '2d';
    switching = false;
  }
  /** The panel: the copies in their frame, with tabs edited on it. */
  function toPanel() {
    if (mode === 'panel' || switching) return;
    mode = 'panel';
  }
  let marker = $state<{ x: number; y: number } | null>(null);
  const netName = (id: string | null) => (id ? (b?.netNames[id] ?? id) : '');
  const desc = $derived(app.k?.description ?? null);
  // (with the production files' findings, FAB.*, once the routed board's files are checked)
  // (one per problem: a file finding the DRC reports too is left out; mergeFindings)
  const openChecks = $derived(b ? mergeFindings(b.diagnostics, app.fabDiagnostics).filter((d) => !d.waivedBy) : []);
  const waivedChecks = $derived(b?.diagnostics.filter((d) => d.waivedBy) ?? []);
  const errors = $derived(openChecks.filter((d) => d.severity === 'error').length);
  const warnings = $derived(openChecks.filter((d) => d.severity === 'warning').length);
  // the current heat map: on while a current finding is open, unless the user switched it this session (or a picture forces it)
  const currentOn = $derived(currentOverlayOn(openChecks, app.currentOverlay, app.overlayForce));
  const canvasShow = $derived({ ...show, current: currentOn && !!shown?.current });
  /*
   * The Changes layer: the pending changeset's marks (Kernel.compare('pending'), worked out in the
   * worker), while one is pending and the layer is on (by itself, unless the user switched it this
   * session). Asked again when the kernel's state, and so the proposal, changes: not on every redraw.
   * A hunk switched off on the changeset card hides its marks; the one under the pointer thickens them.
   */
  const pending = $derived(app.k?.proposal ?? null);
  const changesOn = $derived(app.changesLayer ?? true);
  let pendingDiff = $state.raw<Comparison | null>(null);
  $effect(() => {
    if (!pending || !changesOn) {
      pendingDiff = null;
      return;
    }
    let gone = false;
    void app.compare('pending').then((c) => {
      if (!gone) pendingDiff = 'error' in c ? null : c;
    }).catch(() => {
      if (!gone) pendingDiff = null;
    });
    return () => (gone = true);
  });
  // (with none pending, the comparison open in the Compare panel: the same layer; paused while one is)
  const shownDiff = $derived(pending ? pendingDiff : app.compared);
  const changes = $derived(shownDiff && changesOn ? diffLayer(shownDiff.overlay.items, { board: app.shownBoard, hunks: shownDiff.hunks, off: app.hunkOff, hot: app.hoverHunk }) : null);
  const layerNames: [string, string][] = $derived([
    ['board', 'Board · substrate / solder mask'],
    ...(b?.layers ?? ['F.Cu', 'B.Cu']).map((l: CopperLayer): [string, string] => {
      const planes = b ? planeNames(b, l) : '';
      // (a part's pads and silkscreen go with its side's copper: the label counts the SMD parts on the bottom)
      const under = b?.parts.filter((p) => p.side === 'bottom' && !p.pads.some((q) => q.drill)).length ?? 0;
      const name = l === 'F.Cu' ? 'Top copper' : l === 'B.Cu' ? 'Bottom copper' : `Inner ${l.slice(2, 3)}`;
      const label = planes ? `${name} · ${planes} ${l === 'F.Cu' || l === 'B.Cu' ? 'pour' : 'plane'}` : name;
      return [l, l === 'B.Cu' && under ? `${label} · ${under} part${under === 1 ? '' : 's'}` : label];
    }),
    ['silk', 'Silkscreen'],
    ['courtyard', 'Courtyards'],
    ['ratsnest', 'Ratsnest'],
    ['placement', "Placement · yours / agent's / locked"],
    ['dims', 'Dimensions · size, holes (mm)'],
  ]);

  const selectedPart = $derived(app.selection.length === 1 ? (b?.parts.find((p) => p.refdes === app.selection[0]) ?? null) : null);
  /* the net selected, here or in the schematic (the same one in both views), as it stands on this board */
  const names = $derived(pinNames(app.k?.view.sheets ?? []));
  const selectedNet = $derived(app.selectedNet && shown ? boardNet(shown, app.selectedNet, names) : null);
  /** The selected net's parts in the side panel: a supply's are counted by kind until "show all" (for this net only). */
  const NET_ROWS = 12;
  let allPartsOf = $state<string | null>(null);
  const netParts = $derived(listParts(selectedNet?.parts ?? [], allPartsOf === selectedNet?.id ? Infinity : NET_ROWS));
  /* the parts the user placed (a choice the placer keeps); the agent's choices are released one by one */
  const choices = $derived((b?.parts ?? []).filter((p) => !p.componentId.startsWith('hole:') && !p.locked && p.intent && p.by !== 'agent').map((p) => p.refdes));
  /* the parts the user put or locked somewhere: what the agent arranges round when it takes over again */
  const mine = $derived(b ? userPlaced(b) : []);
  /** Hand the board back to the agent after arranging parts: it keeps them, plans the planes and routes. */
  function continueLayout() {
    const locked = (b?.parts ?? []).filter((p) => mine.includes(p.refdes) && p.locked).map((p) => p.refdes);
    void app.send(
      `I have arranged the parts that matter to me: ${mine.join(', ')} ${mine.length > 1 ? 'are' : 'is'} where I want ${mine.length > 1 ? 'them' : 'it'}${locked.length ? ` (${locked.join(', ')} locked)` : ''}. ` +
        'Take the layout from here: keep my placements, arrange the rest round them (compare arrangements with try_placements and get the crossing ratsnest lines down before anything else), decide the planes (which net on which layer, and whether a plane should be split; say why), then route to 100 %.',
      { shown: `Continue the layout round my placement (${mine.join(', ')})` },
    );
  }
  /** Every choice back to the placer; locked parts stay. */
  function releaseAll() {
    const ids = choices.map((ref) => app.k?.ledger.find((x) => x.text.startsWith(`position(${ref})`))?.id).filter((id): id is string => !!id);
    if (ids.length) void app.userEdit(`Let the placer place ${ids.length} part(s) again`, ids.map((id) => ({ op: 'remove_constraint', id })));
  }
  /** Forget the user's placement of a part: the placer decides again. */
  function release(ref: string) {
    const k = app.k?.ledger.find((x) => x.text.startsWith(`position(${ref})`));
    if (k) void app.userEdit(`Let the placer place ${ref}`, [{ op: 'remove_constraint', id: k.id }]);
  }
  /** Lock a part exactly where it is, or unlock it (it stays there as the user's choice). */
  function toggleLock(ref: string) {
    const p = b?.parts.find((x) => x.refdes === ref);
    if (!p || p.componentId.startsWith('hole:')) return;
    void app.userEdit(`${p.locked ? 'Unlock' : 'Lock'} ${ref}`, [{ op: 'place', ref, x_mm: p.x, y_mm: p.y, rot: p.rot as 0 | 90 | 180 | 270, lock: !p.locked }]);
  }

  /** Flip a part to the other side of the board. */
  function flip(ref: string) {
    const p = b?.parts.find((x) => x.refdes === ref);
    if (!p || p.componentId.startsWith('hole:')) return;
    void app.setSide(ref, p.side === 'bottom' ? 'top' : 'bottom');
  }

  // (routing runs after the placement shows: until its result is in, it is "routing…")
  const routing = $derived(b?.routing === 'done' && app.boardBusy && app.boardStage !== 'routed');
  const nParts = $derived(b?.parts.filter((p) => !p.componentId.startsWith('hole:')).length ?? 0);
  let allChecks = $state(false);
  let waivedOpen = $state(false);
  // The check whose full message is shown; others stay clamped to two lines.
  let shownCheck = $state<string | null>(null);
  const showCheck = (msg: string) => (shownCheck = shownCheck === msg ? null : msg);
  const CHECKS_SHOWN = 4;
  const routeLabel = $derived(b?.drawn ? 'Drawn copper' : routing ? 'Routing…' : b?.routing === 'done' ? (b.stopped ? 'Routing stopped' : 'Routed') : b?.routing === 'stale' ? 'Routing out of date' : 'Not routed');
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  /** The router's copper as it is now can be taken over (routed for this placement, not stopped half way). */
  const routedNow = $derived(!!b && !b.drawn && b.routing === 'done' && !b.stopped && !routing);
  /** Drawn copper the route helper laid (or that came from the router): route fresh may lay it again. */
  const helperCopper = $derived(b?.drawn ? b.drawn.tracks.filter((t) => t.by).length + b.drawn.vias.filter((v) => v.by).length : 0);

  const projectName = () => app.fabName;
  function download(blob: Blob, file: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // The export's question when the files read back have findings: export anyway, or not. See docs/design/fab-check.md.
  let fabAsk = $state<{ lines: string[]; advice: string[]; unchecked: boolean; answer: (go: boolean) => void } | null>(null);
  let fabDialog = $state<HTMLDialogElement>();
  $effect(() => {
    if (fabAsk && fabDialog && !fabDialog.open) fabDialog.showModal();
  });
  function answerFab(go: boolean) {
    const ask = fabAsk;
    fabAsk = null;
    if (fabDialog?.open) fabDialog.close();
    ask?.answer(go);
  }

  /**
   * Gerbers, drill, BOM and pick-and-place as one zip: of the board, or of its panel. The parts are
   * ordered with these files, so where they carry the house's numbers the stock check runs first
   * (stock, the part against its component, its land against the house's footprint) and the flash
   * names the parts that stop the order; the Sourcing section shows why.
   */
  async function exportFab(panel = false) {
    if (!b) return;
    const board = b;
    // (a board part carries each house's number under its parameter's name)
    const param = app.sourcing.house.param as 'lcsc' | 'eurocircuits' | undefined;
    const sourced = !!param && board.parts.some((p) => !!p[param]);
    let checked = app.sourcing.stockReport;
    let failed = '';
    if (sourced && !app.sourcing.house.noCatalogue) {
      app.flash(`Checking the parts at ${app.sourcing.house.name} before the export…`);
      try {
        checked = await app.sourcing.checkStock();
      } catch (e) {
        failed = (e as Error).message;
      }
    }
    const name = projectName();
    // where the house's own footprints lie on the pads (the check held each land against them): the
    // pick-and-place in the house's frame for those parts, so it places them without turning them first
    const placements = Object.assign({}, ...(checked?.lines.map((l) => l.placements ?? {}) ?? [])) as Record<string, HousePlacement>;
    // the BOM in the form the house the parts are sourced for reads; each file says which version
    // wrote it, from which board and when
    const stamp: FabStamp = { version: __APP_VERSION__, board: boardFingerprint(board), date: localTime(new Date()) };
    const files = panel ? panelFabFiles(board, name, app.sourcing.house.id, placements, stamp) : fabFiles(board, name, app.sourcing.house.id, placements, stamp);
    // the files read back and held against the design before they go out: their copper, not the
    // board's, which is what the house builds
    app.flash('Checking the production files against the design…');
    let copper: BoardFilesCheck | null = null;
    let unchecked = '';
    try {
      copper = await checkExport(files.filter((f) => /\.(gbr|drl)$|-filled-vias\.txt$/.test(f.name)), boardNetDesign(board, panel ? board.panel : undefined), board.fab?.limits ?? {});
    } catch (e) {
      unchecked = (e as Error).message;
    }
    // what the files would build has findings (or could not be checked): asked before they go out
    const warning = fabExportWarning(copper, unchecked || null, board, panel);
    if (warning && !(await new Promise<boolean>((answer) => (fabAsk = { ...warning, unchecked: !!unchecked, answer })))) {
      app.flash('Export cancelled: nothing was downloaded');
      return;
    }
    download(new Blob([zip(files) as BlobPart], { type: 'application/zip' }), `${name.replace(/[^\w.-]+/g, '_')}-${panel ? 'panel' : 'fab'}.zip`);
    const stop = checked?.lines.filter(lineBlocks).flatMap((l) => l.refs) ?? [];
    const framed = Object.keys(placements).length;
    const stock = !sourced
      ? ''
      : failed
        ? ` · the parts could not be checked (${failed})`
        : !checked
          ? ' · stock not checked yet (Sourcing)'
          : stop.length
            ? ` · ${stop.length > 6 ? `${stop.length} parts` : stop.join(', ')} stop${stop.length === 1 ? 's' : ''} the order (Sourcing says why)`
            : ` · every part checked at ${app.sourcing.house.name}`;
    const frame = framed ? ` · ${framed} part${framed === 1 ? '' : 's'} placed in ${whose(app.sourcing.house)} own frame` : '';
    const faults = copper?.findings ?? [];
    const net = unchecked
      ? ` · the files could not be checked (${unchecked})`
      : !copper
        ? ''
        : faults.length
          ? ` · the files' copper does not match the design: ${faults[0]!.text}${faults.length > 1 ? `, and ${faults.length - 1} more` : ''}. Tools shows where`
          : ' · the files join every net and no two';
    app.flash(`Exported ${files.length} files${errors ? ` (the board still has ${errors} DRC error${errors > 1 ? 's' : ''})` : ''}${net}${stock}${frame}`, faults.length || unchecked ? 20_000 : undefined);
  }

  /** A moment as ISO 8601 in local time with its offset, as Gerber X2's creation date has it. */
  function localTime(d: Date): string {
    const two = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${off < 0 ? '-' : '+'}${two(off / 60)}:${two(off % 60)}`;
  }

  /** The board and its parts in 3D as a STEP file, for a mechanical CAD program. */
  async function exportStep() {
    if (!b) return;
    // several boards: all of them, where the assembly puts them
    const all = await app.assemblyBoards().catch(() => null);
    // (named after the design, not the board shown: it holds every board)
    const design = app.k?.summary.name && app.k.summary.name !== 'untitled' ? app.k.summary.name : '4k7-board';
    const step = all ? assemblyStep(all.map((x) => ({ b: x.board, name: x.at.name, at: x.at })), design) : boardStep(b, projectName());
    download(new Blob([step.content], { type: 'model/step' }), step.name);
    const without = step.without.length ? ` (no 3D body for ${step.without.join(', ')}: not in the file)` : '';
    app.flash(`Exported ${all ? `the ${all.length} boards` : 'the board'} and ${step.parts} part${step.parts === 1 ? '' : 's'} as STEP${without}`);
  }

  /**
   * The design as a KiCad 10 project (.zip), one way: the board with its footprint library and rules,
   * the schematic with its symbol library, linked to the board, and a README of what does not carry over; several boards a project folder each. See docs/design/kicad-export.md.
   */
  async function exportKicad() {
    if (!b) return;
    const { design, boards } = await app.kicadBoards();
    const name = app.k?.summary.name && app.k.summary.name !== 'untitled' ? app.k.summary.name : '4k7-board';
    const files = kicadProject(design, boards, { version: __APP_VERSION__ }, name);
    download(new Blob([zip(files) as BlobPart], { type: 'application/zip' }), `${name.replace(/[^\w.-]+/g, '_')}-kicad.zip`);
    const bare = boards.filter((x) => !x.view.drawn && x.view.routing !== 'done').map((x) => x.name);
    const unrouted = bare.length ? ` (${boards.length > 1 ? `not routed, so without tracks: ${bare.join(', ')}` : 'not routed: the board has no tracks'})` : '';
    app.flash(`Exported ${boards.length > 1 ? `the ${boards.length} boards as KiCad projects` : 'the board as a KiCad project'}${unrouted}. KiCad fills the pours: press B there. README.txt says what does not carry over`);
  }

  /** Several boards: the parts of all of them and the cables between them in one list, for the user (each board's own BOM is in its fab files). See docs/design/multi-board.md §4. */
  async function exportCombinedBom() {
    const all = await app.assemblyBoards().catch(() => null);
    const cables = await app.cableTable().catch(() => []);
    const design = app.k?.summary.name && app.k.summary.name !== 'untitled' ? app.k.summary.name : '4k7-board';
    const file = all && combinedBom(all.map((x) => ({ name: x.at.name, b: x.board })), design, app.sourcing.house.id, cables);
    if (!file) return;
    download(new Blob([file.content], { type: 'text/csv' }), file.name);
    app.flash(`Exported the parts of the ${all!.length} boards in one BOM`);
  }

  function focus(d: Diagnostic) {
    marker = d.at ?? null;
    app.selectedNet = null;
    app.selection = d.entities.filter((e) => b?.parts.some((p) => p.refdes === e));
  }

  let boardFocus = $state.raw<BoardFocus | null>(null);
  let appliedFocusSeq = 0;
  let appliedNeedsRouted = false;
  const boardHover = $derived.by(() => {
    const h = app.hoverFocus;
    if (!h || h.view === 'schematic' || !shown) return null;
    if (h.board && h.board !== app.shownBoard) return null;
    return resolveBoardFocus(h, shown, app.boardStage);
  });

  $effect(() => {
    const req = app.focusRequest;
    const board = shown;
    const stage = app.boardStage;
    const busy = app.boardBusy;
    const cv = canvas2d;
    if (!req || req.target !== 'lay') {
      boardFocus = null;
      return;
    }
    if (!board || !cv) return;
    if (req.hint.board && req.hint.board !== app.shownBoard) return;
    const fresh = !busy && stage === 'routed' && app.boardCurrent;
    if (req.seq === appliedFocusSeq && (!appliedNeedsRouted || !fresh)) return;
    const res = resolveBoardFocus(req.hint, board, stage);
    appliedFocusSeq = req.seq;
    appliedNeedsRouted = !fresh || !!res?.needsRouted;
    if (!res) {
      boardFocus = null;
      return;
    }
    boardFocus = res;
    for (const l of res.layers) {
      if (!untrack(() => show[l])) show[l] = true;
    }
    const wasHidden = untrack(() => mode !== '2d' || !show2d);
    if (wasHidden) {
      mode = '2d';
      show2d = true;
      void tick().then(() => {
        if (app.focusRequest?.seq === req.seq) canvas2d?.focusBox(res.rect);
      });
    } else {
      cv.focusBox(res.rect);
    }
  });
</script>

<section class="lay" class:nochat={!app.chatOpen}>
  <div class="col chatcol">{#if app.chatOpen}<Chat /><Splitter pane="chat" />{/if}</div>
  <div class="col canvas">
    {#if mode === 'panel' && b?.panel}<div class="stagep"><PanelCanvas board={b} ontabs={(tabs) => app.userEdit('Panel tabs', [{ op: 'set_panel', tabs }])} /></div>
    {:else if mode === 'panel' && b?.parts.length}<div class="blank"><p><b>No panel yet.</b> A panel holds copies of the board in a frame, milled apart except at tabs with mouse bites. Make one in the side panel, or ask the agent.</p></div>{/if}
    {#if mode === '3d' && b}<Board3DView bind:this={view3d} board={b} {assembly} from={assembly && app.shownBoard !== FIRST_BOARD ? null : from2d} onready={() => (show2d = false)} />{/if}
    <div class="stage2d" class:hidden={!show2d || mode === 'panel'}>
    <BoardCanvas
      bind:this={canvas2d}
      board={shown}
      frame={stageFrame}
      {changes}
      show={canvasShow}
      {hotNet}
      selectedNet={app.selectedNet}
      pinNames={names}
      {marker}
      focus={boardFocus}
      hover={boardHover}
      selection={app.selection}
      onselect={(r, add) => app.toggleSelect(r, add)}
      onselectnet={(n, toggle) => app.selectNet(n, toggle)}
      onclear={() => ((marker = null), app.clearSelection())}
      onhovernet={(n) => (hotNet = n)}
      onplace={(ref, x, y, rot) => app.userEdit(`Place ${ref}`, [{ op: 'place', ref, x_mm: x, y_mm: y, rot }])}
      onlock={toggleLock}
      onflip={flip}
      ongraphic={(id, dx, dy) => app.userEdit(`Move ${id}`, [{ op: 'edit_graphic', id, dx_mm: dx, dy_mm: dy }])}
    />
    </div>
    {#if canvasShow.current && mode === '2d' && shown?.current}
      <!-- the heat map's legend: heating at the net's max_current against the allowed rise -->
      <div class="heatkey" aria-label="Current heat map legend">
        <b>Heating vs +{shown.current.riseC} °C</b>
        {#each HEAT as h (h.label)}<span><i style:background={h.colour}></i>{h.label}</span>{/each}
        <span><i class="dash" style:color={HEAT[3].colour}></i>unverified</span>
        <span><i class="dash" style:color={UNKNOWN_COLOUR}></i>unknown</span>
        <span class="note">pours: not solved</span>
      </div>
    {/if}
    <!-- one row: the pending bar goes on a line of its own when the tools leave no room, never under them -->
    <div class="top">
    <!-- only the view on the canvas; the actions are in the side panel -->
    <div class="tools">
      {#if !app.chatOpen}<button class="ib" onclick={() => (app.chatOpen = true)}>⟩ Agent</button>{/if}
      <div class="seg"><button aria-pressed={mode === '2d'} onclick={to2d}>2D</button><button aria-pressed={mode === '3d'} onclick={to3d}>3D</button><button aria-pressed={mode === 'panel'} title="The fabrication panel: copies in a frame, tabs with mouse bites" onclick={toPanel}>Panel</button></div>
      <!-- several boards (add_board): which one the view shows -->
      {#if app.k && app.k.boards.length > 1}<div class="seg boards" role="group" aria-label="Board">{#each app.k.boards as bd (bd.id)}<button aria-pressed={app.shownBoard === bd.id} onclick={() => app.showBoard(bd.id)}>{bd.name}</button>{/each}</div>{/if}
      {#if app.boardBusy && !prog}<span class="busy">updating…</span>{/if}
    </div>
    {#if app.agentStage}
      <!-- what the agent is working on (design_edit stage): the user watches, and stops it to say something -->
      <div class="routing stage" role="status" aria-live="polite">
        <div class="rl">
          <b>Agent</b>
          <span class="trunc">{app.agentStage}</span>
          {#if app.running}<button class="btn stop" onclick={() => app.stop()} title="Stop the agent here. What it has done so far stays as a change for you to review; say what you want different in the chat and it goes on from there.">Stop</button>{/if}
        </div>
        {#if stageFrame}<div class="rs">working on the framed block; stop it to say what you want different</div>{/if}
      </div>
    {/if}
    {#if helper && mode === '2d'}
      <!-- the route helper on drawn copper: the copper it lays shows as it goes; a stop keeps what it found -->
      <div class="routing" role="status" aria-live="polite">
        <div class="rl">
          <b>Route helper</b>
          <span class="trunc">{helper.what}{#if prog} · pass {prog.pass}{prog.grid ? ' · on the grid' : ''} · {prog.done}/{prog.connections} connected · {secs(prog.elapsedMs)}{:else} · starting…{/if}</span>
          <button class="btn stop" onclick={() => app.stopHelper()} title={prog?.bestOpen == null ? 'Stop the route helper. Its first pass has not finished: nothing will be laid.' : 'Stop the route helper and keep the best it has found so far'}>Stop</button>
        </div>
        <div class="bar"><div style="width: {prog ? Math.round((100 * prog.done) / Math.max(1, prog.connections)) : 0}%"></div></div>
        <div class="rs">it goes round the drawn copper and moves none of it; what it lays becomes drawn copper, for the agent to keep or redraw</div>
      </div>
    {:else if prog && mode === '2d'}
      <div class="routing" role="status" aria-live="polite">
        <div class="rl">
          <b>Routing</b>
          <span>pass {prog.pass}{prog.grid ? ' · on the grid' : ''} · {prog.done}/{prog.connections} connections · {secs(prog.elapsedMs)}</span>
          <button class="btn stop" onclick={() => void app.stopRouting()} title={prog.bestOpen === null ? 'Stop routing. The first pass has not finished: nothing will be routed.' : `Stop routing and keep the best pass so far (${prog.bestOpen} connection${prog.bestOpen === 1 ? '' : 's'} open)`}>Stop</button>
        </div>
        <div class="bar"><div style="width: {Math.round((100 * prog.done) / Math.max(1, prog.connections))}%"></div></div>
        {#if prog.bestOpen !== null}<div class="rs">{prog.bestOpen === 0 ? 'done' : prog.grid ? `best pass so far left ${prog.bestOpen} open; now routing on the grid (horizontal on top, vertical on the bottom, vias wherever they help) to get every connection through` : `best pass so far left ${prog.bestOpen} open; trying again, round what blocked them`}</div>{/if}
      </div>
    {/if}
    {#if app.k?.proposal}
      <div class="pend">
        <span class="pulse"></span>
        <span class="trunc"><b>{app.acceptedCount}</b> of {app.pendingCount} changes pending</span>
        <button class="btn pri" disabled={app.running || app.acceptedCount === 0} onclick={() => app.accept()}>Accept</button>
        <button class="btn" disabled={app.running} onclick={() => app.reject()}>Reject</button>
      </div>
    {/if}
    <ComparePanel bar />
    </div>
    {#if b && !b.parts.length}
      <div class="blank"><p><b>No parts yet.</b> Draw the circuit in the schematic (or ask the agent); the board is placed from it automatically.</p></div>
    {/if}
    <div class="status">
      <span class="sp mono">
        {#if b && mode === 'panel' && b.panel}Panel {b.panel.w} × {b.panel.h} mm · {b.panel.settings.cols} × {b.panel.settings.rows} boards of {b.outline.w} × {b.outline.h} mm<span class="dot">·</span>
        {:else if b}{b.outline.w} × {b.outline.h} mm · {b.layers.length} layers<span class="dot">·</span>{/if}
        {#if b?.parts.length}
          <span class:stale={b.routing === 'stale' || b.stopped} class:ok={b.routing === 'done' && !routing && !b.stopped}>{routeLabel}</span>
          {#if b.routing === 'done' && !routing}<span> {b.stats.routed}/{b.stats.nets} nets · {b.stats.vias} vias</span>{#if b.drawn ? b.unrouted.length : b.ratsnest.length}<span class="stale"> · {b.drawn ? `${b.unrouted.length} open` : `${b.ratsnest.length} unrouted`}</span>{/if}{/if}
          <span class="dot">·</span>{nParts} parts<span class="dot">·</span>
        {/if}
        {hotNet ? netName(hotNet) : selectedNet ? selectedNet.name : app.selection.join(' ') || '—'}
      </span>
    </div>
  </div>
  <aside class="col side">
    <Splitter pane="side" />
    <div class="scroll">
      {#if app.comparing}<ComparePanel />{/if}
      {#if b}
        {#if mode === 'panel' && b.parts.length}<PanelSetup panel={b.panel} size={b.outline} onexport={() => exportFab(true)} />{/if}
        {#if selectedPart && mode !== 'panel'}
          <h4>{selectedPart.refdes} <span class="muted mono">{selectedPart.pkg}</span></h4>
          <p class="small mono">x {selectedPart.x} · y {selectedPart.y} mm · {selectedPart.rot}°{selectedPart.componentId.startsWith('hole:') ? '' : ` · ${selectedPart.side} side`}</p>
          <p class="small">
            {#if selectedPart.locked}Locked here{selectedPart.by === 'agent' ? ' by the agent' : ''}.
            {:else if selectedPart.intent}{selectedPart.by === 'agent' ? 'Placed by the agent' : 'Your placement'}{selectedPart.intent.anchor ? `, kept relative to ${selectedPart.intent.anchor} (it follows ${selectedPart.intent.anchor})` : ''}; the placer nudges it only if it must.{selectedPart.by === 'agent' ? ' Move it and it is yours: the agent keeps it there.' : ''}
            {:else}Placed automatically{selectedPart.follows ? `; it belongs with ${selectedPart.follows}${selectedPart.followsPin ? ` (pin ${selectedPart.followsPin})` : ''} and follows it${selectedPart.belongsDeclared ? '' : " (the placer's guess)"}` : selectedPart.belongsDeclared ? '; it stands on its own' : ''}.{/if}
          </p>
          {#if !selectedPart.componentId.startsWith('hole:')}
            <div class="row2">
              <button class="btn" onclick={() => toggleLock(selectedPart.refdes)}>{selectedPart.locked ? 'Unlock' : 'Lock here'}</button>
              <button class="btn" disabled={app.running} title="Mount it on the other side of the board (F)" onclick={() => flip(selectedPart.refdes)}>{selectedPart.side === 'bottom' ? 'To the top side' : 'To the bottom side'}</button>
              {#if selectedPart.locked || selectedPart.intent}<button class="btn" onclick={() => release(selectedPart.refdes)}>Let the placer decide</button>{/if}
            </div>
          {/if}
        {:else if selectedNet && mode !== 'panel'}
          <!-- the selected net on this board: what it joins (a click selects the part) and its copper -->
          <h4>{selectedNet.name} <span class="muted mono">net</span></h4>
          <p class="small mono">{netSummary(selectedNet)}</p>
          <p class="small conn">
            {#each netParts.shown as p (p.ref)}<button class="link mono" title="{p.ref}.{p.pins.join('/')} · {p.value}{padCount(p) ? ` · ${p.pads} pads` : ''}" onclick={() => app.toggleSelect(p.ref, false)}>{pinLabel(p)}</button>{' '}{/each}
            {#if netParts.rest}<span class="muted mono">and {netParts.rest} more: {netParts.kinds}</span>{/if}
          </p>
          {#if netParts.rest}<button class="link" onclick={() => (allPartsOf = selectedNet.id)}>Show all {selectedNet.parts.length} parts</button>
          {:else if selectedNet.parts.length > NET_ROWS}<button class="link" onclick={() => (allPartsOf = null)}>Show fewer</button>{/if}
        {/if}
        <h4><button class="fold" aria-expanded={app.checksOpen} onclick={() => (app.checksOpen = !app.checksOpen)}><span class="chev">{app.checksOpen ? '▾' : '▸'}</span>Checks <span class="tag err">{errors}</span> <span class="tag warn">{warnings}</span></button></h4>
        {#if app.checksOpen}
        {#if !openChecks.length}<p class="muted small">No problems found.</p>{/if}
        <ul class="diags">
          {#each allChecks ? openChecks : openChecks.slice(0, CHECKS_SHOWN) as d, i (i)}
            <li>
              <button class="r" aria-expanded={shownCheck === d.message} onclick={() => { focus(d); showCheck(d.message); }}><span class="tag {d.severity === 'error' ? 'err' : d.severity === 'warning' ? 'warn' : 'info'}">{d.severity[0]!.toUpperCase()}</span><span class="grow" class:clamp={shownCheck !== d.message}>{d.message}</span></button>
              {#if d.entities.length && !d.code.startsWith('FAB.')}<button class="x" title="Not a problem: intended, so this check goes away" aria-label="Mark as not a problem" disabled={app.running} onclick={() => void app.waiveCheck(d)}>✕</button>{/if}
            </li>
          {/each}
        </ul>
        {#if openChecks.length > CHECKS_SHOWN}<button class="more" onclick={() => (allChecks = !allChecks)}>{allChecks ? 'Show fewer' : `Show all ${openChecks.length}`}</button>{/if}
        {#if waivedChecks.length}
          <button class="more" aria-expanded={waivedOpen} onclick={() => (waivedOpen = !waivedOpen)}>{waivedOpen ? 'Hide' : 'Show'} {waivedChecks.length} marked as not a problem</button>
          {#if waivedOpen}
            <ul class="diags">
              {#each waivedChecks as d, i (i)}
                <li>
                  <button class="r" aria-expanded={shownCheck === d.message} onclick={() => { focus(d); showCheck(d.message); }}><span class="tag info">{d.severity[0]!.toUpperCase()}</span><span class="grow muted" class:clamp={shownCheck !== d.message}>{d.message}</span></button>
                  <button class="x" title="Check this again" aria-label="Check this again" disabled={app.running} onclick={() => void app.restoreCheck(d.waivedBy!)}>↺</button>
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
        {/if}
        {#if mode !== 'panel' && b.parts.length}
          <h4>Placement</h4>
          <div class="row2">
            <button class="btn" disabled={app.running} title="A fresh board size (unless you set one) and placement; your placement choices and locked parts stay" onclick={() => void app.userEdit('Propose placement', [{ op: 'propose_placement' }])}>Propose placement</button>
            {#if choices.length}<button class="btn" disabled={app.running} title="Your {choices.length} placement choice{choices.length > 1 ? 's' : ''} go back to the placer; locked parts stay" onclick={releaseAll}>Release choices ({choices.length})</button>{/if}
            {#if mine.length}<button class="btn" disabled={app.running || !!app.k?.proposal} title="Hand the board back to the agent: it keeps the {mine.length} part{mine.length > 1 ? 's' : ''} you placed, arranges the rest round them, decides the planes and routes" onclick={continueLayout}>Continue layout ✦</button>{/if}
          </div>
          <!-- who lays the copper: the router, or the agent (drawn copper, docs/design/layout.md §9) -->
          <h4>Copper</h4>
          {#if b.drawn}
            <p class="small">Drawn copper, the agent's: {plural(b.drawn.tracks.length, 'track')}, {plural(b.drawn.vias.length, 'via')}{#if helperCopper} ({helperCopper} laid by the route helper){/if}{#if b.unrouted.length}, <span class="stale">{plural(b.unrouted.length, 'connection')} open</span>{/if}. The router lays nothing unless asked (Route open). A part you move takes the copper by it along; nothing else moves.</p>
            <div class="row2">
              <button class="btn" class:pri={!!b.unrouted.length} disabled={app.running || !!prog || !!helper || !b.unrouted.length || !!app.k?.proposal} title={b.unrouted.length ? `The route helper finds paths for the ${plural(b.unrouted.length, 'open connection')} round the drawn copper (it moves none of it) and adds them as drawn copper` : 'Every connection is drawn'} onclick={() => void app.routeOpen()}>Route open{b.unrouted.length ? ` (${b.unrouted.length})` : ''}</button>
              {#if b.unrouted.length && app.chatOpen}<button class="btn" disabled={app.running || !!helper} title="Ask the agent to lay the copper: the paths that matter first, the route helper for the rest" onclick={() => app.askToDraw()}>Draw it ✦</button>{/if}
              {#if helperCopper}<button class="btn" disabled={app.running || !!prog || !!helper || !!app.k?.proposal} title="Take up the {helperCopper} tracks and vias the route helper laid (or that came from the router) and lay them again round the agent's own copper, which stays: when the helper's copper is in the way of the open connections" onclick={() => void app.routeOpen(true)}>Redo the helper's copper</button>{/if}
              <button class="btn" disabled={app.running || !!helper || !!app.k?.proposal} title="The router lays the copper again; the drawn copper is dropped (Undo brings it back)" onclick={() => void app.setCopperMode('router')}>Back to the router</button>
            </div>
          {:else}
            <p class="small">Laid by the router{b.routing === 'done' ? '' : ' (Route)'}. Or the agent draws every track and via itself, with the router as a helper on request.</p>
            <div class="row2">
              <button class="btn" class:pri={b.routing !== 'done' || b.stopped} disabled={app.running || !!prog || (b.routing === 'done' && !b.stopped)} title="Route the board as it is placed now (the last step)" onclick={() => void app.userEdit('Route', [{ op: 'route' }])}>{b.routing === 'stale' || b.stopped ? 'Route again' : 'Route'}</button>
              {#if routedNow}<button class="btn" disabled={app.running || !!prog || !!app.k?.proposal} title="The agent's copper from now on, starting from this routing: it reworks what it wants" onclick={() => void app.setCopperMode('drawn', true)}>Agent draws: from this routing</button>{/if}
              <button class="btn" disabled={app.running || !!prog || !!app.k?.proposal} title="The agent's copper from now on, starting from an empty board" onclick={() => void app.setCopperMode('drawn', false)}>Agent draws{routedNow ? ': from scratch' : ''}</button>
            </div>
          {/if}
        {/if}
        {#if mode !== 'panel'}
        <h4>Layers</h4>
        <ul class="layers">
          {#each layerNames as [key, label] (key)}
            <li><label><input type="checkbox" bind:checked={show[key]} /><span class="sw {key.replace('.', '')}"></span>{label}</label></li>
          {/each}
          <!-- on by itself while a current finding is open; the user's switch holds for the session -->
          <li><label title="Power copper coloured by its heating at the net's max_current, against the allowed rise (on while a current finding is open)"><input type="checkbox" checked={currentOn} onchange={(e) => (app.currentOverlay = e.currentTarget.checked)} /><span class="sw current"></span>Current · heat map</label></li>
          {#if pending || app.comparing}
            <!-- on by itself while a changeset is pending or a comparison is open; the user's switch holds for the session -->
            <li><label title="{pending ? 'The pending changeset on the board, before Accept' : `The board as it is now against ${app.comparing?.label}`}: added parts and copper green, removed red (dashed, where they were), moved and changed amber, with an arrow from the old place"><input type="checkbox" checked={changesOn} onchange={(e) => (app.changesLayer = e.currentTarget.checked)} /><span class="sw changes"></span>Changes · {pending ? 'pending' : 'compared'}</label></li>
          {/if}
        </ul>
        {/if}
        <FabRules rules={b.rules} fab={b.fab} layers={b.layers.length as 2 | 4} />
        {#if b.parts.length}<Sourcing />{/if}
        <h4>Files</h4>
        {#if b.parts.length}
          <div class="row2">
            <button class="btn" title="Gerber (copper, mask, paste, silkscreen, outline), Excellon drill, the netlist for the house's electrical test (IPC-D-356A), BOM (in {whose(app.sourcing.house)} form) and pick-and-place as a .zip; the files are read back and their copper held against the design first{errors ? `. The board has ${errors} error${errors > 1 ? 's' : ''}: the files would not make a working board` : ''}" onclick={() => exportFab()}>Fab files ⤓</button>
            {#if app.k && app.k.boards.length > 1}<button class="btn" title="The parts of every board in one list (.csv), in {whose(app.sourcing.house)} BOM columns with a Boards column giving each board's quantity: for buying and reading, not for upload (the house takes each board's own BOM, in its Fab files)" onclick={exportCombinedBom}>Combined BOM ⤓</button>{/if}
            <!-- (the panel view has its own Panel files button) -->
            {#if b.panel && mode !== 'panel'}<button class="btn" title="The {b.panel.settings.cols} × {b.panel.settings.rows} panel ({b.panel.w} × {b.panel.h} mm): Gerber, drill with the mouse bites and tooling holes, the netlist (IPC-D-356A), BOM and pick-and-place of every copy, as a .zip{errors ? `. The board has ${errors} error${errors > 1 ? 's' : ''}` : ''}" onclick={() => exportFab(true)}>Panel files ⤓</button>{/if}
            <button class="btn" title="The board and its parts in 3D as a STEP file (.step), for a mechanical CAD program: the outline with its holes and cutouts, and every part body, named by designator" onclick={exportStep}>STEP ⤓</button>
            <button class="btn" title="The design as a KiCad 10 project (.zip): the board with its footprints, design rules and net classes, the schematic with its symbols, linked to the board, and a README of what does not carry over (KiCad fills the pours; 4k7's checks, the enclosure and 3D models stay here). One way: changes in KiCad do not come back. Several boards: a project folder each" onclick={exportKicad}>KiCad project (.zip) ⤓</button>
          </div>
        {/if}
        <div class="row2 doc">
          <button class="btn" onclick={() => app.designDocument()} disabled={!b.parts.length || app.docBusy} title="The functional blocks described, each with its schematic and its place on the board, then layout, assembly drawing, BOM and schematic">{app.docBusy ? 'Preparing…' : 'Design document (print / PDF)'}</button>
          <button class="btn" onclick={() => app.designDocument(true)} disabled={!b.parts.length || app.docBusy} title="The design document as one HTML file named after the project, its pictures inside: open it in any browser to read or print it">Download ⤓</button>
        </div>
        <p class="small muted">
          {#if desc}{desc.blocks.length} block{desc.blocks.length === 1 ? '' : 's'} described{#if desc.undescribed.length}, <span class="stale">{desc.undescribed.length} part{desc.undescribed.length === 1 ? '' : 's'} in none</span>{/if}.
          {:else}No description yet. Ask the agent to describe the design.{/if}
        </p>
      {/if}
    </div>
  </aside>
</section>

<dialog class="fabask" bind:this={fabDialog} onclose={() => answerFab(false)} aria-labelledby="fabask-title">
  {#if fabAsk}
    <h3 id="fabask-title">{fabAsk.unchecked ? 'The production files could not be checked' : 'The production files have problems'}</h3>
    <p class="small muted">{fabAsk.unchecked ? 'Read back before the download, the files gave no answer.' : 'Read back before the download, the files would build this:'}</p>
    <ul class="lines">{#each fabAsk.lines as l, i (i)}<li>{l}</li>{/each}</ul>
    <ul class="advice">{#each fabAsk.advice as a, i (i)}<li>{a}</li>{/each}</ul>
    <div class="row2 end"><button class="btn" onclick={() => answerFab(false)}>Cancel</button><button class="btn pri" onclick={() => answerFab(true)}>Export anyway</button></div>
  {/if}
</dialog>

<style>
  .ok { color: var(--ok); }
  .stale { color: var(--warn); }
  .row2 { display: flex; gap: 6px; flex-wrap: wrap; }
  .lay { display: grid; grid-template-columns: var(--chat-col) minmax(0, 1fr) var(--side-col); gap: 1px; background: var(--line); height: 100%; min-height: 0; }
  .lay.nochat { grid-template-columns: 0 minmax(0, 1fr) var(--side-col); }
  .col { position: relative; background: var(--panel); min-height: 0; min-width: 0; display: flex; flex-direction: column; }
  .canvas { position: relative; background: var(--canvas); }
  .top { position: absolute; top: 8px; left: 8px; right: 8px; z-index: 2; display: flex; flex-wrap: wrap; gap: 6px; align-items: flex-start; pointer-events: none; }
  .top > * { pointer-events: auto; }
  .tools { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .stage2d { position: absolute; inset: 0; }
  .stage2d.hidden { visibility: hidden; }
  .stagep { position: absolute; inset: 0; }
  .seg { display: inline-flex; }
  .seg button { border: 1px solid var(--line-2); background: var(--panel); color: var(--txt-2); padding: 2px 10px; font-size: 12px; cursor: pointer; }
  .seg button:first-child { border-radius: 6px 0 0 6px; }
  .seg button:last-child { border-radius: 0 6px 6px 0; border-left: 0; }
  .seg button[aria-pressed='true'] { background: var(--accent-soft); color: var(--accent-txt); }
  .seg.boards button + button { border-left: 0; }
  .routing { flex-basis: 100%; max-width: 420px; margin: 0 auto; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 6px 10px; box-shadow: var(--shadow); font-size: 12px; }
  .routing .rl { display: flex; gap: 8px; align-items: baseline; }
  .routing .rl span { color: var(--txt-2); font-variant-numeric: tabular-nums; }
  .routing .stop { margin-left: auto; padding: 1px 10px; font-size: 12px; }
  .routing .bar { height: 4px; margin-top: 5px; border-radius: 2px; background: var(--line); overflow: hidden; }
  .routing .bar > div { height: 100%; background: var(--accent); transition: width 0.2s; }
  .routing .rs { margin-top: 4px; font-size: 11px; color: var(--txt-3); }
  .routing.stage { border-color: var(--accent); }
  .routing.stage .trunc { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt); }
  .busy { font-size: 11px; color: var(--txt-3); background: var(--panel); padding: 2px 8px; border-radius: 10px; border: 1px solid var(--line); }
  .pend { display: flex; gap: 6px; align-items: center; margin: 0 auto; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 4px 6px 4px 10px; box-shadow: var(--shadow); font-size: 12px; max-width: calc(100% - 24px); }
  .pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--warn); flex: none; }
  .blank { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; }
  .blank p { max-width: 360px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; color: var(--txt-2); }
  .status { position: absolute; bottom: 0; left: 0; right: 0; display: flex; gap: 10px; padding: 3px 10px; font-size: 11px; color: var(--txt-3); background: color-mix(in srgb, var(--panel) 85%, transparent); border-top: 1px solid var(--line); }
  .status .sp { margin-left: auto; flex: none; white-space: nowrap; }
  .status .dot { margin: 0 4px; }
  .side .scroll { padding: 8px 10px; }
  h4 { margin: 12px 0 4px; font-size: 12px; display: flex; gap: 4px; align-items: center; }
  .small { font-size: 11.5px; margin: 2px 0 6px; }
  .conn { display: flex; flex-wrap: wrap; gap: 2px 8px; max-height: 160px; overflow: auto; }
  .link { border: 0; background: none; padding: 0; color: var(--accent-txt); cursor: pointer; font-size: 11px; }
  .link:hover { text-decoration: underline; }
  .wide { width: 100%; margin: 2px 0 4px; }
  .doc { margin: 2px 0 4px; }
  .doc .btn:first-child { flex: 1; }
  .row2 + .doc { margin-top: 6px; }
  .clamp { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .fold { display: flex; gap: 4px; align-items: center; border: 0; background: none; padding: 0; font: inherit; font-weight: inherit; color: inherit; cursor: pointer; }
  .chev { width: 10px; color: var(--txt-3); }
  .more { border: 0; background: none; color: var(--accent-txt); font-size: 11.5px; padding: 2px; cursor: pointer; }
  .diags, .layers { list-style: none; margin: 0; padding: 0; }
  .diags .r { display: flex; gap: 6px; align-items: flex-start; text-align: left; border: 0; background: none; padding: 3px 2px; font-size: 12px; color: var(--txt-2); cursor: pointer; border-radius: 4px; }
  .diags .r:hover { background: var(--hover); }
  .diags li { display: flex; align-items: flex-start; }
  .diags .r { flex: 1; min-width: 0; }
  .diags .x { border: 0; background: none; color: var(--txt-3); font-size: 12px; padding: 3px 5px; cursor: pointer; border-radius: 4px; }
  .diags .x:hover:not(:disabled) { background: var(--hover); color: var(--txt); }
  .layers label { display: flex; gap: 6px; align-items: center; font-size: 12px; padding: 2px 0; cursor: pointer; }
  .sw { width: 12px; height: 12px; border-radius: 3px; display: inline-block; background: var(--line-2); }
  .sw.board { background: #0f2a22; border: 1px solid var(--line-2); }
  .sw.FCu { background: #c9463d; }
  .sw.BCu { background: #3f7fd6; }
  .sw.In1Cu { background: #c9a13d; }
  .sw.In2Cu { background: #8e5cd6; }
  .sw.silk { background: #e9ecef; }
  .sw.courtyard { background: #d65db1; }
  .sw.ratsnest { background: #9aa3ad; }
  .sw.dims { background: #7fdcb4; }
  .sw.changes { background: linear-gradient(90deg, var(--ok) 33%, var(--warn) 33% 67%, var(--err) 67%); }
  .sw.current { background: linear-gradient(90deg, #3987e5, #3fb39a, #e8d04a, #f5902a, #e0303c); }
  .heatkey { position: absolute; left: 10px; bottom: 30px; z-index: 2; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; max-width: 60%; padding: 5px 8px; border-radius: 6px; background: color-mix(in srgb, var(--panel) 90%, transparent); border: 1px solid var(--line-2); font-size: 11px; color: var(--txt-2); pointer-events: none; }
  .heatkey b { color: var(--txt); font-weight: 600; }
  .heatkey span { display: inline-flex; gap: 4px; align-items: center; }
  .heatkey i { width: 14px; height: 4px; border-radius: 2px; display: inline-block; }
  .heatkey i.dash { background: repeating-linear-gradient(90deg, currentColor 0 4px, transparent 4px 7px); }
  .heatkey .note { color: var(--txt-3); }
  .fabask { width: min(560px, calc(100vw - 32px)); background: var(--panel); color: var(--txt); border: 1px solid var(--line-2); border-radius: 9px; box-shadow: 0 8px 28px rgb(0 0 0 / .35); padding: 14px 16px; font-size: 12px; }
  .fabask::backdrop { background: rgb(0 0 0 / .3); }
  .fabask h3 { margin: 0 0 4px; font-size: 14px; color: var(--warn); }
  .fabask ul { margin: 8px 0; padding-left: 18px; }
  .fabask .lines { max-height: 40vh; overflow: auto; font-family: var(--mono); font-size: 11px; }
  .fabask .advice { color: var(--txt-2); }
  .row2.end { justify-content: flex-end; }
  .sw.placement { background: linear-gradient(90deg, #6fb5ff 50%, #f0a03c 50%); }
  @media (max-width: 900px) {
    .lay, .lay.nochat { grid-template-columns: minmax(0, 1fr); grid-template-rows: 60% 40%; }
    .chatcol { display: none; }
  }
</style>
