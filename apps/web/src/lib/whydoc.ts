/**
 * The Inspector's "Why" section for one part (why it is here and why this value) or one net (where it and
 * its attributes come from), in rows of plain text built from the kernel's explain answer (design_query
 * explain). Read-only; where nothing is recorded it says so. See docs/design/agent-workflows.md §6.
 */
import type { ExplainAnswer, ExplainNetAnswer, Provenance } from '@4k7/schema';

export interface WhySection {
  /** A part: sheet, board (a design of several boards) and functional block, in one line. A net: its boards on a design of several, else empty. */
  where: string;
  /** The changesets that added and changed it, oldest first, then the pending change. */
  history: { text: string; tag: 'you' | 'agent' | 'pending'; time: string | null; what: string[] }[];
  /** A net's attributes now (set_net names), with the changeset that last set each; empty for a part. */
  attrs: { text: string; set_by: string }[];
  /** Spec items that name or count it; `status` with "· assumed" where the user has not confirmed it. */
  spec: { text: string; status: string; bad: boolean }[];
  ledger: ExplainAnswer['ledger'];
  waivers: { text: string; by: 'you' | 'agent' }[];
  /** The mates that carry a net to another board, with their pin pairs; empty for a part. */
  mates: string[];
  /** Where the part card's facts come from, and its datasheet link; null for a net. */
  card: { text: string; href?: string } | null;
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

/** The rows a part and a net have alike: history, spec items, ledger entries, waivers, not recorded. */
function common(a: Pick<ExplainAnswer, 'history' | 'spec' | 'ledger' | 'waivers' | 'not_recorded'>) {
  return {
    history: a.history.map((h) => ({
      text: `${h.change === 'pending' ? 'pending' : `#${h.entry} ${h.change}`} · ${h.summary}`,
      tag: h.change === 'pending' ? ('pending' as const) : h.by === 'user' ? ('you' as const) : ('agent' as const),
      time: h.time,
      what: h.what ?? [],
    })),
    spec: a.spec.map((s) => ({ text: s.text, status: s.assumed ? `${s.status} · assumed` : s.status, bad: s.status === 'violated' })),
    ledger: a.ledger,
    waivers: a.waivers.map((w) => ({ text: `${w.code}: ${w.reason}`, by: w.by === 'user' ? ('you' as const) : ('agent' as const) })),
    notRecorded: a.not_recorded,
  };
}

export function whySection(a: ExplainAnswer): WhySection {
  return {
    ...common(a),
    where: [`sheet ${a.sheet}`, a.board !== undefined && `board ${a.board}`, a.block && `block ${a.block}`].filter(Boolean).join(' · '),
    attrs: [],
    mates: [],
    card: a.card ? { text: provenanceText(a.card.provenance), ...(a.card.datasheet ? { href: a.card.datasheet } : {}) } : { text: 'no part card' },
  };
}

/** The Why section of a net: its boards and mates on a design of several boards, its attributes with who set them. */
export function whyNetSection(a: ExplainNetAnswer): WhySection {
  return {
    ...common(a),
    where: a.boards ? `${a.boards.length === 1 ? 'board' : 'boards'} ${a.boards.join(', ')}` : '',
    // set_by names the last accepted changeset; a pending change to the attribute comes after it
    attrs: a.attrs.map((x) => ({
      text: `${x.attr} ${x.value}`,
      set_by: a.history.some((h) => h.change === 'pending' && h.what?.some((w) => w.startsWith(`${x.attr} `) && w.endsWith(` → ${x.value}`))) ? 'not accepted yet' : x.set_by !== null ? `set by #${x.set_by}` : 'set before this session',
    })),
    mates: a.mates.map((m) => `${m.a} ↔ ${m.b} (${m.kind}): ${m.pins.join(', ')}`),
    card: null,
  };
}
