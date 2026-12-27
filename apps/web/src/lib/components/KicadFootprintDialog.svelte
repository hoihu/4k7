<script lang="ts">
  import type { PartCard } from '@4k7/schema';
  import { app } from '../app.svelte.ts';
  import { canUse, checkPick, NO_SERVER_LINE, pickFromFile, pickFromLibrary, pickName, previewCard, searchKicad, useOp, useSummary, type KicadCheck, type KicadPick } from '../kicadDialog.ts';
  import FootprintView from './FootprintView.svelte';

  /**
   * "Use a KiCad footprint" for a part the design uses: search the user's KiCad libraries (through the 4k7
   * server) or drop a .kicad_mod file, see it beside the current footprint with the op's own check, and Use it
   * as one undoable edit. The logic is in kicadDialog.ts. See docs/design/kicad-import.md §3 and docs/design/ui.md.
   */
  let { card, onclose }: { card: PartCard; onclose: () => void } = $props();

  const port = app.kicadPort();
  const online = $derived(port.connected());
  let dialog = $state<HTMLDialogElement>();
  let query = $state('');
  let ids = $state<string[]>([]);
  let note = $state('');
  let error = $state('');
  let check = $state.raw<KicadCheck | null>(null);
  let reason = $state('');
  let busy = $state(false);
  let dragging = $state(false);
  let picker: HTMLInputElement | undefined = $state();
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    if (dialog && !dialog.open) dialog.showModal();
    return () => clearTimeout(timer);
  });

  async function search(now = false) {
    clearTimeout(timer);
    const n = ++seq;
    const run = async () => {
      const r = await searchKicad(port, query);
      if (n !== seq) return;
      if ('error' in r) ((ids = []), (note = ''), (error = r.error));
      else ((ids = r.ids), (note = r.note), (error = ''));
    };
    if (now) await run();
    else timer = setTimeout(() => void run(), 200);
  }

  async function show(pick: KicadPick | { error: string }) {
    if ('error' in pick) {
      error = pick.error;
      return;
    }
    error = '';
    reason = '';
    check = checkPick(await port.design(), card.id, pick);
  }

  async function choose(id: string) {
    busy = true;
    await show(await pickFromLibrary(port, id));
    busy = false;
  }

  async function takeFile(f: File | undefined | null) {
    if (!f) return;
    await show(pickFromFile(f.name, await f.text()));
  }

  async function onSearchKey(e: KeyboardEvent) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    await search(true);
    if (ids[0]) await choose(ids[0]);
  }

  async function use() {
    const op = useOp(card.id, check, reason);
    if (!op || !check) return;
    busy = true;
    const done = await app.userEdit(useSummary(card.id, check), [op]);
    busy = false;
    if (done) {
      app.flash(`${card.mpn ?? card.id} now uses KiCad's ${pickName(check.pick)}`);
      dialog?.close();
    }
  }

  const preview = $derived(check ? previewCard(card, check) : null);
</script>

<dialog class="kicad" bind:this={dialog} onclose={onclose} aria-labelledby="kicad-title">
  <h3 id="kicad-title">KiCad footprint for {card.mpn ?? card.id}</h3>
  <div class="pickers">
    <div class="find">
      {#if online}
        <!-- svelte-ignore a11y_autofocus -->
        <input class="text" type="search" placeholder="Search your KiCad libraries, e.g. SOIC-8 3.9x4.9" autofocus bind:value={query} oninput={() => void search()} onkeydown={onSearchKey} />
        {#if ids.length}
          <ul class="results">
            {#each ids as id (id)}
              <li><button class="r mono" aria-current={!!check && 'footprint' in check.pick && check.pick.footprint === id} onclick={() => void choose(id)}>{id}</button></li>
            {/each}
          </ul>
        {/if}
        {#if note}<p class="small muted">{note}</p>{/if}
      {:else}
        <p class="small muted">{NO_SERVER_LINE}</p>
      {/if}
    </div>
    <div
      class="drop"
      class:on={dragging}
      role="button"
      tabindex="0"
      ondragover={(e) => (e.preventDefault(), (dragging = true))}
      ondragleave={() => (dragging = false)}
      ondrop={(e) => (e.preventDefault(), (dragging = false), void takeFile(e.dataTransfer?.files?.[0]))}
      onclick={() => picker?.click()}
      onkeydown={(e) => (e.key === 'Enter' || e.key === ' ') && picker?.click()}
    >
      {#if check && 'file' in check.pick}<b>{check.pick.file}</b>{:else}Drop a .kicad_mod file here, or click to choose{/if}
    </div>
    <input bind:this={picker} type="file" accept=".kicad_mod" hidden onchange={(e) => void takeFile(e.currentTarget.files?.[0])} />
  </div>

  {#if error}<p class="small err">{error}</p>{/if}

  {#if check}
    <div class="views">
      <figure><figcaption>Now: {card.package ?? 'no package'}</figcaption><div class="fp"><FootprintView {card} /></div></figure>
      <figure><figcaption>KiCad: {pickName(check.pick)}</figcaption><div class="fp">{#if preview}<FootprintView card={preview} />{:else}<p class="small muted">Not a footprint.</p>{/if}</div></figure>
    </div>
    {#if check.usedBy}<p class="small muted">Used by {check.usedBy}; checked against {check.checkedAgainst ? `the datasheet's ${check.checkedAgainst}` : "the part's pins only (no datasheet package)"}.</p>{/if}
    <p class="verdict {check.state}">{check.verdict}</p>
    {#if check.errors.length || check.warnings.length}
      <ul class="issues">
        {#each check.errors as m, i (i)}<li><span class="tag err">error</span> {m}</li>{/each}
        {#each check.warnings as m, i (i)}<li><span class="tag warn">warning</span> {m}</li>{/each}
      </ul>
    {/if}
    {#if check.state === 'reason'}
      <label class="small">Why use it anyway (kept with the part and shown in the checks)
        <input class="text" placeholder="e.g. KiCad matches the land pattern on datasheet p. 31" bind:value={reason} onkeydown={(e) => e.key === 'Enter' && void use()} />
      </label>
    {/if}
  {/if}

  <div class="row2 end">
    <button class="btn" onclick={() => dialog?.close()}>Cancel</button>
    <button class="btn pri" disabled={busy || !canUse(check, reason)} title={check?.state === 'refused' ? 'This footprint cannot be used for this part' : check?.state === 'reason' && !canUse(check, reason) ? 'Say why first' : ''} onclick={() => void use()}>{check?.state === 'reason' ? 'Use it anyway' : 'Use it'}</button>
  </div>
</dialog>

<style>
  .kicad { width: min(760px, calc(100vw - 32px)); background: var(--panel); color: var(--txt); border: 1px solid var(--line-2); border-radius: 9px; box-shadow: 0 8px 28px rgb(0 0 0 / .35); padding: 14px 16px; font-size: 12px; }
  .kicad::backdrop { background: rgb(0 0 0 / .3); }
  h3 { margin: 0 0 8px; font-size: 14px; }
  .pickers { display: grid; grid-template-columns: minmax(0, 1fr) 200px; gap: 10px; align-items: start; }
  .find { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .find input { width: 100%; }
  .results { list-style: none; margin: 0; padding: 0; max-height: 150px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; }
  .results .r { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 2px 8px; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .results .r:hover, .results .r[aria-current='true'] { background: var(--accent-soft); }
  .drop { border: 1.5px dashed var(--line-2); border-radius: 8px; padding: 14px 8px; text-align: center; color: var(--txt-3); cursor: pointer; }
  .drop.on, .drop:hover { border-color: var(--accent); color: var(--txt-2); }
  .views { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 10px 0 6px; }
  figure { margin: 0; display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  figcaption { font-size: 11px; color: var(--txt-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fp { height: 220px; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; display: flex; flex-direction: column; }
  .fp > :global(*) { flex: 1; min-height: 0; }
  .small { font-size: 11.5px; margin: 4px 0; }
  .verdict { margin: 6px 0; font-weight: 600; }
  .verdict.take { color: var(--ok); }
  .verdict.reason { color: var(--warn); }
  .verdict.refused, .err { color: var(--err); }
  .issues { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 3px; max-height: 140px; overflow: auto; }
  label { display: flex; flex-direction: column; gap: 3px; color: var(--txt-2); margin-bottom: 8px; }
  .row2 { display: flex; gap: 6px; }
  .row2.end { justify-content: flex-end; }
</style>
