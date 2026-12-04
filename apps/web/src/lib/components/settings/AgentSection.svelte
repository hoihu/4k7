<script lang="ts">
  import { app } from '../../app.svelte.ts';
  import type { Settings } from '../../persist.ts';
  import Field from './Field.svelte';
  import Section from './Section.svelte';

  function set<K extends keyof Settings>(k: K, v: Settings[K]) {
    void app.updateSettings({ [k]: v } as Partial<Settings>);
  }
  /** A limit from its field: empty, zero or not a number is none. */
  function limit(k: 'budgetTokens' | 'budgetMinutes', e: Event) {
    const n = Number((e.currentTarget as HTMLInputElement).value);
    set(k, n > 0 ? n : null);
  }
</script>

<Section id="agent" title="Changesets">
  <Field label="Autonomy" hint="Stop at gates and Auto-commit apply a changeset as soon as the checks pass; Stop at gates also ends the run at each gate (architecture, schematic, placement, routing, files).">
    <div class="seg">
      <button aria-pressed={app.settings.mode === 'review'} onclick={() => set('mode', 'review')}>Review each changeset</button>
      <button aria-pressed={app.settings.mode === 'gates'} onclick={() => set('mode', 'gates')}>Stop at gates</button>
      <button aria-pressed={app.settings.mode === 'auto'} onclick={() => set('mode', 'auto')}>Auto-commit when clean</button>
    </div>
  </Field>
  <Field label="Fix budget" hint="How many verification rounds the agent gets per request. Applies to new conversations.">
    <div class="seg">
      {#each [2, 3, 5, 8] as n (n)}<button aria-pressed={app.settings.fixBudget === n} onclick={() => set('fixBudget', n)}>{n} rounds</button>{/each}
    </div>
  </Field>
  <Field label="Run budget" hint="A limit per request of the in-app agent, in tokens (in and out) and minutes; empty = none. At the limit the run stops at the next gate; where none comes it stops at 1.5 times the limit. Review and Stop at gates stop at every gate anyway.">
    <div class="lim">
      <label>tokens <input class="text" type="number" min="0" step="10000" placeholder="none" value={app.settings.budgetTokens ?? ''} onchange={(e) => limit('budgetTokens', e)} /></label>
      <label>minutes <input class="text" type="number" min="0" step="5" placeholder="none" value={app.settings.budgetMinutes ?? ''} onchange={(e) => limit('budgetMinutes', e)} /></label>
    </div>
  </Field>
</Section>

<style>
  .lim { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--txt-2); }
  .lim input { width: 7em; margin-left: 4px; }
</style>
