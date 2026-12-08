<script lang="ts">
  import { boardPolygon, bodyOutline, cutoutPolygon, type BoardView, type CopperLayer, type Rect } from '@4k7/schema';
  import { Dropped, SvgView, linePath as path, pastDrag, plainKey, points, polyPath, zonePath, type Pan } from '../canvas.svelte.ts';
  import { boardDimensions, dimPaths } from '../dimensions.ts';
  import { currentLayer } from '../currentMap.ts';
  import type { BoardFocus } from '../focus.ts';
  import type { TopView } from '../three-body.ts';
  import { ViewTracker, type ViewMemory } from '../viewMemory.ts';

  /** 2D board view (mm, top view): outline, pads, tracks, vias, silkscreen, ratsnest, dimensions. */
  interface Props {
    board: BoardView | null;
    show: Record<string, boolean>;
    /** Shared view memory so switching away from Layout and back keeps the last pan and zoom. */
    views?: ViewMemory;
    /** Key in `views` for the current board (includes project epoch). */
    viewKey?: string;
    selection?: string[];
    hotNet?: string | null;
    marker?: { x: number; y: number } | null;
    /** Active focus highlight from a changeset or ledger item. */
    focus?: BoardFocus | null;
    /** Gentle hover highlight from a changeset or ledger row. */
    hover?: BoardFocus | null;
    onselect?: (refdes: string, additive: boolean) => void;
    onclear?: () => void;
    onhovernet?: (netId: string | null) => void;
    /** Drag or rotate a part: the user's choice for it (the place op). A drag keeps the rotation. Says whether the edit went through. */
    onplace?: (refdes: string, x: number, y: number, rot?: number) => Promise<boolean>;
    /** L on a selected part: lock it where it is, or unlock it. */
    onlock?: (refdes: string) => void;
    /** F on a selected part: flip it to the other side of the board. */
    onflip?: (refdes: string) => void;
    /** A silkscreen graphic dragged by dx, dy (mm). Says whether the edit went through. */
    ongraphic?: (id: string, dx: number, dy: number) => Promise<boolean>;
  }
  let { board, show, views, viewKey = '', selection = [], hotNet = null, marker = null, focus = null, hover = null, onselect, onclear, onhovernet, onplace, onlock, onflip, ongraphic }: Props = $props();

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

  const tracker = new ViewTracker();
  const view = new SvgView({ x: -2, y: -2, w: 40, h: 30 }, 2, 2000, viewMoved);
  let cw = $state(0);
  let ch = $state(0);
  /** One screen pixel in mm, so markers keep their size at any zoom. */
  const px = $derived(cw && ch ? 1 / Math.min(cw / view.vb.w, ch / view.vb.h) : view.vb.w / 800);
  /** How a part got where it is: the placer's, the user's choice, the agent's, or locked. */
  const stateOf = (p: BoardView['parts'][number]) => (p.locked ? 'locked' : p.intent ? (p.by === 'agent' ? 'agent' : 'choice') : 'free');
  const markTitle = (p: BoardView['parts'][number]) =>
    `${p.locked ? `Locked here${p.by === 'agent' ? ' by the agent' : ''}` : p.by === 'agent' ? 'Placed by the agent' : 'Your placement'}${!p.locked && p.intent?.anchor ? `, kept relative to ${p.intent.anchor}` : ''}`;
  const centreOf = (ref: string) => board?.parts.find((x) => x.refdes === ref);
  /**
   * Zooming or panning: pours are drawn from their cells instead of their exact (masked) shape
   * until the view rests. A mask is drawn again on every frame, which WebKit (Safari) makes slow.
   */
  let moving = $state(false);
  let movingTimer: ReturnType<typeof setTimeout> | undefined;
  function viewMoved() {
    if (view.userMoved) tracker.remember(view.vb, views);
    moving = true;
    clearTimeout(movingTimer);
    movingTimer = setTimeout(() => (moving = false), 150);
  }

  function fitBox() {
    const b = board!;
    // room around the board for the dimensions (shown or not, so turning them on does not move the view)
    const m = Math.max(Math.max(b.outline.w, b.outline.h) * 0.08 + 2, (dimensions?.extent ?? 0) + 1);
    return { x: -m, y: -m, w: b.outline.w + 2 * m, h: b.outline.h + 2 * m };
  }

  $effect.pre(() => {
    const subject = viewKey || (board ? 'board' : '');
    const fitKey = board ? `${board.outline.w}x${board.outline.h}` : '';
    const r = tracker.sync(subject, fitKey, fitBox, view.userMoved, views);
    if (r.kind === 'restore') {
      view.vb = r.vb;
      view.userMoved = true;
    } else if (r.kind === 'fit') {
      view.vb = r.vb;
      view.userMoved = false;
    } else if (r.kind === 'reset') {
      view.userMoved = false;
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
    tracker.remember(view.vb, views);
  }
  /** Zoom & centre on `rect` (mm), or fit the whole board when null. */
  export function focusBox(rect: Rect | null) {
    if (!board) return;
    if (!rect) {
      view.userMoved = false;
      tracker.refit(`${board.outline.w}x${board.outline.h}`, views);
      view.vb = fitBox();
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
  function refAt(e: PointerEvent): string | null {
    const area = (ref: string) => {
      const c = board?.parts.find((p) => p.refdes === ref)?.courtyard;
      return c ? c.w * c.h : Infinity;
    };
    const refs = document.elementsFromPoint(e.clientX, e.clientY).flatMap((el) => (view.svg?.contains(el) ? [el.closest('[data-ref]')?.getAttribute('data-ref')] : [])).filter((r): r is string => !!r);
    if (!refs.length) return (e.target as Element).closest('[data-ref]')?.getAttribute('data-ref') ?? null;
    return refs.reduce((a, r) => (area(r) < area(a) ? r : a));
  }
  let drag: (Pan & { ref: string | null }) | null = null;
  function onpointerdown(e: PointerEvent) {
    if (e.button !== 0 && e.button !== 1) return;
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
    drag = { ...view.panStart(e), ref: at };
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
      const net = (e.target as Element).closest('[data-net]')?.getAttribute('data-net') ?? null;
      onhovernet?.(net);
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
      else onclear?.();
    }
    drag = null;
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
  /** Each pour's cells as one path (thousands of them: built once per board, not on every frame). */
  const zonePaths = $derived(new Map(board?.zones.map((z) => [z, zonePath(z.rects)])));
  /**
   * The current heat map (show.current): power copper recoloured by its estimated heating against
   * the allowed rise, the rest dimmed (currentMap.ts; the kernel's current check, BoardView.current).
   */
  const heat = $derived(show.current && board ? currentLayer(board) : null);
  /** Drawn copper's id (t3, v1): shown on hover, so the user can name it to the agent. */
  const copperId = (x: object) => (x as { id?: string }).id;
  const activeNet = $derived(hotNet ?? focus?.netId ?? hover?.netId ?? null);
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
  onwheel={view.onwheel}
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  onpointerleave={() => onhovernet?.(null)}
  {onkeydown}
  tabindex="0"
>
  {#if board}
    {#if show.board !== false}<path class="substrate" d={[outlinePath, ...cutoutPaths].join(' ')} fill-rule="evenodd" />{/if}

    {#each order as layer (layer)}
      {#if show[layer]}
        <g class="layer {LAYER_CLASS[layer]}" class:dim={layer !== 'F.Cu' && show['F.Cu']}>
          {#each board.zones.filter((z) => z.layer === layer) as z, zi (zi)}
            {#if z.shape && !moving}
              {@const id = `zm-${layer}-${zi}`}
              {@const o = z.shape.outline}
              <mask {id} maskUnits="userSpaceOnUse" x={o[0] - 1} y={o[1] - 1} width={o[2] - o[0] + 2} height={o[3] - o[1] + 2}>
                {#if z.shape.clip}<path d={polyPath(z.shape.clip)} fill="white" />{:else}<rect x={o[0]} y={o[1]} width={o[2] - o[0]} height={o[3] - o[1]} fill="white" />{/if}
                {#each z.shape.cuts as c, ci (ci)}
                  {#if c.k === 'circle'}<circle cx={c.x} cy={c.y} r={c.d / 2} fill="black" />
                  {:else if c.k === 'rect'}<rect x={c.x} y={c.y} width={c.w} height={c.h} fill="black" />
                  {:else if c.k === 'poly'}<path d={polyPath(c.pts)} fill="black" />
                  {:else}<path d={path(c.pts)} stroke="black" stroke-width={c.w} fill="none" stroke-linecap="round" stroke-linejoin="round" />{/if}
                {/each}
                {#each z.shape.adds as a, ai (ai)}<path d={path(a.pts)} stroke="white" stroke-width={a.w} fill="none" />{/each}
              </mask>
              <rect class="zone" x={o[0]} y={o[1]} width={o[2] - o[0]} height={o[3] - o[1]} mask="url(#{id})" />
            {:else}
              <path class="zone" d={zonePaths.get(z)} />
            {/if}
          {/each}
          {#each tracksOn(layer) as t, i (i)}
            <path d={path(t.pts)} stroke-width={t.width} data-net={t.netId} class:hot={activeNet === t.netId}>{#if copperId(t)}<title>{copperId(t)} · {board.netNames[t.netId] ?? t.netId} · {t.width} mm · {layer}</title>{/if}</path>
          {/each}
        </g>
      {/if}
    {/each}

    {#if heat}
      <!-- the current heat map over the copper: dashed where the current is not known to be carried (dashes survive the PNG snapshot) -->
      <g class="heat">
        {#each board.tracks as t, i (i)}
          {@const s = show[t.layer] ? heat.tracks.get(i) : undefined}
          {#if s}<path d={path(t.pts)} stroke={s.colour} stroke-width={t.width} stroke-linecap={s.dashed ? 'butt' : 'round'} stroke-dasharray={s.dashed ? `${r2(Math.max(t.width * 2, px * 6))} ${r2(Math.max(t.width, px * 4))}` : undefined} data-net={t.netId}><title>{s.title}</title></path>{/if}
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
        <rect class="hit" x={p.courtyard.x} y={p.courtyard.y} width={p.courtyard.w} height={p.courtyard.h} />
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
            class:hot={!!pad.netId && activeNet === pad.netId}
            x={pad.x - pad.w / 2}
            y={pad.y - pad.h / 2}
            width={pad.w}
            height={pad.h}
            rx={r}
            data-net={pad.netId}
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
          {#if p.side === 'bottom'}<title>{p.refdes} · bottom side (mirrored, seen from the top)</title>{/if}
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
      <g class="via" data-net={v.netId} class:hot={activeNet === v.netId}>
        <circle cx={v.x} cy={v.y} r={v.pad / 2} />
        <circle class="drill" cx={v.x} cy={v.y} r={v.drill / 2} />
        {#if copperId(v)}<title>{copperId(v)} · {board.netNames[v.netId] ?? v.netId} · via {v.drill}/{v.pad} mm</title>{/if}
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
        <line class="rats" class:hot={activeNet === l.netId} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />
      {/each}
    {/if}

    <path class="edge" d={outlinePath} />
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
    {#if focusArea}
      <rect class="foc-area" x={focusArea.x} y={focusArea.y} width={focusArea.w} height={focusArea.h} stroke-width={px * 2} stroke-dasharray="{px * 6} {px * 4}" />
    {/if}
    {#each focusTracks as t, i (i)}
      <path class="foc-track-glow" d={path(t.pts)} stroke-width={Math.max(t.width + px * 8, t.width * 2.2)} />
      <path class="foc-track" d={path(t.pts)} stroke-width={Math.max(t.width, px * 2.5)} />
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
  /* the current heat map: the layers' own copper faint under it */
  .board.heaton .layer > path:not(.zone) { opacity: 0.22; }
  .board.heaton .via { opacity: 0.5; }
  .heat path { fill: none; stroke-linejoin: round; }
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
  .keepout .kofill { fill: #ffb02e; fill-opacity: 0.14; stroke: none; }
  .keepout .kohatch { fill: none; stroke: #ffb02e; stroke-opacity: 0.55; stroke-width: 0.08; }
  .keepout .koline { fill: none; stroke: #ffb02e; stroke-width: 0.12; stroke-dasharray: 0.5 0.3; }
  .keepout text { fill: #ffd27a; stroke: none; text-anchor: middle; dominant-baseline: central; font-family: var(--mono); font-weight: 600; }
  .keepout text.sub { font-weight: 400; fill-opacity: 0.9; }
  .court { fill: none; stroke: #d65db1; stroke-width: 0.05; stroke-dasharray: 0.3 0.2; opacity: 0.6; }
  .rats { stroke: #e9ecef; stroke-width: 0.06; opacity: 0.55; }
  .rats.hot { stroke: #fff27a; opacity: 1; stroke-width: 0.1; }
  .hit { fill: transparent; }
  .part:hover .silk { stroke: #9fd2ff; opacity: 1; }
  .part.sel .silk { stroke: #6fb5ff; stroke-width: 0.2; opacity: 1; }
  .part.sel .hit { fill: rgba(111, 181, 255, 0.12); }
  .part.foc .silk { stroke: #ffd866; stroke-width: 0.24; opacity: 1; }
  .part.foc .hit { fill: rgba(255, 216, 102, 0.16); }
  .foc-track-glow { fill: none; stroke: #fff27a; stroke-opacity: 0.35; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
  .foc-track { fill: none; stroke: #fff799; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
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
</style>
