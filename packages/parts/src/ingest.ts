/**
 * From an AI-extracted datasheet draft to a Part Card, with deterministic cross-checks.
 * The checks are what makes extraction trustworthy: a wrong pin count, a duplicate or
 * missing pin number or an impossible ball name is reported back to the AI (and the user)
 * instead of silently becoming a broken symbol.
 */
import { PartDraft, padPins, type DatasheetPages, type IngestIssue, type LandPad, type PackageInfo, type PartCard, type PartRequirement } from '@4k7/schema';
import { bgaRowName, footprintFor, toTopView, type Footprint } from './footprint.ts';
import { closestPackages, standardPackage } from './packages.ts';
import { importLayout } from './symbolgen.ts';

export interface IngestResult {
  card: PartCard | null;
  issues: IngestIssue[];
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'part';

export function draftToCard(input: unknown): IngestResult {
  const parsed = PartDraft.safeParse(input);
  if (!parsed.success) {
    return {
      card: null,
      issues: parsed.error.issues.slice(0, 12).map((i) => ({ severity: 'error' as const, message: `${i.path.join('.') || '(draft)'}: ${i.message}` })),
    };
  }
  const draft = parsed.data;
  const issues: IngestIssue[] = [];
  const err = (message: string) => issues.push({ severity: 'error', message });
  const warn = (message: string) => issues.push({ severity: 'warning', message });
  if (draft.package.pads?.length && !draft.package.pads_view) {
    warn('The pads do not say which way the drawing is seen (pads_view): check its label ("bottom view", "viewed from below", "pad side") and the polarity mark; a bottom view taken as top view puts every pad on the wrong side.');
  }
  const pkg = toTopView(draft.package);

  /* ---- pin numbers ---- */
  const seen = new Map<string, number>();
  for (const p of draft.pins) seen.set(p.number.toUpperCase(), (seen.get(p.number.toUpperCase()) ?? 0) + 1);
  const dups = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  if (dups.length) err(`Duplicate pin numbers: ${dups.slice(0, 20).join(', ')}.`);

  const isEp = (n: string) => /^(EP|PAD)$/i.test(n) || (!!pkg.exposed_pad_mm && Number(n) === pkg.pins + 1);
  const counted = draft.pins.filter((p) => !isEp(p.number));
  if (counted.length !== pkg.pins) {
    err(`${pkg.name} has ${pkg.pins} pins but the draft lists ${counted.length}${counted.length < pkg.pins ? ' (some are missing)' : ' (too many)'}.`);
  }

  const grid = pkg.family === 'BGA' || pkg.family === 'CSP';
  if (grid) {
    const valid = new Set<string>();
    if (pkg.grid) for (let r = 0; r < pkg.grid.rows; r++) for (let c = 1; c <= pkg.grid.cols; c++) valid.add(`${bgaRowName(r)}${c}`);
    const bad = counted.map((p) => p.number.toUpperCase()).filter((n) => !/^[A-Z]{1,2}\d{1,2}$/.test(n) || (valid.size > 0 && !valid.has(n)));
    if (bad.length) err(`Ball names not valid for ${pkg.name}${pkg.grid ? ` (${pkg.grid.rows}×${pkg.grid.cols}, rows skip I O Q S X Z)` : ''}: ${bad.slice(0, 15).join(', ')}.`);
  } else {
    const nums = counted.map((p) => Number(p.number));
    if (nums.some((n) => !Number.isInteger(n))) {
      err(`Pin numbers of a ${pkg.family} package must be integers; got ${counted.filter((p) => !Number.isInteger(Number(p.number))).slice(0, 10).map((p) => p.number).join(', ')}.`);
    } else {
      const have = new Set(nums);
      const missing: number[] = [];
      for (let i = 1; i <= pkg.pins; i++) if (!have.has(i)) missing.push(i);
      const extra = nums.filter((n) => n < 1 || n > pkg.pins);
      if (missing.length) err(`Missing pin numbers: ${compress(missing)}.`);
      if (extra.length) err(`Pin numbers outside 1–${pkg.pins}: ${compress(extra)}.`);
    }
  }

  /* ---- names and types ---- */
  const supplies = draft.pins.filter((p) => p.type === 'pwr_in' && !/^(VSS|GND|V-|VREF-)/i.test(p.name));
  const grounds = draft.pins.filter((p) => /^(VSS|GND|EP|PAD)/i.test(p.name));
  if (draft.category === 'ic' && !supplies.length) warn('No supply pins (type pwr_in) found; check VDD/VCC pins.');
  if (draft.category === 'ic' && !grounds.length) warn('No ground pins (VSS/GND) found.');
  const mistyped = grounds.filter((p) => p.type !== 'pwr_in' && p.type !== 'passive');
  if (mistyped.length) warn(`Ground pins should have type pwr_in: ${mistyped.slice(0, 8).map((p) => `${p.number} ${p.name}`).join(', ')}.`);

  if (draft.category === 'connector' && !draft.contact_a) {
    warn('No contact rating (contact_a) given, so the mate current check cannot run on this connector. Read the current per contact from the datasheet\'s electrical ratings table.');
  }

  const noPage = draft.pins.filter((p) => !p.page).length;
  if (noPage) warn(`${noPage} pin(s) without a datasheet page; give the page of each pin's table row.`);

  /* ---- footprint ---- */
  const numbers = draft.pins.map((p) => p.number);
  // a datasheet that names its package but does not draw it gets the library's standard land (hoihu/4k7#491)
  const std = standardLand(pkg, numbers);
  if (std.error) err(std.error);
  const land = std.pkg ?? pkg;
  if (std.pkg) {
    warn(`Footprint: the standard ${std.pkg.name} land pattern from the library, not read from the datasheet (the draft gives no package dimensions). Check it against the maker's package drawing before boards are made.`);
  }
  const fp = footprintFor(land, numbers);
  if (!fp.ok) warn(`Footprint not generated: ${fp.reason}.${std.hint ? ` ${std.hint}` : ''}`);
  else if (!grid) {
    const padNums = new Set(fp.footprint.pads.flatMap((p) => padPins(p)).map((n) => n.toUpperCase()));
    const noPad = draft.pins.filter((p) => !padNums.has(p.number.toUpperCase()));
    if (noPad.length) err(`Pins without a pad in the generated ${land.name} footprint: ${noPad.slice(0, 10).map((p) => p.number).join(', ')}.`);
    const misfit = landMisfit(land, fp.footprint);
    if (misfit) warn(misfit);
  }

  /* ---- card ---- */
  const requirements: PartRequirement[] = (draft.decoupling ?? []).map((r) => ({
    kind: 'decouple',
    pin: r.pin,
    min: r.min,
    ...(r.note ? { note: r.note } : {}),
    src: { source: 'datasheet', ...(draft.datasheet ? { document: draft.datasheet } : {}) },
  }));
  const pins = draft.pins.map((p) => ({
    number: p.number,
    name: p.name,
    type: p.type,
    ...(p.functions?.length || p.description ? { description: [p.description, p.functions?.length ? `alt: ${p.functions.join(', ')}` : ''].filter(Boolean).join(' · ') } : {}),
    // a pin's own limit (EN, logic inputs) is what SEM.ABS_MAX checks it against; supplies take the supply's
    ...(p.max_v ? { maxVoltage: p.max_v } : draft.supply_max_v && p.type === 'pwr_in' && !/^(VSS|GND)/i.test(p.name) ? { maxVoltage: draft.supply_max_v } : {}),
    // a pin's own limit first, else a connector's rating per contact (ERC.MATE_CURRENT)
    ...(p.max_ma ? { maxCurrent: p.max_ma / 1000 } : draft.contact_a ? { maxCurrent: draft.contact_a } : {}),
    ...(p.page ? { page: p.page } : {}),
  }));
  const card: PartCard = {
    id: `${slug(draft.manufacturer.split(/\s/)[0]!)}:${draft.mpn}`,
    mpn: draft.mpn,
    ...(draft.title ? { title: draft.title } : {}),
    manufacturer: draft.manufacturer,
    description: draft.description,
    category: draft.category,
    refPrefix: REF_PREFIX[draft.category] ?? 'U',
    package: pkg.name,
    pins,
    params: {},
    ...(requirements.length ? { requirements } : {}),
    ...(draft.datasheet ? { datasheet: draft.datasheet } : {}),
    provenance: { source: 'datasheet', ...(draft.datasheet ? { document: draft.datasheet } : {}), ...(draft.pages?.pinout?.[0] ? { page: draft.pages.pinout[0] } : {}) },
    ...(draft.notes?.length ? { notes: draft.notes } : {}),
    ...(datasheetPages(draft.pages) ? { datasheetPages: datasheetPages(draft.pages) } : {}),
    packageInfo: land,
    // a regulator's pins by role, large ICs the conventional arrangement (supplies left, grounds bottom, ports grouped)
    ...(importLayout(pins) ? { symbolLayout: importLayout(pins) } : {}),
  };
  return { card: issues.some((i) => i.severity === 'error') ? null : card, issues };
}

/**
 * The standard package to take the land pattern from, where the draft names a package but gives none
 * of the dimensions its footprint needs (the datasheet only links to the maker's outline): the one
 * named in `standard`, else the package's own name when the library knows it with this pin count
 * and family. A named one that does not fit is an error; an unnamed one that does not fit leaves
 * the footprint ungenerated, with a hint what to name. See docs/design/part-ingest.md.
 */
function standardLand(pkg: PackageInfo, numbers: string[]): { pkg?: PackageInfo; error?: string; hint?: string } {
  const nearest = (name: string) => {
    const same = closestPackages(name, pkg.pins, 40).filter((n) => standardPackage(n, pkg.pins)?.pins === pkg.pins);
    // the draft's own family first: an SOT part is not offered a pin header
    const family = same.filter((n) => standardPackage(n, pkg.pins)?.family === pkg.family);
    const list = family.length ? family : same;
    return list.length ? list.slice(0, 4).join(', ') : `none of the library's standard packages has ${pkg.pins} pins`;
  };
  const named = pkg.standard;
  const own = footprintFor({ ...pkg, standard: undefined }, numbers);
  if (!named) {
    if (own.ok || pkg.pads?.length || !(own.reason.startsWith('needs ') || pkg.family === 'other')) return {};
    const std = standardPackage(pkg.name, pkg.pins);
    const ask = `Where the datasheet gives no dimensions (only a link to the maker's outline), name the standard package with ${pkg.pins} pins in package.standard (${nearest(pkg.name)}).`;
    if (!std) return { hint: ask };
    if (std.pins !== pkg.pins) return { hint: `The standard ${std.name} has ${std.pins} pins, this part ${pkg.pins}. ${ask}` };
    if (std.family !== pkg.family && pkg.family !== 'other') return { hint: `The standard ${std.name} is a ${std.family} package, the draft says ${pkg.family}. ${ask}` };
    const clash = clashes(pkg, std);
    if (clash) return { hint: `The standard ${std.name} was not taken: ${clash}.` };
    return { pkg: fromStandard(pkg, std) };
  }
  const std = standardPackage(named, pkg.pins);
  if (!std) return { error: `package.standard: ${named} is not a standard package the library knows; the nearest with ${pkg.pins} pins: ${nearest(named)}.` };
  if (std.pins !== pkg.pins) return { error: `package.standard: ${std.name} has ${std.pins} pins, the part ${pkg.pins}; name one with ${pkg.pins} pins (${nearest(named)}), or give the dimensions if the datasheet has them.` };
  if (own.ok) {
    return { error: `package.standard is only for a datasheet that gives no package dimensions; this draft gives enough for its own footprint (from the drawing on page ${pkg.page ?? '?'}): leave standard out.` };
  }
  const clash = clashes(pkg, std);
  if (clash) return { error: `package.standard ${std.name}: ${clash}; check the package, or leave standard out.` };
  return { pkg: fromStandard(pkg, std) };
}

/** Where dimensions the draft does give contradict the standard package, in words; null when they do not. */
function clashes(pkg: PackageInfo, std: PackageInfo): string | null {
  const out: string[] = [];
  if (pkg.pitch_mm !== undefined && std.pitch_mm !== undefined && Math.abs(pkg.pitch_mm - std.pitch_mm) > 0.03) out.push(`the draft's pitch ${pkg.pitch_mm} mm is not ${std.name}'s ${std.pitch_mm} mm`);
  if (pkg.body_mm && std.body_mm) {
    const [a, b] = [[...pkg.body_mm].sort((x, y) => x - y), [...std.body_mm].sort((x, y) => x - y)];
    if (a.some((v, i) => Math.abs(v - b[i]!) > 0.25)) out.push(`the draft's body ${pkg.body_mm.join(' × ')} mm is not ${std.name}'s ${std.body_mm.join(' × ')} mm`);
  }
  return out.length ? out.join(', ') : null;
}

/** The standard package, marked as such, with the draft's drawing page and what the standard does not say. */
function fromStandard(pkg: PackageInfo, std: PackageInfo): PackageInfo {
  return {
    ...std,
    standard: std.name,
    ...(pkg.height_mm && !std.height_mm ? { height_mm: pkg.height_mm } : {}),
    ...(pkg.page ? { page: pkg.page } : {}),
    ...(pkg.mating ? { mating: pkg.mating } : {}),
  };
}

/**
 * Why a two-pad SMD land does not fit the body it is for, or null: its pads end to end should be
 * about the body's length (up to 2.5 mm more), a pad across about its width. A land pattern table's
 * letters read the wrong way round (the gap taken for a pad) fails one of them (hoihu/4k7#449).
 */
function landMisfit(pkg: PackageInfo, fp: Footprint): string | null {
  const [a, b] = fp.pads;
  if (fp.pads.length !== 2 || !a || !b || a.drill || b.drill || !pkg.body_mm || pkg.body_shape === 'round') return null;
  if (!pkg.land_mm && !pkg.pads?.length) return null;
  const onX = Math.abs(a.x - b.x) >= Math.abs(a.y - b.y);
  const [length, width] = onX ? [fp.body.w, fp.body.h] : [fp.body.h, fp.body.w];
  const along = (p: typeof a) => (onX ? p.w : p.h);
  const across = Math.min(onX ? a.h : a.w, onX ? b.h : b.w);
  const centres = Math.abs(onX ? a.x - b.x : a.y - b.y);
  const span = r2(centres + (along(a) + along(b)) / 2);
  const gap = r2(centres - (along(a) + along(b)) / 2);
  const fits = span >= 0.7 * length && span <= length + 2.5 && across >= 0.5 * width && across <= 1.5 * width + 0.5;
  if (fits) return null;
  const size = `${r2(along(a))} × ${r2(onX ? a.h : a.w)} mm`;
  return `The land does not fit the ${r2(length)} × ${r2(width)} mm body: pads ${size} (along × across), ${gap} mm apart, ${span} mm end to end; end to end they are usually about the body's length (up to 2.5 mm more), across about its width. Check which value of the recommended land pattern is the gap between the pads and which is a pad's size along and across the line through both (land_mm), by what each dimension line in the drawing measures, not by its letter.`;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** The reference designator letters of a category (the rest: U). */
const REF_PREFIX: Partial<Record<PartDraft['category'], string>> = { connector: 'J', transistor: 'Q', crystal: 'Y', inductor: 'L', diode: 'D', led: 'D' };

const SECTIONS = ['pinout', 'package', 'application', 'design', 'layout'] as const;

/** The draft's section pages, sorted and without repeats; undefined when there are none. */
function datasheetPages(pages: PartDraft['pages']): DatasheetPages | undefined {
  const out: DatasheetPages = {};
  for (const k of SECTIONS) {
    const list = [...new Set((pages?.[k] ?? []).filter((n) => n > 0))].sort((a, b) => a - b);
    if (list.length) out[k] = list;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 1,2,3,7,9,10 → "1–3, 7, 9–10" */
function compress(nums: number[]): string {
  const s = [...new Set(nums)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    out.push(i === j ? String(s[i]) : `${s[i]}–${s[j]}`);
    i = j + 1;
  }
  return out.slice(0, 20).join(', ') + (out.length > 20 ? ' …' : '');
}

/* ------------------------- two-pass reconciliation ------------------------- */

/** One fact the two extraction passes disagree on. */
export interface Disagreement {
  /** "pin:15", "package:pitch_mm" or "part:contact_a". */
  key: string;
  label: string;
  a: string;
  b: string;
}

const PKG_FIELDS = ['pads_view', 'standard', 'family', 'pins', 'pitch_mm', 'body_mm', 'span_mm', 'lead_length_mm', 'lead_width_mm', 'exposed_pad_mm', 'land_mm', 'pads', 'grid', 'ball_mm'] as const;

const normName = (s: string) => s.toUpperCase().replace(/[\s_]/g, '');
/** Main name without the suffixes datasheets add for extra functions: "PH0-OSC_IN" → "PH0", "PA13(JTMS)" → "PA13". */
const pinBase = (s: string) => normName(s.split(/[-/( ]/)[0]!);
const show = (v: unknown): string =>
  v === undefined
    ? '—'
    : Array.isArray(v)
      ? v.every((x) => x && typeof x === 'object')
        ? (v as LandPad[]).map((p) => `${p.number}: ${p.w} × ${p.h ?? p.w} at ${p.x}, ${p.y}`).join('; ')
        : v.join(' × ')
      : typeof v === 'object' && v
        ? Object.entries(v).map(([k, x]) => (k === 'gap' || k === 'along' || k === 'across' ? `${k} ${x}` : String(x))).join(' × ')
        : String(v);
const sameValue = (x: unknown, y: unknown): boolean => {
  if (typeof x === 'number' && typeof y === 'number') return Math.abs(x - y) <= 0.02 + 0.005 * Math.max(Math.abs(x), Math.abs(y));
  if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => sameValue(v, y[i]));
  if (x && y && typeof x === 'object' && typeof y === 'object') {
    const [a, b] = [x as Record<string, unknown>, y as Record<string, unknown>];
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => sameValue(a[k], b[k]));
  }
  return x === y;
};

/**
 * Compare two independent extractions of the same part: pin by pin (name and type) and the
 * package dimensions that shape the footprint, and a connector's contact rating. Alternate-function lists are not compared.
 */
export function compareDrafts(a: PartDraft, b: PartDraft): Disagreement[] {
  const out: Disagreement[] = [];
  const pinStr = (p?: PartDraft['pins'][number]) => (p ? `${p.name} (${p.type})` : 'missing');
  const pa = new Map(a.pins.map((p) => [p.number.toUpperCase(), p]));
  const pb = new Map(b.pins.map((p) => [p.number.toUpperCase(), p]));
  const numbers = [...new Set([...pa.keys(), ...pb.keys()])].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
  for (const n of numbers) {
    const x = pa.get(n);
    const y = pb.get(n);
    // "PC14-OSC32_IN" and "PC14" name the same pin; only a different base name or type is a real disagreement
    if (x && y && x.type === y.type && (normName(x.name) === normName(y.name) || pinBase(x.name) === pinBase(y.name))) continue;
    out.push({ key: `pin:${n}`, label: `Pin ${n}`, a: pinStr(x), b: pinStr(y) });
  }
  for (const f of PKG_FIELDS) {
    const x = a.package[f];
    const y = b.package[f];
    if (x === undefined && y === undefined) continue;
    if (!sameValue(x, y)) out.push({ key: `package:${f}`, label: `Package ${f.replace(/_mm$/, ' (mm)').replace(/_/g, ' ')}`, a: show(x), b: show(y) });
  }
  if ((a.contact_a !== undefined || b.contact_a !== undefined) && !sameValue(a.contact_a, b.contact_a)) {
    out.push({ key: 'part:contact_a', label: 'Contact rating (A)', a: show(a.contact_a), b: show(b.contact_a) });
  }
  return out;
}

/**
 * A copy of draft data. Not structuredClone: the app hands in its reactive state (Svelte proxies),
 * which the browser refuses to clone ("The object can not be cloned"); drafts are plain JSON.
 */
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Pass A with the facts the user took from pass B. */
export function mergeDrafts(a: PartDraft, b: PartDraft, takeB: Set<string>): PartDraft {
  const out: PartDraft = copy(a);
  const pb = new Map(b.pins.map((p) => [p.number.toUpperCase(), p]));
  for (const key of takeB) {
    const [kind, field] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (kind === 'pin') {
      const i = out.pins.findIndex((p) => p.number.toUpperCase() === field);
      const repl = pb.get(field);
      if (repl && i >= 0) out.pins[i] = copy(repl);
      else if (repl) out.pins.push(copy(repl));
      else if (i >= 0) out.pins.splice(i, 1);
    } else if (kind === 'package') {
      const f = field as (typeof PKG_FIELDS)[number];
      const v = b.package[f];
      if (v === undefined) delete (out.package as Record<string, unknown>)[f];
      else (out.package as Record<string, unknown>)[f] = copy(v);
    } else if (key === 'part:contact_a') {
      if (b.contact_a === undefined) delete out.contact_a;
      else out.contact_a = b.contact_a;
    }
  }
  // section pages only say where to read: what either pass found is kept
  if (b.pages) {
    const pages: NonNullable<PartDraft['pages']> = { ...out.pages };
    for (const k of SECTIONS) if (pages[k] || b.pages[k]) pages[k] = [...new Set([...(pages[k] ?? []), ...(b.pages[k] ?? [])])];
    out.pages = pages;
  }
  return out;
}

/**
 * The part with the pin texts its copy in a design was given (set_pin_descriptions) and the voltages
 * its pins were said to hold (set_regulation), or the part itself when that adds nothing. A copy not
 * given any texts keeps them out of it: it may be older than the part.
 */
export function withGivenPinText(part: PartCard, own: PartCard | undefined): PartCard {
  if (!own) return part;
  const given = new Map(own.pins.map((p) => [p.number, p]));
  let changed = false;
  const pins = part.pins.map((p) => {
    const o = given.get(p.number);
    const text = own.customPinText ? o?.description : undefined;
    const regulates = o?.regulates && JSON.stringify(o.regulates) !== JSON.stringify(p.regulates) ? o.regulates : undefined;
    if ((!text || text === p.description) && !regulates) return p;
    changed = true;
    return { ...p, ...(text ? { description: text } : {}), ...(regulates ? { regulates } : {}) };
  });
  return changed ? { ...part, pins } : part;
}
