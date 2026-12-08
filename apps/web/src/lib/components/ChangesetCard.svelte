<script lang="ts">
  import type { FocusHint } from '@4k7/schema';
  import { app, type ChatItem } from '../app.svelte.ts';
  import { hunkLines, specLine } from '../specdoc.ts';
  import { stepLabel } from '../plan.ts';

  /** `readonly`: a message of an earlier conversation, never the live proposal. */
  let { item, readonly = false }: { item: ChatItem; readonly?: boolean } = $props();

  const live = $derived(!readonly && item.changeset?.state === 'pending' ? app.k?.proposal ?? null : null);
  const delta = $derived(live ? { e: live.after.errors - live.before.errors, w: live.after.warnings - live.before.warnings } : null);
  // the spec of the design after the changeset (docs/design/spec.md §5); none: no line
  const spec = $derived(live ? specLine(app.k?.spec, app.specOpen[item.id]) : null);
  // the plan step the in-app agent was doing when it made these changes (docs/design/agent-workflows.md §5)
  const step = $derived(stepLabel(item.changeset?.step, readonly ? null : app.agentPlan));
  const sign = (n: number) => (n > 0 ? `+${n}` : String(n));
  const whereLabel = (v: FocusHint['view']) => (v === 'board' ? 'layout' : v === 'schematic' ? 'schematic' : 'canvas');
</script>

{#if item.changeset}
  <div class="cs" class:done={item.changeset.state !== 'pending'}>
    {#if live}
      <div class="cs-h">
        <b class="grow trunc">{live.hunks.length} change{live.hunks.length === 1 ? '' : 's'} to review</b>
        {#if delta && delta.e !== 0}<span class="n e" title="errors">{sign(delta.e)}</span>{/if}
        {#if delta && delta.w !== 0}<span class="n w" title="warnings">{sign(delta.w)}</span>{/if}
        <span class="muted mono">{live.after.errors}E {live.after.warnings}W</span>
      </div>
      {#if step}<div class="stp">{step}</div>{/if}
      <ul class="rows">
        {#each live.hunks as h (h.id)}
          {@const off = !!app.hunkOff[h.id]}
          {@const focus = h.focus}
          {@const active = app.focusedKey === h.id}
          <li
            class="r"
            class:rej={off}
            class:focused={active}
            title={h.details.join('\n')}
            onmouseenter={() => {
              app.hoverHunk = h.entityId;
              app.hoverFocus = focus ?? null;
            }}
            onmouseleave={() => {
              app.hoverHunk = null;
              app.hoverFocus = null;
            }}
          >
            {#if focus}
              <button
                type="button"
                class="rowhit"
                aria-label="Focus {h.title} on {whereLabel(focus.view)}"
                title={[...h.details, `Click to focus on the ${whereLabel(focus.view)}`].filter(Boolean).join('\n')}
                onclick={() => app.focusItem(h.id, focus)}
              >
                <span class="gl {h.change}">{h.change === 'add' ? '+' : h.change === 'remove' ? '−' : '~'}</span>
                <span class="grow trunc">{h.title}{#if h.kind !== 'component'}&nbsp;<span class="d">· {h.kind}</span>{/if}</span>
                <span class="loc" aria-hidden="true">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="4.5" /><path d="M8 1.5v2.2M8 12.3v2.2M1.5 8h2.2M12.3 8h2.2" /></svg>
                </span>
              </button>
            {:else}
              <span class="gl {h.change}">{h.change === 'add' ? '+' : h.change === 'remove' ? '−' : '~'}</span>
              <span class="grow trunc">{h.title}{#if h.kind !== 'component'}&nbsp;<span class="d">· {h.kind}</span>{/if}</span>
            {/if}
            <span class="yn">
              <button class="y" aria-pressed={!off} aria-label="Accept {h.title}" onclick={() => delete app.hunkOff[h.id]}>✓</button>
              <button class="n" aria-pressed={off} aria-label="Reject {h.title}" onclick={() => (app.hunkOff[h.id] = true)}>✕</button>
            </span>
          </li>
          {#each hunkLines(h) as l, i (i)}<li class="hl" class:rej={off}>{l}</li>{/each}
        {/each}
      </ul>
      {#if spec}
        <div class="spec" class:bad={spec.violated.length > 0}>
          <div>{spec.counts}</div>
          {#each spec.violated as v (v)}<div class="v">✕ {v}</div>{/each}
          {#if spec.open}<div class="o">{spec.open}</div>{/if}
        </div>
      {/if}
      <div class="cs-f">
        <button class="btn pri" onclick={() => app.accept()} disabled={app.running || app.acceptedCount === 0}>Accept {app.acceptedCount}</button>
        <button class="btn" onclick={() => app.reject()} disabled={app.running}>Reject</button>
        <span class="grow"></span>
        <span class="muted" style="font-size:11px">click a row to focus it on the canvas</span>
      </div>
    {:else}
      <div class="cs-h"><span class="muted">{item.changeset.state === 'accepted' ? '✓' : item.changeset.state === 'rejected' ? '✕' : item.changeset.state === 'superseded' ? '↓' : '–'} {item.changeset.note ?? 'Still to review when this conversation ended.'}</span></div>
      {#if step}<div class="stp last">{step}</div>{/if}
    {/if}
  </div>
{/if}

<style>
  .cs { border: 1px solid var(--line-2); border-radius: 8px; margin-top: 6px; overflow: hidden; background: var(--panel); }
  .cs-h { display: flex; align-items: center; gap: 6px; padding: 5px 8px; background: var(--panel-2); font-size: 12px; }
  .cs.done .cs-h { background: var(--panel-2); }
  .cs .r { min-height: 24px; padding: 0 6px 0 8px; font-size: 12px; cursor: default; }
  .cs .r.focused { background: color-mix(in srgb, var(--accent-soft) 55%, transparent); }
  .rowhit { flex: 1; min-width: 0; display: flex; align-items: center; gap: 7px; border: 0; background: transparent; padding: 2px 0; text-align: left; cursor: pointer; }
  .loc { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 4px; color: var(--txt-3); opacity: 0.65; transition: color .12s, background .12s, opacity .12s; }
  .rowhit:hover .loc, .rowhit:focus-visible .loc, .r.focused .loc { color: var(--accent-txt); background: var(--accent-soft); opacity: 1; }
  .r .d { color: var(--txt-3); font-size: 11px; }
  .r.rej .grow { text-decoration: line-through; color: var(--txt-3); }
  .cs .r:has(+ .hl), .cs .hl:has(+ .hl) { border-bottom: 0; }
  .hl { padding: 0 8px 2px 24px; font-size: 11px; color: var(--txt-3); }
  .hl.rej { text-decoration: line-through; }
  .yn { display: inline-flex; border: 1px solid var(--line); border-radius: 5px; overflow: hidden; flex: none; }
  .yn button { border: 0; background: transparent; padding: 0 6px; font-size: 11px; line-height: 18px; color: var(--txt-3); }
  .yn button[aria-pressed="true"].y { background: var(--ok-soft); color: var(--ok); }
  .yn button[aria-pressed="true"].n { background: var(--err-soft); color: var(--err); }
  .spec { padding: 4px 8px; border-top: 1px solid var(--line); font-size: 11px; color: var(--txt-2); }
  .spec.bad > div:first-child { color: var(--err); }
  .spec .v { color: var(--err); padding-left: 8px; }
  .spec .o { color: var(--txt-3); white-space: pre-wrap; }
  .stp { padding: 3px 8px; border-bottom: 1px solid var(--line); font-size: 11px; color: var(--txt-2); }
  .stp.last { border-bottom: 0; border-top: 1px solid var(--line); }
  .cs-f { display: flex; gap: 6px; align-items: center; padding: 5px 8px; border-top: 1px solid var(--line); }
</style>
