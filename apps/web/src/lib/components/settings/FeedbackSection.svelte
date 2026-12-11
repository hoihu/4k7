<script lang="ts">
  import { feedbackFile, feedbackIssueUrl, feedbackMarkdown } from '@4k7/schema';
  import { app } from '../../app.svelte.ts';
  import Section from './Section.svelte';

  /** What the agent noted about 4k7 itself (app_feedback): read, copied or turned into a GitHub issue here. See docs/design/ai-loop.md §7. */
  const notes = $derived(app.feedback.items);
  /** The note (or 'all') whose text was copied a moment ago. */
  let copied = $state<string | null>(null);

  const day = (iso: string) => new Date(iso).toLocaleDateString();

  async function copy(what: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copied = what;
      setTimeout(() => (copied = null), 1500);
    } catch {
      app.flash('Copy failed: the browser did not allow it.');
    }
  }

  const saved = (p: Promise<void>) => p.catch((e: Error) => app.flash(`Not saved: ${e.message}`));
</script>

<Section id="feedback" title="Agent feedback">
  {#snippet status()}
    {#if notes.length}<button class="btn" onclick={() => copy('all', feedbackFile(notes))} title="Every note as one Markdown text, the ones noted most often first">{copied === 'all' ? 'Copied' : 'Copy all'}</button>{/if}
  {/snippet}

  <p class="intro">
    While it works on a design, the agent notes where 4k7 itself got in its way: a refusal it could not act on, an operation that is missing,
    a result it had to work around. The notes are kept on this computer and sent nowhere. To tell the people who build 4k7, open an issue from a note.
  </p>
  {#if !notes.length}
    <p class="none muted">No notes yet.</p>
  {/if}
  {#each notes as n (n.id)}
    {@const last = n.reports[n.reports.length - 1]}
    <article class="note">
      <b class="title">{n.title}</b>
      <div class="tags">
        <span class="tag">{n.kind}</span><span class="tag">{n.area}</span>
        {#if n.count > 1}<span class="tag hard">noted {n.count} times</span>{/if}
        {#if n.issueAt}<span class="tag ok">issue opened {day(n.issueAt)}</span>{/if}
        {#if last}<span class="muted">{day(last.at)} · {last.agent} · 4k7 {last.version}</span>{/if}
      </div>
      {#if last}
        <p class="detail">{last.detail}</p>
        {#if last.calls.length}
          <details>
            <summary>The tool calls before it</summary>
            <ul class="mono">{#each last.calls as c, i (i)}<li>{c}</li>{/each}</ul>
          </details>
        {/if}
      {/if}
      {#if n.reports.length > 1}
        <details>
          <summary>Earlier reports</summary>
          {#each n.reports.slice(0, -1).reverse() as r (r.at)}<p class="detail"><span class="muted">{day(r.at)} · {r.agent}:</span> {r.detail}</p>{/each}
        </details>
      {/if}
      <div class="row">
        <a class="btn" href={feedbackIssueUrl(n)} target="_blank" rel="noreferrer" onclick={() => saved(app.feedback.issueOpened(n.id))} title="Opens GitHub's new-issue form with this note filled in. Read it there before you submit: it can name parts and nets of your design.">Open GitHub issue</a>
        <button class="btn" onclick={() => copy(n.id, feedbackMarkdown(n, { heading: true }))}>{copied === n.id ? 'Copied' : 'Copy'}</button>
        <span class="grow"></span>
        <button class="ib" onclick={() => saved(app.feedback.remove(n.id))} title="Delete this note">Delete</button>
      </div>
    </article>
  {/each}
</Section>

<style>
  .intro, .none { margin: 0; padding: 8px 10px; border-bottom: 1px solid var(--line); color: var(--txt-2); }
  .none { border-bottom: 0; }
  .note { padding: 8px 10px; border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: 5px; min-width: 0; }
  .note:last-child { border-bottom: 0; }
  .title { overflow-wrap: anywhere; }
  .tags { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; font-size: 11px; }
  .detail { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  details { font-size: 12px; }
  summary { color: var(--txt-3); cursor: pointer; }
  details .detail { margin-top: 4px; }
  ul { margin: 4px 0 0; padding-left: 16px; font-size: 11.5px; overflow-wrap: anywhere; }
  .row { display: flex; gap: 6px; align-items: center; margin-top: 2px; }
  a.btn { color: var(--txt); text-decoration: none; }
</style>
