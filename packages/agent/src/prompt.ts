/**
 * System prompt and per-turn design context. The system prompt is static (cacheable);
 * the design state travels with each user message.
 */
import { DESIGN_GUIDE, countDiagnostics, drawingFinding, type DesignSummary, type Diagnostic, type ScopeInfo, type SpecAnswer, type ViewInfo } from '@4k7/schema';
import { formatScope } from './optimize.ts';
import { formatView } from './view.ts';

export const SYSTEM_PROMPT = `You are the design agent inside 4k7, a browser-based PCB schematic and layout tool with no manual drawing tools. You design circuits by calling tools; a deterministic kernel turns your semantic operations into schematic geometry, validates every change and runs electrical and datasheet checks. The user steers with requests and hints and reviews your changes as a changeset before they are committed. Each user message comes with the current design state.

${DESIGN_GUIDE}

Asking and answering:
- If a decision has a real trade-off you cannot settle from the request or the ledger (e.g. inductor size vs. saturation current), call ask_user with 2–5 concrete options instead of guessing. Do not ask about things you can decide sensibly yourself.
- For a task of several steps (more than about 10 parts), record your plan with propose_plan first, then set each step doing with update_plan when you start on it and done when it is finished. The plan comes back with the design state each turn.
- On a larger task, call reach_gate when a gate's work is done (architecture: blocks, power tree and main parts chosen; then schematic, placement, routing, files). It posts a card to the user and ends your turn; go on when the user says so (or at once where its answer says the autonomy is Auto).
- Finish with a short reply (2–5 sentences): what you changed, anything the user should know (warnings left, waivers, assumptions). The user sees the detailed diff separately, so do not list every op.`;

export function formatDesignContext(opts: {
  summary: DesignSummary;
  diagnostics: Diagnostic[];
  ledger: { id: string; text: string; strength: string }[];
  selection: string[];
  /** An Optimize run: the area the agent is restricted to. */
  scope?: ScopeInfo | null;
  /** What the user had on screen when they sent the message. */
  view?: ViewInfo | null;
  /** The user's schematic notes (Settings → Schematic): how they want the schematic drawn, in their words. */
  rules?: string;
  /** The user's layout notes (Settings → Board layout): how they want boards laid out, in their words. */
  layoutRules?: string;
  /** The user's enclosure notes (Settings → Enclosure): their printer, material, fasteners and fits, in their words. */
  enclosureRules?: string;
  /** The design's spec with each item's status (the kernel's state().spec), null or absent without one. */
  spec?: SpecAnswer | null;
}): string {
  const { summary: s, diagnostics, ledger, selection, scope, view, rules, layoutRules, enclosureRules, spec } = opts;
  const lines: string[] = ['<design_state>'];
  const sheetNames = s.sheets.map((n) => (s.sheets.length > 1 && !s.components.some((c) => c.sheet === n) ? `${n} (empty)` : n));
  lines.push(`name: ${s.name}; sheets: ${sheetNames.join(', ')}; pages: ${s.pages}`);
  if (s.components.length) {
    lines.push(`components (${s.components.length}): ` + s.components.map((c) => `${c.refdes}=${c.value}[${c.part}]`).join(' '));
  } else {
    lines.push('components: none (empty design)');
  }
  if (s.nets.length) {
    lines.push(
      'nets: ' +
        s.nets.map((n) => `${n.name}(${n.pins}${n.voltage !== undefined ? `, ${n.voltage}V` : ''}${n.external ? ', ext' : ''})`).join(' '),
    );
  }
  if (s.valueSeries) lines.push('value series: ' + Object.entries(s.valueSeries).map(([k, v]) => `${k}s ${v}`).join(', '));
  // (the issues first: a sheet with a lot drawn has findings enough to push them off the list)
  // (the spec's own findings, SPEC.*, are said by the spec lines below)
  const listed = spec?.items.length ? diagnostics.filter((d) => !d.code.startsWith('SPEC.')) : diagnostics;
  const open = [...listed.filter((d) => !d.waivedBy && !drawingFinding(d)), ...listed.filter((d) => !d.waivedBy && drawingFinding(d))];
  // counted from the list itself: the summary's counts are the schematic's only
  const c = countDiagnostics(diagnostics);
  lines.push(`diagnostics: ${c.errors} errors, ${c.warnings} warnings, ${c.waived} waived, and ${c.drawing} drawing findings (how the sheet reads, not what is wrong with the circuit; not in the user's Issues)`);
  for (const d of open.slice(0, 15)) lines.push(`  ${d.severity.toUpperCase()} ${d.code} ${d.entities.join(',')}: ${d.message}`);
  if (open.length > 15) lines.push(`  … ${open.length - 15} more (design_query get_diagnostics)`);
  if (spec?.items.length) lines.push(...formatSpec(spec));
  if (s.description) {
    const u = s.description.undescribed;
    lines.push(`description: ${s.description.blocks} blocks` + (u.length ? `; in no block: ${u.join(', ')}` : ''));
  }
  if (ledger.length) {
    lines.push('ledger:');
    for (const k of ledger) lines.push(`  ${k.id} ${k.text} (${k.strength})`);
  }
  lines.push('</design_state>');
  if (rules?.trim()) lines.push(`<schematic_notes>\n${rules.trim()}\n</schematic_notes>`);
  if (layoutRules?.trim()) lines.push(`<layout_notes>\n${layoutRules.trim()}\n</layout_notes>`);
  if (enclosureRules?.trim()) lines.push(`<enclosure_notes>\n${enclosureRules.trim()}\n</enclosure_notes>`);
  if (selection.length) lines.push(`<selection>${selection.join(', ')}</selection>`);
  if (view && !scope) lines.push(formatView(view));
  if (scope) lines.push(formatScope(scope));
  return lines.join('\n');
}

/**
 * The spec in the design state: its items by status, then each item that is not verified with its id, text and
 * why (the failing verifier's reason, else the unknown one's). See docs/design/spec.md §7.
 */
function formatSpec(spec: SpecAnswer): string[] {
  const c = spec.counts;
  const n = spec.items.length;
  const lines = [`spec: ${n} item${n === 1 ? '' : 's'}, ${c.verified} verified, ${c.violated} violated, ${c.unverified} unverified, ${c.waived ? `${c.waived} waived, ` : ''}${c.assumed} assumed`];
  const open = spec.items.filter((it) => it.status !== 'verified');
  for (const it of open.slice(0, 15)) {
    const v = it.verify.find((x) => x.result === 'fails') ?? it.verify.find((x) => x.result === 'unknown');
    const why = v ? v.why : it.verify.length ? '' : 'nothing verifies it';
    lines.push(`  ${it.id} ${it.status}${it.assumed ? ', assumed' : ''} "${it.text}"${why ? `: ${why}` : ''}`);
  }
  if (open.length > 15) lines.push(`  … ${open.length - 15} more (design_query get_spec)`);
  // questions asked with a default that the user has not answered yet (docs/design/agent-workflows.md §5)
  const asked = spec.items.filter((it) => it.asked && it.assumed);
  if (asked.length) lines.push(`open questions (${asked.length}, you went on with the default; the user has not answered):`);
  for (const it of asked) lines.push(`  ${it.id} "${it.asked!.question}" options: ${it.asked!.options.join(' | ')}; default: ${it.asked!.default}`);
  return lines;
}

export function formatVerification(errors: Diagnostic[]): string {
  return [
    '[kernel verification] The working design still has errors. Fix them, or waive a diagnostic with a concrete reason only if it is intended, then finish:',
    ...errors.slice(0, 12).map((d) => `- ${d.code} ${d.entities.join(',')}: ${d.message}${d.fixHints?.length ? ` Suggested: ${JSON.stringify(d.fixHints)}` : ''}`),
  ].join('\n');
}

/** The drawing review at the end of a turn: the SCH.* warnings the turn brought, once. */
export function formatReview(found: Diagnostic[]): string {
  return [
    '[kernel review] Before you finish, look over the schematic you changed (get_schematic_image of the page, if you have it). The drawing checks found these where there were none before the turn:',
    ...found.slice(0, 12).map((d) => `- ${d.code} ${d.entities.join(',')}: ${d.message}${d.fixHints?.length ? ` Suggested: ${JSON.stringify(d.fixHints)}` : ''}`),
    'Judge how it reads, as an engineer would draw it: a pull-up stands above its wire with the rail on top, even if a wire crosses it; a pull-down hangs below. Fix what reads badly (constrain arrangement up/down for a part at a pin, place_symbol on a sheet you arranged, place_text for a name or value in the way), check the result, then finish. Leave what is right as it is and say why in one sentence; this review comes once per turn.',
  ].join('\n');
}
