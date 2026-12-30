/**
 * Built-in seed library for M0. Generic passives plus a handful of common ICs whose
 * pinouts are well known. Every card is marked `builtin` and must be re-verified
 * through the datasheet ingest pipeline (M1) before production use.
 */
import type { PartCard, PartPin, Provenance } from '@4k7/schema';
import { SYMBOL_PARAMS } from './symbolgen.ts';

const builtin = (note?: string): Provenance => ({ source: 'builtin', note: note ?? 'M0 seed, verify against datasheet' });

const passive = (n: string, name = n): PartPin => ({ number: n, name, type: 'passive' });

export const GENERIC_PARTS: PartCard[] = [
  {
    id: 'generic:R',
    title: 'Resistor',
    description: 'Resistor',
    category: 'resistor',
    refPrefix: 'R',
    pins: [passive('1'), passive('2')],
    params: {
      resistance: { unit: 'Ω', required: true },
      tolerance: { description: 'e.g. 1%' },
      power: { unit: 'W' },
      package: { description: 'e.g. 0402, 0603, 0805' },
    },
    provenance: builtin('generic'),
  },
  {
    id: 'generic:R_ARRAY_4',
    title: 'Resistor array 4×',
    description: 'Resistor array, 4 isolated resistors of one value, convex 0603×4 (4D03, YC164)',
    category: 'resistor',
    refPrefix: 'RN',
    package: '0603x4',
    pins: ['1', '2', '3', '4', '5', '6', '7', '8'].map((n) => ({ ...passive(n), side: Number(n) <= 4 ? ('left' as const) : ('right' as const) })),
    params: {
      resistance: { unit: 'Ω', required: true, description: 'Each of the four' },
      tolerance: { description: 'e.g. 1%' },
    },
    provenance: builtin('generic'),
    notes: ['Four isolated resistors: R1 between pins 1 and 8, R2 2–7, R3 3–6, R4 4–5. Whole resistors and the two ends of one swap freely (swap_pins).'],
    // the resistors as gates (both ends move together), and each resistor's two ends
    swapGroups: [
      { name: 'resistors', members: [['1', '8'], ['2', '7'], ['3', '6'], ['4', '5']] },
      ...[1, 2, 3, 4].map((n) => ({ name: `R${n} ends`, members: [[String(n)], [String(9 - n)]] })),
    ],
  },
  {
    id: 'generic:C',
    title: 'Capacitor',
    description: 'Capacitor, non-polarized (ceramic)',
    category: 'capacitor',
    refPrefix: 'C',
    pins: [passive('1'), passive('2')],
    params: {
      capacitance: { unit: 'F', required: true },
      voltage: { unit: 'V', description: 'Rated voltage' },
      dielectric: { description: 'C0G, X5R, X7R' },
      package: {},
    },
    provenance: builtin('generic'),
    notes: ['Ceramic X5R/X7R lose capacitance with DC bias; rate voltage ≥ 1.5× (better 2×) the net voltage.'],
  },
  {
    id: 'generic:CP',
    title: 'Electrolytic cap',
    description: 'Capacitor, polarized (electrolytic / tantalum / polymer)',
    category: 'capacitor',
    refPrefix: 'C',
    pins: [passive('1', '+'), passive('2', '-')],
    params: {
      capacitance: { unit: 'F', required: true },
      voltage: { unit: 'V', required: true },
      package: {},
    },
    provenance: builtin('generic'),
    notes: ['Pin 1 is +. Connect + to the higher-voltage net.'],
  },
  {
    id: 'generic:L',
    title: 'Inductor',
    description: 'Inductor',
    category: 'inductor',
    refPrefix: 'L',
    pins: [passive('1'), passive('2')],
    params: {
      inductance: { unit: 'H', required: true },
      current: { unit: 'A', description: 'Saturation current' },
      ...SYMBOL_PARAMS.inductor,
      package: {},
      mpn: {},
    },
    provenance: builtin('generic'),
  },
  {
    id: 'generic:D',
    title: 'Diode',
    description: 'Diode (rectifier, Schottky, Zener, TVS). Pin 1 = cathode K, pin 2 = anode A',
    category: 'diode',
    refPrefix: 'D',
    pins: [passive('1', 'K'), passive('2', 'A')],
    notes: [
      'Four diodes wired as a full bridge are drawn automatically as the classic 45° diamond (AC left/right, + top, − bottom). Just connect them; constrain arrangement "inline" to draw them flat.',
      'The symbol shows its type (Schottky, Zener, TVS): set type, or the mpn of a known family says it (SS34, B340A, BAT54: Schottky; BZX84, MMSZ: Zener; SMAJ, SMBJ, P6KE: TVS, bidirectional with CA).',
    ],
    params: {
      mpn: { description: 'e.g. B340A, 1N4148W, SMBJ5.0A' },
      ...SYMBOL_PARAMS.diode,
      vr: { unit: 'V', description: 'Reverse voltage rating' },
      current: { unit: 'A' },
      package: {},
    },
    provenance: builtin('generic'),
  },
  {
    id: 'generic:BRIDGE',
    title: 'Bridge rectifier',
    description: 'Bridge rectifier, single package (e.g. MB6S, DB107, GBU4J). Pins AC1, AC2, +, −',
    category: 'diode',
    refPrefix: 'D',
    pins: [
      { number: '1', name: '+', type: 'pwr_out', side: 'top' },
      { number: '2', name: 'AC1', type: 'passive', side: 'left' },
      { number: '3', name: 'AC2', type: 'passive', side: 'right' },
      { number: '4', name: '-', type: 'passive', side: 'bottom' },
    ],
    params: {
      mpn: { description: 'e.g. MB6S, DB107S, GBU4J' },
      vr: { unit: 'V', description: 'Repetitive reverse voltage' },
      current: { unit: 'A', description: 'Average forward current' },
      package: {},
    },
    provenance: builtin('generic; pin numbering differs per package, map to the real part before layout'),
    notes: ['Pin numbers are generic. Use the pin names +, -, AC1, AC2.'],
  },
  {
    id: 'generic:LED',
    title: 'LED',
    description: 'LED. Pin 1 = cathode K, pin 2 = anode A',
    category: 'led',
    refPrefix: 'D',
    pins: [passive('1', 'K'), passive('2', 'A')],
    params: {
      color: {},
      vf: { unit: 'V', description: 'Forward voltage' },
      current: { unit: 'A', description: 'Operating current' },
      package: {},
    },
    provenance: builtin('generic'),
  },
  {
    id: 'generic:NMOS',
    title: 'MOSFET',
    description: 'N-channel MOSFET, 3 pins (G, S, D)',
    category: 'transistor',
    refPrefix: 'Q',
    pins: [
      { number: '1', name: 'G', type: 'in', side: 'left' },
      { number: '2', name: 'S', type: 'passive', side: 'bottom' },
      { number: '3', name: 'D', type: 'passive', side: 'top' },
    ],
    params: { mpn: {}, vds: { unit: 'V' }, id: { unit: 'A' }, package: {} },
    provenance: builtin('generic'),
  },
  {
    id: 'generic:TP',
    title: 'Test point (pad)',
    description: 'Test point: a bare round SMD copper pad to probe a net, no part (nothing to buy or assemble)',
    category: 'other',
    refPrefix: 'TP',
    package: 'TP-1.5',
    pins: [passive('1')],
    params: { package: { description: 'TP-1.5 (1.5 mm pad, the default: room for a probe tip or a pogo pin) or TP-1.0 (where space is short)' } },
    padOnly: true,
    provenance: builtin('generic'),
    notes: ['add_test_points adds these on nets and names them TP_<net> on the silkscreen. Use generic:TP_LOOP for a loop a probe hooks onto.'],
  },
  {
    id: 'generic:TP_LOOP',
    title: 'Test point (loop)',
    description: 'Test point: a through-hole wire loop a probe or clip hooks onto (Keystone 5000 series and similar, 1.0 mm hole)',
    category: 'other',
    refPrefix: 'TP',
    package: 'TP-LOOP',
    pins: [passive('1')],
    params: { mpn: { description: 'e.g. Keystone 5000 (red), 5001 (black), 5002 (white)' }, package: {} },
    provenance: builtin('generic; Keystone 5000-series miniature test point, verify against datasheet'),
  },
  ...[2, 3, 4, 5, 6, 8, 10].map(
    (n): PartCard => ({
      id: `generic:CONN_1x${n}`,
      title: `Connector 1×${n}`,
      description: `Connector, 1 row, ${n} pins (header, terminal block)`,
      category: 'connector',
      refPrefix: 'J',
      pins: Array.from({ length: n }, (_, i) => ({
        number: String(i + 1),
        name: String(i + 1),
        type: 'passive' as const,
        side: 'right' as const,
      })),
      params: { mpn: {}, pitch: {}, package: {} },
      provenance: builtin('generic'),
      notes: ['Mark supply inputs with set_net(external: true, voltage).'],
    }),
  ),
];

export const IC_PARTS: PartCard[] = [
  {
    id: 'ti:TPS54331DR',
    mpn: 'TPS54331DR',
    manufacturer: 'Texas Instruments',
    description: 'Buck converter, 3.5–28 V in, 3 A, 570 kHz, SOIC-8, Vref 0.8 V',
    category: 'ic',
    refPrefix: 'U',
    package: 'SOIC-8',
    datasheet: 'https://www.ti.com/lit/ds/symlink/tps54331.pdf',
    pins: [
      { number: '1', name: 'BOOT', type: 'passive', side: 'right', description: '0.1 µF bootstrap cap to PH' },
      { number: '2', name: 'VIN', type: 'pwr_in', side: 'left', maxVoltage: 28 },
      { number: '3', name: 'EN', type: 'in', side: 'left', maxVoltage: 6, description: 'Float to enable (internal pull-up); UVLO divider optional' },
      { number: '4', name: 'SS', type: 'passive', side: 'left', description: 'Soft-start capacitor to GND' },
      // datasheet SLVS839H §6.5, p. 5: TJ −40 to 150 °C (the only limits the table gives)
      { number: '5', name: 'VSNS', type: 'in', side: 'right', description: 'Feedback, Vref = 0.8 V', regulates: { v: 0.8, min: 0.772, max: 0.828, page: 5 } },
      { number: '6', name: 'COMP', type: 'passive', side: 'right', description: 'Compensation network to GND' },
      { number: '7', name: 'GND', type: 'pwr_in', side: 'bottom' },
      { number: '8', name: 'PH', type: 'pwr_out', side: 'right', description: 'Switch node' },
    ],
    params: {},
    requirements: [
      { kind: 'cap_between', pins: ['BOOT', 'PH'], value: '100nF', src: builtin('datasheet: BOOT pin description') },
      { kind: 'decouple', pin: 'VIN', min: '4.7uF', src: builtin('datasheet: input capacitor section') },
    ],
    provenance: builtin(),
    notes: [
      'PH is the switch node: connect to the inductor and to the catch diode cathode (asynchronous converter).',
      'Vout = 0.8 V × (1 + Rtop/Rbottom); use calc divider with vref 0.8.',
      'COMP needs a type-II compensation network (R + C in series to GND, optional small C to GND).',
      'PH is a switching node, not a power output; it counts as a driver for ERC.',
    ],
  },
  {
    id: 'ams:AMS1117-3.3',
    mpn: 'AMS1117-3.3',
    manufacturer: 'Advanced Monolithic Systems',
    description: 'LDO regulator, fixed 3.3 V, 1 A, SOT-223',
    category: 'ic',
    refPrefix: 'U',
    package: 'SOT-223',
    pins: [
      { number: '1', name: 'GND', type: 'pwr_in', side: 'bottom' },
      // http://www.advanced-monolithic.com/pdf/ds1117.pdf, electrical characteristics, p. 2: AMS1117-3.3, VIN = 4.8 V, TJ = 25 °C
      { number: '2', name: 'VOUT', type: 'pwr_out', side: 'right', regulates: { v: 3.3, min: 3.251, max: 3.349, page: 2 } },
      { number: '3', name: 'VIN', type: 'pwr_in', side: 'left', maxVoltage: 15 },
    ],
    params: {},
    requirements: [
      { kind: 'decouple', pin: 'VIN', min: '10uF', src: builtin('datasheet: input capacitor') },
      { kind: 'decouple', pin: 'VOUT', min: '10uF', src: builtin('datasheet: output capacitor, stability') },
    ],
    provenance: builtin(),
    notes: ['The tab is internally connected to VOUT.'],
  },
  {
    id: 'microchip:MCP1700T-3302E/TT',
    mpn: 'MCP1700T-3302E/TT',
    manufacturer: 'Microchip',
    description: 'LDO regulator, fixed 3.3 V, 250 mA, low Iq, SOT-23-3',
    category: 'ic',
    refPrefix: 'U',
    package: 'SOT-23-3',
    pins: [
      { number: '1', name: 'GND', type: 'pwr_in', side: 'bottom' },
      // https://ww1.microchip.com/downloads/en/DeviceDoc/MCP1700-Low-Quiescent-Current-LDO-20001826E.pdf, DC characteristics, p. 3: VR ± 2.0 % at TA = 25 °C (± 3.0 % over TJ −40 to 125 °C)
      { number: '2', name: 'VOUT', type: 'pwr_out', side: 'right', regulates: { v: 3.3, min: 3.234, max: 3.366, page: 3 } },
      { number: '3', name: 'VIN', type: 'pwr_in', side: 'left', maxVoltage: 6 },
    ],
    params: {},
    requirements: [
      { kind: 'decouple', pin: 'VIN', min: '1uF', src: builtin() },
      { kind: 'decouple', pin: 'VOUT', min: '1uF', src: builtin() },
    ],
    provenance: builtin(),
  },
  {
    id: 'ti:NE555DR',
    mpn: 'NE555DR',
    manufacturer: 'Texas Instruments',
    description: '555 timer, SOIC-8, 4.5–16 V',
    category: 'ic',
    refPrefix: 'U',
    package: 'SOIC-8',
    pins: [
      { number: '1', name: 'GND', type: 'pwr_in', side: 'bottom' },
      { number: '2', name: 'TRIG', type: 'in', side: 'left' },
      { number: '3', name: 'OUT', type: 'out', side: 'right' },
      { number: '4', name: 'RESET', type: 'in', side: 'left' },
      { number: '5', name: 'CONT', type: 'passive', side: 'left' },
      { number: '6', name: 'THRES', type: 'in', side: 'left' },
      { number: '7', name: 'DISCH', type: 'oc', side: 'right' },
      { number: '8', name: 'VCC', type: 'pwr_in', side: 'top', maxVoltage: 18 },
    ],
    params: {},
    requirements: [{ kind: 'decouple', pin: 'VCC', min: '100nF', src: builtin() }],
    provenance: builtin(),
    notes: ['Tie RESET to VCC when unused. Decouple CONT with 10 nF to GND.'],
  },
  {
    id: 'ti:LM358DR',
    mpn: 'LM358DR',
    manufacturer: 'Texas Instruments',
    description: 'Dual op-amp, 3–32 V single supply, SOIC-8',
    category: 'ic',
    refPrefix: 'U',
    package: 'SOIC-8',
    pins: [
      { number: '1', name: 'OUTA', type: 'out', side: 'right' },
      { number: '2', name: 'INA-', type: 'in', side: 'left' },
      { number: '3', name: 'INA+', type: 'in', side: 'left' },
      { number: '4', name: 'GND', type: 'pwr_in', side: 'bottom' },
      { number: '5', name: 'INB+', type: 'in', side: 'left' },
      { number: '6', name: 'INB-', type: 'in', side: 'left' },
      { number: '7', name: 'OUTB', type: 'out', side: 'right' },
      { number: '8', name: 'V+', type: 'pwr_in', side: 'top', maxVoltage: 32 },
    ],
    params: {},
    requirements: [{ kind: 'decouple', pin: 'V+', min: '100nF', src: builtin() }],
    provenance: builtin(),
    notes: ['Unused op-amp: connect as follower with + input to a defined voltage.'],
    swapGroups: [{ name: 'op-amp channels', members: [['3', '2', '1'], ['5', '6', '7']] }],
  },
  {
    id: 'microchip:ATTINY85-20SU',
    mpn: 'ATTINY85-20SU',
    manufacturer: 'Microchip',
    description: '8-bit AVR MCU, 8 KB flash, 1.8–5.5 V, SOIC-8 208 mil',
    category: 'ic',
    refPrefix: 'U',
    // "SU" is Microchip's 8S2: the 0.208" (5.3 mm) body; the 150 mil SOIC-8 is the -20SSU (S8S1)
    package: 'SOIC-8-208mil',
    // I/O pins: 40 mA DC per pin, the datasheet's absolute maximum ratings (ATtiny25/45/85, §21.1)
    pins: [
      { number: '1', name: 'PB5/RESET', type: 'bidir', side: 'left', maxCurrent: 0.04 },
      { number: '2', name: 'PB3', type: 'bidir', side: 'left', maxCurrent: 0.04 },
      { number: '3', name: 'PB4', type: 'bidir', side: 'left', maxCurrent: 0.04 },
      { number: '4', name: 'GND', type: 'pwr_in', side: 'bottom' },
      { number: '5', name: 'PB0', type: 'bidir', side: 'right', maxCurrent: 0.04 },
      { number: '6', name: 'PB1', type: 'bidir', side: 'right', maxCurrent: 0.04 },
      { number: '7', name: 'PB2', type: 'bidir', side: 'right', maxCurrent: 0.04 },
      { number: '8', name: 'VCC', type: 'pwr_in', side: 'top', maxVoltage: 6 },
    ],
    params: {},
    requirements: [
      { kind: 'decouple', pin: 'VCC', min: '100nF', src: builtin() },
      { kind: 'pull', pin: 'PB5/RESET', direction: 'up', note: '10k to VCC recommended', src: builtin() },
    ],
    provenance: builtin(),
    // Atmel-2586Q (08/2013), Figure 1-1 (p. 2) and Table 10-3 "Port B Pins Alternate Functions" (p. 60).
    // "/OC1A", "/OC1B": the complementary (inverted) Timer/Counter1 outputs, drawn overbarred there.
    // PB5 (RESET, dW, ADC0, PCINT5) stays out: it is the reset pin unless RSTDISBL is programmed.
    swapGroups: [
      {
        name: 'GPIOs',
        members: [['5'], ['6'], ['7'], ['2'], ['3']],
        functions: {
          '5': ['MOSI', 'DI', 'SDA', 'AIN0', 'OC0A', '/OC1A', 'AREF', 'PCINT0'],
          '6': ['MISO', 'DO', 'AIN1', 'OC0B', 'OC1A', 'PCINT1'],
          '7': ['SCK', 'USCK', 'SCL', 'ADC1', 'T0', 'INT0', 'PCINT2'],
          '2': ['XTAL1', 'CLKI', '/OC1B', 'ADC3', 'PCINT3'],
          '3': ['XTAL2', 'CLKO', 'OC1B', 'ADC2', 'PCINT4'],
        },
      },
    ],
  },
];

export const BUILTIN_PARTS: PartCard[] = [...GENERIC_PARTS, ...IC_PARTS];

const byId = new Map(BUILTIN_PARTS.map((p) => [p.id, p]));

/** Parts the user imported (e.g. from datasheets); registered at startup from local storage. */
/**
 * What a person calls a part, short: its title; else the part's own name, not a description of
 * it: a word of the description the part number starts with ("STM32F777 Arm Cortex-M7 MCU" →
 * STM32F777), a product name ("Raspberry Pi Pico - RP2040-based module" → Raspberry Pi Pico),
 * else the part number without its ordering suffix (ADIN2111BCPZ → ADIN2111).
 */
export function partTitle(card: PartCard): string {
  if (card.title) return card.title;
  const first = card.description.split(/\s[-–—]\s|[,.;(]|\swith\s/)[0]!.trim();
  if (!card.mpn) return first || card.id;
  const words = first.split(/\s+/).filter(Boolean);
  const own = words.find((w) => w.length >= 4 && card.mpn!.toUpperCase().startsWith(w.toUpperCase()));
  if (own) return own;
  if (words.length >= 2 && words.length <= 4 && words.every((w) => /^[A-Z]/.test(w))) return first;
  return mpnBase(card.mpn);
}

/** A part number without its ordering suffix (package, grade, reel): TPS54331DR → TPS54331, AMS1117-3.3 → AMS1117. */
export function mpnBase(mpn: string): string {
  const m = /^(.*?\d)(?:[A-Z]{1,5}\d?[A-Z]*|-\S+)(?:[-/]\S*)*$/.exec(mpn.trim());
  return m ? m[1]! : mpn.trim();
}

const userParts = new Map<string, PartCard>();
let userPartsRevision = 0;

export function registerUserParts(cards: PartCard[]): void {
  for (const c of cards) userParts.set(c.id, c);
  userPartsRevision++;
}

export function unregisterUserPart(id: string): void {
  userParts.delete(id);
  userPartsRevision++;
}

/** Bumped when the user's parts change: anything worked out from a card looked up here may differ. */
export const partsRevision = () => userPartsRevision;

export function listUserParts(): PartCard[] {
  return [...userParts.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Look up a library part: the user's own parts first, then the built-in ones. */
export function getBuiltinPart(id: string): PartCard | undefined {
  return userParts.get(id) ?? byId.get(id);
}

/** Simple ranked text search over the library (user parts and built-in parts). */
export function searchParts(text: string, extra: PartCard[] = []): PartCard[] {
  const known = new Set([...byId.keys(), ...userParts.keys()]);
  const all = [...extra.filter((p) => !known.has(p.id)), ...userParts.values(), ...BUILTIN_PARTS];
  const terms = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return all;
  const scored = all
    .map((p) => {
      const hay = [p.id, p.mpn, p.title, p.manufacturer, p.description, p.category, p.package, ...(p.notes ?? [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (p.id.toLowerCase().includes(t) || p.mpn?.toLowerCase().includes(t) || p.title?.toLowerCase().includes(t)) score += 3;
        else if (hay.includes(t)) score += 1;
        else if (t.length > 3 && hay.includes(t.slice(0, -1))) score += 0.5; // plural "capacitors"
      }
      return { p, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));
  return scored.map((x) => x.p);
}
