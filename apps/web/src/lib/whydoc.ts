/**
 * The Inspector's "Why" section for one part (why it is here and why this value) or one net (where it and
 * its attributes come from), in rows of plain text built from the kernel's explain answer (design_query
 * explain). Read-only; where nothing is recorded it says so. See docs/design/agent-workflows.md §6.
 */
import type { ExplainAnswer, ExplainNetAnswer, ExplainValueAnswer, Provenance } from '@4k7/schema';
import { bandRange, type TolCircuit, type TolerancesAnswer } from './specdoc.ts';

export interface WhySection {
  /** A part: sheet, board (a design of several boards) and functional block, in one line. A net: its boards on a design of several, else empty. */
  where: string;
  /** The changesets that added and changed it, oldest first, then the pending change. */
  history: { text: string; tag: 'you' | 'agent' | 'pending'; time: string | null; what: string[] }[];
  /** A net's attributes now (set_net names), with the changeset that last set each; empty for a part. */
  attrs: { text: string; set_by: string }[];
  /** A part's values (set_param names) with who set each and the calc call behind it; `bad`: its result is not the value. Empty for a net. */
  values: { text: string; set_by: string; calc?: string; bad: boolean }[];
  /** The circuits it is part of (get_tolerances): a feedback divider with the rail it sets and that rail's band; empty for a net. */
  circuits: string[];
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
  if (p.source === 'kicad') return `part card from a KiCad symbol${note}`;
  // an imported card names its datasheet by hash: say "its datasheet" rather than the hash
  const doc = p.document && !p.document.startsWith('sha256:') ? `the datasheet ${p.document}` : 'its datasheet';
  return `part card from ${doc}${p.page ? `, page ${p.page}` : ''}${note}`;
}

/** Who set an attribute or value: the last accepted changeset, a pending change to it, or before this session. */
function setByText(history: ExplainAnswer['history'], name: string, value: string, setBy: number | null): string {
  // set_by names the last accepted changeset; a pending change to it comes after it
  const pending = history.some((h) => h.change === 'pending' && h.what?.some((w) => w === `${name} ${value}` || (w.startsWith(`${name} `) && w.endsWith(` → ${value}`))));
  return pending ? 'not accepted yet' : setBy !== null ? `set by #${setBy}` : 'set before this session';
}

const kv = (o: Record<string, number | string>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(', ');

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

/** A circuit a part is in, in words: "Feedback divider R1/R2 at U1.VSNS sets +5V, whose band is 4.43–5.61 V worst case (RSS 4.64–5.33 V)". */
function circuitText(c: TolCircuit): string {
  const ref = (name: string) => c.inputs.find((i) => i.name === name)?.ref ?? '?';
  switch (c.kind) {
    case 'divider':
      return `Feedback divider ${ref('Rt')}/${ref('Rb')} at ${ref('Vref')} sets ${c.at}, whose band is ${bandRange(c)}`;
    case 'regulator':
      return `Fixed regulator ${c.parts[0]} makes ${c.at}, whose band is ${bandRange(c)}`;
    case 'led':
      return `LED ${c.at} with ${ref('R')}: its current is ${bandRange(c)}`;
    case 'rc':
      return `RC node ${c.at} (${c.parts.join(', ')}): its time constant is ${bandRange(c)}`;
  }
}

/**
 * The Why section of a part; with its value answer (explain { value }) also its values and the calc call behind each,
 * and with the design's get_tolerances answer the circuits it is in (docs/design/tolerances.md §5, step 6).
 */
export function whySection(a: ExplainAnswer, v?: ExplainValueAnswer, tol?: TolerancesAnswer | null): WhySection {
  const c = common(a);
  return {
    ...c,
    circuits: (tol?.circuits ?? []).filter((x) => x.parts.includes(a.ref)).map(circuitText),
    values: (v?.params ?? []).map((p) => ({
      text: `${p.param} ${p.value}`,
      set_by: setByText(v!.history, p.param, p.value, p.set_by),
      ...(p.calc ? { calc: `from calc ${p.calc.fn}(${kv(p.calc.args)}) → ${kv(p.calc.result)}${p.calc.matches ? '' : ' · result does not match the value'}` } : {}),
      bad: p.calc?.matches === false,
    })),
    notRecorded: [...c.notRecorded, ...(v?.not_recorded ?? []).filter((n) => !c.notRecorded.includes(n))],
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
    attrs: a.attrs.map((x) => ({ text: `${x.attr} ${x.value}`, set_by: setByText(a.history, x.attr, x.value, x.set_by) })),
    values: [],
    circuits: [],
    mates: a.mates.map((m) => `${m.a} ↔ ${m.b} (${m.kind}): ${m.pins.join(', ')}`),
    card: null,
  };
}
