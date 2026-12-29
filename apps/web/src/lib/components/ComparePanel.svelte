<script lang="ts">
  import type { DiffRow } from '@4k7/schema';
  import { app } from '../app.svelte.ts';
  import { disk } from '../disk.svelte.ts';
  import { compareChoices, fileCompare, projectCompare, rowFocus, shownCompare, type CompareChoice } from '../compare.ts';

  /**
   * The Compare panel: Compare with… (the design as opened, a project of the folder, a file), then the
   * list of what differs, one row per entry of the word diff, linked to the canvas: hover thickens the
   * row's marks, a click zooms to them. `bar`: the slim bar over the canvas instead (what is compared,
   * paused while a changeset is pending, Close). See docs/design/diff-overlay.md §3, docs/design/ui.md §3.
   */
  let { bar = false, diffToggle = false }: { bar?: boolean; diffToggle?: boolean } = $props();

  const SECTIONS: Record<DiffRow['section'], string> = { boards: 'Boards', mates: 'Mates', parts: 'Parts', nets: 'Nets', constraints: 'Constraints', spec: 'Spec', copper: 'Copper' };
  const GLYPH = { added: ['add', '+'], removed: ['remove', '−'], changed: ['change', '~'] } as const;

  const paused = $derived(shownCompare(!!app.k?.proposal, app.comparing)?.paused ?? false);
  const c = $derived(app.compared);
  const choices = $derived(compareChoices(app.projects, disk.status === 'ok', app.projectId));
  const boardName = (id: string) => app.k?.boards.find((b) => b.id === id)?.name ?? id;
  const groups = $derived.by(() => {
    const out: { title: string; rows: DiffRow[] }[] = [];
    for (const r of c?.rows ?? []) {
      const t = SECTIONS[r.section];
      if (out.at(-1)?.title !== t) out.push({ title: t, rows: [] });
      out.at(-1)!.rows.push(r);
    }
    return out;
  });
  let picker = $state<HTMLInputElement>();

  async function pick(e: Event & { currentTarget: HTMLSelectElement }) {
    const i = Number(e.currentTarget.value);
    e.currentTarget.value = '';
    const ch: CompareChoice | undefined = choices[i];
    if (!ch) return;
    if (ch.kind === 'opened') await app.openCompare({ against: 'opened', label: 'the design as opened' });
    else if (ch.kind === 'project') await app.openCompare(await projectCompare(ch.id, (id) => disk.loadProject(id)));
    else picker?.click();
  }

  async function readFile(e: Event & { currentTarget: HTMLInputElement }) {
    const f = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (f) await app.openCompare(fileCompare(f.name, await f.text()));
  }

  const focusOf = (r: DiffRow) => (c ? rowFocus(r, c.overlay.items, app.view === 'lay' ? 'lay' : 'sch', app.shownBoard) : null);
</script>

{#if bar}
  {#if app.comparing}
    <div class="cbar" class:paused>
      <span class="trunc">{#if paused}Comparison with <b>{app.comparing.label}</b> paused while changes are pending{:else}Now compared with <b>{app.comparing.label}</b> · {c?.rows.length ?? '…'} difference{c?.rows.length === 1 ? '' : 's'}{/if}</span>
      {#if diffToggle && !paused}<button class="ib" aria-pressed={app.showDiff} onclick={() => (app.showDiff = !app.showDiff)} title="Show the differences on the schematic: added parts green, changed amber with the new value, removed ones as red ghosts where they stood, the nets that gained or lost a pin lit, those pins ringed">◧</button>{/if}
      <button class="btn" onclick={() => app.closeCompare()}>Close</button>
    </div>
  {/if}
{:else}
  <div class="cmp">
    {#if !app.comparing}
      <div class="foot">
        <select class="sel" value="" disabled={!app.k} onchange={pick} title="Compare the design as it is now with another version: the list of what differs, and marks on the schematic and the board" aria-label="Compare with">
          <option value="" disabled>Compare with…</option>
          {#each choices as ch, i (i)}<option value={i}>{ch.label}</option>{/each}
        </select>
        <input bind:this={picker} type="file" accept=".json,application/json" hidden onchange={readFile} />
      </div>
    {:else}
      <div class="head">
        <span class="grow trunc">Now against <b>{app.comparing.label}</b></span>
        <button class="btn" onclick={() => app.closeCompare()}>Close</button>
      </div>
      {#if paused}<p class="note">Paused while a changeset is pending: the canvases show the changeset. The comparison comes back after Accept or Reject.</p>{/if}
      {#if c && !c.rows.length}<div class="empty">No differences.</div>{/if}
      {#each c?.overlay.copperUnknown ?? [] as b (b)}<p class="note">Copper on {boardName(b)} not known for one side: route it there to compare.</p>{/each}
      {#each c?.overlay.collapsed ?? [] as x (x.board)}<p class="note">Copper on {boardName(x.board)}: {x.tracks} tracks and {x.vias} vias laid again; its changed nets are lit.</p>{/each}
      {#each groups as g (g.title)}
        <div class="sect">{g.title}</div>
        <ul class="rows">
          {#each g.rows as r (r.row)}
            {@const focus = focusOf(r)}
            {@const [cls, glyph] = GLYPH[r.change]}
            <li
              class="r"
              class:focused={app.focusedKey === r.row}
              title={r.text}
              onmouseenter={() => {
                app.hoverHunk = r.row;
                app.hoverFocus = focus;
              }}
              onmouseleave={() => {
                app.hoverHunk = null;
                app.hoverFocus = null;
              }}
            >
              <button type="button" class="rowhit" disabled={!focus || paused} title={focus ? `${r.text}\nClick to zoom to it` : r.text} onclick={() => focus && app.focusItem(r.row, focus)}>
                <span class="gl {cls}">{glyph}</span>
                <span class="grow trunc">{r.name}{#if r.board}<span class="muted">&nbsp;[{r.board}]</span>{/if}{#if r.details}<span class="muted mono">&nbsp;· {r.details}</span>{/if}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/each}
    {/if}
  </div>
{/if}

<style>
  .foot, .head { padding: 6px 10px; font-size: 11.5px; display: flex; gap: 6px; align-items: center; }
  .sel { font-size: 11.5px; padding: 1px 4px; background: var(--panel); color: var(--txt); border: 1px solid var(--line-2); border-radius: 4px; }
  .sect { padding: 8px 10px 3px; font-size: 11px; color: var(--txt-3); text-transform: uppercase; letter-spacing: .04em; }
  .note { margin: 4px 10px 8px; font-size: 11px; color: var(--txt-3); }
  .rowhit { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; border: 0; background: transparent; padding: 2px 0; text-align: left; cursor: pointer; color: inherit; font: inherit; }
  .rowhit:disabled { cursor: default; }
  .r.focused { background: color-mix(in srgb, var(--accent-soft) 55%, transparent); }
  .cbar { display: flex; gap: 6px; align-items: center; margin: 0 auto; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 4px 6px 4px 10px; box-shadow: var(--shadow); font-size: 12px; max-width: calc(100% - 24px); pointer-events: auto; }
  .cbar.paused { color: var(--txt-3); }
  .cbar .ib[aria-pressed="true"] { color: var(--accent-txt); }
</style>
