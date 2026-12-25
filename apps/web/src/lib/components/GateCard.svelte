<script lang="ts">
  import type { GateCard } from '@4k7/schema';
  import { gateView } from '../gatecard.ts';

  /** The card the agent posted at a gate (reach_gate), read-only. See docs/design/agent-workflows.md §5. */
  let { card }: { card: GateCard } = $props();
  const v = $derived(gateView(card));
</script>

<div class="cs" aria-label="Gate card">
  <div class="cs-h"><b class="grow trunc">{v.title}</b><span class="muted">{v.findings}</span></div>
  <div class="row">{v.score}</div>
  <div class="row muted">{v.since}</div>
  <details class="row">
    <summary>{v.spec}</summary>
    <ul>{#each v.items as i (i.id)}<li class={i.status}><span class="st">{i.status}{i.assumed ? ', assumed' : ''}</span> {i.text}</li>{/each}</ul>
  </details>
  {#if v.assumptions.length}<div class="row"><span class="muted">Assumptions</span><ul>{#each v.assumptions as a, n (n)}<li>{a}</li>{/each}</ul></div>{/if}
  {#each v.review as r, n (n)}<div class="row muted">{r}</div>{/each}
  {#each v.proposals as p, n (n)}<div class="row">{p}</div>{/each}
  {#if v.shown.length}<details class="row"><summary>{v.findings}</summary><ul>{#each v.shown as f, n (n)}<li>{f}</li>{/each}</ul></details>{/if}
  {#if v.questions.length}<div class="row"><span class="muted">Open questions (answer them in the Spec tab)</span><ul>{#each v.questions as q, n (n)}<li>{q}</li>{/each}</ul></div>{/if}
</div>

<style>
  .cs { border: 1px solid var(--line-2); border-radius: 8px; margin-top: 6px; overflow: hidden; background: var(--panel); font-size: 12px; }
  .cs-h { display: flex; align-items: center; gap: 6px; padding: 5px 8px; background: var(--panel-2); }
  .row { padding: 4px 8px; border-top: 1px solid var(--line); }
  .row summary { cursor: default; }
  ul { margin: 2px 0 0; padding-left: 16px; }
  .st { color: var(--txt-3); }
  li.violated .st { color: var(--err); }
  .grow { flex: 1; min-width: 6em; }
</style>
