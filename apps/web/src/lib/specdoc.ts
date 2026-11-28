/**
 * The design document's spec section: each item of what the product must do, its status, "assumed"
 * where the agent wrote it and the user has not confirmed it, and how it was verified in words (each
 * verifier's check or measure with its result and why). Unverified and assumed items are printed as
 * such, never as passing. The spec comes from the kernel (get_spec); see docs/design/spec.md §7.
 */
import type { SpecAnswer, SpecVerifierResult } from '@4k7/schema';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

const MEASURE: Record<string, [string, string]> = {
  'board.width_mm': ['board width', ' mm'],
  'board.height_mm': ['board height', ' mm'],
  'board.layers': ['copper layers', ''],
  'board.open_connections': ['open connections', ''],
  'parts.fitted': ['fitted parts', ''],
  'net.voltage': ['voltage', ' V'],
  'net.max_current': ['current', ' A'],
};
const range = (min: number | undefined, max: number | undefined, unit: string) =>
  min !== undefined && max !== undefined ? (min === max ? `${min}${unit}` : `${min} to ${max}${unit}`) : min !== undefined ? `at least ${min}${unit}` : `at most ${max}${unit}`;

/** What a verifier looks at, in words (HTML). */
function verifierText(v: SpecVerifierResult): string {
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
      return `Measure: ${name}${v.net !== undefined ? ` of ${esc(v.net)}` : ''}${on} ${range(v.min, v.max, unit)}`;
    }
    case 'check':
      return `Check: <span class="mono">${esc(v.code)}</span> finds nothing${v.entities?.length ? ` on ${esc(list(v.entities))}` : ''}`;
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
      ? it.verify.map((v) => `${verifierText(v)} → ${v.result}: ${esc(v.why)}`).join('<br>')
      : '<span class="muted">no verifier yet</span>';
    return `<tr><td>${esc(it.text)}</td><td>${status}${assumed}</td><td>${how}</td></tr>`;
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
