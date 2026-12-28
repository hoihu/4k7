<script lang="ts">
  import type { PartCard } from '@4k7/schema';
  import { tick } from 'svelte';
  import { app } from '../app.svelte.ts';
  import { addFromDialog, canAdd, errorLine, footprintFile, libIdError, NO_SERVER_PART_LINE, previewKicadPart, suggestSymbols, symbolOnEnter, symbolsInFile, type FootprintChoice, type PartPreview, type SymbolChoice } from '../kicadPartDialog.ts';

  /**
   * Parts → Import → From KiCad: a part for the user's library from a KiCad symbol (by lib id, read by the 4k7
   * server and suggested as it is typed, or from a dropped .kicad_sym) and its footprint (the symbol's Footprint property, or one given),
   * previewed with add_part's own check and added by its own path. The logic is in kicadPartDialog.ts.
   * See docs/design/kicad-import.md §3 and docs/design/ui.md.
   */
  let { onclose, onadded }: { onclose: () => void; onadded: (card: PartCard) => void } = $props();

  const port = app.kicadPort();
  const online = $derived(port.connected());
  let dialog = $state<HTMLDialogElement>();
  let symId = $state('');
  let symFile = $state.raw<{ file: string; text: string; names: string[] } | null>(null);
  let symName = $state('');
  let fpId = $state('');
  let fpFile = $state.raw<Extract<FootprintChoice, { kind: 'file' }> | null>(null);
  let preview = $state.raw<PartPreview | null>(null);
  let error = $state('');
  let busy = $state(false);
  let dragging = $state<'sym' | 'fp' | null>(null);
  let symPicker: HTMLInputElement | undefined = $state();
  let fpPicker: HTMLInputElement | undefined = $state();
  let hits = $state<string[]>([]);
  let hitNote = $state('');
  let seq = 0;
  let searchSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    if (dialog && !dialog.open) dialog.showModal();
    return () => (clearTimeout(timer), clearTimeout(searchTimer));
  });

  /** Suggest symbols for the text typed, a moment after typing stops. */
  function suggest() {
    clearTimeout(searchTimer);
    const n = ++searchSeq;
    searchTimer = setTimeout(async () => {
      const r = await suggestSymbols(port, symId);
      if (n !== searchSeq) return;
      if ('error' in r) ((hits = []), (hitNote = r.error));
      else ((hits = r.ids), (hitNote = r.note));
    }, 200);
  }

  /** A lib id chosen from the suggestions (or by Enter): its preview at once. */
  async function choose(id: string) {
    symId = id;
    await tick();
    refresh(true);
  }

  const symChoice = $derived<SymbolChoice | null>(symFile ? (symName ? { file: symFile.file, text: symFile.text, name: symName } : null) : symId.trim() && !libIdError(symId) ? { symbol: symId.trim() } : null);
  const fpChoice = $derived<FootprintChoice>(fpFile ?? (fpId.trim() ? { kind: 'lib', id: fpId.trim() } : { kind: 'symbol' }));
  const idHint = $derived(symFile ? null : (hits.length ? null : libIdError(symId)) ?? (fpFile ? null : libIdError(fpId, 'footprint')));

  // check the choices again whenever they change
  $effect(() => {
    void symChoice;
    void fpChoice;
    refresh();
  });

  /** Check the choices again, a moment after typing stops (at once on Enter). */
  function refresh(now = false) {
    clearTimeout(timer);
    const n = ++seq;
    // Add stays off until the new choice is checked
    busy = true;
    error = '';
    const run = async () => {
      const s = symChoice;
      if (!s || (fpChoice.kind === 'lib' && libIdError(fpChoice.id, 'footprint'))) {
        preview = null;
        busy = false;
        return;
      }
      busy = true;
      const p = await previewKicadPart(port, s, fpChoice);
      if (n !== seq) return;
      busy = false;
      preview = p;
    };
    if (now) void run();
    else timer = setTimeout(() => void run(), 300);
  }

  async function takeSymbolFile(f: File | undefined | null) {
    if (!f) return;
    const r = symbolsInFile(f.name, await f.text());
    if ('error' in r) return void (error = r.error);
    error = '';
    symFile = r;
    symId = '';
    symName = r.names.length === 1 ? r.names[0]! : '';
  }

  async function takeFootprintFile(f: File | undefined | null) {
    if (!f) return;
    const r = footprintFile(f.name, await f.text());
    if ('error' in r) return void (error = r.error);
    error = '';
    fpFile = r as Extract<FootprintChoice, { kind: 'file' }>;
    fpId = '';
  }

  async function add() {
    if (!symChoice || !canAdd(preview, online)) return;
    busy = true;
    const r = await addFromDialog(port, symChoice, fpChoice);
    busy = false;
    if ('error' in r) return void (error = r.error);
    app.flash(`Added ${r.card.id} to your parts`);
    onadded(r.card);
    dialog?.close();
  }

  const enter = (e: KeyboardEvent) => e.key === 'Enter' && (e.preventDefault(), refresh(true));
  const symEnter = (e: KeyboardEvent) => e.key === 'Enter' && (e.preventDefault(), void choose(symbolOnEnter(symId, hits)));
</script>

<dialog class="kicad" bind:this={dialog} onclose={onclose} aria-labelledby="kicad-part-title">
  <h3 id="kicad-part-title">Add a part from KiCad</h3>
  {#if !online}<p class="small err">{NO_SERVER_PART_LINE}</p>{/if}

  <div class="pickers">
    <label class="small">Symbol
      {#if symFile}
        <select class="text" bind:value={symName}>
          {#if symFile.names.length > 1}<option value="" disabled>Choose a symbol of {symFile.file}</option>{/if}
          {#each symFile.names as n (n)}<option value={n}>{n}</option>{/each}
        </select>
      {:else}
        <!-- svelte-ignore a11y_autofocus -->
        <input class="text mono" placeholder="Search, e.g. LM358, or Library:Symbol" autofocus disabled={!online} bind:value={symId} oninput={suggest} onkeydown={symEnter} />
      {/if}
    </label>
    <div
      class="drop"
      class:on={dragging === 'sym'}
      role="button"
      tabindex="0"
      ondragover={(e) => (e.preventDefault(), (dragging = 'sym'))}
      ondragleave={() => (dragging = null)}
      ondrop={(e) => (e.preventDefault(), (dragging = null), void takeSymbolFile(e.dataTransfer?.files?.[0]))}
      onclick={() => symPicker?.click()}
      onkeydown={(e) => (e.key === 'Enter' || e.key === ' ') && symPicker?.click()}
    >
      {#if symFile}<b>{symFile.file}</b> <button class="link" onclick={(e) => (e.stopPropagation(), (symFile = null), (symName = ''), (preview = null))}>clear</button>{:else}Drop a .kicad_sym file, or click{/if}
    </div>
    <input bind:this={symPicker} type="file" accept=".kicad_sym" hidden onchange={(e) => void takeSymbolFile(e.currentTarget.files?.[0])} />
    {#if !symFile && online && (hits.length || hitNote)}
      <div class="hits">
        {#if hits.length}
          <ul class="results">
            {#each hits as id (id)}
              <li><button class="r mono" aria-current={symId.trim() === id} onclick={() => void choose(id)}>{id}</button></li>
            {/each}
          </ul>
        {/if}
        {#if hitNote}<p class="small muted">{hitNote}</p>{/if}
      </div>
    {/if}

    <label class="small">Footprint
      <input class="text mono" placeholder={preview?.footprintProperty ? `${preview.footprintProperty} (the symbol's)` : "Library:Footprint; empty: the symbol's Footprint property"} disabled={!!fpFile || !online} value={fpFile ? '' : fpId} oninput={(e) => (fpId = e.currentTarget.value)} onkeydown={enter} />
    </label>
    <div
      class="drop"
      class:on={dragging === 'fp'}
      role="button"
      tabindex="0"
      ondragover={(e) => (e.preventDefault(), (dragging = 'fp'))}
      ondragleave={() => (dragging = null)}
      ondrop={(e) => (e.preventDefault(), (dragging = null), void takeFootprintFile(e.dataTransfer?.files?.[0]))}
      onclick={() => fpPicker?.click()}
      onkeydown={(e) => (e.key === 'Enter' || e.key === ' ') && fpPicker?.click()}
    >
      {#if fpFile}<b>{fpFile.file}</b> <button class="link" onclick={(e) => (e.stopPropagation(), (fpFile = null))}>clear</button>{:else}Drop a .kicad_mod file, or click{/if}
    </div>
    <input bind:this={fpPicker} type="file" accept=".kicad_mod" hidden onchange={(e) => void takeFootprintFile(e.currentTarget.files?.[0])} />
  </div>

  {#if idHint}<p class="small muted">{idHint}</p>{/if}
  {#if error}<p class="small err">{error}</p>{/if}

  {#if preview}
    {#if preview.symbol}
      <p class="small muted">{preview.symbol} · footprint {preview.footprint ?? 'none'}{#if preview.footprint && preview.footprint === preview.footprintProperty} (the symbol's){/if} · {preview.pins.length} pins</p>
    {/if}
    {#if preview.pins.length}
      <div class="pins">
        <table>
          <thead><tr><th>Pin</th><th>Name</th><th>Type</th>{#if preview.pins.some((p) => p.unit)}<th>Unit</th>{/if}</tr></thead>
          <tbody>
            {#each preview.pins as p (p.number)}
              <tr class:bad={p.noPad}><td class="mono">{p.number}</td><td class="mono">{p.name || '~'}</td><td>{p.type}</td>{#if preview.pins.some((x) => x.unit)}<td>{p.unit}</td>{/if}</tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
    {#if preview.state === 'add'}
      <p class="verdict add">Every pin has its pad. Pin types are KiCad's, not checked against a datasheet.</p>
    {:else}
      <p class="verdict refused">{errorLine(preview)}</p>
    {/if}
    {#if preview.warnings.length || preview.notes.length}
      <ul class="issues">
        {#each preview.warnings as m, i (i)}<li><span class="tag warn">warning</span> {m}</li>{/each}
        {#each preview.notes as m, i (i)}<li class="muted">{m}</li>{/each}
      </ul>
    {/if}
  {/if}

  <div class="row2 end">
    <button class="btn" onclick={() => dialog?.close()}>Cancel</button>
    <button class="btn pri" disabled={busy || !canAdd(preview, online)} title={preview?.state === 'refused' ? 'This symbol and footprint cannot be added' : ''} onclick={() => void add()}>Add</button>
  </div>
</dialog>

<style>
  .kicad { width: min(640px, calc(100vw - 32px)); background: var(--panel); color: var(--txt); border: 1px solid var(--line-2); border-radius: 9px; box-shadow: 0 8px 28px rgb(0 0 0 / .35); padding: 14px 16px; font-size: 12px; }
  .kicad::backdrop { background: rgb(0 0 0 / .3); }
  h3 { margin: 0 0 8px; font-size: 14px; }
  .pickers { display: grid; grid-template-columns: minmax(0, 1fr) 200px; gap: 8px 10px; align-items: end; }
  .pickers input.text, .pickers select { width: 100%; }
  .drop { border: 1.5px dashed var(--line-2); border-radius: 8px; padding: 7px 8px; text-align: center; color: var(--txt-3); cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .drop.on, .drop:hover { border-color: var(--accent); color: var(--txt-2); }
  .hits { grid-column: 1 / -1; min-width: 0; }
  .results { list-style: none; margin: 0; padding: 0; max-height: 150px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; }
  .results .r { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 2px 8px; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .results .r:hover, .results .r[aria-current='true'] { background: var(--accent-soft); }
  .pins { max-height: 200px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; margin: 6px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th { position: sticky; top: 0; background: var(--panel); text-align: left; font-weight: 600; color: var(--txt-3); }
  th, td { padding: 2px 8px; }
  tr.bad td { color: var(--err); }
  .small { font-size: 11.5px; margin: 4px 0; }
  .verdict { margin: 6px 0; font-weight: 600; }
  .verdict.add { color: var(--ok); }
  .verdict.refused, .err { color: var(--err); }
  .issues { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 3px; max-height: 120px; overflow: auto; }
  label { display: flex; flex-direction: column; gap: 3px; color: var(--txt-2); }
  .row2 { display: flex; gap: 6px; }
  .row2.end { justify-content: flex-end; }
</style>
