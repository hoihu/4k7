/**
 * The design document. Logical data (components, pins, nets) is the source of truth;
 * schematic and board geometry are derived views plus constraints.
 * See docs/design/data-model.md.
 */
import type { BoardEntry, BoardSettings } from './board.ts';
import type { EnclosureSettings } from './enclosure.ts';
import type { PartCard, PartCategory } from './part.ts';
import type { LabelView, PaperId, Point, Rect, WireView } from './results.ts';
import type { ESeries } from './units.ts';
import type { ReviewRecord } from './review.ts';

export const DESIGN_FORMAT_VERSION = 2;
/**
 * The format of a design of several boards (Design.boards): an app that knows only one board
 * refuses it instead of putting every part on one board. A design of one board stays format 2.
 */
export const MULTI_BOARD_FORMAT = 3;

export interface Design {
  format: typeof DESIGN_FORMAT_VERSION | typeof MULTI_BOARD_FORMAT;
  name: string;
  /** Monotonic counter for deterministic entity ids. */
  seq: number;
  /** Part Cards used by this design, embedded so the project is self-contained. */
  parts: Record<string, PartCard>;
  components: Record<string, Component>;
  nets: Record<string, Net>;
  sheets: Record<string, Sheet>;
  ledger: Record<string, Constraint>;
  waivers: Record<string, Waiver>;
  /**
   * The spec: what the product must do, by id (specify). Absent: no spec; never stored empty.
   * See docs/design/spec.md.
   */
  spec?: Record<string, SpecItem>;
  /**
   * Reviewer runs, by scope key ("schematic:block:Power in"), kept until the scope is reviewed again
   * (record_review). Absent: none; never stored empty. See docs/design/reviewers.md §3.
   */
  reviews?: Record<string, ReviewRecord>;
  /**
   * The user's own layout rules (set_rule), by id: assertions the board's checks hold every edit to,
   * as RULE.* findings. Absent: none; never stored empty. See docs/design/layout.md.
   */
  rules?: Record<string, UserRule>;
  /** Board settings (outline, layers, rules); absent = defaults, outline sized to fit. With several boards: the first board's. */
  board?: BoardSettings;
  /**
   * The boards of a design of several (add_board), by id; absent: one board, `board`. The first
   * board (FIRST_BOARD) keeps its settings in `board`, the others in their entry. A component is on
   * its own `board`, else its sheet's, else the first. See docs/design/multi-board.md.
   */
  boards?: Record<string, BoardEntry>;
  /** How the boards are joined: a connector on each, mated (mate), by id. See docs/design/multi-board.md §3. */
  mates?: Record<string, Mate>;
  /** Packages of generic parts without their own package parameter (set_package_defaults). */
  packageDefaults?: PackageDefaults;
  /** Standard-value series generic passives are chosen from (set_value_series); absent = any value. */
  valueSeries?: ValueSeries;
  /** Paper size of the schematic pages (set_paper); absent = A4. */
  paper?: PaperId;
  /** What the design does, in words (describe): the text of the design document. */
  description?: Description;
  /**
   * The schematic drawing of the sheets the agent has taken over, by sheet id (see SheetDrawing).
   * A sheet without one is drawn by the auto-layout, afresh after every change.
   */
  drawing?: Record<string, SheetDrawing>;
  /** The enclosure: the brief agreed with the user and the script (docs/design/enclosure.md). */
  enclosure?: EnclosureSettings;
  /**
   * Only on a board's focus (a design of several boards seen as if that board were its only one):
   * which board it is, for the checks that name the board. Never stored.
   */
  focus?: { id: string; name: string };
}

/**
 * A sheet's schematic as the agent arranged it (docs/design/schematic-drawing.md §2a): the netlist
 * stays the truth, this is how it is drawn. Created from the auto-layout's drawing the first time
 * the agent changes the arrangement, then kept: nothing redraws it by itself. The kernel keeps it in
 * step with the netlist (parts that are gone leave, new parts are drawn in free space, wires follow
 * their pins' nets) and shows a connection the drawing does not by a net label of its own.
 * Coordinates are sheet coordinates in mils, as in the SheetView.
 */
export interface SheetDrawing {
  /** The pages, in sheet coordinates. */
  pages: Rect[];
  symbols: DrawnSymbol[];
  wires: WireView[];
  /** Net labels and supply symbols; their text is the net's name. */
  labels: Omit<LabelView, 'text' | 'auto'>[];
}

/** Degrees clockwise. */
export type QuarterTurn = 90 | 180 | 270;

/** How a symbol is generated from its part card (@4k7/parts symbolFromSpec). */
export interface SymbolSpec {
  /** uprightSymbol instead of symbolFor (a two-pin part stacked in a column). */
  upright?: boolean;
  /** Pin 2 on top (two-pin parts). */
  flip?: boolean;
  /** Left and right pins swapped (any symbol but a two-pin part, whose `flip` does it). */
  mirror?: boolean;
  /** With `mirror` on a part whose whole drawing turns over (a transistor, an optocoupler …): it really is. Drawings stored before 2026-10-30 say `mirror` alone on such parts, which took no notice of it. */
  over?: boolean;
  /** Turned clockwise, after any mirroring, from how the symbol is usually drawn (any symbol but one drawn as a two-pin part, which stands or lies by `rot`). */
  rotated?: QuarterTurn;
  /** Pin numbers drawn first on their side (a regulator's power path). */
  first?: string[];
  /** Unit index of a split symbol. */
  unit?: number;
}

export interface DrawnSymbol {
  comp: string;
  /** Unit letter of a split symbol. */
  unit?: string;
  /** The part card it was drawn from; a different card is drawn afresh. */
  part: string;
  /** A small part drawn at an IC's or connector's pins: that symbol (component id, "#unit" for a unit). It moves with it. */
  with?: string;
  /** The user put it here (a drag or turn in the app): their decision, which the agent's redraws (place_block, auto_draw) keep. */
  by?: 'user';
  /** The user put its name or value where they stand (a drag in the app): their decision, which place_text auto keeps. */
  textBy?: 'user';
  spec: SymbolSpec;
  /** Where the symbol's own origin is. */
  x: number;
  y: number;
  /** Clockwise rotation in degrees (90 or -90 for a two-pin part lying down). */
  rot?: number;
  bbox: Rect;
  ref: Point & { anchor: 'start' | 'middle' | 'end' };
  value: Point & { anchor: 'start' | 'middle' | 'end' };
}

/**
 * The design in words: an overview and the functional blocks it is made of (a supply, an MCU
 * with its support parts, an interface…). Written by the agent, printed in the design document
 * next to each block's schematic and its place on the board. Text is Markdown.
 */
export interface Description {
  overview: string;
  blocks: DescriptionBlock[];
}

/**
 * A functional block: the design document describes it, and the schematic draws its parts together
 * as one framed unit, wired inside (docs/design/schematic-drawing.md §2b).
 */
export interface DescriptionBlock {
  title: string;
  /** Component ids of the block's parts. */
  components: string[];
  /** How it works, for the design document; empty while the block only groups the drawing. */
  text: string;
}

/**
 * Packages for generic parts that do not name one: per kind, and whether sizes go up
 * automatically where the value demands it (large or high-voltage capacitors, resistor power,
 * inductor and diode current). Absent: the library's (0603, IND-4x4, SOD-123 …), sizing on.
 */
export interface PackageDefaults {
  resistor?: string;
  capacitor?: string;
  electrolytic?: string;
  inductor?: string;
  diode?: string;
  led?: string;
  /** Size up where the value demands it (default true). */
  autoSize?: boolean;
}

/** The E-series values of generic resistors, capacitors and inductors are picked from, per kind. */
export interface ValueSeries {
  resistor?: ESeries;
  capacitor?: ESeries;
  inductor?: ESeries;
}

export interface Component {
  id: string;
  refdes: string;
  /** Part Card id. */
  part: string;
  sheet: string;
  /** Engineering parameters as entered ("100nF", "25V", "0805"). */
  params: Record<string, string>;
  /** Pin number → net id. Unconnected pins are absent. */
  pins: Record<string, string>;
  /** Pin numbers deliberately left unconnected. */
  noConnect: string[];
  dnp?: boolean;
  /** The board it is on when that is not its sheet's (assign_board refs); absent: its sheet's. */
  board?: string;
  /** By param: the calc call its value came from, as the op that set it gave it (set_param/add_part calc). */
  calc?: Record<string, { fn: string; args: Record<string, number | string>; result: Record<string, number | string> }>;
}

export interface NetAttrs {
  /** Nominal DC voltage of the net, used by semantic ERC. */
  voltage?: number;
  /** Driven from outside the design (connector input). Counts as a power source. */
  external?: boolean;
  /** Treat as a power rail (drawn with power symbols). */
  power?: boolean;
  /** Expected maximum current in amps. */
  maxCurrent?: number;
  /**
   * What the net's pins draw (set_net loads), from the datasheets: the current check splits the
   * net's current over its copper from these (docs/design/layout.md §14). A load names a component
   * and the numbers of its pins on this net (a pin name like VDD on several pins: all of them, the
   * current shared between them).
   */
  loads?: NetLoad[];
  /** Track width on the board (mm), the user's choice; absent: the signal or power width of the rules. */
  trackWidth?: number;
  /**
   * Its track width on a board (set_net track_mm with board), by board id: over trackWidth on that
   * board (docs/design/multi-board.md). Absent: trackWidth on every board.
   */
  boardTrackWidths?: Record<string, number>;
  /**
   * How the schematic draws the net, forced (set_net draw_as): a label at every pin and no wire
   * between them, or wires and no label where a wire can go. Absent: whatever draws best.
   */
  drawAs?: 'label' | 'wire';
  /** The router routes this net's connections before the others (the clean ways go to it). */
  routeFirst?: boolean;
  /** The copper layer its tracks should keep to on the board: a cost on the others, not a ban. */
  layer?: 'F.Cu' | 'In1.Cu' | 'In2.Cu' | 'B.Cu';
  /**
   * The MCU pin functions this net uses (set_net needs), by the names of the part card's swap
   * group: "GPIO" for plain digital I/O, a name such as "SCL", or "ADC*" for any channel of a
   * kind. swap_pins moves the net only to a pin that offers them all. See docs/design/layout.md §10.
   */
  needs?: string[];
}

export interface NetLoad {
  componentId: string;
  /** Pin numbers. */
  pins: string[];
  amps: number;
  /**
   * The operating case it draws in (set_net loads scenario): loads of different scenarios never draw
   * at once, the current check takes the worst; absent: it draws in every one.
   */
  scenario?: string;
}

/**
 * Track width (mm) a track needs to carry `amps` with about `riseC` °C of heating (IPC-2221's
 * external curve, `copperUm` thick: 1 oz / 35 µm by default), rounded up to 0.05 mm, at least 0.15 mm.
 */
export function trackWidthFor(amps: number, riseC = 10, copperUm = 35): number {
  const areaMil2 = Math.pow(amps / (0.048 * Math.pow(riseC, 0.44)), 1 / 0.725);
  const widthMm = (areaMil2 / (copperUm / 25.4)) * 0.0254;
  return Math.max(0.15, Math.ceil(widthMm * 20 - 0.02) / 20); // (a hair over a step does not round up)
}

/** IPC-2221's cross-section of a track (mil²): width × copper thickness. */
const trackAreaMil2 = (widthMm: number, copperUm: number) => (widthMm / 0.0254) * (copperUm / 25.4);

/**
 * Current (A) a track carries with about `riseC` °C of heating: IPC-2221's external curve,
 * I = 0.048 · ΔT^0.44 · A^0.725 (A in mil²), used for every layer with that layer's copper (inner
 * layers are not worse than outer ones, IPC-2152). Conservative near a plane, about right for a
 * long isolated outer track. See docs/design/layout.md §14.
 */
export function trackCurrentFor(widthMm: number, copperUm = 35, riseC = 10): number {
  return 0.048 * Math.pow(riseC, 0.44) * Math.pow(trackAreaMil2(widthMm, copperUm), 0.725);
}

/** The heating (°C) of a track carrying `amps`, from the same curve as trackCurrentFor. */
export function trackRiseFor(amps: number, widthMm: number, copperUm = 35): number {
  return Math.pow(amps / (0.048 * Math.pow(trackAreaMil2(widthMm, copperUm), 0.725)), 1 / 0.44);
}

/**
 * Current (A) one via carries with about `riseC` °C of heating: its plated barrel (drill × π ×
 * plating) as an inner conductor (IPC-2221), about 0.9 A for a 0.3 mm drill with 25 µm plating.
 */
export function viaCurrentFor(drillMm: number, riseC = 10, platingUm = 25): number {
  const areaMil2 = (Math.PI * drillMm * (platingUm / 1000)) / (0.0254 * 0.0254);
  return 0.024 * Math.pow(riseC, 0.44) * Math.pow(areaMil2, 0.725);
}

/** Vias that carry `amps` together (viaCurrentFor each): at least one. */
export function viasForCurrent(amps: number, drillMm: number): number {
  return Math.max(1, Math.ceil(amps / viaCurrentFor(drillMm) - 1e-6));
}

export interface Net {
  id: string;
  name: string;
  attrs: NetAttrs;
}

export interface Sheet {
  id: string;
  name: string;
  order: number;
  /** The board its parts are on (assign_board); absent: the first board. */
  board?: string;
}

export type ConstraintKind =
  | 'left_of'
  | 'right_of'
  | 'above'
  | 'below'
  | 'near'
  | 'param'
  | 'layer'
  | 'arrangement'
  | 'room'
  | 'position'
  | 'sch_position'
  | 'sch_block'
  | 'belongs'
  | 'note';

export type ConstraintDomain = 'schematic' | 'placement' | 'routing' | 'electrical' | 'param';

export interface Constraint {
  id: string;
  kind: ConstraintKind;
  /** Component ids for `a`/`b`; see ops.ts for the per-kind argument shapes. */
  a?: string;
  b?: string;
  /** Unit letters when a/b address one unit of a split symbol ("U3B" → a = U3, aUnit = "B"). */
  aUnit?: string;
  bUnit?: string;
  /**
   * For `param`: the parameter name; for `layer`: "top" | "bottom". For `belongs` (the part `a`
   * belongs with `b` on the board, at `b`'s pin `key` if set; no `b`: it stands on its own). For
   * `near`: `b`'s pin (its number) that `a` is kept near, if set (pad to pad instead of centre to centre).
   */
  key?: string;
  value?: string;
  /** For `near`: maximum distance in mm (board). */
  maxMm?: number;
  /**
   * For `room`: the block (`key`, its title in the description) keeps its parts inside this
   * rectangle of the board: `xMm`/`yMm` its top-left corner, `wMm`/`hMm` its size (mm).
   * See docs/design/layout.md §15.
   */
  wMm?: number;
  hMm?: number;
  /**
   * For `position`: board position of `a` (centre, mm) and clockwise rotation (absent: the
   * placer picks it). Hard = locked there; soft = the user's choice, which the placer keeps but
   * may nudge. With `rel`, soft positions are relative to that component: offset and rotation in
   * its frame, so the part follows when it moves or turns.
   */
  xMm?: number;
  yMm?: number;
  rot?: number;
  rel?: string;
  /**
   * For `sch_position`: where `a` (or its unit `aUnit`) stands on the schematic: the page of its
   * sheet (1 = the sheet's first page) and the centre of its symbol, in mils from the paper's
   * top-left corner. The layout puts it there and places the rest around it.
   */
  page?: number;
  x?: number;
  y?: number;
  /**
   * For `sch_block`: where a functional block (`key`, its title in the description) stands on its
   * sheet `sheet`: the page of that sheet (`page`) and the centre of the block's frame (`x`, `y`,
   * mils from the paper's top-left corner). The layout puts the block there and flows the rest
   * around it.
   */
  sheet?: string;
  /** For `sch_position` of a two-pin part: standing (the layout's default) or lying. */
  orient?: 'upright' | 'lying';
  /** For `sch_position`: drawn mirrored, the left side's pins on the right (a two-pin part: pin 1 at the bottom or on the right). */
  mirror?: boolean;
  /** For `sch_position` of a symbol that is no two-pin part: turned clockwise from how it is usually drawn. */
  rotated?: QuarterTurn;
  domain: ConstraintDomain;
  strength: 'hard' | 'soft';
  source: ConstraintSource;
  text?: string;
}

export interface ConstraintSource {
  type: 'user' | 'agent' | 'drag' | 'recipe';
  /** The words that produced this entry, for traceability. */
  quote?: string;
  /** The datasheet page it comes from (constrain from): the part card's id and the page. See docs/design/datasheet-reviewer.md. */
  datasheet?: { card: string; page: number };
}

/**
 * Two connectors on two boards that are joined (mate): plugged into each other (stack, edge) or by
 * a cable or wires. Which pin meets which comes from the kind (a stack: from the two footprints
 * facing each other), or from `map`. See docs/design/multi-board.md §3.
 */
export interface Mate {
  id: string;
  /** The connectors, by component id. */
  a: string;
  b: string;
  kind: MateKind;
  /** cable: whether pin n reaches pin n at the other end (straight, default) or pin N+1−n (reversed). */
  cable?: 'straight' | 'reversed';
  /** Explicit pin pairs, [pin of a, pin of b] by pin number, instead of what the kind says. */
  map?: [string, string][];
  /** cable: its length, for the enclosure and the BOM. */
  length_mm?: number;
  /** stack: the distance between the two boards, mated (mm); absent: the taller connector's body height. */
  height_mm?: number;
}

export type MateKind = 'stack' | 'cable' | 'edge' | 'wire';

export interface Waiver {
  id: string;
  code: string;
  /** Entity references the waiver covers (refdes, "U1.EN", "net:+3V3"). */
  entities: string[];
  reason: string;
  by: 'user' | 'agent';
  /** A design of several boards: the board whose findings it covers (absent: every board). */
  board?: string;
}

/** The kinds of user rule (set_rule). */
export const USER_RULE_KINDS = ['min_vias_per_pad', 'track_entry_long_axis'] as const;
export type UserRuleKind = (typeof USER_RULE_KINDS)[number];

/**
 * A layout rule of the user's (set_rule), checked with the DRC on every board: the parts it holds
 * (all of them when no filter is given) and what it asks of them. See docs/design/layout.md.
 */
export interface UserRule {
  /** nextId(d, 'rule'). */
  id: string;
  kind: UserRuleKind;
  /** Parts by refdes ("C3") or refdes prefix ("C": C1, C2, …). */
  refs?: string[];
  /** Only capacitors of at least this capacitance, as written ("10uF"). */
  minCapacitance?: string;
  /** Only the parts' pads on this net (its id, so a rename keeps the rule). */
  net?: string;
  /** min_vias_per_pad: the vias each pad needs of its own down to its plane. */
  count?: number;
  source: { type: 'user' | 'agent'; quote?: string };
}

/**
 * One thing the product must do, with how the kernel can tell (docs/design/spec.md §2). Its status
 * (verified, violated, unverified, waived) is worked out, never stored.
 */
export interface SpecItem {
  /** nextId(d, 'q'): "q_1a". */
  id: string;
  /** What the product must do, one testable statement, in the user's words where they said it. */
  text: string;
  /**
   * Who said it, as a ledger entry's source: the user (with the words of their message, where the agent
   * wrote it down for them), or the agent, which decided it because the user left it open. An agent's
   * item is an assumption until the user confirms it.
   */
  source: { type: 'user' | 'agent'; quote?: string };
  /** How it is verified. None: unverified. */
  verify: SpecVerifier[];
  /**
   * An assumption the agent went on with instead of waiting: the question it asked (ask_user with a default), its
   * options and the default. Open while the item is the agent's (docs/design/agent-workflows.md §5).
   */
  asked?: { question: string; options: string[]; default: string };
}

/**
 * How a spec item is verified. Nets, boards and parts are stored by id (the ops take names), so a
 * rename does not break a verifier: `net` and `board` are ids, and `entities` name parts by id
 * ("c_5", "c_5.EN") and nets as "net:<id>".
 */
export type SpecVerifier =
  | { kind: 'part'; category?: PartCategory; pins?: string[]; text?: string[]; min?: number; max?: number; board?: string }
  | { kind: 'measure'; of: SpecMeasure; net?: string; board?: string; part?: string; min?: number; max?: number; basis?: SpecBasis }
  | { kind: 'check'; code: string; entities?: string[] }
  | { kind: 'manual'; done?: true; note?: string };

/** What a measure verifier reads (docs/design/spec.md §2). */
export const SPEC_MEASURES = ['board.width_mm', 'board.height_mm', 'board.layers', 'board.open_connections', 'parts.fitted', 'net.voltage', 'net.max_current', 'led.current', 'net.rc_time'] as const;
export type SpecMeasure = (typeof SPEC_MEASURES)[number];
/** The measures that read a tolerance band (docs/design/tolerances.md §3, "The spec and the finding"). */
export const BAND_MEASURES: readonly SpecMeasure[] = ['net.voltage', 'led.current', 'net.rc_time'];
/** Which end of a band gates a measure: the worst case (default) or RSS. */
export const SPEC_BASES = ['worst_case', 'rss'] as const;
export type SpecBasis = (typeof SPEC_BASES)[number];

export function emptyDesign(name = 'untitled'): Design {
  return {
    format: DESIGN_FORMAT_VERSION,
    name,
    seq: 2,
    parts: {},
    components: {},
    nets: {},
    sheets: { s_1: { id: 's_1', name: 'Main', order: 0 } },
    ledger: {},
    waivers: {},
  };
}
