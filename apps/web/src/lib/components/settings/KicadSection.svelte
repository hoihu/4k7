<script lang="ts">
  import { app } from '../../app.svelte.ts';
  import { disk } from '../../disk.svelte.ts';
  import { loadKicadLibraries, type KicadLibrariesView } from '../../kicadSettings.ts';
  import Section from './Section.svelte';

  /** The KiCad libraries the 4k7 server found and skipped. See docs/design/kicad-import.md §3 (UI). */
  let view = $state<KicadLibrariesView | null>(null);
  let loading = $state(false);

  async function load() {
    loading = true;
    view = await loadKicadLibraries(app.kicadPort());
    loading = false;
  }

  // asked again whenever the server comes or goes
  $effect(() => {
    void disk.status;
    void load();
  });
</script>

<Section id="kicad" title="KiCad libraries">
  {#snippet status()}
    {#if view?.state === 'found'}<span class="tag">{view.summary}</span>{/if}
    {#if disk.status === 'ok'}<button class="btn" disabled={loading} onclick={load}>{loading ? 'Reading…' : 'Read again'}</button>{/if}
  {/snippet}

  {#if !view}
    <p class="line muted">Reading…</p>
  {:else if view.state !== 'found'}
    <p class="line muted">{view.line}</p>
  {:else}
    <p class="line">{view.where}</p>
    {#each view.others as o (o)}<p class="line muted">{o}</p>{/each}
    {#each [{ kind: 'Footprint', rows: view.footprints }, { kind: 'Symbol', rows: view.symbols }] as g (g.kind)}
      <details class="grp" open={g.rows.length > 0 && g.rows.length <= 8}>
        <summary>{g.kind} libraries <span class="muted">{g.rows.length}</span></summary>
        {#if g.rows.length}
          <ul class="list">
            {#each g.rows as r (r.name + r.path)}<li><b>{r.name}</b>{#if r.descr} <span class="muted">{r.descr}</span>{/if}<div class="path mono" title={`from ${r.from}`}>{r.path}</div></li>{/each}
          </ul>
        {:else}<p class="none muted">None found.</p>{/if}
      </details>
    {/each}
    {#if view.skipped.length}
      <details class="grp" open>
        <summary>Skipped <span class="muted">{view.skipped.length}</span></summary>
        <ul class="list">
          {#each view.skipped as s (s.kind + s.name + s.uri)}<li><b>{s.name}</b> <span class="tag">{s.kind}</span> <span class="why">{s.reason}</span><div class="path mono">{s.uri}</div></li>{/each}
        </ul>
      </details>
    {/if}
    {#if view.errors.length}
      <div class="grp"><b>Not read</b>{#each view.errors as e (e)}<div class="err">{e}</div>{/each}</div>
    {/if}
  {/if}
</Section>

<style>
  .line { margin: 0; padding: 6px 10px; overflow-wrap: anywhere; }
  .grp { padding: 6px 10px; border-top: 1px solid var(--line); }
  .grp summary { cursor: pointer; }
  .list { list-style: none; margin: 6px 0 0; padding: 0; max-height: 260px; overflow: auto; }
  .list li { padding: 3px 0; border-bottom: 1px solid var(--line); min-width: 0; }
  .list li:last-child { border-bottom: 0; }
  .path { font-size: 11px; color: var(--txt-3); overflow-wrap: anywhere; }
  .why { color: var(--warn); }
  .none { margin: 6px 0 0; }
  .err { color: var(--err); font-size: 12px; margin-top: 4px; overflow-wrap: anywhere; }
</style>
