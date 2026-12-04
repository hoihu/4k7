/**
 * The Inspector's "Why" section for one part: why it is here and why this value, in rows of plain text
 * built from the kernel's explain answer (design_query explain). Read-only; where nothing is recorded it
 * says so. See docs/design/agent-workflows.md §6.
 */
import type { ExplainAnswer, Provenance } from '@4k7/schema';

export interface WhySection {
  /** Sheet, board (a design of several boards) and functional block, in one line. */
  where: string;
  /** The changesets that added and changed it, oldest first, then the pending change. */
  history: { text: string; tag: 'you' | 'agent' | 'pending'; time: string | null; what: string[] }[];
  /** Spec items that name or count it; `status` with "· assumed" where the user has not confirmed it. */
  spec: { text: string; status: string; bad: boolean }[];
  ledger: ExplainAnswer['ledger'];
  waivers: { text: string; by: 'you' | 'agent' }[];
  /** Where the part card's facts come from, and its datasheet link. */
  card: { text: string; href?: string };
  /** Each kind nothing records, as the kernel says it. */
  notRecorded: string[];
}

function provenanceText(p: Provenance): string {
  const note = p.note ? ` (${p.note})` : '';
  if (p.source === 'builtin') return `built-in part card${note}`;
  if (p.source === 'user') return `part card entered by the user${note}`;
  // an imported card names its datasheet by hash: say "its datasheet" rather than the hash
  const doc = p.document && !p.document.startsWith('sha256:') ? `the datasheet ${p.document}` : 'its datasheet';
  return `part card from ${doc}${p.page ? `, page ${p.page}` : ''}${note}`;
}

export function whySection(a: ExplainAnswer): WhySection {
  return {
    where: [`sheet ${a.sheet}`, a.board !== undefined && `board ${a.board}`, a.block && `block ${a.block}`].filter(Boolean).join(' · '),
    history: a.history.map((h) => ({
      text: `${h.change === 'pending' ? 'pending' : `#${h.entry} ${h.change}`} · ${h.summary}`,
      tag: h.change === 'pending' ? 'pending' : h.by === 'user' ? 'you' : 'agent',
      time: h.time,
      what: h.what ?? [],
    })),
    spec: a.spec.map((s) => ({ text: s.text, status: s.assumed ? `${s.status} · assumed` : s.status, bad: s.status === 'violated' })),
    ledger: a.ledger,
    waivers: a.waivers.map((w) => ({ text: `${w.code}: ${w.reason}`, by: w.by === 'user' ? 'you' : 'agent' })),
    card: a.card ? { text: provenanceText(a.card.provenance), ...(a.card.datasheet ? { href: a.card.datasheet } : {}) } : { text: 'no part card' },
    notRecorded: a.not_recorded,
  };
}
