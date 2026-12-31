/**
 * Electrical (ERC), semantic (datasheet-driven) and ledger checks.
 * Pure function of the design (+ placement status from the layout).
 */
import {
  formatQuantity,
  inSeries,
  nearestInSeries,
  parseAs,
  type Component,
  type Design,
  type Diagnostic,
  type EditOp,
  type Net,
  type PartCard,
  type PartPin,
  type SchematicView,
  type Severity,
} from '@4k7/schema';
import { sameValue, describeConstraint } from './netops.ts';
import { packageThermal, seriesPaths, THERMAL_AMBIENT_C, THERMAL_JUNCTION_C, type PackageThermal } from '@4k7/parts';
import { loadsDraw, statedLoads } from './current.ts';
import { powerWalk } from './power.ts';
import { mateChecks } from './mates.ts';
import { recognise } from './tolerance.ts';
import { inputText, list, qty, span } from './spec.ts';
import { boardNameOf, boardOf, multiBoard } from './boards.ts';
import { allocRefdes, applyWaivers, cardOf, componentsSorted, isGroundNet, isPowerNet, natCmp, netMembers, type NetPin } from './doc.ts';

const DRIVERS = new Set(['out', 'bidir', 'tri', 'pwr_out', 'oc', 'passive']);
/** IC pin types that may stay unconnected without being an error. */
const IO = new Set(['bidir', 'out', 'tri', 'oc']);

interface Ctx {
  d: Design;
  members: Map<string, NetPin[]>;
  out: Diagnostic[];
}

export function runChecks(d: Design, placement?: SchematicView['constraintStatus'], why?: SchematicView['constraintWhy']): Diagnostic[] {
  const ctx: Ctx = { d, members: netMembers(d), out: [] };
  pinChecks(ctx);
  kicadChecks(ctx);
  netChecks(ctx);
  powerChecks(ctx);
  requirementChecks(ctx);
  strapChecks(ctx);
  usbChecks(ctx);
  ratingChecks(ctx);
  ldoChecks(ctx);
  setpointChecks(ctx);
  pinCurrentChecks(ctx);
  seriesChecks(ctx);
  ledgerChecks(ctx, placement, why);
  ctx.out.push(...mateChecks(d));
  applyWaivers(d, ctx.out);
  return sortDiagnostics(ctx.out);
}

/** Errors first, then by code and entities: the order every list of diagnostics has. */
/** Sorted, each finding once: two labels drawn alike can make the same finding twice, and it says nothing more the second time. */
export function sortDiagnostics(ds: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const once = ds.filter((x) => {
    const k = `${diagKey(x)}|${x.message}`;
    return !seen.has(k) && !!seen.add(k);
  });
  return once.sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || a.code.localeCompare(b.code) || natCmp(a.entities.join(','), b.entities.join(',')));
}

export function diagKey(x: Diagnostic): string {
  return `${x.code}|${x.entities.join(',')}`;
}

const sevRank = (s: Severity) => (s === 'error' ? 0 : s === 'warning' ? 1 : 2);

function push(ctx: Ctx, severity: Severity, code: string, entities: string[], message: string, extra: Partial<Diagnostic> = {}) {
  ctx.out.push({ code, severity, entities, message, ...extra });
}

const pinRef = (c: Component, p: PartPin) => `${c.refdes}.${p.name === p.number ? p.number : p.name}`;
const netRef = (n: Net) => `net:${n.name}`;

/* ---------------------------------- pins ---------------------------------- */

function pinChecks(ctx: Ctx) {
  const { d } = ctx;
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card) {
      push(ctx, 'error', 'LIB.PART_MISSING', [c.refdes], `${c.refdes}: part card ${c.part} is missing.`);
      continue;
    }
    // unused I/O on ICs is normal (an MCU rarely uses every GPIO): one note, not an error per pin
    const unusedIo = card.category === 'ic' ? card.pins.filter((p) => IO.has(p.type) && !c.pins[p.number] && !c.noConnect.includes(p.number)) : [];
    if (unusedIo.length) {
      push(ctx, 'info', 'ERC.IO_UNUSED', [c.refdes], `${c.refdes}: ${unusedIo.length} I/O pin${unusedIo.length === 1 ? '' : 's'} unused (${unusedIo.slice(0, 6).map((p) => p.name).join(', ')}${unusedIo.length > 6 ? ', …' : ''}).`);
    }
    for (const pin of card.pins) {
      const net = c.pins[pin.number];
      if (unusedIo.includes(pin)) continue;
      if (!net && pin.type !== 'nc' && !c.noConnect.includes(pin.number)) {
        const hint = pin.description ? ` (${pin.description})` : '';
        const fixHints: EditOp[] | undefined =
          card.category === 'ic' && (pin.type === 'in' || pin.type === 'bidir' || pin.type === 'passive')
            ? [{ op: 'no_connect', pins: [pinRef(c, pin)] }]
            : undefined;
        push(ctx, 'error', 'ERC.PIN_UNCONNECTED', [pinRef(c, pin)], `${pinRef(c, pin)} is unconnected${hint}.`, fixHints ? { fixHints } : {});
      }
      if (net && pin.type === 'nc') {
        push(ctx, 'warning', 'ERC.NC_CONNECTED', [pinRef(c, pin)], `${pinRef(c, pin)} is internally not connected but is wired to ${d.nets[net]?.name}.`);
      }
    }
    for (const [k, spec] of Object.entries(card.params)) {
      if (spec.required && !c.params[k]) {
        push(ctx, 'error', 'SEM.VALUE_MISSING', [c.refdes], `${c.refdes} has no ${k}.`);
      }
    }
  }
}

/**
 * A KiCad footprint taken although its pads disagree with the datasheet (use_kicad_footprint with
 * accept): the flag stays visible after the op and in a review, with the disagreements and the reason.
 * One finding per part, on its components. See docs/design/kicad-import.md §3, The finding.
 */
function kicadChecks(ctx: Ctx) {
  const { d } = ctx;
  const users = new Map<string, Component[]>();
  for (const c of componentsSorted(d)) users.set(c.part, [...(users.get(c.part) ?? []), c]);
  for (const [id, comps] of users) {
    const src = cardOf(d, id)?.kicad?.footprint;
    if (!src?.accepted) continue;
    const who = multiBoard(d) ? comps.map((c) => `${c.refdes} (${boardNameOf(d, boardOf(d, c))})`).join(', ') : comps.map((c) => c.refdes).join(', ');
    const issues = src.issues.filter((i) => i.severity === 'error').map((i) => i.message).join(' ');
    push(ctx, 'info', 'LIB.KICAD_FOOTPRINT', comps.map((c) => c.refdes),
      `${who}: part ${id} has the KiCad footprint ${src.from}, taken although it disagrees with the datasheet. ${issues ? `${issues} ` : ''}Accepted: ${src.accepted}`);
  }
}

/* ---------------------------------- nets ---------------------------------- */

function netChecks(ctx: Ctx) {
  const { d, members } = ctx;
  for (const net of netsSorted(d)) {
    const pins = members.get(net.id) ?? [];
    if (pins.length === 1) {
      const p = pins[0]!;
      push(ctx, 'warning', 'ERC.SINGLE_PIN_NET', [netRef(net)], `Net ${net.name} only connects ${pinRef(p.comp, p.pin)}.`);
    }
    // pins of one component with one name and type are one driver (a paralleled power stage: SW on pins 1 and 2)
    const outs = [...new Map(pins.filter((p) => p.pin.type === 'out' || p.pin.type === 'pwr_out').map((p) => [`${p.comp.id}\0${p.pin.name}\0${p.pin.type}`, p])).values()];
    if (outs.length > 1) {
      push(ctx, 'error', 'ERC.OUTPUT_CONFLICT', [netRef(net)], `Net ${net.name} is driven by ${outs.length} outputs: ${outs.map((p) => pinRef(p.comp, p.pin)).join(', ')}.`);
    }
    const ins = pins.filter((p) => p.pin.type === 'in');
    if (ins.length && !pins.some((p) => DRIVERS.has(p.pin.type)) && !net.attrs.external && !isPowerNet(net)) {
      push(ctx, 'warning', 'ERC.INPUT_UNDRIVEN', [netRef(net)], `Net ${net.name} has inputs (${ins.map((p) => pinRef(p.comp, p.pin)).join(', ')}) but nothing drives it.`);
    }
    if (net.attrs.external && net.attrs.voltage === undefined && !isGroundNet(net)) {
      push(ctx, 'warning', 'SEM.VOLTAGE_UNKNOWN', [netRef(net)], `External net ${net.name} has no voltage; set it so ratings can be checked.`);
    }
  }
}

function netsSorted(d: Design): Net[] {
  return Object.values(d.nets).sort((a, b) => natCmp(a.name, b.name));
}

/* --------------------------------- power ---------------------------------- */

function powerChecks(ctx: Ctx) {
  const { d, members } = ctx;
  const driven = new Set<string>();
  for (const net of Object.values(d.nets)) {
    const pins = members.get(net.id) ?? [];
    if (net.attrs.external || isGroundNet(net) || pins.some((p) => p.pin.type === 'pwr_out')) driven.add(net.id);
  }
  // power flows through series elements (inductors, resistors, diodes, fuses, ferrite beads, a choke's windings)
  for (const n of powerWalk(d, [...driven]).keys()) driven.add(n);
  for (const net of netsSorted(d)) {
    const sinks = (members.get(net.id) ?? []).filter((p) => p.pin.type === 'pwr_in');
    if (sinks.length && !driven.has(net.id)) {
      push(
        ctx,
        'error',
        'ERC.POWER_UNDRIVEN',
        [netRef(net)],
        `Net ${net.name} feeds power pins (${sinks.map((p) => pinRef(p.comp, p.pin)).join(', ')}) but no source drives it. ` +
          `If it comes from a connector, mark it with set_net external: true.`,
        { fixHints: [{ op: 'set_net', net: net.name, external: true }] },
      );
    }
  }
}

/* ----------------------------- datasheet rules ----------------------------- */

export function twoPinNets(d: Design, c: Component, card: PartCard): [string | undefined, string | undefined] {
  return [c.pins[card.pins[0]!.number], c.pins[card.pins[1]!.number]];
}

function capsBetween(d: Design, a: string, b: string): Component[] {
  return componentsSorted(d).filter((c) => {
    const card = cardOf(d, c.part);
    if (card?.category !== 'capacitor' || c.dnp) return false;
    const [x, y] = twoPinNets(d, c, card);
    return (x === a && y === b) || (x === b && y === a);
  });
}

export function capToGround(d: Design, net: string): { caps: Component[]; total: number } {
  const grounds = Object.values(d.nets).filter(isGroundNet).map((n) => n.id);
  const caps = grounds.flatMap((g) => capsBetween(d, net, g));
  const total = caps.reduce((s, c) => s + (parseAs(c.params.capacitance, 'F') ?? 0), 0);
  return { caps, total };
}

function requirementChecks(ctx: Ctx) {
  const { d } = ctx;
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card?.requirements) continue;
    const pinNet = (name: string) => {
      const p = card.pins.find((x) => x.name === name || x.number === name);
      return p ? c.pins[p.number] : undefined;
    };
    const src = card.datasheet ? `${card.id} datasheet` : card.id;

    for (const r of card.requirements) {
      if (r.kind === 'cap_between') {
        const [pa, pb] = r.pins;
        const na = pinNet(pa);
        const nb = pinNet(pb);
        if (!na || !nb) continue; // unconnected pins are reported separately
        const caps = capsBetween(d, na, nb);
        if (!caps.length) {
          const ref = allocRefdes(d, 'C');
          push(ctx, 'error', 'SEM.REQUIREMENT', [`${c.refdes}.${pa}`, `${c.refdes}.${pb}`],
            `${c.refdes} needs a ${r.value} capacitor between ${pa} and ${pb}${r.note ? ` (${r.note})` : ''}.`, {
              source: `${src}${r.src?.note ? `: ${r.src.note}` : ''}`,
              fixHints: [
                { op: 'add_part', part: 'generic:C', refdes: ref, params: { capacitance: r.value } },
                { op: 'connect', pins: [`${c.refdes}.${pa}`, `${ref}.1`] },
                { op: 'connect', pins: [`${c.refdes}.${pb}`, `${ref}.2`] },
              ],
            });
        } else {
          const want = parseAs(r.value, 'F');
          const have = caps.reduce((s, x) => s + (parseAs(x.params.capacitance, 'F') ?? 0), 0);
          if (want && (have < want * 0.5 || have > want * 2)) {
            push(ctx, 'warning', 'SEM.REQUIREMENT_VALUE', [caps[0]!.refdes],
              `${caps.map((x) => x.refdes).join('+')} between ${c.refdes}.${pa} and ${pb} is ${formatQuantity(have, 'F')}; datasheet asks for ${r.value}.`, { source: src });
          }
        }
      } else if (r.kind === 'decouple') {
        const net = pinNet(r.pin);
        if (!net) continue;
        const { total } = capToGround(d, net);
        const min = parseAs(r.min, 'F') ?? 0;
        if (total + 1e-15 < min) {
          push(ctx, 'error', 'SEM.DECOUPLING', [`${c.refdes}.${r.pin}`],
            `${c.refdes}.${r.pin} (net ${d.nets[net]!.name}) needs ≥ ${r.min} to ground; found ${formatQuantity(total, 'F')}.`, {
              source: `${src}${r.src?.note ? `: ${r.src.note}` : ''}`,
            });
        }
      } else if (r.kind === 'pull') {
        const net = pinNet(r.pin);
        if (!net) continue;
        const ok = componentsSorted(d).some((x) => {
          const xc = cardOf(d, x.part);
          if (xc?.category !== 'resistor' || x.dnp) return false;
          const [a, b] = twoPinNets(d, x, xc);
          const other = a === net ? b : b === net ? a : undefined;
          if (!other) return false;
          const on = d.nets[other]!;
          return r.direction === 'up' ? isPowerNet(on) && !isGroundNet(on) : isGroundNet(on);
        });
        if (!ok) {
          push(ctx, 'warning', 'SEM.PULL', [`${c.refdes}.${r.pin}`],
            `${c.refdes}.${r.pin} should have a pull-${r.direction} resistor${r.note ? ` (${r.note})` : ''}.`, { source: src });
        }
      }
    }
  }
}

/* ---------------------------- boot / strap pins ---------------------------- */

/**
 * Pins an MCU reads at reset to choose how it boots, and the level a normal boot needs there. Found by
 * the part number's start (the card's mpn, else its id's name) and the pin's name as the datasheet gives
 * it. `at`: the fraction of the rail the pin reads high above (level high) or low below (level low).
 */
const STRAPS: { mpn: RegExp; pins: string[]; level: 'high' | 'low'; at: number; why: string }[] = [
  { mpn: /^RP2040/i, pins: ['QSPI_SS'], level: 'high', at: 0.6, why: 'low at reset, the RP2040 starts its USB bootloader (BOOTSEL) instead of the flash' },
  { mpn: /^ESP32-C3/i, pins: ['IO8', 'GPIO8'], level: 'high', at: 0.75, why: 'the ESP32-C3 needs it high to enter serial download boot (with IO9 low)' },
  { mpn: /^ESP32-C3/i, pins: ['IO9', 'GPIO9'], level: 'high', at: 0.75, why: 'low at reset, the ESP32-C3 enters download boot instead of running the flash; pull it low with a boot button only' },
  { mpn: /^STM32/i, pins: ['BOOT0'], level: 'low', at: 0.3, why: 'high at reset, the STM32 starts its system bootloader instead of the flash' },
];

/**
 * SEM.BOOT_STRAP: a strapping pin whose resistors (to ground and to rails of known voltage, fitted
 * ones only) or own net hold it at the level that breaks a normal boot. A button or jumper to ground
 * is no pull, and a pin with no pull keeps its internal default. See docs/design/seeded-faults.md.
 */
function strapChecks(ctx: Ctx) {
  const { d } = ctx;
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    const mpn = card?.mpn ?? card?.id.split(':')[1] ?? '';
    for (const s of STRAPS.filter((x) => x.mpn.test(mpn))) {
      for (const pin of card!.pins.filter((p) => s.pins.includes(p.name))) {
        const net = d.nets[c.pins[pin.number] ?? ''];
        if (!net) continue;
        let v: number | undefined;
        let rail = 0;
        const wrong: string[] = [];
        if (isGroundNet(net) || isPowerNet(net)) {
          v = rail = netVoltage(net) ?? NaN;
        } else {
          // the pin's level from its pulls: Σ(V/R) / Σ(1/R)
          let g = 0;
          let gv = 0;
          for (const x of componentsSorted(d)) {
            const xc = cardOf(d, x.part);
            if (xc?.category !== 'resistor' || xc.pins.length !== 2 || x.dnp) continue;
            const [a, b] = twoPinNets(d, x, xc);
            const other = d.nets[a === net.id ? b ?? '' : b === net.id ? a ?? '' : ''];
            if (!other || !(isGroundNet(other) || isPowerNet(other))) continue;
            const ohms = parseAs(x.params.resistance, 'Ω');
            const ov = netVoltage(other);
            if (!ohms || ov === undefined) { g = NaN; break; } // a pull we cannot weigh: no judgement
            g += 1 / ohms;
            gv += ov / ohms;
            rail = Math.max(rail, ov);
            if ((s.level === 'high') === (ov === 0)) wrong.push(x.refdes);
          }
          if (g > 0) v = gv / g;
        }
        if (v === undefined || !Number.isFinite(v)) continue;
        const bad = s.level === 'high' ? !(rail > 0 && v >= s.at * rail) : rail > 0 && v > s.at * rail;
        if (!bad) continue;
        const pulled = wrong.length ? ` by ${wrong.join(', ')} (${+v.toFixed(2)} V${rail > 0 ? ` of ${rail} V` : ''})` : ` (on ${net.name})`;
        push(ctx, 'warning', 'SEM.BOOT_STRAP', [pinRef(c, pin), ...wrong],
          `${pinRef(c, pin)} is a strapping pin held ${s.level === 'high' ? 'low' : 'high'}${pulled}: ${s.why}.`, { source: card!.id });
      }
    }
  }
}

/* ------------------------------- USB D+ / D- ------------------------------ */

/** USB data pin names, spaces and underscores dropped: D+, D-, DP, DM, DN, UD+, USBDP, USB_DM, DP1 (a USB-C side). */
const USB_PIN = /^(?:USB)?U?D\d?([-+PMN])\d?$/;
/** The same said in a pin's description, word by word ("USBDM (USB D-)", "alt: USB_DP"): with USB, or a bare D+ / D-. */
const USB_WORD = /^(?:USB_?D\d?([-+PMN])\d?|D([-+]))$/;

/** A pin's USB data line from its name, else from its description when that names one line only. */
function usbLine(p: PartPin): '+' | '-' | undefined {
  const line = (m: RegExpMatchArray | null) => (m ? ('+P'.includes(m[1] ?? m[2]!) ? '+' : '-') : undefined);
  const named = line(p.name.toUpperCase().replace(/[\s_]/g, '').match(USB_PIN));
  if (named || !p.description) return named;
  const said = new Set(p.description.toUpperCase().split(/[\s,;:()/·]+/).map((w) => line(w.match(USB_WORD))).filter(Boolean));
  return said.size === 1 ? [...said][0] : undefined;
}

/**
 * SEM.USB_DP_DM: one USB data line joins a D+ pin of one part with a D- pin of another (a connector's D+
 * on the MCU's D-), directly or through series parts on the line (a resistor of 100 Ω or less, a ferrite
 * bead, a common-mode choke's winding; never through a supply or ground). Only parts whose card names
 * both their D+ and D- pins count. Nets span boards, so a line carried across a mated header is followed.
 */
function usbChecks(ctx: Ctx) {
  const { d, members } = ctx;
  const line = (id: string | undefined) => (id && d.nets[id] && !isPowerNet(d.nets[id]!) ? id : undefined);
  const up = new Map<string, string>();
  const root = (n: string): string => (up.has(n) && up.get(n) !== n ? root(up.get(n)!) : n);
  const through = new Map<string, string[]>(); // refdes of the series parts, by root net
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card || c.dnp || card.category === 'diode') continue;
    if (card.category === 'resistor' && !((parseAs(c.params.resistance, 'Ω') ?? Infinity) <= 100)) continue;
    for (const [x, y] of seriesPaths(card)) {
      const [a, b] = [line(c.pins[x]), line(c.pins[y])];
      if (!a || !b || root(a) === root(b)) continue;
      const [ra, rb] = [root(a), root(b)];
      up.set(rb, ra);
      through.set(ra, [...(through.get(ra) ?? []), ...(through.get(rb) ?? []), c.refdes]);
    }
  }
  // the D+ / D- pins on each line, of parts whose card names both
  const both = (card: PartCard) => { const ls = card.pins.map(usbLine); return ls.includes('+') && ls.includes('-'); };
  const onLine = new Map<string, (NetPin & { net: Net; is: '+' | '-' })[]>();
  for (const net of netsSorted(d)) {
    if (!line(net.id)) continue;
    for (const p of members.get(net.id) ?? []) {
      const is = usbLine(p.pin);
      if (is && both(cardOf(d, p.comp.part)!)) onLine.set(root(net.id), [...(onLine.get(root(net.id)) ?? []), { ...p, net, is }]);
    }
  }
  // crossed: a D+ and a D- of two parts on one line; one finding per pair of parts
  const crossed = new Map<string, { a: Component; b: Component; says: Set<string>; entities: Set<string> }>();
  for (const [r, pins] of onLine) {
    for (const p of pins) {
      for (const q of pins) {
        if (p.is !== '+' || q.is !== '-' || p.comp.id === q.comp.id) continue;
        const [x, y] = natCmp(p.comp.refdes, q.comp.refdes) <= 0 ? [p, q] : [q, p];
        const key = `${x.comp.refdes}|${y.comp.refdes}`;
        const e = crossed.get(key) ?? { a: x.comp, b: y.comp, says: new Set(), entities: new Set() };
        const via = x.net.id !== y.net.id && through.get(r)?.length ? ` through ${through.get(r)!.join(', ')}` : '';
        e.says.add(`${pinRef(x.comp, x.pin)} is on ${x.net.name} with ${pinRef(y.comp, y.pin)} (D${y.is})${via}`);
        for (const z of [x, y]) e.entities.add(pinRef(z.comp, z.pin));
        crossed.set(key, e);
      }
    }
  }
  for (const { a, b, says, entities } of crossed.values()) {
    push(ctx, 'warning', 'SEM.USB_DP_DM', [...entities],
      `USB D+ and D- are crossed between ${a.refdes} and ${b.refdes}: ${[...says].join('; ')}. The host will not see the device; wire D+ to D+ and D- to D-.`);
  }
}

/* --------------------------------- ratings -------------------------------- */

function netVoltage(n: Net | undefined): number | undefined {
  if (!n) return undefined;
  if (isGroundNet(n)) return 0;
  return n.attrs.voltage;
}

function ratingChecks(ctx: Ctx) {
  const { d } = ctx;
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card) continue;

    for (const pin of card.pins) {
      const v = netVoltage(d.nets[c.pins[pin.number] ?? '']);
      if (pin.maxVoltage !== undefined && v !== undefined && v > pin.maxVoltage) {
        push(ctx, 'error', 'SEM.ABS_MAX', [pinRef(c, pin)],
          `${pinRef(c, pin)} sees ${v} V; absolute maximum is ${pin.maxVoltage} V.`, { source: card.id });
      }
    }

    if (card.category === 'capacitor' && card.pins.length === 2) {
      const [a, b] = twoPinNets(d, c, card);
      const va = netVoltage(d.nets[a ?? '']);
      const vb = netVoltage(d.nets[b ?? '']);
      if (va === undefined || vb === undefined) continue;
      const across = Math.abs(va - vb);
      const rated = parseAs(c.params.voltage, 'V');
      if (rated === null) {
        if (across > 0) {
          push(ctx, 'warning', 'SEM.RATING_MISSING', [c.refdes], `${c.refdes} sits across ${across} V but has no voltage rating.`, {
            fixHints: [{ op: 'set_param', ref: c.refdes, params: { voltage: `${suggestRating(across)}V` } }],
          });
        }
      } else if (rated < across) {
        push(ctx, 'error', 'SEM.CAP_VOLTAGE', [c.refdes], `${c.refdes} is rated ${rated} V but sees ${across} V.`, {
          fixHints: [{ op: 'set_param', ref: c.refdes, params: { voltage: `${suggestRating(across)}V` } }],
        });
      } else if (rated < across * 1.5) {
        push(ctx, 'warning', 'SEM.CAP_DERATING', [c.refdes], `${c.refdes} is rated ${rated} V for ${across} V; keep ≥ 1.5× margin (ceramics lose capacitance under DC bias).`, {
          fixHints: [{ op: 'set_param', ref: c.refdes, params: { voltage: `${suggestRating(across)}V` } }],
        });
      }
      if (card.id === 'generic:CP' && va < vb) {
        push(ctx, 'error', 'SEM.POLARITY', [c.refdes], `${c.refdes} is polarized but its + pin is on the lower-voltage net.`);
      }
    }
  }
}

const RATINGS = [6.3, 10, 16, 25, 35, 50, 63, 100];
function suggestRating(v: number): number {
  return RATINGS.find((r) => r >= v * 1.5) ?? Math.ceil(v * 2);
}

/* ------------------------------ pin currents ------------------------------ */

/** Pin types that drive a signal net and so source or sink what its loads draw. */
const OUTPUTS = new Set(['out', 'bidir', 'tri', 'oc']);
const ma = (a: number) => `${Math.round(a * 10000) / 10}`;

/**
 * SEM.PIN_CURRENT: an output pin with a stated limit, on a signal net whose loads draw more (a GPIO
 * lighting an LED or a relay coil directly). The pin's current is the load stated on it, else the
 * sum of the loads of other parts. Power rails are the current checks'. See docs/design/layout.md §14.
 */
function pinCurrentChecks(ctx: Ctx) {
  const { d } = ctx;
  for (const net of Object.values(d.nets)) {
    if (isPowerNet(net)) continue;
    const loads = statedLoads(d, net.id);
    if (!loads.length) continue;
    for (const { comp, pin } of ctx.members.get(net.id) ?? []) {
      if (pin.maxCurrent === undefined || !OUTPUTS.has(pin.type)) continue;
      const own = loads.filter((l) => l.componentId === comp.id);
      const amps = own.length
        ? own.reduce((s, l) => s + (l.pins.includes(pin.number) ? l.amps / l.pins.length : 0), 0)
        : loadsDraw(loads);
      if (amps <= pin.maxCurrent) continue;
      push(ctx, amps > 2 * pin.maxCurrent ? 'error' : 'warning', 'SEM.PIN_CURRENT', [pinRef(comp, pin), netRef(net)],
        `${pinRef(comp, pin)} drives ${net.name}, whose loads draw ${ma(amps)} mA; the pin is rated ${ma(pin.maxCurrent)} mA. ` +
        `Drive the load through a transistor or driver (a small N-MOSFET or NPN switching it from the supply), or lower its current (a bigger series resistor).`,
        { source: cardOf(d, comp.part)?.id });
    }
  }
}

/* ------------------------- linear regulators' heat ------------------------ */

/** A card that names itself a switching regulator: never a linear one, however its pins look. */
const SWITCHER = /\b(buck|boost|switch(ing|er)?|converter|charge pump|inverter|sepic|flyback)\b/i;
const w2 = (v: number) => `${Math.round(v * 100) / 100}`;

/** A linear regulator at work and the heat it sheds: SEM.LDO_DISSIPATION and get_power_tree read this one computation. */
export interface LinearRegulator {
  component: Component;
  card: PartCard;
  inNet: Net;
  outNet: Net;
  pkg?: string;
  vin?: number;
  vout?: number;
  /** The output current: the rail's max_current, else the loads stated on it. */
  amps?: number;
  basis?: 'max_current' | 'loads';
  watts?: number;
  limit?: PackageThermal;
  /** ok: within the package's limit; warning up to twice it, error beyond; unknown: `missing` says what is not known. */
  status: 'ok' | 'warning' | 'error' | 'unknown';
  missing?: 'voltage' | 'current' | 'package';
}

/** The ICs that are regulators: a power input, a power output and a ground pin, one rail each (as flow.ts tells one). */
export function regulatorNets(d: Design, c: Component, card: PartCard): { ins: string[]; outs: string[]; grounded: boolean } {
  const pinNets = (type: PartPin['type']) => [...new Set(card.pins.filter((p) => p.type === type).map((p) => c.pins[p.number]).filter((n): n is string => !!n && !isGroundNet(d.nets[n]!)))];
  const grounded = card.pins.some((p) => c.pins[p.number] && isGroundNet(d.nets[c.pins[p.number]!]!));
  return { ins: pinNets('pwr_in'), outs: pinNets('pwr_out'), grounded };
}

/** A regulator that switches: a card that calls itself a buck, boost or converter, or an inductor on its output. */
export function isSwitcher(d: Design, card: PartCard, outNet: string): boolean {
  if (SWITCHER.test(card.description)) return true;
  return Object.values(d.components).some((c) => !c.dnp && cardOf(d, c.part)?.category === 'inductor' && Object.values(c.pins).includes(outNet));
}

/**
 * The linear regulators at work and what they burn: (Vin − Vout) × I, against what the package
 * sheds. A linear regulator is told the way flow.ts tells a regulator (an IC with a power input, a
 * power output and a ground pin, one rail each), less a switcher: an inductor on the output net, or
 * a card that calls itself a buck, boost or converter. An MCU (bidirectional pins) is not one, nor
 * one that drops nothing (a load switch). I is the output rail's max_current, else the loads stated
 * on it; the package's limit is a typical one (packages/parts/src/thermal.ts). What is not known
 * is unknown, not fine, as DRC.CURRENT_UNKNOWN does.
 */
export function linearRegulators(d: Design): LinearRegulator[] {
  const out: LinearRegulator[] = [];
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    if (!card || c.dnp || card.category !== 'ic' || card.pins.some((p) => p.type === 'bidir')) continue;
    const { ins, outs, grounded } = regulatorNets(d, c, card);
    if (ins.length !== 1 || outs.length !== 1 || !grounded || ins[0] === outs[0] || isSwitcher(d, card, outs[0]!)) continue;
    const [inNet, outNet] = [d.nets[ins[0]!]!, d.nets[outs[0]!]!];
    const [vin, vout] = [inNet.attrs.voltage, outNet.attrs.voltage];
    if (vin !== undefined && vout !== undefined && vin <= vout) continue; // nothing dropped: a load switch, not a regulator at work
    const pkg = c.params.package || card.packageInfo?.name || card.package;
    const r: LinearRegulator = { component: c, card, inNet, outNet, ...(pkg ? { pkg } : {}), status: 'unknown' };
    out.push(r);
    if (vin === undefined || vout === undefined) {
      r.missing = 'voltage';
      continue;
    }
    Object.assign(r, { vin, vout });
    const own = outNet.attrs.maxCurrent && outNet.attrs.maxCurrent > 0 ? outNet.attrs.maxCurrent : undefined;
    const amps = own ?? loadsDraw(statedLoads(d, outNet.id));
    if (!(amps > 0)) {
      r.missing = 'current';
      continue;
    }
    Object.assign(r, { amps, basis: own ? 'max_current' : 'loads', watts: (vin - vout) * amps });
    const limit = packageThermal(pkg);
    if (!limit) {
      r.missing = 'package';
      continue;
    }
    r.limit = limit;
    r.status = r.watts! <= limit.maxW ? 'ok' : r.watts! > 2 * limit.maxW ? 'error' : 'warning';
  }
  return out;
}

/** SEM.LDO_DISSIPATION: a linear regulator burns (Vin − Vout) × I, and a small package cannot shed much of it (linearRegulators). */
function ldoChecks(ctx: Ctx) {
  for (const r of linearRegulators(ctx.d)) {
    const { component: c, card, inNet, outNet, pkg, vin, vout, amps, watts, limit } = r;
    const who = `${c.refdes} (${card.mpn ?? card.id}${pkg ? `, ${pkg}` : ''})`;
    const entities = [c.refdes, netRef(outNet)];
    const unknown = (why: string, set: string) =>
      push(ctx, 'info', 'SEM.LDO_DISSIPATION', entities, `${who} is a linear regulator from ${inNet.name} to ${outNet.name}, but ${why}, so whether it overheats is unknown (not checked, not fine). ${set}`, { source: card.id });
    if (r.missing === 'voltage') {
      unknown(`${(vin === undefined ? inNet : outNet).name} has no voltage`, `Set it (set_net voltage).`);
      continue;
    }
    if (r.missing === 'current') {
      unknown(`${outNet.name} has no max_current`, `Set it from what the rail feeds (set_net max_current: its DC current, the sum of its loads' from their datasheets).`);
      continue;
    }
    const drop = `(${vin} V − ${vout} V) × ${w2(amps!)} A = ${w2(watts!)} W`;
    if (r.missing === 'package') {
      unknown(`it dissipates ${drop} and its package (${pkg ?? 'none given'}) has no typical limit here`, `Check it with the datasheet's θJA: ${w2(watts!)} W × θJA + ${THERMAL_AMBIENT_C} °C ambient must stay below the junction maximum (usually ${THERMAL_JUNCTION_C} °C).`);
      continue;
    }
    if (r.status === 'ok' || r.status === 'unknown' || !limit) continue;
    const bigger = ['SOT-89', 'SOT-223', 'DPAK', 'D2PAK'].map((n) => packageThermal(n)!).filter((t) => t.maxW > limit.maxW).map((t) => `${t.name} sheds about ${t.maxW} W`);
    push(ctx, r.status, 'SEM.LDO_DISSIPATION', entities,
      `${who} drops ${inNet.name} to ${outNet.name} at ${w2(amps!)} A${r.basis === 'max_current' ? ' (max_current)' : ' (the loads stated)'}: ${drop}, over the ${limit.maxW} W a ${limit.name} sheds at ${THERMAL_AMBIENT_C} °C ambient (typical θJA ${limit.thetaJA} °C/W, junction at ${THERMAL_JUNCTION_C} °C); it overheats or shuts down. ` +
        `Use ${bigger.length ? `a linear regulator in a bigger package (${bigger.join(', ')}), ` : ''}a buck converter, a lower input voltage, or less current on ${outNet.name}.`, { source: card.id });
  }
}

/**
 * SEM.SETPOINT: a rail declared at a voltage its own divider or fixed regulator cannot make, the worst-case
 * band against the declared voltage, no spec item needed. Nets are design-wide, so once per net whatever
 * boards it spans. See docs/design/tolerances.md §3, "A rail that disagrees with its parts".
 */
function setpointChecks(ctx: Ctx) {
  const { d } = ctx;
  const multi = multiBoard(d);
  for (const [id, c] of recognise(d).rails) {
    const net = d.nets[id];
    const v = net?.attrs.voltage;
    const [lo, hi] = c.band.worst;
    if (!net || v === undefined || (v >= lo - Math.abs(lo) * 1e-9 && v <= hi + Math.abs(hi) * 1e-9)) continue;
    const ic = c.parts.find((p) => cardOf(d, p.part)?.category !== 'resistor');
    const on = (ps: Component[]) => (multi ? ` (on ${[...new Set(ps.map((p) => boardNameOf(d, boardOf(d, p))))].join(', ')})` : '');
    const [ref, rt, rb] = c.inputs;
    const who = c.kind === 'divider'
      ? `${rt!.ref}/${rb!.ref} with ${ic ? `${ic.refdes}'s` : 'a'} ${qty(ref!.typ, 'V')} reference${on(c.parts)} make`
      : `${c.parts[0]!.refdes}${on(c.parts)} makes`;
    const fix = c.kind === 'divider'
      ? `Change the divider for ${qty(v, 'V')} (calc divider vout ${v} vref ${ref!.typ})`
      : `Use a regulator that makes ${qty(v, 'V')}`;
    push(ctx, 'warning', 'SEM.SETPOINT', [netRef(net), ...c.parts.map((p) => p.refdes)],
      `${net.name} is declared ${qty(v, 'V')}, but ${who} ${qty(c.band.typ, 'V')} (${span(lo, hi, 'V')} worst case) from ${list(c.inputs.map(inputText))}. ` +
        `${fix}, or correct the declared voltage (set_net voltage) if ${c.at} really is ${qty(c.band.typ, 'V')}.`);
  }
}

/* ------------------------------ value series ------------------------------ */

const SERIES_PARAM = { resistor: ['resistance', 'Ω'], capacitor: ['capacitance', 'F'], inductor: ['inductance', 'H'] } as const;

/** Values of generic passives outside the design's E-series. A value the user fixed in the ledger is theirs to keep. */
function seriesChecks(ctx: Ctx) {
  const { d } = ctx;
  if (!d.valueSeries) return;
  const fixed = new Set(Object.values(d.ledger).filter((k) => k.kind === 'param' && k.a).map((k) => `${k.a}|${k.key}`));
  for (const c of componentsSorted(d)) {
    const card = cardOf(d, c.part);
    const kind = card?.category as keyof typeof SERIES_PARAM | undefined;
    const series = kind && d.valueSeries[kind];
    if (!kind || !series) continue;
    const [key, unit] = SERIES_PARAM[kind];
    const v = parseAs(c.params[key], unit);
    if (v === null || !(v > 0) || fixed.has(`${c.id}|${key}`) || inSeries(v, series)) continue;
    const near = formatQuantity(nearestInSeries(v, series), unit);
    const down = formatQuantity(nearestInSeries(v, series, 'down'), unit);
    const up = formatQuantity(nearestInSeries(v, series, 'up'), unit);
    push(ctx, 'warning', 'SEM.VALUE_SERIES', [c.refdes], `${c.refdes} = ${c.params[key]} is not an ${series} value (${down} or ${up}; nearest ${near}).`, {
      fixHints: [{ op: 'set_param', ref: c.refdes, params: { [key]: near } }],
    });
  }
}

/* ---------------------------------- ledger -------------------------------- */

function ledgerChecks(ctx: Ctx, placement?: SchematicView['constraintStatus'], why?: SchematicView['constraintWhy']) {
  const { d } = ctx;
  for (const k of Object.values(d.ledger).sort((a, b) => natCmp(a.id, b.id))) {
    if (k.kind === 'param' && k.a && k.key) {
      const c = d.components[k.a];
      if (!c) continue;
      const cur = c.params[k.key];
      if (cur === undefined || !sameValue(cur, k.value ?? '')) {
        push(ctx, k.strength === 'hard' ? 'error' : 'warning', 'LEDGER.PARAM', [c.refdes, k.id],
          `${c.refdes}.${k.key} is ${cur ?? 'unset'} but the ledger says ${k.value}` + (k.source.quote ? ` ("${k.source.quote}")` : '') + '.', {
            fixHints: [{ op: 'set_param', ref: c.refdes, params: { [k.key]: k.value ?? null } }],
          });
      }
    } else if (placement?.[k.id] === 'violated') {
      push(ctx, k.strength === 'hard' ? 'error' : 'warning', 'LEDGER.PLACEMENT', [k.id],
        `Schematic placement does not satisfy ${describeConstraint(d, k)}${why?.[k.id] ? `: ${why[k.id]}` : ''}.${k.kind === 'sch_position' || k.kind === 'sch_block' ? '' : ' To put a part exactly where it belongs, use place_symbol (design_query get_schematic shows the pages and where everything is).'}`);
    }
  }
}
