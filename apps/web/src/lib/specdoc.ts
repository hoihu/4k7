/**
 * The design document's spec section: each item of what the product must do, its status, "assumed"
 * where the agent wrote it and the user has not confirmed it, and how it was verified in words (each
 * verifier's check or measure with its result and why). Unverified and assumed items are printed as
 * such, never as passing. The spec comes from the kernel (get_spec); see docs/design/spec.md §7.
 */
import type { Hunk, SpecAnswer, SpecStatus, SpecVerifierResult } from '@4k7/schema';

const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

const MEASURE: Record<string, [string, string]> = {
  'board.width_mm': ['board width', ' mm'],
  'board.height_mm': ['board height', ' mm'],
  'board.layers': ['copper layers', ''],
  'board.open_connections': ['open connections', ''],
  'parts.fitted': ['fitted parts', ''],
  'net.voltage': ['voltage', ' V'],
  'net.max_current': ['current', ' A'],
  'led.current': ['LED current', ' A'],
  'net.rc_time': ['RC time constant', ' s'],
};
const range = (min: number | undefined, max: number | undefined, unit: string) =>
  min !== undefined && max !== undefined ? (min === max ? `${min}${unit}` : `${min} to ${max}${unit}`) : min !== undefined ? `at least ${min}${unit}` : `at most ${max}${unit}`;

/** What a verifier looks at, in words: HTML, or plain text for the Spec tab. */
function verifierText(v: SpecVerifierResult, plain = false): string {
  const esc = plain ? (s: string) => s : escHtml;
  const on = 'board' in v && v.board !== undefined ? ` on board ${esc(v.board)}` : '';
  switch (v.kind) {
    case 'part': {
      const what = [v.pins?.length ? `with pins ${esc(list(v.pins))}` : '', v.text?.length ? `matching ${esc(v.text.map((t) => `"${t}"`).join(' or '))}` : ''].filter(Boolean).join(' ');
      const part = `a fitted ${esc(v.category ?? 'part')}${what ? ` ${what}` : ''}${on}`;
      const min = v.min ?? 1;
      const count = v.max === 0 ? 'none fitted' : v.max !== undefined ? `${range(min, v.max, '')} of them` : min > 1 ? `at least ${min} of them` : '';
      return `Part: ${part}${count ? `, ${count}` : ''}`;
    }
    case 'measure': {
      const [name, unit] = MEASURE[v.of] ?? [v.of, ''];
      return `Measure: ${name}${v.net !== undefined ? ` of ${esc(v.net)}` : ''}${v.part !== undefined ? ` of ${esc(v.part)}` : ''}${on} ${range(v.min, v.max, unit)}${v.basis === 'rss' ? ' (RSS)' : ''}`;
    }
    case 'check':
      return `Check: ${plain ? v.code : `<span class="mono">${esc(v.code)}</span>`} finds nothing${v.entities?.length ? ` on ${esc(list(v.entities))}` : ''}`;
    case 'manual':
      return `Checked by hand${v.note ? ` (${esc(v.note)})` : ''}${v.done ? '' : ', not ticked yet'}`;
  }
}

/** The section's HTML, or null when the design has no spec (the section is left out). */
export function specHtml(spec: SpecAnswer | null): string | null {
  if (!spec?.items.length) return null;
  const rows = spec.items.map((it) => {
    const status = it.status === 'violated' ? `<b style="color:#b91c1c">violated</b>` : it.status;
    const assumed = it.assumed ? `<br><span class="muted">assumed, not confirmed</span>` : '';
    const how = it.verify.length
      ? it.verify.map((v) => `${verifierText(v)} → ${v.result}: ${escHtml(v.why)}`).join('<br>')
      : '<span class="muted">no verifier yet</span>';
    return `<tr><td>${escHtml(it.text)}</td><td>${status}${assumed}</td><td>${how}</td></tr>`;
  });
  return (
    `<p>What the design must do, and how each item was checked against the design as it is. An unverified item has not been shown to hold; an assumed one was decided by the AI where the brief left it open and has not been confirmed.</p>` +
    `<table><thead><tr><th>Item</th><th>Status</th><th>How it was verified</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
  );
}

/** The changeset card's spec line (plain text; the card renders it). */
export interface SpecLine {
  /** `Spec: 7 of 9 verified · 1 violated · 1 unverified · 1 waived · 2 assumed`, zero counts left out. */
  counts: string;
  /** The text of each violated item. */
  violated: string[];
  /** The agent's spec_open text, if the proposal carried one. */
  open: string | null;
}

/**
 * The spec line on the changeset card: the counts of the design after the changeset, the violated items by
 * name and the agent's spec_open. Null when the design has no spec (no line). See docs/design/spec.md §5.
 */
export function specLine(spec: SpecAnswer | null | undefined, specOpen: string | undefined | null): SpecLine | null {
  if (!spec?.items.length) return null;
  const c = spec.counts;
  const rest = (['violated', 'unverified', 'waived', 'assumed'] as const).filter((k) => c[k] > 0).map((k) => `${c[k]} ${k}`);
  return {
    counts: [`Spec: ${c.verified} of ${spec.items.length} verified`, ...rest].join(' · '),
    violated: spec.items.filter((it) => it.status === 'violated').map((it) => it.text),
    open: specOpen?.trim() || null,
  };
}

/**
 * The lines the changeset card shows under a hunk's row: for a spec item, its verifiers in words, then the user's
 * quote or "assumed" (the kernel's details); other hunks keep their details for the row's tooltip. See
 * docs/design/spec.md §4.
 */
export function hunkLines(h: Hunk): string[] {
  return h.kind === 'spec' ? h.details : [];
}

/** The Spec tab's text when the design has no spec. */
export const SPEC_EMPTY = 'No spec yet. The agent writes one with specify.';

/** One row of the inspector's Spec tab (plain text; the tab renders it). */
export interface SpecRow {
  id: string;
  text: string;
  /** The status word, with `· assumed` where the agent wrote it and the user has not confirmed it. */
  status: string;
  /** Decided by the agent, not confirmed by the user yet. */
  assumed: boolean;
  /** Violated: shown first and in red. */
  bad: boolean;
  /** The boards the item's verifiers name (a design of several boards). */
  boards: string[];
  /** Each verifier in words, with its result and why. */
  how: { text: string; result: SpecVerifierResult['result']; why: string }[];
  /** The kind of each verifier, in the order of `how` (a manual one can be ticked). */
  kinds: SpecVerifierResult['kind'][];
  /** The agent's question this assumption answers until the user does (its options and default); null when none is open. */
  question: NonNullable<SpecAnswer['items'][number]['asked']> | null;
}

const ORDER: Record<SpecStatus, number> = { violated: 0, unverified: 1, waived: 2, verified: 3 };

/**
 * The inspector's Spec tab, read-only: the card's counts line, then a row per item, violated first, then
 * unverified, waived and verified. Null when the design has no spec. See docs/design/spec.md §7.
 */
export function specTab(spec: SpecAnswer | null | undefined): { counts: string; rows: SpecRow[] } | null {
  const line = specLine(spec, null);
  if (!spec || !line) return null;
  const rows = spec.items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => ORDER[a.it.status] - ORDER[b.it.status] || a.i - b.i)
    .map(({ it }): SpecRow => ({
      id: it.id,
      text: it.text,
      status: it.assumed ? `${it.status} · assumed` : it.status,
      assumed: it.assumed,
      bad: it.status === 'violated',
      boards: [...new Set(it.verify.flatMap((v) => ('board' in v && v.board !== undefined ? [v.board] : [])))],
      how: it.verify.map((v) => ({ text: verifierText(v, true), result: v.result, why: v.why })),
      kinds: it.verify.map((v) => v.kind),
      question: it.assumed && it.asked ? it.asked : null,
    }));
  return { counts: line.counts, rows };
}
