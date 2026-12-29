<script lang="ts">
  import { boardPolygon, bodyOutline, cutoutPolygon, trackPieces, zonePath, type BoardView, type CopperLayer, type Rect } from '@4k7/schema';
  import { Dropped, SvgView, linePath as path, pastDrag, plainKey, points, polyPath, type Pan } from '../canvas.svelte.ts';
  import { boardDimensions, dimPaths } from '../dimensions.ts';
  import { boardNet, listParts, padCount, pinLabel } from '../boardNet.ts';
  import { currentLayer } from '../currentMap.ts';
  import { glowShape, trackShape } from '../trackShape.ts';
  import { arrowHead, type DiffLayer } from '../diffLayer.ts';
  import type { BoardFocus } from '../focus.ts';
  import type { TopView } from '../three-body.ts';

  /** 2D board view (mm, top view): outline, pads, tracks, vias, silkscreen, ratsnest, dimensions. */
  interface Props {
    board: BoardView | null;
    show: Record<string, boolean>;
    selection?: string[];
    hotNet?: string | null;
    /** The net selected (here or in the schematic): lit with a glow until another is, or none. */
    selectedNet?: string | null;
    /** Pin names by "refdes.number" (the schematic's), for the hover card. */
    pinNames?: Map<string, string>;
    marker?: { x: number; y: number } | null;
    /** Active focus highlight from a changeset or ledger item. */
    focus?: BoardFocus | null;
    /** Gentle hover highlight from a changeset or ledger row. */
    hover?: BoardFocus | null;
    /** The functional block the agent is working on (LayoutView stageFrame): a dashed frame with its title. */
    frame?: { title: string; x: number; y: number; w: number; h: number } | null;
    /** The Changes layer (diffLayer.ts): a pending changeset's marks on this board, or none. */
    changes?: DiffLayer | null;
    onselect?: (refdes: string, additive: boolean) => void;
    onclear?: () => void;
    onhovernet?: (netId: string | null) => void;
    /** A click on a track, via or open connection clear of the parts (toggle), or a double click on any copper of a net, a pad too. */
    onselectnet?: (netId: string, toggle: boolean) => void;
    /** Drag or rotate a part: the user's choice for it (the place op). A drag keeps the rotation. Says whether the edit went through. */
    onplace?: (refdes: string, x: number, y: number, rot?: number) => Promise<boolean>;
    /** L on a selected part: lock it where it is, or unlock it. */
    onlock?: (refdes: string) => void;
    /** F on a selected part: flip it to the other side of the board. */
    onflip?: (refdes: string) => void;
    /** A silkscreen graphic dragged by dx, dy (mm). Says whether the edit went through. */
    ongraphic?: (id: string, dx: number, dy: number) => Promise<boolean>;
  }
  let { board, show, selection = [], hotNet = null, selectedNet = null, pinNames, marker = null, focus = null, hover = null, frame = null, changes = null, onselect, onclear, onhovernet, onselectnet, onplace, onlock, onflip, ongraphic }: Props = $props();

  /* dragging a silkscreen graphic: like a part, it stays where it was dropped until the board shows it there */
  let gfxDrag = $state<{ id: string; at: { x: number; y: number }; sx: number; sy: number; dx: number; dy: number; moved: boolean } | null>(null);
  const gfxDropped = new Dropped<{ id: string; x0: number; y0: number; dx: number; dy: number }>();
  const gfxStill = (id: string) => {
    const g = board?.graphics?.find((x) => x.id === id);
    const d = gfxDropped.value;
    return !!g && !!d && Math.abs(g.bounds[0] - d.x0) < 1e-6 && Math.abs(g.bounds[1] - d.y0) < 1e-6;
  };
  $effect(() => {
    if (gfxDropped.value && !gfxStill(gfxDropped.value.id)) gfxDropped.clear();
  });
  const gfxOffset = (id: string) => (gfxDrag?.id === id ? gfxDrag : gfxDropped.value?.id === id && gfxStill(id) ? gfxDropped.value : null);

  /** The board outline (rounded corners) and its milled cutouts. */
  const outlinePath = $derived(board ? polyPath(boardPolygon(board.shape ? board : { ...board, cornerRadius: board.cornerRadius || 0.5 })) : '');
  const cutoutPaths = $derived(board ? board.cutouts.map((c) => polyPath(cutoutPolygon(c))) : []);
  /*
   * Keep-outs: the area, hatched with plain lines clipped to it (a pattern fill would not survive the
   * PNG snapshot the agent looks at), and its label. Shown with the copper layers they hold on. Not
   * artwork: the fab files only show the cleared pours.
   */
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const keepouts = $derived(
    (board?.keepouts ?? []).filter((k) => k.layers.some((l) => show[l])).map((k) => {
      const [x0, y0, x1, y1] = k.bounds;
      const step = Math.max(0.8, (x1 - x0 + (y1 - y0)) / 60);
      let hatch = '';
      for (let c = x0 - y1; c <= x1 - y0; c += step) hatch += `M${r2(c + y0)} ${r2(y0)}L${r2(c + y1)} ${r2(y1)}`;
      const font = Math.min(1.2, Math.max(0.5, Math.min(x1 - x0, y1 - y0) / 7));
      const fits = x1 - x0 > 6 * font;
      const layers = k.layers.length === board!.layers.length ? '' : ` on ${k.layers.map((l) => l.replace('.Cu', '')).join(' ')}`;
      return { k, d: polyPath(k.poly), hatch, font, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, fits, title: `${k.id}${k.name ? ` · ${k.name}` : ''}`, what: `no ${k.forbid.join(', ')}${layers}` };
    }),
  );
  /** The Dimensions layer: the board's size and its mounting holes' positions and diameters. */
  const dimensions = $derived(board ? boardDimensions(board) : null);

  /** Part being dragged: offset in mm, snapped to 0.1 mm, from when the press has become a drag (`at`: where it began on screen). */
  let partDrag = $state<{ ref: string; at: { x: number; y: number }; sx: number; sy: number; dx: number; dy: number; moved: boolean } | null>(null);
  const snap = (v: number) => Math.round(v * 10) / 10;
  /**
   * A part just dropped: shown where it was dropped until a board arrives in which it has moved
   * (boards computed before the edit may still come in).
   */
  const dropped = new Dropped<{ ref: string; fromX: number; fromY: number; dx: number; dy: number }>();
  const stillAtOld = (ref: string) => {
    const p = board?.parts.find((x) => x.refdes === ref);
    const d = dropped.value;
    return !!p && !!d && Math.abs(p.x - d.fromX) < 1e-6 && Math.abs(p.y - d.fromY) < 1e-6;
  };
  $effect(() => {
    // the part has moved in the board: the drop is done
    if (dropped.value && !stillAtOld(dropped.value.ref)) dropped.clear();
  });
  const offset = (ref: string) => (partDrag?.ref === ref ? partDrag : dropped.value?.ref === ref && stillAtOld(ref) ? dropped.value : null);

  const view = new SvgView({ x: -2, y: -2, w: 40, h: 30 }, 2, 2000);
  let cw = $state(0);
  let ch = $state(0);
  /** One screen pixel in mm, so markers keep their size at any zoom. */
  const px = $derived(cw && ch ? 1 / Math.min(cw / view.vb.w, ch / view.vb.h) : view.vb.w / 800);
  /** How a part got where it is: the placer's, the user's choice, the agent's, or locked. */
  const stateOf = (p: BoardView['parts'][number]) => (p.locked ? 'locked' : p.intent ? (p.by === 'agent' ? 'agent' : 'choice') : 'free');
  const markTitle = (p: BoardView['parts'][number]) =>
    `${p.locked ? `Locked here${p.by === 'agent' ? ' by the agent' : ''}` : p.by === 'agent' ? 'Placed by the agent' : 'Your placement'}${!p.locked && p.intent?.anchor ? `, kept relative to ${p.intent.anchor}` : ''}`;
  const centreOf = (ref: string) => board?.parts.find((x) => x.refdes === ref);
  let fittedFor = '';
  /** The parts not placed yet (park): the box of their rows beside the board. See docs/design/layout.md §18. */
  const parkedBox = $derived.by(() => {
    const off = board?.parts.filter((p) => p.parked) ?? [];
    if (!off.length) return null;
    const x0 = Math.min(...off.map((p) => p.courtyard.x));
    const y0 = Math.min(...off.map((p) => p.courtyard.y));
    return { x: x0, y: y0, w: Math.max(...off.map((p) => p.courtyard.x + p.courtyard.w)) - x0, h: Math.max(...off.map((p) => p.courtyard.y + p.courtyard.h)) - y0, n: off.length };
  });
  /** A point beside the board (in the parked rows): an open connection to a part not placed yet is drawn faint. */
  const beside = (x: number, y: number) => !!board && (x < 0 || y < 0 || x > board.outline.w || y > board.outline.h);
  /** The board with the parked rows: what the whole view shows. */
  const fitKey = () => `${board!.outline.w}x${board!.outline.h}${parkedBox ? `+${Math.round(parkedBox.w)}x${Math.round(parkedBox.h)}` : ''}`;

  function fit() {
    if (!board) return;
    // room around the board for the dimensions (shown or not, so turning them on does not move the view)
    const m = Math.max(Math.max(board.outline.w, board.outline.h) * 0.08 + 2, (dimensions?.extent ?? 0) + 1);
    const x1 = Math.max(board.outline.w, parkedBox ? parkedBox.x + parkedBox.w : 0);
    const y1 = Math.max(board.outline.h, parkedBox ? parkedBox.y + parkedBox.h : 0);
    const x0 = Math.min(0, parkedBox?.x ?? 0);
    const y0 = Math.min(0, parkedBox?.y ?? 0);
    view.vb = { x: x0 - m, y: y0 - m, w: x1 - x0 + 2 * m, h: y1 - y0 + 2 * m };
  }

  $effect(() => {
    if (!board) return;
    const key = fitKey();
    if (key !== fittedFor && !view.userMoved) {
      fittedFor = key;
      fit();
    }
  });

  /** The area shown (for the 3D view to start from): centre and visible height, mm. */
  export function getView(): TopView {
    const { vb } = view;
    const aspect = view.aspect();
    // the view box is fitted into the element ("meet"): the visible height is the view box's, or more
    const visH = aspect > vb.w / vb.h ? vb.h : vb.w / aspect;
    return { cx: vb.x + vb.w / 2, cy: vb.y + vb.h / 2, visH };
  }
  /** The area on screen, in board coordinates (mm). */
  export function getVisibleRect(): { x: number; y: number; w: number; h: number } | null {
    return view.visibleRect();
  }
  /** Show this area (coming back from the 3D view). */
  export function setView(v: TopView) {
    const aspect = view.aspect();
    view.vb = { x: v.cx - (v.visH * aspect) / 2, y: v.cy - v.visH / 2, w: v.visH * aspect, h: v.visH };
    view.userMoved = true;
  }
  /** Zoom & centre on `rect` (mm), or fit the whole board when null. */
  export function focusBox(rect: Rect | null) {
    if (!board) return;
    fittedFor = fitKey();
    if (!rect) {
      view.userMoved = false;
      fit();
      return;
    }
    view.fitRect(rect);
  }

  /** Bottom-side parts are drawn first, so the top side lies over them. */
  const partsInOrder = $derived(board ? [...board.parts.filter((p) => p.side === 'bottom'), ...board.parts.filter((p) => p.side !== 'bottom')] : []);
  /**
   * The part under the pointer; of parts stacked on opposite sides the smallest (a cap under its
   * IC can be picked, the IC anywhere else).
   */
  function refAt(e: { clientX: number; clientY: number; target?: EventTarget | null }): string | null {
    const area = (ref: string) => {
      const c = board?.parts.find((p) => p.refdes === ref)?.courtyard;
      return c ? c.w * c.h : Infinity;
    };
    const refs = document.elementsFromPoint(e.clientX, e.clientY).flatMap((el) => (view.svg?.contains(el) ? [el.closest('[data-ref]')?.getAttribute('data-ref')] : [])).filter((r): r is string => !!r);
    if (!refs.length) return (e.target as Element | null)?.closest('[data-ref]')?.getAttribute('data-ref') ?? null;
    return refs.reduce((a, r) => (area(r) < area(a) ? r : a));
  }
  /**
   * What under the pointer has a net: the topmost pad, track or via, else an open connection's line
   * (those lie over everything and end on the pads: the copper under one comes first).
   */
  function netElAt(e: { clientX: number; clientY: number; target?: EventTarget | null }): Element | null {
    const top = (e.target as Element | null)?.closest?.('[data-net]') ?? null;
    // (a pointer event names what it is on: only under a line, or without a target, is the stack looked through)
    if (e.target && !top?.classList.contains('rats')) return top;
    let line: Element | null = top;
    for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
      const hit = view.svg?.contains(el) ? el.closest('[data-net]') : null;
      if (hit && !hit.classList.contains('rats')) return hit;
      line ??= hit;
    }
    return line;
  }

  /*
   * The hover card: resting the pointer on a net's copper says which net it is and the parts it
   * joins, with the copper's own line (its id, to name it to the agent) and how to select the net.
   * It stays while the pointer is on that net. See docs/design/ui.md §4.
   */
  const TIP_MS = 600;
  const TIP_ROWS = 8;
  let tip = $state<{ net: string; x: number; y: number; own: string | null; how: 'Click' | 'Double-click' } | null>(null);
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  function hideTip() {
    clearTimeout(tipTimer);
    tip = null;
  }
  function restTip(e: PointerEvent, el: Element | null) {
    const net = el?.getAttribute('data-net') ?? null;
    if (tip && tip.net === net) return;
    hideTip();
    if (!net) return;
    const at = { clientX: e.clientX, clientY: e.clientY };
    const own = el!.getAttribute('data-tip');
    // (on a part a click is the part's: its net takes a double click)
    tipTimer = setTimeout(() => (tip = { net, x: at.clientX, y: at.clientY, own, how: refAt(at) ? 'Double-click' : 'Click' }), TIP_MS);
  }
  $effect(() => () => clearTimeout(tipTimer));
  const tipNet = $derived(tip && board ? boardNet(board, tip.net, pinNames) : null);
  const tipParts = $derived(listParts(tipNet?.parts ?? [], TIP_ROWS));
  /** Where the card goes: below right of the pointer, or on the other side near the window's edge. */
  const tipPlace = $derived.by(() => {
    if (!tip) return '';
    const right = tip.x > window.innerWidth - 300;
    const up = tip.y > window.innerHeight - 260;
    return `${right ? `right:${window.innerWidth - tip.x + 12}px` : `left:${tip.x + 14}px`};${up ? `bottom:${window.innerHeight - tip.y + 12}px` : `top:${tip.y + 16}px`}`;
  });

  let drag: (Pan & { ref: string | null; net: string | null }) | null = null;
  function onpointerdown(e: PointerEvent) {
    if (e.button !== 0 && e.button !== 1) return;
    hideTip();
    const at = e.button === 0 ? refAt(e) : null;
    const ref = onplace ? at : null;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    if (ref) {
      const p = view.toSvg(e);
      partDrag = { ref, at: { x: e.clientX, y: e.clientY }, sx: p.x, sy: p.y, dx: 0, dy: 0, moved: false };
      return;
    }
    const gfx = e.button === 0 && ongraphic ? (e.target as Element).closest('[data-gfx]')?.getAttribute('data-gfx') : null;
    if (gfx) {
      const p = view.toSvg(e);
      gfxDrag = { id: gfx, at: { x: e.clientX, y: e.clientY }, sx: p.x, sy: p.y, dx: 0, dy: 0, moved: false };
      return;
    }
    // (a press on copper clear of the parts: a click there selects its net)
    const net = e.button === 0 && !at ? (netElAt(e)?.getAttribute('data-net') ?? null) : null;
    drag = { ...view.panStart(e), ref: at, net };
  }
  function onpointermove(e: PointerEvent) {
    // (a click's wobble is no drag, whatever the zoom: a pixel can be more than the grid)
    const held = gfxDrag ?? partDrag;
    if (held) {
      if (pastDrag(held.at, e)) held.moved = true;
      if (held.moved) {
        const p = view.toSvg(e);
        held.dx = snap(p.x - held.sx);
        held.dy = snap(p.y - held.sy);
      }
      return;
    }
    if (!drag || !view.svg) {
      const el = netElAt(e);
      onhovernet?.(el?.getAttribute('data-net') ?? null);
      restTip(e, el);
      return;
    }
    view.panTo(drag, e);
  }
  function onpointerup(e: PointerEvent) {
    if (gfxDrag) {
      const d = gfxDrag;
      gfxDrag = null;
      const g = board?.graphics?.find((x) => x.id === d.id);
      if (d.moved && (d.dx || d.dy) && g) gfxDropped.show({ id: d.id, x0: g.bounds[0], y0: g.bounds[1], dx: d.dx, dy: d.dy }, ongraphic?.(d.id, d.dx, d.dy));
      return;
    }
    if (partDrag) {
      const d = partDrag;
      partDrag = null;
      const part = board?.parts.find((p) => p.refdes === d.ref);
      if (d.moved && (d.dx || d.dy) && part && board) dropped.show({ ref: d.ref, fromX: part.x, fromY: part.y, dx: d.dx, dy: d.dy }, onplace?.(d.ref, Math.round((part.x + d.dx) * 1000) / 1000, Math.round((part.y + d.dy) * 1000) / 1000));
      else onselect?.(d.ref, e.shiftKey || e.metaKey || e.ctrlKey);
      return;
    }
    if (drag && !drag.moved) {
      if (drag.ref) onselect?.(drag.ref, e.shiftKey || e.metaKey || e.ctrlKey);
      else if (drag.net && onselectnet) onselectnet(drag.net, true);
      else onclear?.();
    }
    drag = null;
  }
  /** A double click on copper selects its net, on a pad too (its two clicks selected the part and let it go again). */
  function ondblclick(e: MouseEvent) {
    // (the click's target is the canvas, which held the pointer: what lies under it is looked up)
    const net = netElAt({ clientX: e.clientX, clientY: e.clientY })?.getAttribute('data-net');
    if (net) onselectnet?.(net, false);
  }

  function onkeydown(e: KeyboardEvent) {
    if (!plainKey(e)) return;
    if ((e.key === 'r' || e.key === 'R') && selection.length === 1 && onplace) {
      const part = board?.parts.find((p) => p.refdes === selection[0]);
      if (!part) return;
      e.preventDefault();
      void onplace(part.refdes, part.x, part.y, (part.rot + 90) % 360);
    }
    if ((e.key === 'f' || e.key === 'F') && selection.length === 1 && onflip) {
      e.preventDefault();
      onflip(selection[0]!);
    }
    if ((e.key === 'l' || e.key === 'L') && selection.length === 1 && onlock) {
      e.preventDefault();
      onlock(selection[0]!);
    }
  }

  const LAYER_CLASS: Record<CopperLayer, string> = { 'F.Cu': 'fcu', 'In1.Cu': 'in1', 'In2.Cu': 'in2', 'B.Cu': 'bcu' };
  /** Draw bottom first so the top layer is on top. */
  const order: CopperLayer[] = ['B.Cu', 'In2.Cu', 'In1.Cu', 'F.Cu'];
  const anyCopper = $derived(order.some((l) => show[l]));
  const tracksOn = (l: CopperLayer) => board?.tracks.filter((t) => t.layer === l) ?? [];
  /** Each pour's copper as one path (thousands of points: built once per board, not on every frame). */
  const zonePaths = $derived(new Map(board?.zones.map((z) => [z, zonePath(z)])));
  /**
   * The current heat map (show.current): power copper recoloured by its estimated heating against
   * the allowed rise, the rest dimmed (currentMap.ts; the kernel's current check, BoardView.current).
   */
  const heat = $derived(show.current && board ? currentLayer(board) : null);
  /** Drawn copper's id (t3, v1): in the hover card, so the user can name it to the agent. */
  const copperId = (x: object) => (x as { id?: string }).id;
  /** The nets lit: under the pointer, selected, or of a changeset or ledger row. */
  const lit = $derived(new Set([hotNet, selectedNet, focus?.netId, hover?.netId].filter((n): n is string => !!n)));
  /** The selected net's tracks and vias on the layers shown: a glow under the copper. */
  const selTracks = $derived(selectedNet && board ? board.tracks.filter((t) => t.netId === selectedNet && show[t.layer]) : []);
  const selVias = $derived(selectedNet && board && anyCopper ? board.vias.filter((v) => v.netId === selectedNet) : []);
  /** A pad's line in the hover card: "pad U1.3 · VIN". */
  const padTip = (ref: string, pad: BoardView['parts'][number]['pads'][number]) => {
    const name = pinNames?.get(`${ref}.${pad.number}`);
    return `pad ${ref}.${pad.number}${name ? ` · ${name}` : ''}`;
  };
  const focusRefs = $derived(new Set([...(focus?.refs ?? []), ...(hover?.refs ?? [])]));
  const focusTrackIds = $derived(new Set([...(focus?.trackIds ?? []), ...(hover?.trackIds ?? [])]));
  const focusViaIds = $derived(new Set([...(focus?.viaIds ?? []), ...(hover?.viaIds ?? [])]));
  const focusTracks = $derived.by(() => {
    if (!board || !focusTrackIds.size) return [];
    const seen = new Set<string>();
    const out: BoardView['tracks'] = [];
    for (const t of board.tracks) {
      const id = copperId(t);
      if ((id && focusTrackIds.has(id)) || (t.laid && focusTrackIds.has(t.laid))) {
        if (id) seen.add(id);
        out.push(t);
      }
    }
    for (const t of board.drawn?.tracks ?? []) {
      if (focusTrackIds.has(t.id) && !seen.has(t.id)) out.push(t);
    }
    return out;
  });
  const focusVias = $derived.by(() => {
    if (!board || !focusViaIds.size) return [];
    const seen = new Set<string>();
    const out: BoardView['vias'] = [];
    for (const v of board.vias) {
      const id = copperId(v);
      if (id && focusViaIds.has(id)) {
        seen.add(id);
        out.push(v);
      }
    }
    for (const v of board.drawn?.vias ?? []) {
      if (focusViaIds.has(v.id) && !seen.has(v.id)) out.push(v);
    }
    return out;
  });
  /** The Changes layer's nets (a changed or added net): their tracks glow in the mark's colour, under the copper. */
  const changedTracks = $derived(changes?.nets.size && board ? board.tracks.filter((t) => changes!.nets.has(t.netId) && show[t.layer]) : []);
  const focusSpot = $derived(focus?.spot ?? hover?.spot ?? null);
  const focusArea = $derived(focus?.area ?? hover?.area ?? null);
</script>

<!-- an interactive canvas: pointer and keyboard (R = rotate, L = lock, F = flip) are the point -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<svg
  bind:this={view.svg}
  bind:clientWidth={cw}
  bind:clientHeight={ch}
  class="board"
  class:placing={show.placement}
  class:heaton={!!heat}
  viewBox="{view.vb.x} {view.vb.y} {view.vb.w} {view.vb.h}"
  preserveAspectRatio="xMidYMid meet"
  role="application"
  aria-label="Board layout"
  onwheel={(e) => (hideTip(), view.onwheel(e))}
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  {ondblclick}
  onpointerleave={() => (hideTip(), onhovernet?.(null))}
  {onkeydown}
  tabindex="0"
>
  {#if board}
    {#if show.board !== false}<path class="substrate" d={[outlinePath, ...cutoutPaths].join(' ')} fill-rule="evenodd" />{/if}

    {#if selTracks.length || selVias.length}
      <!-- the selected net's glow, under the copper: it stays when the pointer lights another net -->
      <g class="selnet">
        <!-- (a square end, a taper or a polygon as its own shape, grown by the glow: trackShape) -->
        {#each selTracks as t, i (i)}
          {@const sh = glowShape(t, px * 7)}
          {#each sh.lines as l, j (j)}<path d={path(l.pts)} stroke-width={l.w} />{/each}
          {#each sh.polys as c, j (j)}<path class="area" d={polyPath(c.pts)} stroke-width={c.w} />{/each}
        {/each}
        {#each selVias as v, i (i)}<circle cx={v.x} cy={v.y} r={v.pad / 2 + px * 3.5} />{/each}
      </g>
    {/if}

    {#if changedTracks.length}
      <!-- the Changes layer's nets: their tracks glow in the mark's colour, under the copper (not in pictures for the agent) -->
      <g class="dnet" data-nosnap>
        {#each changedTracks as t, i (i)}
          {@const m = changes!.nets.get(t.netId)!}
          {@const sh = glowShape(t, px * (m.hot ? 9 : 5))}
          {#each sh.lines as l, j (j)}<path class="d-{m.cls}" d={path(l.pts)} stroke-width={l.w} />{/each}
          {#each sh.polys as c, j (j)}<path class="area d-{m.cls}" d={polyPath(c.pts)} stroke-width={c.w} />{/each}
        {/each}
      </g>
    {/if}

    {#each order as layer (layer)}
      {#if show[layer]}
        <g class="layer {LAYER_CLASS[layer]}" class:dim={layer !== 'F.Cu' && show['F.Cu']}>
          {#each board.zones.filter((z) => z.layer === layer) as z, zi (zi)}
            <path class="zone" d={zonePaths.get(z)} fill-rule="evenodd" />
          {/each}
          {#each tracksOn(layer) as t, i (i)}
            <!-- a square end (Track.caps) as its own square-ended piece, as the Gerbers draw it -->
            {@const pc = trackPieces(t)}
            {#if t.fill}
              <!-- a filled polygon (draw_polygon): its area -->
              <path class="poly" d={polyPath(t.pts)} data-net={t.netId} data-tip="{copperId(t) ? `${copperId(t)} · ` : ''}polygon · {layer}" class:hot={lit.has(t.netId)} />
            {:else}
              {#each [pc.round, ...pc.butt] as pts, j (j)}
                {#if pts.length >= 4}<path d={path(pts)} stroke-width={t.width} style={j ? 'stroke-linecap: butt' : undefined} data-net={t.netId} data-tip="{copperId(t) ? `${copperId(t)} · ` : ''}{t.width} mm · {layer}" class:hot={lit.has(t.netId)} />{/if}
              {/each}
              {#each pc.poly as c, j (j)}<path class="poly" d={polyPath(c)} data-net={t.netId} data-tip="{copperId(t) ? `${copperId(t)} · ` : ''}{t.width} mm, tapered · {layer}" class:hot={lit.has(t.netId)} />{/each}
            {/if}
          {/each}
        </g>
      {/if}
    {/each}

    {#if heat}
      <!-- the current heat map over the copper: dashed where the current is not known to be carried (dashes survive the PNG snapshot) -->
      <g class="heat">
        {#each board.tracks as t, i (i)}
          {@const s = show[t.layer] ? heat.tracks.get(i) : undefined}
          {#if s}
            <!-- (a square end or a taper filled as its shape, faint where the line is dashed) -->
            {@const sh = trackShape(t)}
            {#each sh.lines as pts, j (j)}<path d={path(pts)} stroke={s.colour} stroke-width={t.width} stroke-linecap={s.dashed ? 'butt' : 'round'} stroke-dasharray={s.dashed ? `${r2(Math.max(t.width * 2, px * 6))} ${r2(Math.max(t.width, px * 4))}` : undefined} data-net={t.netId} data-tip={s.title} />{/each}
            {#each sh.polys as c, j (j)}<path class="area" d={polyPath(c)} style:fill={s.colour} style:fill-opacity={s.dashed ? 0.45 : undefined} data-net={t.netId} data-tip={s.title} />{/each}
          {/if}
        {/each}
      </g>
    {/if}

    {#each keepouts as ko, i (ko.k.id)}
      <!-- a keep-out: tracks, vias, pours or parts not allowed here (hatched, translucent, with its label) -->
      <g class="keepout" data-keepout={ko.k.id}>
        <clipPath id="ko-clip-{i}"><path d={ko.d} /></clipPath>
        <path class="kofill" d={ko.d} />
        <path class="kohatch" d={ko.hatch} clip-path="url(#ko-clip-{i})" />
        <path class="koline" d={ko.d} />
        <text class="kotext" x={ko.cx} y={ko.cy - (ko.fits ? ko.font * 0.55 : 0)} font-size={ko.font}>{ko.title}</text>
        {#if ko.fits}<text class="kotext sub" x={ko.cx} y={ko.cy + ko.font * 0.75} font-size={ko.font * 0.8}>{ko.what}</text>{/if}
        <title>{ko.title}: {ko.what}</title>
      </g>
    {/each}

    {#if show.courtyard}
      <!-- (a part's courtyard, like its pads and silkscreen, goes with its side's copper layer) -->
      {#each board.parts.filter((p) => p.pads.some((q) => q.drill) || show[p.side === 'bottom' ? 'B.Cu' : 'F.Cu']) as p (p.componentId)}
        <rect class="court" x={p.courtyard.x} y={p.courtyard.y} width={p.courtyard.w} height={p.courtyard.h} />
      {/each}
    {/if}

    {#if show.silk}
      <!-- silkscreen graphics (logos): filled even-odd (inner figures are holes) or outlines; the bottom side faded -->
      {#each board.graphics ?? [] as g (g.id)}
        {@const o = gfxOffset(g.id)}
        <path
          class="sgfx {g.mode}"
          class:bottom={g.side === 'bottom'}
          class:movable={!!ongraphic}
          class:dragging={gfxDrag?.id === g.id}
          class:off={g.inside === false}
          data-gfx={g.id}
          transform={o ? `translate(${o.dx} ${o.dy})` : undefined}
          d={g.polys.map((p) => polyPath(p)).join(' ')}
          fill-rule="evenodd"
          stroke-width={g.mode === 'outline' ? g.line : undefined}
        ><title>{g.id}{g.name ? ` · ${g.name}` : ''} ({g.side} silkscreen){g.inside === false ? ' · reaches past the board' : ''}{g.over?.length ? ` · over ${g.over.join(', ')}` : ''}{ongraphic ? ' · drag to move' : ''}</title></path>
      {/each}
    {/if}

    {#if show.placement}
      <!-- who placed what: your choices, the agent's and locked parts coloured, the rest dimmed; a
           choice kept relative to another part is tied to it -->
      {#each board.parts as p (p.componentId)}
        {#if !p.componentId.startsWith('hole:')}
          {@const st = stateOf(p)}
          {@const o = offset(p.refdes)}
          <rect class="pl {st}" x={p.courtyard.x + (o?.dx ?? 0)} y={p.courtyard.y + (o?.dy ?? 0)} width={p.courtyard.w} height={p.courtyard.h} rx={Math.min(0.3, p.courtyard.w / 6)} />
          {#if (st === 'choice' || st === 'agent') && p.intent?.anchor}
            {@const a = centreOf(p.intent.anchor)}
            {#if a}<line class="tie" x1={p.x + (o?.dx ?? 0)} y1={p.y + (o?.dy ?? 0)} x2={a.x} y2={a.y} stroke-width={px * 1.2} stroke-dasharray="{px * 4} {px * 3}" />{/if}
          {/if}
        {/if}
      {/each}
    {/if}

    <!-- pads (the part's side + through-hole); bottom-side parts first. An SMD pad is on its side's copper layer
         (shown with it, in its colour); a through-hole pad or via is on every layer (shown with any of them) -->
    {#each partsInOrder as p (p.componentId)}
      <g
        class="part"
        class:bottom={p.side === 'bottom'}
        class:sel={selection.includes(p.refdes)}
        class:foc={focusRefs.has(p.refdes)}
        class:locked={p.locked}
        class:free={show.placement && stateOf(p) === 'free' && !p.componentId.startsWith('hole:')}
        class:dragging={partDrag?.ref === p.refdes}
        data-ref={p.refdes}
        transform={offset(p.refdes) ? `translate(${offset(p.refdes)!.dx} ${offset(p.refdes)!.dy})` : undefined}
      >
        <!-- (the bottom side's note is the courtyard's, not the pads': those have the hover card) -->
        <rect class="hit" x={p.courtyard.x} y={p.courtyard.y} width={p.courtyard.w} height={p.courtyard.h}>{#if p.side === 'bottom'}<title>{p.refdes} · bottom side (mirrored, seen from the top)</title>{/if}</rect>
        {#each p.pads as pad, i (i)}
          {@const r = pad.shape === 'round' ? Math.min(pad.w, pad.h) / 2 : Math.min(pad.w, pad.h) * 0.15}
          {#if !pad.npth && !(pad.drill ? anyCopper : show[p.side === 'bottom' ? 'B.Cu' : 'F.Cu'])}
            <!-- its copper layer is hidden -->
          {:else if pad.npth}
            <circle class="keepout" cx={pad.x} cy={pad.y} r={pad.w / 2} />
            <circle class="drill npth" cx={pad.x} cy={pad.y} r={pad.drill! / 2} />
          {:else}
          <rect
            class="pad"
            class:tht={!!pad.drill}
            class:hot={!!pad.netId && lit.has(pad.netId)}
            class:selnet={!!pad.netId && pad.netId === selectedNet}
            x={pad.x - pad.w / 2}
            y={pad.y - pad.h / 2}
            width={pad.w}
            height={pad.h}
            rx={r}
            data-net={pad.netId}
            data-tip={pad.netId ? padTip(p.refdes, pad) : undefined}
          />
          {#if pad.slot}<rect class="drill" x={pad.x - pad.slot.w / 2} y={pad.y - pad.slot.h / 2} width={pad.slot.w} height={pad.slot.h} rx={pad.drill! / 2} />
          {:else if pad.drill}<circle class="drill" cx={pad.x} cy={pad.y} r={pad.drill / 2} />{/if}
          {/if}
        {/each}
        {#if show.silk && !p.componentId.startsWith('hole:') && (p.pads.some((q) => q.drill) || show[p.side === 'bottom' ? 'B.Cu' : 'F.Cu'])}
          {#if p.body.round}<circle class="silk" cx={p.body.x + p.body.w / 2} cy={p.body.y + p.body.h / 2} r={p.body.w / 2} />
          {:else if p.body.chamfer}<polygon class="silk" points={points(bodyOutline(p.body))} />
          {:else}<rect class="silk" x={p.body.x} y={p.body.y} width={p.body.w} height={p.body.h} />{/if}
          <!-- the polarity mark as the silkscreen prints it: a dot by pin 1, a band at the cathode, a "+" by the plus pad -->
          {#each p.mark?.strokes ?? [] as st, i (i)}<polyline class="silkmark" points={points(st.pts)} stroke-width={st.w} />{/each}
          {#each p.mark?.dots ?? [] as dot, i (i)}<circle class="silkdot" cx={dot.x} cy={dot.y} r={dot.d / 2} />{/each}
          <text class="ref" x={p.x} y={p.y} font-size={Math.max(0.5, Math.min(1.2, Math.min(p.body.w, p.body.h) * 0.45))}>{p.refdes}</text>
        {/if}
        {#if !p.componentId.startsWith('hole:') && stateOf(p) !== 'free'}
          <!-- a marker of fixed screen size at the courtyard's top right: a padlock (locked) or a dot (your choice, or the agent's) -->
          <g class="mark {stateOf(p)}" transform="translate({p.courtyard.x + p.courtyard.w} {p.courtyard.y}) scale({px})">
            <title>{markTitle(p)}</title>
            {#if p.locked}
              <path class="shackle" d="M -3 -2 v -3 a 3 3 0 0 1 6 0 v 3" />
              <rect x="-5" y="-2.5" width="10" height="8" rx="1.5" />
            {:else}
              <circle r="4.5" />
            {/if}
          </g>
        {/if}
      </g>
    {/each}

    {#each anyCopper ? board.vias : [] as v, i (i)}
      <g class="via" data-net={v.netId} data-tip="{copperId(v) ? `${copperId(v)} · ` : ''}via {v.drill}/{v.pad} mm" class:hot={lit.has(v.netId)}>
        <circle cx={v.x} cy={v.y} r={v.pad / 2} />
        <circle class="drill" cx={v.x} cy={v.y} r={v.drill / 2} />
      </g>
    {/each}

    {#if heat && anyCopper}
      <!-- via groups that are the only way between two layers: a ring in the scale, with the count -->
      {#each heat.vias as v, i (i)}
        <g class="vring">
          <circle cx={v.x} cy={v.y} r={v.r} stroke={v.colour} stroke-width={px * 2.5} stroke-dasharray={v.dashed ? `${r2(px * 5)} ${r2(px * 3)}` : undefined} />
          <text x={v.x + v.r * 0.75} y={v.y - v.r * 0.75} font-size={px * 11} fill={v.colour}>{v.count}×</text>
          <title>{v.title}</title>
        </g>
      {/each}
    {/if}

    {#if show.ratsnest}
      {#each board.ratsnest as l, i (i)}
        <line class="rats" class:hot={lit.has(l.netId)} class:off={!!parkedBox && (beside(l.x1, l.y1) || beside(l.x2, l.y2))} data-net={l.netId} data-tip="open connection" x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />
      {/each}
    {/if}

    <path class="edge" d={outlinePath} />
    {#if parkedBox}
      <g class="parked">
        <rect x={parkedBox.x - 1} y={parkedBox.y - 1} width={parkedBox.w + 2} height={parkedBox.h + 2} rx={px * 4} stroke-width={px} stroke-dasharray="{px * 3} {px * 4}" />
        <text x={parkedBox.x - 1 + px * 4} y={parkedBox.y - 1 - px * 5} font-size={px * 12}>Not placed yet ({parkedBox.n})</text>
      </g>
    {/if}
    {#if frame}
      <g class="stage-frame">
        <rect x={frame.x} y={frame.y} width={frame.w} height={frame.h} rx={px * 4} stroke-width={px * 1.5} stroke-dasharray="{px * 6} {px * 4}" />
        <text x={frame.x + px * 4} y={frame.y - px * 5} font-size={px * 12}>{frame.title}</text>
      </g>
    {/if}
    {#each cutoutPaths as d, i (i)}<path class="edge" {d} />{/each}
    {#if show.dims && dimensions}
      <!-- the Dimensions layer (mm): size above and left, the holes' positions below and right, their diameters by them -->
      <g class="dims" font-size={dimensions.font} stroke-width={dimensions.font * 0.05}>
        {#each dimensions.dims as d, i (i)}
          {@const p = dimPaths(d, dimensions.arrow)}
          <path class="dl" d={p.lines} />
          <path class="da" d={p.arrows} />
          <text x={d.tx} y={d.ty} transform={d.dir === 'v' ? `rotate(-90 ${d.tx} ${d.ty})` : undefined}>{d.text}</text>
        {/each}
        {#each dimensions.notes as t, i (i)}<text class="note" x={t.x} y={t.y} style:text-anchor={t.anchor}>{t.text}</text>{/each}
      </g>
    {/if}
    {#if changes?.shapes.length}
      <!-- the Changes layer: frames where parts are, ghosts where they were, arrows for moves, the copper that changed; under the selection and the focus (not in pictures for the agent) -->
      <g class="changes" data-nosnap>
        {#each changes.shapes as d, i (i)}
          {@const w = px * (d.hot ? 3 : 1.5)}
          {#if d.t === 'frame' || d.t === 'ghost'}
            <rect class="d-{d.cls} {d.t}" x={d.rect.x} y={d.rect.y} width={d.rect.w} height={d.rect.h} stroke-width={w} stroke-dasharray={d.t === 'ghost' ? `${px * 5} ${px * 3}` : undefined} />
            {#if d.t === 'ghost' && d.cls === 'remove'}
              <text class="d-{d.cls}" x={d.rect.x + d.rect.w / 2} y={d.rect.y + d.rect.h / 2} font-size={Math.min(px * 11, d.rect.h * 0.6)}>{d.row.slice(d.row.indexOf(':') + 1)}</text>
            {/if}
            {#if d.hot && d.label}<text class="d-{d.cls} lbl" x={d.rect.x} y={d.rect.y - px * 5} font-size={px * 11}>{d.label}</text>{/if}
          {:else if d.t === 'arrow'}
            <path class="d-{d.cls} arrow" d="M{d.from.x} {d.from.y}L{d.to.x} {d.to.y}{arrowHead(d.from, d.to, px * 8)}" stroke-width={w} />
          {:else if d.t === 'pin'}
            <circle class="d-{d.cls} pin" cx={d.at.x} cy={d.at.y} r={px * 6} stroke-width={w} />
          {:else if d.t === 'track' && show[d.layer]}
            {#if d.ghost}
              <path class="d-{d.cls} track" d={path(d.pts)} stroke-width={w} stroke-dasharray="{px * 5} {px * 3}" />
            {:else}
              <path class="d-{d.cls} track" d={path(d.pts)} stroke-width={Math.max(d.width, w)} opacity={d.hot ? 0.95 : 0.75} />
            {/if}
          {:else if d.t === 'via' && anyCopper}
            <circle class="d-{d.cls} via-d" class:ghost={d.ghost} cx={d.x} cy={d.y} r={d.d / 2} stroke-width={w} stroke-dasharray={d.ghost ? `${px * 4} ${px * 3}` : undefined} />
          {/if}
        {/each}
      </g>
    {/if}
    {#if focusArea}
      <rect class="foc-area" x={focusArea.x} y={focusArea.y} width={focusArea.w} height={focusArea.h} stroke-width={px * 2} stroke-dasharray="{px * 6} {px * 4}" />
    {/if}
    {#each focusTracks as t, i (i)}
      <!-- (its true copper, trackShape: a square end, a taper or a polygon as its shape, not a round-capped line) -->
      {@const glow = glowShape(t, Math.max(px * 8, t.width * 1.2))}
      {@const core = glowShape(t, Math.max(0, px * 2.5 - t.width))}
      {#each glow.lines as l, j (j)}<path class="foc-track-glow" d={path(l.pts)} stroke-width={l.w} />{/each}
      {#each glow.polys as c, j (j)}<path class="foc-track-glow area" d={polyPath(c.pts)} stroke-width={c.w} />{/each}
      {#each core.lines as l, j (j)}<path class="foc-track" d={path(l.pts)} stroke-width={l.w} />{/each}
      {#each core.polys as c, j (j)}<path class="foc-track area" d={polyPath(c.pts)} stroke-width={c.w} />{/each}
    {/each}
    {#each focusVias as v, i (i)}
      <circle class="foc-via" cx={v.x} cy={v.y} r={Math.max(v.pad / 2 + px * 5, v.pad * 0.9)} stroke-width={px * 2.2} />
    {/each}
    {#if focusSpot}
      {@const r = px * 14}
      {@const tick = px * 6}
      <g class="foc-spot" transform="translate({focusSpot.x} {focusSpot.y})" stroke-width={px * 2}>
        <circle {r} />
        <line x1={-r - tick} y1="0" x2={-r + px * 3} y2="0" />
        <line x1={r - px * 3} y1="0" x2={r + tick} y2="0" />
        <line x1="0" y1={-r - tick} x2="0" y2={-r + px * 3} />
        <line x1="0" y1={r - px * 3} x2="0" y2={r + tick} />
      </g>
    {/if}
    {#if marker}<circle class="marker" cx={marker.x} cy={marker.y} r="1.2" />{/if}
  {/if}
</svg>
{#if tip && tipNet}
  <!-- the hover card of the net under the pointer: the parts it joins, the biggest first -->
  <div class="nettip" role="tooltip" style={tipPlace}>
    <div class="nt-name"><b>{tipNet.name}</b>{#if tipNet.open}<span class="nt-open">{tipNet.open} open</span>{/if}</div>
    {#if tipNet.parts.length}
      <ul>
        {#each tipParts.shown as p (p.ref)}
          <li><span class="nt-pin">{pinLabel(p)}{#if padCount(p)}<span class="nt-n"> ×{padCount(p)}</span>{/if}</span><span class="nt-val">{p.value}</span></li>
        {/each}
      </ul>
      {#if tipParts.rest}<div class="nt-more">and {tipParts.rest} more: {tipParts.kinds}</div>{/if}
    {/if}
    {#if tipNet.planes.length}<div class="nt-more">plane on {tipNet.planes.join(', ')}</div>{/if}
    {#if tip.own}<div class="nt-own">{tip.own}</div>{/if}
    {#if onselectnet && tip.net !== selectedNet}<div class="nt-how">{tip.how} to select the net</div>{/if}
  </div>
{/if}

<style>
  .board { width: 100%; height: 100%; display: block; background: var(--canvas); cursor: default; touch-action: none; }
  /* the board itself (substrate under the solder mask): not a copper layer */
  .substrate { fill: #0f2a22; }
  .edge { fill: none; stroke: #e0c341; stroke-width: 0.15; }
  .layer > path { fill: none; stroke-linecap: round; stroke-linejoin: round; }
  /* planes and pours are never highlighted (they cover the board; hovering them would light it all up).
     In their layer's colour; faint under the top copper, so with every layer on the board stays green */
  .layer .zone { stroke: none; opacity: 0.3; pointer-events: none; }
  .layer.dim .zone { opacity: 0.1; }
  .fcu .zone { fill: #c9463d; }
  .bcu .zone { fill: #3f7fd6; }
  .in1 .zone { fill: #c9a13d; }
  .in2 .zone { fill: #8e5cd6; }
  .fcu > path { stroke: #c9463d; }
  .bcu > path { stroke: #3f7fd6; }
  .in1 > path { stroke: #c9a13d; }
  .in2 > path { stroke: #8e5cd6; }
  .layer.dim > path:not(.zone) { opacity: 0.7; }
  .layer > path.hot { stroke: #fff27a; }
  /* a filled polygon (Track.fill) or a track's tapered end (Track.taper): filled in its layer's colour */
  .layer > path.poly { stroke: none; }
  .fcu > path.poly { fill: #c9463d; }
  .bcu > path.poly { fill: #3f7fd6; }
  .in1 > path.poly { fill: #c9a13d; }
  .in2 > path.poly { fill: #8e5cd6; }
  .layer > path.poly.hot { fill: #fff27a; stroke: none; }
  /* the selected net: a glow under its tracks and vias, a ring round its pads */
  .selnet { pointer-events: none; }
  .selnet path { fill: none; stroke: #fff27a; stroke-opacity: 0.38; stroke-linecap: round; stroke-linejoin: round; }
  .selnet path.area { fill: #fff27a; fill-opacity: 0.38; }
  .selnet circle { fill: #fff27a; fill-opacity: 0.38; }
  .pad.selnet { stroke: #fff27a; stroke-opacity: 0.45; stroke-width: 0.22; }
  /* the Changes layer (diffLayer.ts): added green, removed red, changed and moved amber, as the changeset card */
  .changes, .dnet { pointer-events: none; }
  .changes .d-add { --dc: var(--ok); }
  .changes .d-remove { --dc: var(--err); }
  .changes .d-change { --dc: var(--warn); }
  .changes rect.frame { stroke: var(--dc); fill: var(--dc); fill-opacity: 0.14; }
  .changes rect.ghost { stroke: var(--dc); fill: none; opacity: 0.85; }
  .changes text { fill: var(--dc); text-anchor: middle; dominant-baseline: central; font-family: var(--mono, monospace); }
  .changes text.lbl { text-anchor: start; dominant-baseline: auto; }
  .changes .arrow { stroke: var(--dc); fill: none; stroke-linecap: round; stroke-linejoin: round; }
  .changes .pin { stroke: var(--dc); fill: none; }
  .changes .track { stroke: var(--dc); fill: none; stroke-linecap: round; stroke-linejoin: round; }
  .changes .via-d { stroke: var(--dc); fill: var(--dc); fill-opacity: 0.6; }
  .changes .via-d.ghost { fill: none; }
  .dnet path { fill: none; stroke-opacity: 0.45; stroke-linecap: round; stroke-linejoin: round; }
  .dnet path.area { stroke: none; fill-opacity: 0.45; }
  .dnet .d-add { stroke: var(--ok); fill: var(--ok); }
  .dnet .d-remove { stroke: var(--err); fill: var(--err); }
  .dnet .d-change { stroke: var(--warn); fill: var(--warn); }
  /* the current heat map: the layers' own copper faint under it */
  .board.heaton .layer > path:not(.zone) { opacity: 0.22; }
  .board.heaton .via { opacity: 0.5; }
  /* (a lit net stays lit under the heat map) */
  .board.heaton .layer > path.hot, .board.heaton .via.hot { opacity: 1; }
  .heat path { fill: none; stroke-linejoin: round; }
  .heat path.area { stroke: none; }
  .vring circle { fill: none; }
  .vring text { font-family: var(--mono); font-weight: 700; dominant-baseline: auto; pointer-events: none; }
  /* parts on the top side: pads in the top copper's colour */
  .pad { fill: #d0564c; }
  .pad.tht { fill: #d8a24a; }
  /* parts on the bottom side: pads in the bottom copper's colour, the outline dashed */
  .part.bottom .pad:not(.tht) { fill: #4f86d2; }
  .part.bottom .silk { stroke: #9dc0ee; stroke-dasharray: 0.4 0.25; }
  .part.bottom .silkdot, .part.bottom .ref { fill: #9dc0ee; }
  .part.bottom .silkmark { stroke: #9dc0ee; }
  .pad.hot, .part.bottom .pad.hot { fill: #fff27a; }
  .drill { fill: #0b0f14; }
  .drill.npth { stroke: #9aa3ad; stroke-width: 0.08; }
  .keepout { fill: none; stroke: #9aa3ad; stroke-width: 0.05; stroke-dasharray: 0.25 0.2; opacity: 0.7; }
  .via circle { fill: #b9bec7; }
  .via .drill { fill: #0b0f14; }
  .via.hot circle:first-child { fill: #fff27a; }
  .silk { fill: none; stroke: #e9ecef; stroke-width: 0.12; opacity: 0.85; }
  .silkdot { fill: #e9ecef; }
  .silkmark { fill: none; stroke: #e9ecef; stroke-linecap: round; stroke-linejoin: round; }
  .ref { fill: #e9ecef; text-anchor: middle; dominant-baseline: central; font-family: var(--mono); pointer-events: none; opacity: 0.9; }
  .keepout { pointer-events: none; }
  .stage-frame { pointer-events: none; }
  .parked { pointer-events: none; }
  .parked rect { fill: none; stroke: var(--txt-3); opacity: 0.7; }
  .parked text { fill: var(--txt-3); stroke: none; }
  .stage-frame rect { fill: var(--accent); fill-opacity: 0.06; stroke: var(--accent); }
  .stage-frame text { fill: var(--accent); stroke: none; font-weight: 600; }
  .keepout .kofill { fill: #ffb02e; fill-opacity: 0.14; stroke: none; }
  .keepout .kohatch { fill: none; stroke: #ffb02e; stroke-opacity: 0.55; stroke-width: 0.08; }
  .keepout .koline { fill: none; stroke: #ffb02e; stroke-width: 0.12; stroke-dasharray: 0.5 0.3; }
  .keepout text { fill: #ffd27a; stroke: none; text-anchor: middle; dominant-baseline: central; font-family: var(--mono); font-weight: 600; }
  .keepout text.sub { font-weight: 400; fill-opacity: 0.9; }
  .court { fill: none; stroke: #d65db1; stroke-width: 0.05; stroke-dasharray: 0.3 0.2; opacity: 0.6; }
  .rats { stroke: #e9ecef; stroke-width: 0.06; opacity: 0.55; }
  .rats.off { opacity: 0.16; }
  .rats.hot { stroke: #fff27a; opacity: 1; stroke-width: 0.1; }
  .hit { fill: transparent; }
  .part:hover .silk { stroke: #9fd2ff; opacity: 1; }
  .part.sel .silk { stroke: #6fb5ff; stroke-width: 0.2; opacity: 1; }
  .part.sel .hit { fill: rgba(111, 181, 255, 0.12); }
  .part.foc .silk { stroke: #ffd866; stroke-width: 0.24; opacity: 1; }
  .part.foc .hit { fill: rgba(255, 216, 102, 0.16); }
  .foc-track-glow { fill: none; stroke: #fff27a; stroke-opacity: 0.35; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
  .foc-track { fill: none; stroke: #fff799; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
  .foc-track-glow.area { fill: #fff27a; fill-opacity: 0.35; }
  .foc-track.area { fill: #fff799; }
  .foc-via { fill: rgba(255, 242, 122, 0.2); stroke: #fff27a; pointer-events: none; }
  .foc-area { fill: rgba(255, 216, 102, 0.12); stroke: #ffd866; pointer-events: none; }
  .foc-spot { fill: none; stroke: #ffd866; pointer-events: none; }
  .dims { pointer-events: none; }
  .dims .dl { fill: none; stroke: #7fdcb4; }
  .dims .da { fill: #7fdcb4; stroke: none; }
  .dims text { fill: #7fdcb4; stroke: none; text-anchor: middle; dominant-baseline: central; font-family: var(--mono); }
  .dims text.note { dominant-baseline: auto; }
  .marker { fill: none; stroke: #ff5a5a; stroke-width: 0.25; }
  .board:focus { outline: none; }
  .part { cursor: grab; }
  .part.dragging { cursor: grabbing; opacity: 0.85; }
  .part.dragging .hit { fill: rgba(111, 181, 255, 0.18); }
  .sgfx { pointer-events: none; }
  .sgfx.movable { pointer-events: all; cursor: grab; }
  .sgfx.movable:hover { filter: drop-shadow(0 0 0.3px #9fd2ff); opacity: 1; }
  .sgfx.dragging { cursor: grabbing; opacity: 0.7; }
  .sgfx.off { fill: #ffb27a; }
  .sgfx.outline.off { stroke: #ffb27a; fill: none; }
  .sgfx.fill { fill: #e9ecef; stroke: none; opacity: 0.85; }
  .sgfx.outline { fill: none; stroke: #e9ecef; stroke-linejoin: round; opacity: 0.85; }
  .sgfx.bottom { opacity: 0.3; }
  /* placement state: the markers (always) and the overlay (Placement on) */
  .mark { pointer-events: none; }
  .mark.choice circle { fill: #6fb5ff; stroke: #0b0f14; stroke-width: 1.5; }
  .mark.agent circle { fill: #0b0f14; stroke: #6fb5ff; stroke-width: 2; }
  .mark.locked rect { fill: #f0a03c; stroke: #0b0f14; stroke-width: 1.2; }
  .mark.locked .shackle { fill: none; stroke: #f0a03c; stroke-width: 1.8; }
  .pl { pointer-events: none; stroke-width: 0.08; }
  .pl.free { fill: none; stroke: none; }
  .pl.choice { fill: rgba(111, 181, 255, 0.22); stroke: #6fb5ff; }
  .pl.agent { fill: rgba(111, 181, 255, 0.1); stroke: #6fb5ff; stroke-dasharray: 0.3 0.2; }
  .pl.locked { fill: rgba(240, 160, 60, 0.22); stroke: #f0a03c; }
  .tie { stroke: #6fb5ff; opacity: 0.8; pointer-events: none; }
  .placing .part.free { opacity: 0.4; }
  .nettip { position: fixed; z-index: 30; max-width: 280px; padding: 6px 9px; border-radius: 7px; background: var(--panel); color: var(--txt-2); border: 1px solid var(--line-2); box-shadow: var(--shadow); font-size: 11.5px; line-height: 1.45; pointer-events: none; }
  .nt-name { display: flex; gap: 10px; align-items: baseline; justify-content: space-between; color: var(--txt); font-size: 12px; }
  .nt-open { color: var(--warn); font-size: 11px; }
  .nettip ul { list-style: none; margin: 3px 0 0; padding: 0; }
  .nettip li { display: flex; gap: 12px; justify-content: space-between; }
  .nt-pin { font-family: var(--mono); font-size: 11px; color: var(--txt); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 170px; }
  .nt-n { color: var(--txt-3); }
  .nt-val { color: var(--txt-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 120px; }
  .nt-more, .nt-how { color: var(--txt-3); font-size: 11px; }
  .nt-own { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--line); font-family: var(--mono); font-size: 11px; }
</style>
