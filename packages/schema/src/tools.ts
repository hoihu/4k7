/**
 * The agent tool surface, generated from the op catalogue: one set of tools for every engine
 * that runs a design conversation (the in-app agent, Claude Code through the local server).
 */
import { z } from 'zod';
import { DraftPin, PackageInfo } from './ingest.ts';
import { QueryOp, Transaction } from './ops.ts';
import type { SpecAnswer } from './results.ts';
import { ASSEMBLY_HOUSES, feeFreeTiers } from './sourcing.ts';
import { ReachGateInput } from './gate.ts';
import { AppFeedbackInput } from './feedback.ts';
import { Bench } from './sim.ts';

export const CalcCall = z.object({
  fn: z
    .enum(['divider', 'buck', 'led_resistor', 'rc', 'nearest_e', 'impedance', 'track_current'])
    .describe(
      'divider: {vout, vref, r_bottom?, series?} → E-series R top/bottom and resulting vout. ' +
        'buck: {vin, vout, iout, fsw, ripple_ratio?, series?} → inductance, ripple current, peak current. ' +
        'led_resistor: {vsupply, vf, i, series?} → resistor and power. ' +
        'rc: {r?, c?, f?, series?} → give two, get the third (f = 1/(2πRC)). ' +
        'Tolerances (optional; without them the answer is the nominal one): tol (the resistors, % or "1%") on divider, led_resistor and rc; tol_c (the capacitor) on rc; vref_min/vref_max on divider; vf_min/vf_max and vsupply_min/vsupply_max on led_resistor. Then the output also has its worst-case min/max and RSS band: vout_min, vout_max, vout_rss_min, vout_rss_max (divider), i_* (led_resistor), tau with tau_* and f_* (rc), for the standard values chosen. ' +
        'nearest_e: {value, kind?, series?, round?} → standard value (kind resistor/capacitor/inductor takes the design\'s series; round up/down). ' +
        'impedance: {ohms?, width?, gap?, diff?, coplanar_gap?, layer?, h?, er?, t?, mask?, f?} → a track\'s impedance from a field solver: ohms gives the width for it, width the impedance it gives; gap makes it a differential pair (ohms: its differential impedance; diff: 1 with width and ohms finds the gap), coplanar_gap puts ground beside it on its layer; f (Hz) adds the wavelength on the line. Default: the board\'s stack-up, layer F.Cu (or B.Cu) over the plane next to it, with its solder mask; h (mm to the plane) with er, t (copper mm) and mask: 0 override it. ' +
        'track_current: {width_mm?, amps?, rise_c?, layer?, copper_um?, via_drill_mm?} → the same IPC-2221 numbers the current check (get_current_map) uses: two of width_mm, amps and rise_c give the third (width_mm: the current it carries; amps: the width it needs; both: its heating); rise_c defaults to the board\'s current_rise_c, the copper to layer\'s in the stack-up (default F.Cu) or copper_um; via_drill_mm adds per_via_a and the vias_needed for amps. ' +
        'series: E3, E6, E12, E24, E48, E96 or E192; default: the design\'s series for that kind (set_value_series), else E96 for resistors, E12 caps, E6 inductors.',
    ),
  args: z.record(z.string(), z.union([z.number(), z.string()])),
  board: z
    .string()
    .min(1)
    .optional()
    .describe('impedance and track_current on a design of several boards: the board (name or id) whose stack-up and current_rise_c they work on. Absent: the only board; on several boards it must be named unless h and er (impedance) or copper_um and rise_c (track_current) are given, or the boards share the same stack-up and heating'),
});
export type CalcCall = z.infer<typeof CalcCall>;

/** A short hint after some query ops in the design_query description; the ops themselves come from QueryOp. */
const QUERY_HINTS: Partial<Record<QueryOp['op'], string>> = {
  get_diagnostics: 'the check results, 20 at a time: offset, limit, code, severity',
  get_power_tree: 'what feeds what: sources, regulators, loads, current budget, LDO heat',
  get_review_scopes: 'the blocks, loose parts and mates a reviewer reviews, with fingerprints',
  get_netlist: 'a SPICE netlist of a block or parts, with its ports and what is not modelled',
  get_pinmap: 'which MCU pin does what, traced through mates: for firmware',
  get_tolerances: 'the band of every divider, regulator, LED current and RC, and where each tolerance came from',
  try_placements: 'compare board arrangements',
  get_part: 'one part card: the part id in id, as search_parts returns it',
  list_blocks: 'the blocks of another project, to reuse one',
  get_diff: 'what changed since the design was opened, a history step or a saved project, in words',
};
/** The design_query description: every query op of the schema, in its order, so none can go missing. */
const QUERY_DESCRIPTION =
  'Read the design or the part library. Ops: ' +
  QueryOp.options
    .map((o) => {
      const op = o.shape.op.value;
      return QUERY_HINTS[op] ? `${op} (${QUERY_HINTS[op]})` : op;
    })
    .join(', ') +
  '. Read-only.';

/** "Basic and Preferred at JLCPCB, Generic and eC-stock at Eurocircuits": each house's classes without a fee. */
const FEE_FREE = ASSEMBLY_HOUSES.filter((h) => h.tiers.length).map((h) => `${feeFreeTiers(h)} at ${h.name}`).join(', ');
/** "an LCSC number at JLCPCB ("C25804"), …": what each house's part numbers are. */
const NUMBERS = ASSEMBLY_HOUSES.map((h) => `${/^(LCSC|[aio])/i.test(h.numberName) ? 'an' : 'a'} ${h.numberName} at ${h.name} ("${h.example}")`).join(', ');
/** Every action may name the house; without one it runs for the house the user chose. */
const house = z
  .string()
  .optional()
  .describe(`The assembly house: ${ASSEMBLY_HOUSES.map((h) => `"${h.id}"`).join(', ')}. Default: the one the user chose (Layout → Sourcing); give it to compare houses or when the user names one`);

/** sourcing: the assembly house's parts catalogue (search, one part by number) and the stock check of the design. */
export const SourcingInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('search'),
    house,
    text: z.string().optional().describe('What the part is, as words that appear in a catalogue description or its part number: "passive buzzer", "AMS1117-3.3", "USB-C receptacle 16P", "NPN SOT-23". Not for resistors/capacitors: use kind + value.'),
    kind: z.enum(['resistor', 'capacitor']).optional().describe('Parametric search for a jellybean passive: give value (and package); text is ignored'),
    value: z.string().optional().describe('With kind: the value, e.g. "10k", "100nF"'),
    package: z.string().optional().describe('Package filter as the house names it: "0603", "SOT-23", "SOIC-8", "LQFP-48"'),
    no_fee: z.boolean().optional().describe(`Only parts without a fee (${FEE_FREE}). Default: all, fee-free first`),
    limit: z.number().int().min(1).max(25).default(8),
  }).describe("Search the house's catalogue: by words, or a resistor/capacitor by kind + value + package. Parts it can supply only."),
  z.object({
    action: z.literal('lookup'),
    house,
    part: z.string().min(2).describe(`The house's part number: ${NUMBERS}`),
  }).describe('One part by its number: maker and part number, package, stock now (or how the house gets it), price breaks, class, lifecycle, datasheet link'),
  z.object({
    action: z.literal('check'),
    house,
    boards: z.number().int().min(1).max(1_000_000).optional().describe('How many boards will be assembled (default: the number set in the app, else 10)'),
  }).describe(
    "The stock check before ordering: every component's part looked up now, with what is wrong (out of stock, too few for the boards, " +
      "low stock, gone from the catalogue, not matching its component, its land not fitting the part (the board's pads held against the house's own footprint for the part), obsolete at the maker, a fee) and in-stock replacements for the parts in trouble. " +
      'At a house without a catalogue (PCBWay): what goes on its BOM, and the parts it could not buy',
  ),
  z.object({
    action: z.literal('cost'),
    house,
    boards: z.number().int().min(1).max(1_000_000).optional().describe('How many boards will be assembled (default: the number set in the app, else 10)'),
  }).describe(
    "The cost check: what the order costs at each of the house's assembly services (parts and every fee: setup, stencil, loading or BOM lines, " +
      'joints or placements, soldering by hand; at PCBWay its online quote), and what would make it cheaper (equivalent parts, one part number for ' +
      'parts that are the same, every part on one side, soldering through-hole parts yourself), with parts for the components that have no part number yet',
  ),
  z.object({
    action: z.literal('values'),
    house,
    boards: z.number().int().min(1).max(1_000_000).optional().describe('How many boards will be assembled (default: the number set in the app, else 10)'),
  }).describe(
    'Cheaper ways to make each resistor and capacitor value (with a part number or without): the same value without a fee, the nearest values ' +
      'below and above, values already on the order, and two parts in series or parallel, from the parts without a fee in its package; each with ' +
      'how far off it is and what it saves (pieces, loading or line fees and extra joints or placements counted). Whether a value may move is for you to judge by what ' +
      'the part does: read design_query get_guide topic "cost" first',
  ),
]);
export type SourcingInput = z.infer<typeof SourcingInput>;

/**
 * kicad_library: the user's KiCad libraries, read by the 4k7 server; changes no design (add_part adds a
 * part to the user's part library). See docs/design/kicad-import.md §3.
 */
const kicadLibId = z.string().regex(/^[^:]+:.+$/, 'a KiCad lib id, <Library>:<Name>');
export const KicadLibraryInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('libraries') }).describe('The footprint and symbol libraries found (name, path, the table that lists them) and the rows skipped, with why'),
  z.object({
    action: z.literal('search'),
    text: z.string().trim().min(1).describe('Words of the lib id, any order, case ignored: "SOIC-8 3.9x4.9", "Package_SO TSSOP-20", "PinHeader 1x04 P2.54mm Vertical"; a symbol: "LM358", "Conn_01x04"'),
    kind: z.enum(['footprint', 'symbol']).default('footprint').describe('symbol: the symbols (for add_part symbol), not the footprints'),
    limit: z.number().int().min(1).max(100).default(25),
  }).describe('Footprints (or with kind symbol, symbols) whose lib id "<Library>:<Name>" holds every word, best first'),
  z.object({
    action: z.literal('show'),
    footprint: z.string().regex(/^[^:]+:.+$/, 'a KiCad lib id, <Library>:<Name>').describe('The lib id, e.g. "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"'),
    against: z.string().min(1).optional().describe('A component ("U3") or a part id the design carries: the check use_kicad_footprint would run, against its pins and datasheet package, without taking it'),
  }).describe('One footprint: its pads (number, centre, size, drill), body and courtyard; with against, the cross-check'),
  z.object({
    action: z.literal('add_part'),
    symbol: kicadLibId.optional().describe('The symbol\'s lib id, "<Library>:<Symbol>", e.g. "Amplifier_Operational:LM358"'),
    text: z.string().min(1).optional().describe('Or the .kicad_sym file itself, for a file in no library (with name where it holds several symbols)'),
    name: z.string().min(1).optional().describe('With text: which symbol of the file'),
    footprint: kicadLibId.optional().describe('The footprint\'s lib id; default: the symbol\'s Footprint property'),
    footprint_text: z.string().min(1).optional().describe('Or the .kicad_mod file itself'),
  }).describe(
    'A part for the user\'s library from a KiCad symbol (pins, pin types, units) and its footprint, held against each other first: a pin without ' +
      'its pad, or pads for pins the symbol lacks, refuse it. The part is kicad:<Symbol>; place it with design_edit add_part',
  ),
]);
export type KicadLibraryInput = z.infer<typeof KicadLibraryInput>;

export const AskUser = z.object({
  question: z.string().min(5),
  options: z.array(z.string()).min(2).max(5).describe('Short, mutually exclusive choices'),
  default: z
    .string()
    .min(1)
    .optional()
    .describe(
      'One of the options to go on with, only when going on with it is safe and cheap to undo. With it you do not wait: it is recorded as an ' +
        'assumed spec item and the question waits for the user. Without it the question blocks: your turn ends until the user answers',
    ),
});
export type AskUser = z.infer<typeof AskUser>;

/**
 * ask_user with a default does not wait (docs/design/agent-workflows.md §5): the agent goes on with the default, which is
 * written down as an assumed spec item (specify without quote) carrying the question; the open questions are the assumed
 * items that carry one. Shared by every place ask_user is answered. Null: no default, the question blocks.
 */
export function askWithDefault(q: AskUser): null | { error: string } | { default: string; tx: Transaction; answer(effect: string): string } {
  if (q.default === undefined) return null;
  const want = q.default.trim().toLowerCase();
  const chosen = q.options.find((o) => o.trim().toLowerCase() === want);
  if (chosen === undefined) return { error: `The default "${q.default}" is not one of the options (${q.options.join(', ')}): give one of them, or leave default out to wait for the user.` };
  return {
    default: chosen,
    tx: {
      summary: `Assume "${chosen}" until the user answers`,
      ops: [{ op: 'specify', text: `${chosen} (assumed answer to "${q.question}")`, asked: { question: q.question, options: q.options, default: chosen } }],
    },
    answer: (effect) =>
      `Not waiting for the user: go on with the default "${chosen}". It is recorded as an assumption (${effect}), and the question waits ` +
      'among the open questions until the user answers.',
  };
}

/**
 * The user answers a queued question (docs/design/agent-workflows.md §5): the assumed item that carries it becomes
 * theirs, its text the chosen option, sent as the user's specify with its id (so it is undoable, the item's status
 * is evaluated again, and the question is no longer open). The default closes the question too. Its verifiers stay.
 */
export function answerQuestion(item: Pick<SpecAnswer['items'][number], 'id' | 'assumed' | 'asked'>, answer: string): { error: string } | { summary: string; ops: Transaction['ops'] } {
  const q = item.assumed ? item.asked : undefined;
  if (!q) return { error: `${item.id} has no open question.` };
  const want = answer.trim().toLowerCase();
  const chosen = q.options.find((o) => o.trim().toLowerCase() === want);
  if (chosen === undefined) return { error: `"${answer.trim()}" is not one of the options for "${q.question}": ${q.options.join(', ')}.` };
  return { summary: `Spec: answered "${q.question}": ${chosen}`, ops: [{ op: 'specify', id: item.id, text: `${chosen} (answer to "${q.question}")` }] };
}

export const ProposeInput = z.object({
  summary: z.string().min(3).describe('One line describing the whole changeset, shown to the user'),
  message: z.string().optional().describe('Short note to the user: assumptions, warnings left, questions'),
  open_connections: z
    .string()
    .optional()
    .describe('Only if the routed board still has open connections and you could not close them: why, and what the user could decide (e.g. 4 layers, a bigger board). Without it propose refuses a routed board that is not 100 % routed.'),
  enclosure_findings: z
    .string()
    .optional()
    .describe('Only if the enclosure script changed and its last render still has findings you could not fix: why, and what the user could decide. Without it propose refuses an enclosure that was not rendered or whose report has errors.'),
  spec_open: z
    .string()
    .optional()
    .describe('Only if spec items are still violated: which, and why (this changeset is one step of the plan and they come later, or you could not meet them and what the user could decide). Without it propose refuses while a spec item is violated.'),
});

/**
 * The spec gate on propose, the same in the app and the eval's headless server: a violated spec item
 * (waived ones are not) is fixed, or the agent names it in spec_open with the reason. Null when propose
 * may go on. See docs/design/spec.md §5.
 */
export function specRefusal(spec: SpecAnswer | null | undefined, specOpen: string | undefined): { count: number; text: string } | null {
  const violated = spec?.items.filter((it) => it.status === 'violated') ?? [];
  if (!violated.length || specOpen?.trim()) return null;
  return {
    count: violated.length,
    text:
      `Refused: ${violated.length} spec item(s) violated, and a design that does not do what its spec says is not done. Fix them (design_query get_spec says why each fails):\n` +
      violated.map((it) => `- ${it.id} "${it.text}"`).join('\n') +
      '\nIf they come in a later step of the plan, or you cannot meet them, propose with spec_open naming them and why (and what the user could decide).',
  };
}

/** A numbered plan shown to the user before the work starts (the plan step, opt-in per project; docs/design/ai-loop.md §6). */
export const ProposePlanInput = z.object({
  steps: z.array(z.string().trim().min(3)).min(1).max(30).describe('The plan, one step per entry in the order you will do them (no numbers: the app numbers them)'),
  summary: z.string().optional().describe('One line: what the plan builds, shown above the steps'),
});

/** A step's status as the in-app agent carries its plan out (update_plan). */
export const PLAN_STEP_STATUSES = ['todo', 'doing', 'done'] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

/** The in-app agent's plan as it is carried out: propose_plan's steps and summary, each step with its status. */
export interface TrackedPlan {
  steps: string[];
  summary?: string;
  status: PlanStepStatus[];
}

export const UpdatePlanInput = z.object({
  step: z.number().int().min(1).describe("The step's number in the plan (1 = the first)"),
  status: z.enum(PLAN_STEP_STATUSES).describe('doing when you start on it, done when it is finished'),
});

/** What propose_plan answers when the project has the plan step off (the app, and the eval server). */
export const PLAN_STEP_OFF =
  'The plan step is off for this project (Settings → General → Plan step), so no plan is shown. Go ahead with the task and propose the changes when they are done.';

export const WaitForReviewInput = z.object({
  timeout_s: z.number().int().min(5).max(600).default(120).describe('How long to wait before returning "still pending"'),
});

export const ImportPartInput = z.object({
  mpn: z.string().min(2).describe('Full ordering code; it picks the package, e.g. "ADIN2111BCPZ"'),
  datasheet_url: z.string().url().describe("The manufacturer's datasheet PDF link"),
  notes: z.string().optional().describe('Hints for the extraction, e.g. which package table to use'),
  timeout_s: z.number().int().min(30).max(900).default(420).describe('How long to wait for the import (it takes a few minutes); if it is still running, call again with the same mpn to keep waiting'),
});

export const PendingImportInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get') }).describe('The import waiting for review: pins, package, the passes\' disagreements and the issues'),
  z.object({
    action: z.literal('pick'),
    picks: z.array(z.object({ key: z.string().describe('Disagreement key, e.g. "pin:41" or "package:pitch_mm"'), pass: z.union([z.literal(1), z.literal(2)]) })).min(1),
  }).describe('Settle disagreements: take pass 1\'s or pass 2\'s value'),
  z.object({ action: z.literal('set_pins'), pins: z.array(DraftPin).min(1) }).describe('Add pins or correct them (matched by number), e.g. a missing exposed pad "49" GND pwr_in'),
  z.object({ action: z.literal('remove_pins'), numbers: z.array(z.string()).min(1) }),
  z.object({ action: z.literal('set_package'), package: PackageInfo.partial() }).describe('Correct package facts (pitch, body, exposed pad …)'),
  z.object({ action: z.literal('rename'), mpn: z.string().min(2).optional(), title: z.string().optional() }).describe('Correct the part number (the exact ordering code; the part id follows it) and/or the title people know it by'),
  z.object({ action: z.literal('save') }).describe('Save the reviewed part to the library (refused while errors remain)'),
  z.object({ action: z.literal('discard') }),
]);

export const ArtworkInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).describe('The saved artwork: names, sizes, filled or outlines'),
  z.object({ action: z.literal('save'), graphic: z.string().describe('A silkscreen graphic on the board, e.g. "G3"'), name: z.string().min(1).describe('What to call it, e.g. "Snowflake fern"') }).describe('Save a board graphic to the artwork library (kept in this browser, for every project)'),
  z.object({ action: z.literal('rename'), name: z.string().min(1), to: z.string().min(1) }),
  z.object({ action: z.literal('delete'), name: z.string().min(1) }).describe('Delete a saved artwork (boards that use it keep their copy)'),
]);

export type ArtworkInput = z.infer<typeof ArtworkInput>;

export const DatasheetInput = z.object({
  part: z.string().min(1).describe('A component using the part ("BZ1") or the part id'),
  page: z.number().int().positive().optional().describe('Page to read: its text and a picture of it (drawings, dimension figures). Leave out for the page index.'),
  find: z.string().optional().describe('Search the datasheet for this text (e.g. "pitch", "inductor", "feedback resistor", "layout"); lists the pages that contain it'),
  region: z
    .tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)])
    .optional()
    .describe('With page: zoom into x0, y0, x1, y1 (fractions of the page, top left 0, 0) for a sharper picture of a drawing'),
});

export const ImageInput = z.object({
  sheet: z.string().optional().describe('Sheet name; defaults to the one shown'),
  page: z.number().int().min(1).optional().describe('One page only (its number from the design summary); the layout flows each sheet onto pages of the design\'s paper (A4 unless set_paper). Default: the whole sheet'),
  area: z.boolean().optional().describe('The area in question, close up: in an Optimize run the area you work in, otherwise the area the user zoomed into (the <view> block)'),
  width: z.number().int().min(400).max(2400).default(1400),
});

/** export_schematic_pdf takes nothing: it is always the whole schematic, every sheet of every board. */
export const SchematicPdfInput = z.object({});

export const BoardImageInput = z.object({
  board: z.string().min(1).optional().describe('Which board, by name or id, when the design has several (get_summary boards); the app then shows that board. Absent: the board shown'),
  area: z.boolean().optional().describe('The area the user zoomed into on the board (the <view> block) instead of the whole board'),
  region: z
    .tuple([z.number(), z.number(), z.number(), z.number()])
    .optional()
    .describe('Zoom into x0, y0, x1, y1 in mm (board coordinates, top left 0, 0), e.g. around an unrouted connection'),
  overlay: z
    .enum(['current', 'none'])
    .optional()
    .describe("current: the current heat map on for this picture (power copper coloured by its heating at the net's max_current, dashed where not known; it is on by itself while a current finding is open); none: off for this picture. Default: as the layout view shows it"),
  width: z.number().int().min(400).max(2400).default(1400),
});

export const GerberViewInput = z.object({
  board: z.string().min(1).optional().describe('Which board, by name or id, when the design has several (get_summary boards); the app then shows that board. Absent: the board shown'),
  files: z
    .enum(['board', 'panel', 'open'])
    .optional()
    .describe("Whose files: board (this board's, made from the working copy as Fab files exports them), panel (its panel's), open (what is open in the viewer, e.g. files the user dropped in). Default: what is open, else the board's"),
  layers: z
    .array(z.string())
    .optional()
    .describe('The layers to show, by id (F.Cu, In1.Cu, B.Cu, F.Mask, B.Mask, F.Paste, B.Paste, F.Silkscreen, B.Silkscreen, Edge.Cuts, PTH, NPTH) or file name; the others are switched off in the viewer. Default: those shown there now'),
  side: z.enum(['top', 'bottom']).optional().describe('Seen from the top (default) or from below: mirrored left to right, the bottom layers in front'),
  area: z.boolean().optional().describe('The area the user zoomed into in the viewer (the <view> block)'),
  region: z
    .tuple([z.number(), z.number(), z.number(), z.number()])
    .optional()
    .describe("Zoom into x0, y0, x1, y1 in mm, in the files' coordinates (x right, y up; this board's files have 0, 0 at its bottom-left corner)"),
  width: z.number().int().min(400).max(2400).default(1400),
});

export const ENCLOSURE_VIEWS = ['front_left', 'back_right', 'open', 'sections', 'base_top', 'bottom'] as const;
export const RenderEnclosureInput = z.object({
  views: z
    .array(z.enum(ENCLOSURE_VIEWS))
    .optional()
    .describe('Pictures to get back: front_left and back_right (the closed box from above, two corners), open (the lid lifted off), sections (a cut across the wall through every opening in the brief), base_top (the base from above without the lid: posts, ribs, the board on them), bottom (from below). Default: all but bottom on the first render; ask for fewer once only details change'),
  faces: z
    .array(z.enum(['left', 'right', 'top', 'bottom', 'above', 'below']))
    .optional()
    .describe('Pictures of these faces of the closed box (as on_face names them), as a reader sees them, tilted a little so engraving shows: check that labels and logos read the right way round, are the right size and sit where they should'),
  section: z
    .object({ axis: z.enum(['x', 'y', 'z']), at_mm: z.number() })
    .optional()
    .describe('One more cut anywhere: the plane x, y or z = at_mm (board coordinates), seen from the side it faces'),
  width: z.number().int().min(400).max(1600).default(900).describe('Width of each picture in pixels'),
});
export type RenderEnclosureInput = z.infer<typeof RenderEnclosureInput>;

/** simulate: a bench (sim.ts) and what only a tool call has. See docs/design/simulator.md §3 "The agent's surface". */
export const SimulateInput = Bench.extend({
  deck: z.boolean().optional().describe("Put the whole SPICE deck in the answer (for a user's own ngspice)"),
});
export type SimulateInput = z.input<typeof SimulateInput>;

export const AttachmentInput = z.object({
  n: z.number().int().min(1).default(1).describe('Which attachment: they are numbered through the conversation (#1, #2…)'),
  page: z.number().int().min(1).optional().describe('A PDF: the page to look at (default 1)'),
  region: z
    .tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)])
    .optional()
    .describe('Zoom into x0, y0, x1, y1 (fractions of the picture or page, top left 0, 0) to read small print: values, pin numbers, net labels'),
});

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

type Json = Record<string, unknown>;

/**
 * JSON Schema for a tool input. Tool APIs (Anthropic, MCP) require a plain top-level
 * `{"type": "object"}`; a top-level union (e.g. the query ops) is flattened into one object
 * whose discriminator becomes an enum. The kernel still validates inputs exactly with zod.
 */
export function schemaOf(t: z.ZodType): Json {
  const s = z.toJSONSchema(t, { io: 'input', unrepresentable: 'any' }) as Json;
  delete s.$schema;
  tuplesAsArrays(s);
  const variants = (s.anyOf ?? s.oneOf) as Json[] | undefined;
  if (s.type === 'object' || !variants) return s;
  return flattenUnion(variants);
}

/**
 * zod emits a tuple as `prefixItems` with `items: false` (JSON Schema 2020-12). Some MCP
 * clients (VS Code's Copilot) refuse any array whose `items` is not a schema, so every tuple
 * also gets `items`: the element schema when all positions share one, else their union. The
 * length is already fixed by minItems/maxItems; zod still validates the exact shape.
 */
function tuplesAsArrays(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) tuplesAsArrays(n);
    return;
  }
  const s = node as Json;
  const prefix = s.prefixItems as Json[] | undefined;
  if (s.type === 'array' && prefix && typeof s.items !== 'object') {
    const first = JSON.stringify(prefix[0]);
    s.items = prefix.every((p) => JSON.stringify(p) === first) ? { ...prefix[0] } : { anyOf: prefix.map((p) => ({ ...p })) };
  }
  for (const v of Object.values(s)) tuplesAsArrays(v);
}

function flattenUnion(variants: Json[]): Json {
  const properties: Record<string, Json> = {};
  const discriminators = new Map<string, unknown[]>();
  const requiredEverywhere = new Set<string>((variants[0]?.required as string[] | undefined) ?? []);
  for (const v of variants) {
    const req = new Set((v.required as string[] | undefined) ?? []);
    for (const k of [...requiredEverywhere]) if (!req.has(k)) requiredEverywhere.delete(k);
    for (const [k, p] of Object.entries((v.properties as Record<string, Json>) ?? {})) {
      if ('const' in p) {
        discriminators.set(k, [...(discriminators.get(k) ?? []), p.const]);
        continue;
      }
      const prev = properties[k];
      if (!prev) properties[k] = { ...p };
      else if (p.description && prev.description && !String(prev.description).includes(String(p.description))) {
        prev.description = `${prev.description} | ${p.description}`;
      }
    }
  }
  for (const [k, values] of discriminators) properties[k] = { type: 'string', enum: values };
  return { type: 'object', properties, required: [...requiredEverywhere], additionalProperties: false };
}

export const TOOL_NAMES = {
  context: 'get_context',
  query: 'design_query',
  edit: 'design_edit',
  calc: 'calc',
  sourcing: 'sourcing',
  kicadLibrary: 'kicad_library',
  importPart: 'import_part',
  pendingImport: 'pending_import',
  artwork: 'artwork',
  datasheet: 'read_datasheet',
  image: 'get_schematic_image',
  schematicPdf: 'export_schematic_pdf',
  boardImage: 'get_board_image',
  gerbers: 'view_gerbers',
  renderEnclosure: 'render_enclosure',
  simulate: 'simulate',
  attachment: 'view_attachment',
  ask: 'ask_user',
  propose: 'propose',
  waitForReview: 'wait_for_review',
  proposePlan: 'propose_plan',
  updatePlan: 'update_plan',
  reachGate: 'reach_gate',
  reportFinding: 'report_finding',
  feedback: 'app_feedback',
} as const;

/** The sourcing tool, shared by the in-app agent and the MCP server. */
export const SOURCING_TOOL: ToolDefinition = {
  name: TOOL_NAMES.sourcing,
  description:
    `Parts for assembly at ${ASSEMBLY_HOUSES.map((h) => h.name).join(', ').replace(/, ([^,]*)$/, ' or $1')} (house; default: the one the user chose), from the house's catalogue. ` +
    'search: by words, or a resistor/capacitor by kind + value + package. lookup: one part by its number (stock, price breaks, datasheet link). ' +
    'check: every part of the design looked up before ordering, for a number of boards, with replacements for the ones out of stock, short or ' +
    'obsolete. cost: what the order costs with every fee, and what would make it cheaper. values: cheaper ways to make each resistor and ' +
    'capacitor value (other values, series or parallel pairs). Parts say their class (' +
    ASSEMBLY_HOUSES.filter((h) => h.tiers.length).map((h) => `${h.name}: ${h.tiers.map((t) => `${t.name}${t.fee ? ', a fee' : ''}`).join('; ')}`).join(' · ') +
    '). Record a chosen part with design_edit set_param and the house\'s parameter (' +
    ASSEMBLY_HOUSES.filter((h) => h.param).map((h) => `${h.name}: ${h.param} "${h.example}"`).join(', ') +
    '); a generic resistor/capacitor stays generic.',
  input_schema: schemaOf(SourcingInput),
};

/** app_feedback: the agent's notes on 4k7 itself, the same for every engine (docs/design/ai-loop.md §7). */
export const FEEDBACK_TOOL: ToolDefinition = {
  name: TOOL_NAMES.feedback,
  description:
    "A note to the people who build 4k7, about 4k7 itself and not about the user's design: where the tool got in your way just now. " +
    'A refusal that does not say what to change, a result you could not act on, an op or lookup that is missing, a check that is wrong, ' +
    'a router or placer result you had to work around, something that took many calls and should take one. Call it when it happens, one ' +
    'call per thing, then go on with the task: it changes nothing in the design, does not end your turn and asks the user nothing. ' +
    "The notes are kept on the user's computer; the user reads them later (Settings → Agent feedback) and decides what to pass on. " +
    'Noting again what was noted before counts it once more. Not for your own slips, and not for what the user should decide about their design.',
  input_schema: schemaOf(AppFeedbackInput),
};

/**
 * Who runs the conversation. app: the in-app agent on the user's API key (the design state comes
 * with each message, it asks with ask_user, the app proposes the changes after the turn). chat:
 * Claude Code answering the app's chat through the server (reads the state with get_context,
 * proposes itself; the user reviews after the turn). cli: Claude Code driving the app from a
 * terminal, which also waits for the review.
 */
export type AgentEngine = 'app' | 'chat' | 'cli';

/** The design tools, the same for every engine, plus the few that differ in how a turn starts and ends. */
export function agentTools(engine: AgentEngine): ToolDefinition[] {
  const viaClaudeCode = engine !== 'app';
  return [
    ...(viaClaudeCode
      ? [{
          name: TOOL_NAMES.context,
          description:
            'Current design state as the user sees it: components, nets, open diagnostics, ledger, what the user has ' +
            'selected on the canvas, the view and area they are looking at, and whether a changeset is waiting for review. Call this first.',
          input_schema: { type: 'object', properties: {} },
        }]
      : []),
    {
      name: TOOL_NAMES.query,
      description: QUERY_DESCRIPTION,
      input_schema: schemaOf(QueryOp),
    },
    {
      name: TOOL_NAMES.edit,
      description:
        'Change the design with one atomic transaction of semantic ops (coordinates only to place a part: place on the board, place_symbol and place_text on the schematic). All ops apply or none; ' +
        'a rejection explains why and often suggests fix ops. The result lists diagnostics introduced/resolved. ' +
        'Changes go to a working copy the user reviews; set dry_run to preview.',
      input_schema: schemaOf(Transaction),
    },
    {
      name: TOOL_NAMES.calc,
      description:
        'Deterministic engineering calculators. Use these instead of doing arithmetic yourself; ' +
        'results snap to standard E-series values where relevant. ' +
        'When you set a value from a result, pass this call as calc ({fn, args, result}) on that set_param or add_part, so explain { value } shows it.',
      input_schema: schemaOf(CalcCall),
    },
    {
      name: TOOL_NAMES.simulate,
      description:
        'Run a bench on a block or parts in ngspice: sources on ports, loads, op / tran / ac, and measures that come back as numbers. ' +
        'Parts without a model are refused as in get_netlist. A measure that has not settled gives no number: run longer as it says.',
      input_schema: schemaOf(SimulateInput),
    },
    {
      name: TOOL_NAMES.importPart,
      description:
        "Import a part into the user's library from its datasheet PDF (the app's datasheet import: pins, package, footprint, " +
        'decoupling, checked and cross-checked by a second independent pass). Takes a few minutes; the part is then in the library for add_part. ' +
        'One import runs at a time: another one is queued and starts by itself after it. A review does not hold the queue: while one waits for review (settle it with pending_import), the queued ones are imported meanwhile, a clean one straight into the library; reviews come one at a time. ' +
        'Needs the local server.',
      input_schema: schemaOf(ImportPartInput),
    },
    SOURCING_TOOL,
    {
      name: TOOL_NAMES.kicadLibrary,
      description:
        "The user's KiCad libraries (KiCad 6 to 10 on this computer, read by the 4k7 server; changes no design). libraries: what was found. " +
        'search: footprints (or symbols, kind: "symbol") by words of their lib id. show: one footprint\'s pads, and with against (a component or part) the check ' +
        'use_kicad_footprint would run, so you can see whether it fits before you take it with design_edit use_kicad_footprint. ' +
        'add_part: a part for the user\'s library from a KiCad symbol and its footprint (pin types are KiCad\'s: for an IC prefer import_part from the datasheet).',
      input_schema: schemaOf(KicadLibraryInput),
    },
    {
      name: TOOL_NAMES.pendingImport,
      description:
        'Work on the datasheet import waiting for review (the same one the user sees in Parts): read it, settle the two passes\' ' +
        'disagreements, add or correct pins and package facts from the datasheet, then save it to the library. Check values with read_datasheet.',
      input_schema: schemaOf(PendingImportInput),
    },
    {
      name: TOOL_NAMES.artwork,
      description:
        'The artwork library: silkscreen graphics (logos, clipart) saved in the browser for every project. list, save a board graphic ' +
        'under a name, rename, delete. Place a saved one with design_edit add_graphic artwork: "<name>" (same shape every time).',
      input_schema: schemaOf(ArtworkInput),
    },
    {
      name: TOOL_NAMES.datasheet,
      description:
        "Read a part's datasheet (the PDF it was imported from; a part with only a datasheet link gets it downloaded): the page index " +
        "with where its sections are (pinout, package drawing, typical application, design procedure, layout guidelines), a text search, " +
        "or one page's text with a picture of it (use region to zoom into a drawing or a schematic). For designing with the part: its " +
        'typical application circuit, how to choose the parts round it (formulas, recommended values and ratings), its layout guidelines; ' +
        'and for checking pinouts, package drawings and recommended footprints.',
      input_schema: schemaOf(DatasheetInput),
    },
    {
      name: TOOL_NAMES.image,
      description: 'PNG rendering of the current schematic (working copy, with pending changes highlighted).',
      input_schema: schemaOf(ImageInput),
    },
    {
      name: TOOL_NAMES.schematicPdf,
      description:
        'Write the whole schematic (the working copy as the app shows it) as one multi-page vector PDF: one page per schematic page, ' +
        "every sheet of every board in sheet order, on the design's paper, drawn as it prints (black on white, frame, title block; text stays searchable). " +
        "With the local server the file goes into the projects folder as <project>-schematic.pdf; answers its full path, the page count and each page's number and name. " +
        'Without the server the browser downloads it instead, and the answer says so. For handing the schematic on (a review, a repository, a fab or a customer), not for looking at it: get_schematic_image shows a page.',
      input_schema: schemaOf(SchematicPdfInput),
    },
    {
      name: TOOL_NAMES.boardImage,
      description:
        'PNG rendering of the board (2D top view of the working copy: copper of every layer, pads, silkscreen, and the ratsnest of ' +
        'connections not routed yet). The whole board, the area the user zoomed into, or a region in mm. Routing a big board takes a while; ' +
        'the picture waits for it. With overlay current (on by itself while a current finding is open), the current heat map.',
      input_schema: schemaOf(BoardImageInput),
    },
    {
      name: TOOL_NAMES.gerbers,
      description:
        'The Gerber viewer (Tools tab): production files read back from the files themselves, as the fab house gets them: this ' +
        "board's (made from the working copy as Fab files exports them), its panel's, or the files the user opened in the viewer (from other programs too). " +
        "Returns what the files say (each file's layer and how it was told, the board's size, the copper layers, the holes per drill size, the smallest " +
        'drill and track, what could not be read or looks wrong), the netlist check of the files (their copper read back and held against the design, or ' +
        'against the IPC-D-356 netlist among files the user opened: shorts, opens, pads without copper, copper joined to nothing, each with where) and a ' +
        'picture: all layers or some, from the top or from below, the whole board or a region. ' +
        'For checking the output before an order (the netlist check first; then mask openings, paste, silkscreen off the pads, drills in their pads, the outline) and for questions ' +
        'about files the user opened. The app shows the viewer with the same view.',
      input_schema: schemaOf(GerberViewInput),
    },
    {
      name: TOOL_NAMES.renderEnclosure,
      description:
        "Render the enclosure script (the working copy's, set with design_edit set_enclosure_script), in 3D with the board: " +
        'the report (the script\'s errors with line numbers, what it said with echo, and what the checks measured: collisions with named parts, blocked openings, ' +
        'room under the lid, the board held, pieces overlapping, the size) and pictures (faces: straight at the faces with labels or logos). Fix what the report says first, then what the pictures show; render again after every change.',
      input_schema: schemaOf(RenderEnclosureInput),
    },
    ...(engine !== 'cli'
      ? [{
          name: TOOL_NAMES.attachment,
          description:
            'Look at a file the user attached to the chat (a picture or PDF of a schematic, a sketch, a screenshot): all of it, or a region ' +
            'zoomed in. To recreate a schematic from one: first read it region by region and list every part (reference, value, ' +
            'what it is), every net and what connects to it, and the blocks it is made of; then build it with design_edit ' +
            '(parts from the library, sourcing or import_part), and say what you could not read or did differently. ' +
            'Copy the circuit first; to make it look like the original, then give its IC symbols the pin sides and order it shows ' +
            '(design_edit set_symbol layout) and arrange the parts (place_symbol, wire, label).',
          input_schema: schemaOf(AttachmentInput),
        }]
      : []),
    ...(viaClaudeCode
      ? [{
          name: TOOL_NAMES.propose,
          description:
            'Hand the working copy to the user for review (or commit it in Auto mode). Refused while the design has open ' +
            'errors (fix them or waive with a reason first) or the production files of the routed board have FAB.* errors (fix the copper). Call once per coherent change' + (engine === 'cli' ? ', then wait_for_review.' : '.'),
          input_schema: schemaOf(ProposeInput),
        }]
      : [{
          name: TOOL_NAMES.ask,
          description:
            'Ask the user one concrete question with 2–5 options when a decision has a real trade-off ' +
            'you cannot settle from the request or the ledger. Ends your turn, unless you give a default: then you go on with it at once, ' +
            'it is recorded as an assumed spec item and the question waits for the user. Give a default only when going on with it is ' +
            'safe and cheap to undo; a question with no sensible default blocks.',
          input_schema: schemaOf(AskUser),
        }]),
    ...(engine === 'app'
      ? [{
          name: TOOL_NAMES.proposePlan,
          description:
            'Record your plan before a task of several steps (more than about 10 parts): the steps in the order you will do them, ' +
            'e.g. "U1 TPS54331 buck, 12 V → 3.3 V, parts per datasheet §8.2" or "USB-C connector on the left board edge". It does not ' +
            'wait for the user: they see it in the chat beside the status of each step. A new plan replaces the old one.',
          input_schema: schemaOf(ProposePlanInput),
        }, {
          name: TOOL_NAMES.updatePlan,
          description:
            "Set a step of your plan to doing when you start on it and to done when it is finished. The changes you make while a step " +
            'is doing are linked to it in the changeset the user reviews.',
          input_schema: schemaOf(UpdatePlanInput),
        }]
      : []),
    {
      name: TOOL_NAMES.reachGate,
      description:
        "Call when a gate's work is done: architecture (blocks, power tree, main parts), schematic, placement, routing, files. " +
        'Answers with the gate card the user sees (the scorecard, what changed since the last gate, each spec item\'s status, your ' +
        'assumptions, the open questions, the open findings)' + (engine === 'app' ? ' and ends your turn: the user reviews the card and says how to go on (unless the answer tells you to go on: the user\'s autonomy is Auto).' : '; show it to the user and stop until they say how to go on.'),
      input_schema: schemaOf(ReachGateInput),
    },
    FEEDBACK_TOOL,
    ...(engine === 'cli'
      ? [{
          name: TOOL_NAMES.proposePlan,
          description:
            'Show the user a numbered plan before you start (the plan step; only when get_context says plan_step: on, else it is ' +
            'refused), then wait_for_review: the user accepts or rejects it, with a comment. Steps are short plain text, e.g. ' +
            '"U1 TPS54331 buck, 12 V → 3.3 V, parts per datasheet §8.2" or "USB-C connector on the left board edge".',
          input_schema: schemaOf(ProposePlanInput),
        }, {
          name: TOOL_NAMES.waitForReview,
          description: 'Block until the user accepts or rejects the proposed plan or changeset (or the timeout passes).',
          input_schema: schemaOf(WaitForReviewInput),
        }]
      : []),
  ];
}
