/**
 * The design document's spec section: each item of what the product must do, its status, "assumed"
 * where the agent wrote it and the user has not confirmed it, and how it was verified in words (each
 * verifier's check or measure with its result and why). Unverified and assumed items are printed as
 * such, never as passing. The spec comes from the kernel (get_spec); see docs/design/spec.md §7.
 */
import type { Hunk, SpecAnswer, SpecStatus, SpecVerifierResult } from '@4k7/schema';
import { BAND_MEASURES } from '@4k7/schema';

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

/** Whether a spec has a band verifier (then the Spec tab reads get_tolerances). */
export const hasBand = (spec: SpecAnswer | null | undefined) => !!spec?.items.some((it) => it.verify.some((v) => v.kind === 'measure' && BAND_MEASURES.includes(v.of)));

/** The Spec tab's text when the design has no spec. */
export const SPEC_EMPTY = 'No spec yet. The agent writes one with specify.';

/** A band of design_query get_tolerances. */
export interface TolBand { typ: number; worst: number[]; rss: number[]; unit: string }
/** A circuit of design_query get_tolerances, which the kernel answers untyped. See docs/design/tolerances.md §3. */
export interface TolCircuit {
  kind: 'divider' | 'regulator' | 'led' | 'rc';
  at: string;
  parts: string[];
  boards?: string[];
  voltage?: TolBand;
  current?: TolBand;
  tau?: TolBand;
  inputs: { name: string; ref: string; value: number; min: number; max: number; unit: string; from: 'stated' | 'card' | 'series' | 'default' | 'exact'; why: string }[];
}
export interface TolerancesAnswer { circuits: TolCircuit[] }

// numbers as the kernel's messages write them: 3 significant digits, an SI prefix, volts kept as volts
const PREFIX: [number, string][] = [[1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
const sig3 = (v: number) => String(Number(v.toPrecision(3)));
const scaleFor = (v: number, unit: string): [number, string] =>
  unit === 'V' && Math.abs(v) >= 0.1 && Math.abs(v) < 1000 ? [1, ''] : (PREFIX.find(([m]) => Math.abs(v) >= m * 0.9995) ?? PREFIX.at(-1)!);
const qty = (v: number, unit: string) => {
  const [m, p] = scaleFor(v, unit);
  return `${sig3(v / m)} ${p}${unit}`;
};
const span = (lo: number, hi: number, unit: string) => {
  const [m, p] = scaleFor(Math.max(Math.abs(lo), Math.abs(hi)), unit);
  return `${sig3(lo / m)}–${sig3(hi / m)} ${p}${unit}`;
};

const bandOf = (c: TolCircuit) => (c.voltage ?? c.current ?? c.tau)!;
const subjectOf = (c: TolCircuit) => (c.kind === 'led' ? `${c.at}'s current` : c.kind === 'rc' ? `${c.at}'s time constant` : c.at);
const owner = (ref: string) => ref.split('.')[0]!;

/** A circuit's band in words, the gating one first: "4.43–5.61 V worst case (RSS 4.64–5.33 V)". */
export function bandRange(c: TolCircuit, rss = false): string {
  const b = bandOf(c);
  const worst = span(b.worst[0]!, b.worst[1]!, b.unit);
  const r = span(b.rss[0]!, b.rss[1]!, b.unit);
  return rss ? `${r} RSS (worst case ${worst})` : `${worst} worst case (RSS ${r})`;
}

/** The circuit a band verifier reads: the divider or fixed regulator making the net, the LED, the RC node. */
function circuitOf(v: SpecVerifierResult, tol: TolerancesAnswer | null | undefined): TolCircuit | undefined {
  if (v.kind !== 'measure' || !BAND_MEASURES.includes(v.of)) return undefined;
  const kinds = v.of === 'led.current' ? ['led'] : v.of === 'net.rc_time' ? ['rc'] : ['divider', 'regulator'];
  const at = v.of === 'led.current' ? v.part : v.net;
  return tol?.circuits.find((c) => kinds.includes(c.kind) && c.at === at);
}

const FROM: Record<string, string> = { stated: 'stated', series: 'no tolerance set: by its E series', default: 'no tolerance set: the default' };

/** Where the band comes from, in words: "reference 0.772–0.828 V from U1's card, R1/R2 at 5 % (stated)". */
function inputsText(c: TolCircuit): string {
  const pct = (i: TolCircuit['inputs'][number]) => `${String(Number((((i.max - i.min) / 2 / Math.abs(i.value || 1)) * 100).toPrecision(2)))} %`;
  const out: string[] = [];
  for (let k = 0; k < c.inputs.length; k++) {
    const i = c.inputs[k]!;
    if (i.name === 'Vref' || i.name === 'Vout') {
      const what = i.name === 'Vref' ? 'reference' : 'output';
      out.push(i.from === 'exact' ? `${what} ${qty(i.value, i.unit)} at ${i.ref}, taken as exact: no min/max on ${owner(i.ref)}'s card` : `${what} ${span(i.min, i.max, i.unit)} from ${owner(i.ref)}'s card`);
    } else if (i.name === 'Vs') out.push(`supply ${i.from === 'exact' ? qty(i.value, i.unit) : span(i.min, i.max, i.unit)} (${i.why})`);
    else if (i.name === 'Vf') out.push(`${i.ref}'s Vf ${qty(i.value, i.unit)} at ${pct(i)} (${FROM[i.from] ?? i.why})`);
    else {
      // resistors (capacitors) of one grade and source together: "R1/R2 at 5 % (stated)"
      const same = [i];
      while (c.inputs[k + 1] && c.inputs[k + 1]!.unit === i.unit && c.inputs[k + 1]!.from === i.from && pct(c.inputs[k + 1]!) === pct(i)) same.push(c.inputs[++k]!);
      const who = same.length > 1 ? same.map((x) => x.ref).join('/') : `${i.ref} ${qty(i.value, i.unit)}`;
      out.push(`${who} at ${pct(i)} (${FROM[i.from] ?? i.why})`);
    }
  }
  return list(out);
}

/** The boards a circuit's parts are on, in words, on a design of several boards: "D1 and R4 on LED board, U2 on Main". */
function boardsText(c: TolCircuit, boardOf: (ref: string) => string | undefined): string {
  const by = new Map<string, string[]>();
  for (const ref of new Set([...c.parts, ...c.inputs.map((i) => owner(i.ref))])) {
    const b = boardOf(ref);
    if (b !== undefined) by.set(b, [...(by.get(b) ?? []), ref]);
  }
  return [...by].map(([b, refs]) => `${list(refs)} on ${b}`).join(', ');
}

/**
 * A band verifier's lines in the Spec tab: the band, where it comes from and, on several boards, the boards. The band
 * is the kernel's own words (its message rounds the unrounded band), the inputs and boards are get_tolerances'; the
 * why is cut to its verdict and fix, as the lines say the rest. See docs/design/ui.md, "Spec".
 */
function bandLines(v: SpecVerifierResult, c: TolCircuit, boardOf?: (ref: string) => string | undefined): { band: string[]; why: string } {
  const rss = v.kind === 'measure' && v.basis === 'rss';
  // the kernel's why: "<subject> is <band> from <inputs>, wanted …; <fix>" (or ", inside …", ": inside …, but …")
  const start = v.why.indexOf(`${subjectOf(c)} is `);
  const from = start < 0 ? -1 : v.why.indexOf(' from ', start);
  const tail = from < 0 ? null : /(?:, |: )((?:wanted|inside) [\s\S]*)$/.exec(v.why.slice(from));
  const said = tail ? v.why.slice(start, from) : `${subjectOf(c)} is ${bandRange(c, rss)}`;
  const boards = boardOf ? boardsText(c, boardOf) : '';
  const band = [
    `${said}, nominal ${qty(bandOf(c).typ, bandOf(c).unit)}${rss ? "; the item is held to RSS, not the worst case" : ''}`,
    `from ${inputsText(c)}`,
    ...(boards ? [`on the boards: ${boards}`] : []),
  ];
  return { band, why: tail ? `${v.why.slice(0, start)}${tail[1]}` : v.why };
}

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
  /** Each verifier in words, with its result and why; a band verifier also with its band's lines (band, inputs, boards). */
  how: { text: string; result: SpecVerifierResult['result']; why: string; band?: string[] }[];
  /** The kind of each verifier, in the order of `how` (a manual one can be ticked). */
  kinds: SpecVerifierResult['kind'][];
  /** The agent's question this assumption answers until the user does (its options and default); null when none is open. */
  question: NonNullable<SpecAnswer['items'][number]['asked']> | null;
}

const ORDER: Record<SpecStatus, number> = { violated: 0, unverified: 1, waived: 2, verified: 3 };

/**
 * The inspector's Spec tab, read-only: the card's counts line, then a row per item, violated first, then
 * unverified, waived and verified. Null when the design has no spec. See docs/design/spec.md §7. With the design's
 * get_tolerances answer a band verifier shows its band and inputs in words, and with the components' boards (a
 * design of several) the boards they are on (docs/design/tolerances.md §5, step 6).
 */
export function specTab(spec: SpecAnswer | null | undefined, tol?: TolerancesAnswer | null, components?: { refdes: string; board?: string }[]): { counts: string; rows: SpecRow[] } | null {
  const line = specLine(spec, null);
  if (!spec || !line) return null;
  const boards = new Map((components ?? []).flatMap((c) => (c.board !== undefined ? [[c.refdes, c.board] as const] : [])));
  const boardOf = boards.size ? (ref: string) => boards.get(ref) : undefined;
  const how = (v: SpecVerifierResult) => {
    const c = circuitOf(v, tol);
    return { text: verifierText(v, true), result: v.result, ...(c ? bandLines(v, c, boardOf) : { why: v.why }) };
  };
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
      how: it.verify.map(how),
      kinds: it.verify.map((v) => v.kind),
      question: it.assumed && it.asked ? it.asked : null,
    }));
  return { counts: line.counts, rows };
}
