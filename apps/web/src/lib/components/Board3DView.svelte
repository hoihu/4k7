<script lang="ts">
  import { boardBodies } from '@4k7/parts';
  import type { BoardPlace, BoardView } from '@4k7/schema';
  import type { BoardViewer, TopView, ViewPreset } from '../three-body.ts';
  import type { ViewMemory } from '../viewMemory.ts';

  /**
   * The assembled board in 3D (three.js, loaded when first shown). With `from` (the 2D view's
   * area), it starts exactly at that top-down view and flies into 3D; `onready` once the first
   * frame is drawn (so the 2D view can step aside without a blank moment). `assembly`: a design of
   * several boards, every board where it stands (docs/design/multi-board.md §6).
   */
  let { board, assembly = null, from = null, views, viewKey = '', onready }: { board: BoardView; assembly?: { board: BoardView; at: BoardPlace }[] | null; from?: TopView | null; views?: ViewMemory; viewKey?: string; onready?: () => void } = $props();
  let started = false;
  let poseKey = '';
  let syncing = false;

  /** Fly back to straight above the current point (before switching to 2D). */
  export async function flyToTop(): Promise<TopView | null> {
    return viewer ? viewer.flyToTop() : null;
  }

  let host: HTMLDivElement | undefined = $state();
  let canvas: HTMLCanvasElement | undefined = $state();
  let viewer = $state.raw<BoardViewer | null>(null);
  let error = $state<string | null>(null);
  /** Draw where connectors are plugged from (faint orange boxes); off by default, they clutter the board. */
  let plugs = $state(false);

  function savePose() {
    if (!syncing && viewer && poseKey) views?.setPose(poseKey, viewer.getPose());
  }

  $effect(() => {
    const c = canvas;
    if (!c) return;
    let v: BoardViewer | null = null;
    let gone = false;
    void import('../three-body.ts')
      .then(({ createBoardViewer }) => {
        if (gone) return;
        v = createBoardViewer(c, savePose);
        viewer = v;
      })
      .catch((e: Error) => {
        error = `3D view unavailable: ${e.message}`;
        onready?.();
      });
    return () => {
      gone = true;
      v?.dispose();
      viewer = null;
    };
  });

  $effect(() => {
    if (!viewer) return;
    const nextKey =
      viewKey
        ? assembly && assembly.length > 1
          ? `${viewKey}:assembly:${assembly.map((b) => `${b.board.outline.w}x${b.board.outline.h}@${b.at.x},${b.at.y},${b.at.z},${b.at.rot},${b.at.flipped}`).join('|')}`
          : `${viewKey}:${board.outline.w}x${board.outline.h}`
        : '';
    const saved = nextKey && nextKey !== poseKey ? views?.getPose(nextKey) : null;
    syncing = true;
    try {
      if (assembly && assembly.length > 1) viewer.setAssembly(assembly.map((x) => ({ ...x, bodies: boardBodies(x.board, { fitted: true }) })), { mating: plugs });
      else viewer.setBoard(board, boardBodies(board, { fitted: true }), { mating: plugs });
      poseKey = nextKey;
      if (saved) viewer.setPose(saved);
      else if (!started && from) viewer.flyFromTop(from);
      if (!started) {
        started = true;
        requestAnimationFrame(() => onready?.());
      }
    } finally {
      syncing = false;
    }
  });

  $effect(() => {
    const v = viewer;
    if (!v || !host) return;
    const ro = new ResizeObserver(() => v.resize(host!.clientWidth, host!.clientHeight));
    ro.observe(host);
    return () => ro.disconnect();
  });

  const presets: [ViewPreset, string][] = [['iso', 'reset'], ['top', 'top'], ['bottom', 'bottom'], ['front', 'front']];
</script>

<div class="b3" bind:this={host}>
  <canvas bind:this={canvas}></canvas>
  <div class="views">
    {#each presets as [v, label] (v)}<button onclick={() => viewer?.view(v)}>{label}</button>{/each}
    <button class:on={plugs} title="Show where connectors are plugged from" onclick={() => (plugs = !plugs)}>plugs</button>
  </div>
  {#if error}<div class="err">{error}</div>{/if}
</div>

<style>
  .b3 { position: absolute; inset: 0; background: radial-gradient(ellipse at 50% 40%, #1a2230, var(--canvas)); }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; cursor: grab; touch-action: none; }
  canvas:active { cursor: grabbing; }
  .views { position: absolute; right: 10px; bottom: 32px; display: flex; gap: 2px; }
  .views button { border: 1px solid var(--line-2); background: var(--panel); color: var(--txt-2); font-size: 11px; padding: 2px 8px; border-radius: 5px; cursor: pointer; }
  .views button.on { color: var(--txt); border-color: var(--txt-2); }
  .err { position: absolute; left: 10px; bottom: 32px; color: var(--err); font-size: 12px; }
</style>
