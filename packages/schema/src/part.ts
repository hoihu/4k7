import type { IngestIssue, PackageInfo, SymbolLayout } from './ingest.ts';

/**
 * Part Cards: the library format. A card describes a part logically (pins, parameters,
 * datasheet requirements). Geometry (symbol, later footprint) is generated from it.
 */

export type PinType =
  | 'in'
  | 'out'
  | 'bidir'
  | 'tri'
  | 'pwr_in'
  | 'pwr_out'
  | 'passive'
  | 'oc' // open collector / open drain
  | 'nc'; // not internally connected

export type PinSide = 'left' | 'right' | 'top' | 'bottom';

export interface PartPin {
  /** Physical pin number as printed in the datasheet ("1", "A3", "EP"). */
  number: string;
  /** Pin name ("VIN", "PB0"). Several pins may share a name (e.g. multiple GND). */
  name: string;
  type: PinType;
  /** Preferred side on the generated symbol. The generator picks one if absent. */
  side?: PinSide;
  /** Absolute maximum voltage relative to ground, used by semantic ERC. */
  maxVoltage?: number;
  /** Most current (A) the pin may source or sink as an output, used by SEM.PIN_CURRENT. */
  maxCurrent?: number;
  description?: string;
  /** Datasheet page this pin was read from (imported parts). */
  page?: number;
  /**
   * The voltage this pin holds: a feedback pin's reference, a fixed regulator's output, with its
   * min/max from the datasheet's electrical characteristics (set_regulation). See docs/design/tolerances.md.
   */
  regulates?: { v: number; min?: number; max?: number; page?: number };
}

export type PartCategory =
  | 'resistor'
  | 'capacitor'
  | 'inductor'
  | 'diode'
  | 'led'
  | 'ic'
  | 'connector'
  | 'transistor'
  | 'crystal'
  | 'other';

export interface ParamSpec {
  /** SI unit symbol for engineering values ("F", "Ω", "V", "A", "H"); absent for free text. */
  unit?: string;
  required?: boolean;
  description?: string;
  /** A choice: the values it may take (an inductor's core: ferrite, iron, air). */
  values?: string[];
}

/**
 * Parameters every component has, whatever its card: sourcing, one per assembly house with its own
 * numbers (the `param` of its entry in sourcing.ts). `lcsc` is the LCSC / JLCPCB part number
 * ("C25804") of the exact part to assemble; `eurocircuits` the part Eurocircuits assembles, its
 * generic number ("GPR06034K7") or a manufacturer part number from its database. For a generic
 * resistor or capacitor it is the whole sourcing decision (the symbol stays generic), for an imported
 * IC it names the stocked variant.
 */
export const UNIVERSAL_PARAMS: Record<string, ParamSpec> = {
  lcsc: { description: 'LCSC / JLCPCB part number of the exact part to assemble, e.g. "C25804" (the sourcing tool finds one)' },
  eurocircuits: { description: 'Eurocircuits part to assemble: its generic number, e.g. "GPR06034K7", or a manufacturer part number (the sourcing tool finds one; without it Eurocircuits orders the MPN)' },
};

/**
 * Parameters a component has by its card's category, unless the card declares its own: a capacitor's,
 * an inductor's tolerance, an LED's spread of Vf. Resistor cards declare theirs. See docs/design/tolerances.md.
 * Also what the simulation netlist models a part from: a capacitor's esr, an inductor's dcr, a diode's or
 * LED's vf at its current. See docs/design/simulation-netlist.md.
 */
export const CATEGORY_PARAMS: Partial<Record<PartCategory, Record<string, ParamSpec>>> = {
  capacitor: { tolerance: { description: 'e.g. 10%, 5% for C0G' }, esr: { unit: 'Ω', description: 'Equivalent series resistance, from the datasheet; the simulation netlist puts it in series' } },
  inductor: { tolerance: { description: 'e.g. 20%' }, dcr: { unit: 'Ω', description: 'DC resistance of the winding, from the datasheet; the simulation netlist puts it in series' } },
  diode: { vf: { unit: 'V', description: 'Forward voltage at current (the rated current), from the datasheet; the simulation netlist fits the diode to it' } },
  led: { tolerance: { description: 'Spread of the forward voltage (vf), e.g. 10%' }, vf: { unit: 'V', description: 'Forward voltage at current (the operating current)' } },
};

/** The parameters a component of this card may carry: the card's own plus the universal ones. */
export function paramSpecs(card: Pick<PartCard, 'params'>): Record<string, ParamSpec> {
  return { ...card.params, ...UNIVERSAL_PARAMS };
}

/** "c25804" → "C25804"; null when it is not an LCSC number. */
export function normalizeLcsc(s: string): string | null {
  const m = /^\s*[cC]?\s*(\d{1,10})\s*$/.exec(s);
  return m ? `C${m[1]}` : null;
}

/** Where a fact came from. M0 seeds carry `builtin`; ingested parts carry page + bbox; a part made from a KiCad symbol `kicad`. */
export interface Provenance {
  source: 'builtin' | 'datasheet' | 'user' | 'kicad';
  document?: string;
  page?: number;
  bbox?: [number, number, number, number];
  note?: string;
}

export type PartRequirement =
  | {
      kind: 'cap_between';
      pins: [string, string];
      /** Nominal value, e.g. "100nF". */
      value: string;
      note?: string;
      src?: Provenance;
    }
  | {
      kind: 'decouple';
      /** Pin name whose net must be decoupled to ground. */
      pin: string;
      /** Minimum total capacitance to ground on that net, e.g. "10uF". */
      min: string;
      note?: string;
      src?: Provenance;
    }
  | {
      kind: 'pull';
      pin: string;
      direction: 'up' | 'down';
      note?: string;
      src?: Provenance;
    };

export interface PartCard {
  /** Library id, "<namespace>:<name>", e.g. "ti:TPS54331DR" or "generic:C". */
  id: string;
  mpn?: string;
  /** What a person calls the part ("Raspberry Pi Pico", "Buzzer 12 mm"); the list shows it before the part number. */
  title?: string;
  manufacturer?: string;
  description: string;
  category: PartCategory;
  /** Reference designator prefix: U, C, R, L, D, J, Q, Y. */
  refPrefix: string;
  package?: string;
  pins: PartPin[];
  params: Record<string, ParamSpec>;
  requirements?: PartRequirement[];
  datasheet?: string;
  provenance: Provenance;
  /** Short hints that help the agent use the part correctly. */
  notes?: string[];
  /** Where the datasheet's sections are (PDF pages), for reading it while designing with the part. */
  datasheetPages?: DatasheetPages;
  /** Mechanical package data (from the datasheet); footprints are generated from it. */
  packageInfo?: PackageInfo;
  /** Explicit symbol arrangement (generated for large ICs such as MCUs, or given with set_symbol layout). */
  symbolLayout?: SymbolLayout;
  /** `symbolLayout` was arranged on purpose (set_symbol layout, e.g. like a reference drawing), not generated; it goes back to the library part. */
  customSymbol?: boolean;
  /** Pin descriptions were given on purpose (set_pin_descriptions), not read at import; they go back to the library part. */
  customPinText?: boolean;
  /**
   * Split symbol for big ICs: each unit is drawn as its own symbol (U1A, U1B …) with the
   * pins of its layout. Every pin belongs to exactly one unit. Overrides `symbolLayout`.
   */
  units?: SymbolUnit[];
  /** A picture of the part seen from the top (cropped from its datasheet), shown on its 3D body. */
  topImage?: TopImage;
  /**
   * Which way round the part goes, where its pins' names do not say it (set_polarity): the board
   * marks pin 1, the cathode or the plus terminal (`pin`, by number), or nothing for a part that
   * fits either way round. Without it the pins' names decide (K and A, + and −; pin 1 for the rest).
   */
  polarity?: { mark: 'pin1' | 'cathode' | 'plus' | 'none'; pin?: string };
  /**
   * A bare copper pad, no part (an SMD test point): nothing to buy, place or solder, so it is left
   * out of the BOM, the pick-and-place, the stock and cost checks, and has no 3D body.
   */
  padOnly?: boolean;
  /**
   * Pins or gates that may be swapped for each other (swap_pins) without changing what the part
   * does: the pins of a resistor array, the channels of a dual op-amp. Only what the datasheet
   * says is interchangeable; never guessed. See docs/design/data-model.md.
   */
  swapGroups?: SwapGroup[];
  /**
   * Where its footprint came from when it is a KiCad one (use_kicad_footprint, kicad_library add_part), and
   * its pins when the part was made from a KiCad symbol (add_part). See docs/design/kicad-import.md.
   */
  kicad?: { footprint?: KicadSource; symbol?: KicadSource };
  /** A SPICE model of the part, with where it came from (set_model). See docs/design/simulation-netlist.md. */
  model?: PartModel;
}

/** A part's SPICE model (set_model), checked when it was set. See docs/design/simulation-netlist.md. */
export interface PartModel {
  /** The model as given: one .subckt … .ends (with any .model lines it uses), or one .model line. */
  text: string;
  /** What text defines and instantiates: a subckt's name, or a .model's name and its type. */
  name: string;
  kind: 'subckt' | 'D' | 'NPN' | 'PNP' | 'NMOS' | 'PMOS';
  /** A subckt's ports in order, read from its .subckt line (for a .model: the element's terminals). */
  ports: string[];
  /** One instance per gate or channel: for each port, the card pin number on it, or null for a port left open. */
  instances: (string | null)[][];
  /** The dialect it was written in; P3 sets ngspice's compatibility mode from it. */
  dialect: 'spice3' | 'pspice' | 'ltspice';
  from: {
    kind: 'vendor' | 'user' | 'kicad';
    url?: string;
    file?: string;
    /** "sha256:<hex>" of text, so a changed model is noticed. */
    hash: string;
    /** The terms it is used under, as the vendor states them: an SPDX id or the terms' name and URL. */
    licence?: string;
    /** When it was set (ISO date). */
    got: string;
    note?: string;
  };
}

/** A KiCad file a card's footprint was taken from, and what the cross-check found then. */
export interface KicadSource {
  /** "<Library>:<Name>" where it came from a found library; the file name where it was a file. */
  from: string;
  /** Hash of the file's text ("fnv1a:<hex>"): a library file changed since is noticed. */
  hash: string;
  /** What the cross-check found when it was taken (warnings, and the errors `accepted` took anyway). */
  issues: IngestIssue[];
  /** The reason given for taking it although pads disagree with the datasheet. */
  accepted?: string;
  /** The package it replaced (the datasheet's), so the check can run again. */
  was?: PackageInfo;
}

/**
 * One group of interchangeable members. A member is one pin, or a gate: an ordered tuple of pins
 * that moves together (an op-amp channel is [IN+, IN−, OUT]). Pins are given by number; every
 * member of a group has the same length, position i of one gate matching position i of the others.
 */
export interface SwapGroup {
  /** What the members are, e.g. "op-amp channels", "resistors". */
  name: string;
  members: string[][];
  /**
   * A group of MCU GPIOs: what each member pin offers besides plain digital I/O, by pin number,
   * copied from the datasheet's pin-function table (["MOSI", "SDA", "ADC1", "PCINT0"]). With it,
   * swap_pins moves a net only to a pin offering every function the net needs (NetAttrs.needs),
   * or, when the net's needs are not recorded, only between pins offering the same functions.
   * Reset, power and crystal-only pins are never members.
   */
  functions?: Record<string, string[]>;
}

/** PDF pages of a datasheet's sections, as the importer found them. */
export interface DatasheetPages {
  pinout?: number[];
  package?: number[];
  /** Typical application circuits, reference schematics. */
  application?: number[];
  /** Design procedure, component selection, formulas. */
  design?: number[];
  /** Layout guidelines and examples. */
  layout?: number[];
}

export interface TopImage {
  /** The picture: a data URL (JPEG). */
  src: string;
  /** Datasheet page it was cropped from. */
  page: number;
  /** Clockwise quarter turns to match the footprint (pin 1 top left). */
  rot: 0 | 90 | 180 | 270;
}

export interface SymbolUnit {
  /** Unit letter, "A", "B" … */
  name: string;
  /** What the unit holds, e.g. "Power", "PA, PB". */
  title: string;
  layout: SymbolLayout;
}
