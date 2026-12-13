import type { TransactionResult } from '@4k7/schema';
import { measureDelta } from './optimize.ts';

/** What the effects of one transaction may take together, and what of each is kept at least (characters). */
const EFFECTS_CHARS = 6000;
const EFFECT_MIN = 40;
/** What the introduced findings may take together (the rest counted: get_board has them all), and a message cut then. */
const INTRODUCED_CHARS = 5000;
const MESSAGE_MAX = 300;
const RESOLVED_SHOWN = 30;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * The effects cut to one length so that together they stay within EFFECTS_CHARS (the longest cut
 * first, short ones stay whole): a transaction of 195 ops whose moves each listed what followed and
 * its checks came back as 110k characters, too long to return to the agent.
 */
export function fitEffects(effects: string[]): string[] {
  const total = (n: number) => effects.reduce((s, e) => s + Math.min(e.length, n), 0);
  if (total(Infinity) <= EFFECTS_CHARS) return effects;
  let [lo, hi] = [EFFECT_MIN, Math.max(...effects.map((e) => e.length))];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (total(mid) <= EFFECTS_CHARS) lo = mid;
    else hi = mid - 1;
  }
  return effects.map((e) => cut(e, lo));
}

/** Transaction result as sent to a model: effects, counts, introduced/resolved diagnostics, short enough to return (TOOL_RESULT_CHARS). */
export function compactTx(r: TransactionResult) {
  type Shown = { severity: string; code: string; entities: string[]; message: string; fix?: unknown };
  const all: Shown[] = r.introduced.map((d) => ({ severity: d.severity, code: d.code, entities: d.entities, message: d.message, ...(d.fixHints ? { fix: d.fixHints } : {}) }));
  let introduced = all;
  if (JSON.stringify(all).length > INTRODUCED_CHARS) {
    // (too many to list: the first ones, cut short, without their fix hints, while they fit)
    introduced = [];
    let used = 0;
    for (const d of all) {
      const x = { severity: d.severity, code: d.code, entities: d.entities.slice(0, 8), message: cut(d.message, MESSAGE_MAX) };
      used += JSON.stringify(x).length + 1;
      if (used > INTRODUCED_CHARS && introduced.length) break;
      introduced.push(x);
    }
  }
  const more = r.introduced.slice(introduced.length);
  return {
    status: r.status,
    ...(r.dryRun ? { dry_run: true } : {}),
    ...(r.rejection ? { rejection: r.rejection } : {}),
    effects: fitEffects(r.results.map((x) => x.effect)),
    diagnostics_now: r.counts,
    introduced,
    ...(more.length ? { introduced_more: `${more.length} more (${[...new Set(more.map((d) => d.code))].join(', ')}): get_board lists them` } : {}),
    resolved: r.resolved.slice(0, RESOLVED_SHOWN).map((d) => `${d.code} ${d.entities.slice(0, 8).join(',')}`),
    ...(r.resolved.length > RESOLVED_SHOWN ? { resolved_more: r.resolved.length - RESOLVED_SHOWN } : {}),
    ...(r.scope ? { scope: r.scope } : {}),
  };
}

/** One-line human summary of a transaction result. */
export function describeTx(r: TransactionResult): string {
  if (r.status !== 'ok') return `refused op ${r.rejection!.opIndex + 1}: ${r.rejection!.code} — ${r.rejection!.message}`;
  const parts = [`${r.results.length} applied`];
  if (r.scope) parts.push(`ripple ${r.scope.ripple.length} · ${measureDelta(r.scope.baseline, r.scope.measures) || 'measures unchanged'}`);
  if (r.introduced.length) parts.push(`+${r.introduced.length} diag (${[...new Set(r.introduced.map((d) => d.code))].slice(0, 6).join(', ')})`);
  if (r.resolved.length) parts.push(`−${r.resolved.length} diag`);
  return parts.join(' · ');
}
