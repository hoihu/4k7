/**
 * Two versions of a design compared in words (ROADMAP X7, step 1): boards, mates, parts, nets,
 * constraints, the spec and a per-board summary of the copper. Pure and deterministic, so a git diff
 * of a project or two saved projects read as the same list of changes every time (`4k7pcb diff a b`).
 * Parts match by refdes, nets by name, boards, mates, constraints and spec items by id.
 * See docs/ROADMAP.md (X7) and docs/design/diff-overlay.md.
 */
import { FIRST_BOARD, type BoardSettings } from './board.ts';
import type { Component, Constraint, Design, Mate, Net, NetAttrs, SpecItem, SpecVerifier } from './model.ts';

/** One field that differs: its value before and after, as text (absent: not set on that side). */
export interface DiffField {
  field: string;
  from?: string;
  to?: string;
}

/** One entity that was added, removed or changed. */
export interface DiffEntry {
  change: 'added' | 'removed' | 'changed';
  /**
   * What it was matched on, unique within its section: a part's refdes, a net's name (its id when
   * unnamed), a board's, mate's, constraint's or spec item's id; for copper the board's id. A list row
   * and its marks on the canvas find each other by it (the diff overlay, docs/design/diff-overlay.md).
   */
  key: string;
  /** What it is, in words: "R1", "+3V3", "near C3 – U1", "q_1a", a board's name. */
  name: string;
  /** The board's name, on a design of several boards where the entity is on one. */
  board?: string;
  /** Changed: what differs. Added or removed: what it is. */
  fields: DiffField[];
  /** Nets: pins (REF.PIN) that joined or left it. */
  pinsAdded?: string[];
  pinsRemoved?: string[];
}

export interface DesignDiff {
  /** Nothing differs in what the diff compares. */
  empty: boolean;
  /** Whether either design has several boards (entries then name their board). */
  multiBoard: boolean;
  name?: DiffField;
  boards: DiffEntry[];
  mates: DiffEntry[];
  parts: DiffEntry[];
  nets: DiffEntry[];
  constraints: DiffEntry[];
  spec: DiffEntry[];
  /** Per board: counts of drawn and locked copper, vias, planes, keep-outs, graphics … that changed. */
  copper: DiffEntry[];
}

const NATURAL = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const natCmp = (a: string, b: string) => NATURAL.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

const isMulti = (d: Design) => !!d.boards && Object.keys(d.boards).length > 1;
const settingsOf = (d: Design, id: string): BoardSettings | undefined => (id === FIRST_BOARD ? d.board : d.boards?.[id]?.settings);
const boardIds = (d: Design): string[] => (isMulti(d) ? Object.keys(d.boards!) : [FIRST_BOARD]);
const boardName = (d: Design, id: string) => d.boards?.[id]?.name ?? (id === FIRST_BOARD ? 'Main' : id);
const boardOrder = (d: Design, id: string) => (id === FIRST_BOARD ? -1 : d.boards?.[id]?.order ?? 1e9);
const boardOf = (d: Design, c: Component): string => {
  if (!isMulti(d)) return FIRST_BOARD;
  const id = c.board ?? d.sheets[c.sheet]?.board;
  return id && d.boards![id] ? id : FIRST_BOARD;
};

/** A number as text without float noise (3 decimals at most). */
const num = (n: number) => String(Math.round(n * 1000) / 1000);
/** Any stored value as short text. */
function text(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return num(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.map((x) => text(x) ?? '').join(', ');
  return JSON.stringify(v, Object.keys(v as object).sort());
}

/** Fields of two flat records that differ (keys in `skip` left out): by key in natural order, or with `ordered` in the records' own order. */
function recordFields(a: Record<string, unknown>, b: Record<string, unknown>, label: (k: string) => string = (k) => k, skip: string[] = [], ordered = false): DiffField[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !skip.includes(k));
  if (!ordered) keys.sort(natCmp);
  const out: DiffField[] = [];
  for (const k of keys) {
    const from = text(a[k]);
    const to = text(b[k]);
    if (from !== to) out.push(field(label(k), from, to));
  }
  return out;
}

function field(name: string, from: string | undefined, to: string | undefined): DiffField {
  return { field: name, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
}

const sortEntries = (list: { key: [number, string]; e: DiffEntry }[]): DiffEntry[] =>
  list.sort((x, y) => x.key[0] - y.key[0] || natCmp(x.key[1], y.key[1])).map((x) => x.e);

/* ---------------------------------- boards --------------------------------- */

function outlineText(s: BoardSettings | undefined): string {
  if (!s || s.width === undefined || s.height === undefined) return 'sized to fit';
  return `${num(s.width)} × ${num(s.height)} mm${s.shape ? ' (free-form)' : ''}`;
}

function boardSettingsFields(sa: BoardSettings | undefined, sb: BoardSettings | undefined): DiffField[] {
  const out: DiffField[] = [];
  const push = (name: string, from: string | undefined, to: string | undefined) => {
    if (from !== to) out.push(field(name, from, to));
  };
  push('outline', outlineText(sa), outlineText(sb));
  if (text(sa?.shape) !== text(sb?.shape) && outlineText(sa) === outlineText(sb)) push('outline shape', 'as before', 'changed');
  push('corner radius', sa?.cornerRadius ? `${num(sa.cornerRadius)} mm` : undefined, sb?.cornerRadius ? `${num(sb.cornerRadius)} mm` : undefined);
  push('layers', text(sa?.layers ?? 2), text(sb?.layers ?? 2));
  out.push(...recordFields((sa?.rules ?? {}) as unknown as Record<string, unknown>, (sb?.rules ?? {}) as unknown as Record<string, unknown>, (k) => `rule ${k}`));
  const fab = (s?: BoardSettings) => (s?.fab ? `${s.fab.house} ${s.fab.tier}` : undefined);
  push('fab profile', fab(sa), fab(sb));
  if (fab(sa) === fab(sb) && text(sa?.fab) !== text(sb?.fab)) push('fab profile limits', 'as before', 'changed');
  const stack = (s?: BoardSettings) => (s?.stackup ? `${s.stackup.name} (${num(s.stackup.dielectric.reduce((t, l) => t + l.mm, 0) + s.stackup.copper.reduce((t, c) => t + c, 0))} mm)` : undefined);
  push('stack-up', stack(sa), stack(sb));
  if (stack(sa) === stack(sb) && text(sa?.stackup) !== text(sb?.stackup)) push('stack-up layers', 'as before', 'changed');
  const imp = (s?: BoardSettings) => new Map((s?.impedance ?? []).map((r) => [r.id, `${num(r.ohms)} Ω${r.tolerance !== undefined ? ` ±${num(r.tolerance)} %` : ''}${r.style ? ` ${r.style}` : ''}`]));
  const ia = imp(sa);
  const ib = imp(sb);
  for (const id of [...new Set([...ia.keys(), ...ib.keys()])].sort(natCmp)) {
    const ra = sa?.impedance?.find((r) => r.id === id);
    const rb = sb?.impedance?.find((r) => r.id === id);
    const from = ia.get(id);
    const to = ib.get(id);
    push(`impedance ${id}`, from, to);
    if (from === to && text(ra) !== text(rb)) push(`impedance ${id}`, 'as before', 'changed');
  }
  push('panel', sa?.panel ? 'set' : undefined, sb?.panel ? (text(sa?.panel) === text(sb.panel) ? 'set' : sa?.panel ? 'changed' : 'set') : undefined);
  return out;
}

function diffBoards(a: Design, b: Design, multi: boolean): DiffEntry[] {
  const ids = [...new Set([...boardIds(a), ...boardIds(b)])];
  const list: { key: [number, string]; e: DiffEntry }[] = [];
  for (const id of ids) {
    const inA = boardIds(a).includes(id);
    const inB = boardIds(b).includes(id);
    const d = inB ? b : a;
    const key: [number, string] = [boardOrder(d, id), id];
    const name = boardName(d, id);
    if (inA && !inB) list.push({ key, e: { change: 'removed', key: id, name, fields: [field('outline', outlineText(settingsOf(a, id)), undefined)] } });
    else if (!inA && inB) {
      const s = settingsOf(b, id);
      list.push({ key, e: { change: 'added', key: id, name, fields: [field('outline', undefined, outlineText(s)), field('layers', undefined, text(s?.layers ?? 2))] } });
    } else {
      const fields: DiffField[] = [];
      if (multi && a.boards?.[id] && b.boards?.[id] && a.boards[id].name !== b.boards[id].name) fields.push(field('name', a.boards[id].name, b.boards[id].name));
      fields.push(...boardSettingsFields(settingsOf(a, id), settingsOf(b, id)));
      const p3 = (d: Design) => text(d.boards?.[id]?.placement3d);
      if (p3(a) !== p3(b)) fields.push(field('place in the assembly', p3(a) ? 'set' : undefined, p3(b) ? (p3(a) ? 'changed' : 'set') : undefined));
      if (fields.length) list.push({ key, e: { change: 'changed', key: id, name, fields } });
    }
  }
  return sortEntries(list);
}

/** The copper on a board, as counts (and the planes by net and layer). */
function copperSummary(d: Design, id: string): Record<string, string | number> {
  const s = settingsOf(d, id);
  const netName = (n: string) => d.nets[n]?.name ?? n;
  return {
    'copper mode': s?.drawn ? 'drawn' : 'router',
    'drawn tracks': s?.drawn?.tracks.length ?? 0,
    'drawn vias': s?.drawn?.vias.length ?? 0,
    'locked tracks': (s?.locked ?? []).reduce((t, l) => t + l.tracks.length, 0),
    'locked vias': (s?.locked ?? []).reduce((t, l) => t + l.vias.length, 0),
    'laid connections': s?.laid?.length ?? 0,
    'via groups': s?.vias?.length ?? 0,
    planes: (s?.planes ?? []).map((p) => `${netName(p.netId)} on ${p.layer}${p.area ? ' (area)' : ''}`).sort(natCmp).join(', ') || 'automatic',
    'keep-outs': s?.keepouts?.length ?? 0,
    graphics: s?.graphics?.length ?? 0,
    'mounting holes': s?.holes?.length ?? 0,
    cutouts: s?.cutouts?.length ?? 0,
  };
}

function diffCopper(a: Design, b: Design): DiffEntry[] {
  const ids = boardIds(b).filter((id) => boardIds(a).includes(id));
  const list: { key: [number, string]; e: DiffEntry }[] = [];
  for (const id of ids) {
    const ca = copperSummary(a, id);
    const cb = copperSummary(b, id);
    const fields: DiffField[] = [];
    for (const k of Object.keys(ca)) if (ca[k] !== cb[k]) fields.push(field(k, text(ca[k]), text(cb[k])));
    // same counts, different copper: say the drawn copper was edited
    const sa = settingsOf(a, id);
    const sb = settingsOf(b, id);
    if (!fields.some((f) => f.field.startsWith('drawn')) && text([sa?.drawn?.tracks, sa?.drawn?.vias]) !== text([sb?.drawn?.tracks, sb?.drawn?.vias])) fields.push(field('drawn copper', 'as before', 'edited'));
    if (!fields.some((f) => f.field.startsWith('locked')) && text(sa?.locked) !== text(sb?.locked)) fields.push(field('locked copper', 'as before', 'edited'));
    if (fields.length) list.push({ key: [boardOrder(b, id), id], e: { change: 'changed', key: id, name: boardName(b, id), fields } });
  }
  return sortEntries(list);
}

/* ---------------------------------- parts ---------------------------------- */

const partKey = (c: Component) => c.refdes || c.id;

/** Where a part sits: its fixed position (a hard `position` constraint), else the stored placement. */
function placementOf(d: Design, c: Component): { side: string; at?: string; rot?: string; fixed: boolean } {
  const ks = Object.values(d.ledger).filter((k) => k.a === c.id);
  const side = ks.some((k) => k.kind === 'layer' && k.value === 'bottom') ? 'bottom' : 'top';
  const pos = ks.find((k) => k.kind === 'position' && !k.rel && k.strength === 'hard' && k.xMm !== undefined && k.yMm !== undefined);
  if (pos) return { side, at: `(${num(pos.xMm!)}, ${num(pos.yMm!)}) mm`, ...(pos.rot !== undefined ? { rot: `${num(pos.rot)}°` } : {}), fixed: true };
  const p = settingsOf(d, boardOf(d, c))?.placement?.parts[c.id];
  return p ? { side, at: `(${num(p.x)}, ${num(p.y)}) mm`, rot: `${num(p.rot)}°`, fixed: false } : { side, fixed: false };
}

function partSummary(d: Design, c: Component, multi: boolean): DiffField[] {
  const out: DiffField[] = [field('part', undefined, c.part)];
  for (const k of Object.keys(c.params).sort(natCmp)) out.push(field(k, undefined, c.params[k]));
  if (c.dnp) out.push(field('dnp', undefined, 'yes'));
  if (multi) out.push(field('board', undefined, boardName(d, boardOf(d, c))));
  return out;
}

function diffParts(a: Design, b: Design, multi: boolean): DiffEntry[] {
  const byKey = (d: Design) => new Map(Object.values(d.components).map((c) => [partKey(c), c]));
  const ma = byKey(a);
  const mb = byKey(b);
  const list: { key: [number, string]; e: DiffEntry }[] = [];
  const on = (d: Design, c: Component) => (multi ? { board: boardName(d, boardOf(d, c)) } : {});
  for (const k of new Set([...ma.keys(), ...mb.keys()])) {
    const ca = ma.get(k);
    const cb = mb.get(k);
    if (ca && !cb) {
      list.push({ key: [boardOrder(a, boardOf(a, ca)), k], e: { change: 'removed', key: k, name: k, ...on(a, ca), fields: partSummary(a, ca, false).map((f) => field(f.field, f.to, undefined)) } });
    } else if (!ca && cb) {
      list.push({ key: [boardOrder(b, boardOf(b, cb)), k], e: { change: 'added', key: k, name: k, ...on(b, cb), fields: partSummary(b, cb, false) } });
    } else if (ca && cb) {
      const fields: DiffField[] = [];
      if (ca.part !== cb.part) fields.push(field('part', ca.part, cb.part));
      fields.push(...recordFields(ca.params, cb.params));
      if (!!ca.dnp !== !!cb.dnp) fields.push(field('dnp', ca.dnp ? 'yes' : 'no', cb.dnp ? 'yes' : 'no'));
      const nc = (c: Component) => [...c.noConnect].sort(natCmp).join(', ') || undefined;
      if (nc(ca) !== nc(cb)) fields.push(field('no-connect pins', nc(ca), nc(cb)));
      if (multi && boardName(a, boardOf(a, ca)) !== boardName(b, boardOf(b, cb))) fields.push(field('board', boardName(a, boardOf(a, ca)), boardName(b, boardOf(b, cb))));
      const pa = placementOf(a, ca);
      const pb = placementOf(b, cb);
      if (pa.side !== pb.side) fields.push(field('side', pa.side, pb.side));
      if (pa.fixed !== pb.fixed) fields.push(field('fixed', pa.fixed ? 'yes' : 'no', pb.fixed ? 'yes' : 'no'));
      if (pa.at && pb.at && pa.at !== pb.at) fields.push(field('position', pa.at, pb.at));
      if (pa.rot && pb.rot && pa.rot !== pb.rot) fields.push(field('rotation', pa.rot, pb.rot));
      if (fields.length) list.push({ key: [boardOrder(b, boardOf(b, cb)), k], e: { change: 'changed', key: k, name: k, ...on(b, cb), fields } });
    }
  }
  return sortEntries(list);
}

/* ----------------------------------- nets ---------------------------------- */

/** Each net's pins, as REF.PIN, by net id. */
function members(d: Design): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of Object.values(d.components)) {
    for (const [pin, net] of Object.entries(c.pins)) {
      const l = out.get(net) ?? [];
      l.push(`${partKey(c)}.${pin}`);
      out.set(net, l);
    }
  }
  for (const l of out.values()) l.sort(natCmp);
  return out;
}

const UNITS: Partial<Record<keyof NetAttrs, string>> = { voltage: ' V', maxCurrent: ' A', trackWidth: ' mm' };
const ATTR_NAMES: Partial<Record<keyof NetAttrs, string>> = { maxCurrent: 'max current', trackWidth: 'track width', routeFirst: 'route first', drawAs: 'draw as' };

function attrsText(d: Design, attrs: NetAttrs): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs) as [keyof NetAttrs, unknown][]) {
    if (v === undefined) continue;
    if (k === 'boardTrackWidths') {
      for (const [bid, w] of Object.entries(v as Record<string, number>)) out[`track width on ${boardName(d, bid)}`] = `${num(w)} mm`;
    } else if (k === 'loads') {
      out.loads = (v as NetAttrs['loads'])!
        .map((l) => `${d.components[l.componentId] ? partKey(d.components[l.componentId]!) : l.componentId}.${l.pins.join('/')} ${num(l.amps)} A${l.scenario ? ` (${l.scenario})` : ''}`)
        .sort(natCmp)
        .join(', ');
    } else out[ATTR_NAMES[k] ?? k] = `${text(v)}${typeof v === 'number' ? UNITS[k] ?? '' : ''}`;
  }
  return out;
}

/** Nets of `d` by name (unnamed: by id). */
const netKey = (n: Net) => n.name || n.id;

function diffNets(a: Design, b: Design): DiffEntry[] {
  const pa = members(a);
  const pb = members(b);
  const na = new Map(Object.values(a.nets).map((n) => [netKey(n), n]));
  const nb = new Map(Object.values(b.nets).map((n) => [netKey(n), n]));
  // a net renamed keeps its id: pair those up instead of calling it removed and added
  const pairs: [Net | undefined, Net | undefined][] = [];
  const renamedB = new Set<string>();
  for (const [k, n] of na) {
    if (nb.has(k)) pairs.push([n, nb.get(k)]);
    else {
      const same = b.nets[n.id];
      if (same && !na.has(netKey(same))) {
        pairs.push([n, same]);
        renamedB.add(netKey(same));
      } else pairs.push([n, undefined]);
    }
  }
  for (const [k, n] of nb) if (!na.has(k) && !renamedB.has(k)) pairs.push([undefined, n]);

  const list: { key: [number, string]; e: DiffEntry }[] = [];
  for (const [x, y] of pairs) {
    const name = netKey((y ?? x)!);
    const before = x ? pa.get(x.id) ?? [] : [];
    const after = y ? pb.get(y.id) ?? [] : [];
    const added = after.filter((p) => !before.includes(p));
    const removed = before.filter((p) => !after.includes(p));
    if (x && !y) {
      list.push({ key: [0, name], e: { change: 'removed', key: name, name, fields: Object.entries(attrsText(a, x.attrs)).map(([k, v]) => field(k, v, undefined)), ...(before.length ? { pinsRemoved: before } : {}) } });
    } else if (!x && y) {
      list.push({ key: [0, name], e: { change: 'added', key: name, name, fields: Object.entries(attrsText(b, y.attrs)).map(([k, v]) => field(k, undefined, v)), ...(after.length ? { pinsAdded: after } : {}) } });
    } else if (x && y) {
      const fields: DiffField[] = [];
      if (netKey(x) !== netKey(y)) fields.push(field('name', netKey(x), netKey(y)));
      fields.push(...recordFields(attrsText(a, x.attrs), attrsText(b, y.attrs)));
      if (fields.length || added.length || removed.length)
        list.push({ key: [0, name], e: { change: 'changed', key: name, name, fields, ...(added.length ? { pinsAdded: added } : {}), ...(removed.length ? { pinsRemoved: removed } : {}) } });
    }
  }
  return sortEntries(list);
}

/* -------------------------------- constraints ------------------------------ */

const refOf = (d: Design, id?: string) => (id === undefined ? undefined : d.components[id] ? partKey(d.components[id]!) : id);

function constraintName(d: Design, k: Constraint): string {
  const a = refOf(d, k.a);
  const b = refOf(d, k.b);
  const who = [a && (k.aUnit ? `${a}${k.aUnit}` : a), b && (k.bUnit ? `${b}${k.bUnit}` : b)].filter(Boolean).join(' – ');
  const what = k.kind === 'room' || k.kind === 'sch_block' || k.kind === 'param' ? k.key : undefined;
  return [k.kind, who, what && `"${what}"`].filter(Boolean).join(' ');
}

/** A constraint's own fields (its parts by refdes, the source left out). */
function constraintFields(d: Design, k: Constraint): Record<string, unknown> {
  const { id: _id, source, a, b, rel, text: note, ...rest } = k;
  return { ...rest, ...(a ? { a: refOf(d, a) } : {}), ...(b ? { b: refOf(d, b) } : {}), ...(rel ? { rel: refOf(d, rel) } : {}), ...(note ? { text: note } : {}), by: source.type };
}

function diffConstraints(a: Design, b: Design, multi: boolean): DiffEntry[] {
  const list: { key: [number, string]; e: DiffEntry }[] = [];
  const on = (d: Design, k: Constraint) => {
    const c = k.a ? d.components[k.a] : undefined;
    return multi && c ? { board: boardName(d, boardOf(d, c)) } : {};
  };
  for (const id of new Set([...Object.keys(a.ledger), ...Object.keys(b.ledger)])) {
    const ka = a.ledger[id];
    const kb = b.ledger[id];
    const d = kb ? b : a;
    const name = constraintName(d, (kb ?? ka)!);
    const key: [number, string] = [0, `${name} ${id}`];
    const fa = ka ? constraintFields(a, ka) : {};
    const fb = kb ? constraintFields(b, kb) : {};
    if (ka && !kb) list.push({ key, e: { change: 'removed', key: id, name, ...on(a, ka), fields: recordFields(fa, {}) } });
    else if (!ka && kb) list.push({ key, e: { change: 'added', key: id, name, ...on(b, kb), fields: recordFields({}, fb) } });
    else {
      const fields = recordFields(fa, fb);
      if (fields.length) list.push({ key, e: { change: 'changed', key: id, name, ...on(b, kb!), fields } });
    }
  }
  return sortEntries(list);
}

/* ----------------------------------- spec ---------------------------------- */

function verifierText(d: Design, v: SpecVerifier): string {
  const board = (id?: string) => (id === undefined ? '' : ` on ${boardName(d, id)}`);
  const range = (min?: number, max?: number) => (min !== undefined && max !== undefined ? `${num(min)}…${num(max)}` : min !== undefined ? `≥ ${num(min)}` : max !== undefined ? `≤ ${num(max)}` : '');
  switch (v.kind) {
    case 'part':
      return `part ${v.category ?? 'any'}${v.pins ? ` pins ${v.pins.join('/')}` : ''}${v.text ? ` "${v.text.join('" or "')}"` : ''} ${range(v.min, v.max)}${board(v.board)}`.replace(/\s+/g, ' ').trim();
    case 'measure':
      return `${v.of}${v.net ? ` of ${d.nets[v.net]?.name ?? v.net}` : ''}${v.part ? ` of ${refOf(d, v.part)}` : ''}${board(v.board)} ${range(v.min, v.max)}${v.basis === 'rss' ? ' (RSS)' : ''}`.trim();
    case 'check':
      return `no open ${v.code}${v.entities?.length ? ` on ${v.entities.map((e) => (e.startsWith('net:') ? `net:${d.nets[e.slice(4)]?.name ?? e.slice(4)}` : (refOf(d, e.split('.')[0]) ?? e) + (e.includes('.') ? e.slice(e.indexOf('.')) : ''))).join(', ')}` : ''}`;
    case 'manual':
      return `manual${v.note ? ` (${v.note})` : ''}${v.done ? ': done' : ''}`;
  }
}

function specFields(d: Design, it: SpecItem): Record<string, unknown> {
  return {
    statement: it.text,
    'said by': it.source.type === 'user' ? 'the user (confirmed)' : 'the agent (assumption)',
    verified: it.verify.length ? it.verify.map((v) => verifierText(d, v)).join('; ') : 'not',
    ...(it.asked ? { asked: it.asked.question } : {}),
  };
}

function diffSpec(a: Design, b: Design): DiffEntry[] {
  const sa = a.spec ?? {};
  const sb = b.spec ?? {};
  const list: { key: [number, string]; e: DiffEntry }[] = [];
  for (const id of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
    const x = sa[id];
    const y = sb[id];
    const key: [number, string] = [0, id];
    if (x && !y) list.push({ key, e: { change: 'removed', key: id, name: id, fields: [field('statement', x.text, undefined)] } });
    else if (!x && y) list.push({ key, e: { change: 'added', key: id, name: id, fields: recordFields({}, specFields(b, y), undefined, [], true) } });
    else {
      const fields = recordFields(specFields(a, x!), specFields(b, y!), undefined, [], true);
      if (fields.length) list.push({ key, e: { change: 'changed', key: id, name: id, fields } });
    }
  }
  return sortEntries(list);
}

/* ----------------------------------- mates --------------------------------- */

function mateName(d: Design, m: Mate) {
  return `${refOf(d, m.a)} ↔ ${refOf(d, m.b)}`;
}

function mateFields(d: Design, m: Mate): Record<string, unknown> {
  return {
    connectors: mateName(d, m),
    kind: m.kind,
    cable: m.cable,
    map: m.map?.map(([x, y]) => `${x}-${y}`),
    length: m.length_mm !== undefined ? `${num(m.length_mm)} mm` : undefined,
    height: m.height_mm !== undefined ? `${num(m.height_mm)} mm` : undefined,
  };
}

function diffMates(a: Design, b: Design): DiffEntry[] {
  const ma = a.mates ?? {};
  const mb = b.mates ?? {};
  const list: { key: [number, string]; e: DiffEntry }[] = [];
  for (const id of new Set([...Object.keys(ma), ...Object.keys(mb)])) {
    const x = ma[id];
    const y = mb[id];
    const name = y ? mateName(b, y) : mateName(a, x!);
    const key: [number, string] = [0, `${name} ${id}`];
    if (x && !y) list.push({ key, e: { change: 'removed', key: id, name, fields: recordFields(mateFields(a, x), {}, undefined, ['connectors'], true) } });
    else if (!x && y) list.push({ key, e: { change: 'added', key: id, name, fields: recordFields({}, mateFields(b, y), undefined, ['connectors'], true) } });
    else {
      const fields = recordFields(mateFields(a, x!), mateFields(b, y!), undefined, [], true);
      if (fields.length) list.push({ key, e: { change: 'changed', key: id, name, fields } });
    }
  }
  return sortEntries(list);
}

/* ---------------------------------- the diff ------------------------------- */

/** What changed from `a` to `b`. */
export function diffDesigns(a: Design, b: Design): DesignDiff {
  const multi = isMulti(a) || isMulti(b);
  const diff: DesignDiff = {
    empty: false,
    multiBoard: multi,
    ...(a.name !== b.name ? { name: field('name', a.name, b.name) } : {}),
    boards: diffBoards(a, b, multi),
    mates: diffMates(a, b),
    parts: diffParts(a, b, multi),
    nets: diffNets(a, b),
    constraints: diffConstraints(a, b, multi),
    spec: diffSpec(a, b),
    copper: diffCopper(a, b),
  };
  diff.empty = !diff.name && SECTIONS.every(([k]) => diff[k].length === 0);
  return diff;
}

const SECTIONS = [
  ['boards', 'Boards'],
  ['mates', 'Mates'],
  ['parts', 'Parts'],
  ['nets', 'Nets'],
  ['constraints', 'Constraints'],
  ['spec', 'Spec'],
  ['copper', 'Copper'],
] as const satisfies readonly [Exclude<keyof DesignDiff, 'empty' | 'multiBoard' | 'name'>, string][];

const MARK = { added: '+', removed: '-', changed: '~' } as const;

function fieldText(f: DiffField, change: DiffEntry['change']): string {
  if (change === 'added') return `${f.field} ${f.to}`;
  if (change === 'removed') return `${f.field} ${f.from}`;
  return `${f.field} ${f.from ?? '(none)'} → ${f.to ?? '(none)'}`;
}

/** A section of the diff (`boards`, `parts`, `nets` …). */
export type DiffSection = (typeof SECTIONS)[number][0];

/** One entry of the diff as a line of the list: what the Compare panel shows and `formatDesignDiff` writes. */
export interface DiffRow {
  /** "<section>:<DiffEntry.key>": the overlay items of this entry carry the same (OverlayItem.row in the kernel). */
  row: string;
  section: DiffSection;
  change: DiffEntry['change'];
  name: string;
  /** The board's name, where the line names it (several boards; not on board and copper rows). */
  board?: string;
  /** What changed, in words ("resistance 10k → 4k7; position (1, 2) mm → (3, 2) mm"), if anything is said. */
  details?: string;
  /** The whole line: mark, name, [board], details ("~ R1: resistance 10k → 4k7"). */
  text: string;
}

/** The diff's entries as rows, section by section in the order `formatDesignDiff` writes them. See docs/design/diff-overlay.md §3. */
export function diffRows(diff: DesignDiff): DiffRow[] {
  const rows: DiffRow[] = [];
  for (const [section] of SECTIONS) {
    for (const e of diff[section]) {
      const parts = e.fields.map((f) => fieldText(f, e.change));
      if (e.pinsAdded?.length) parts.push(`${e.change === 'changed' ? 'joined: ' : 'pins '}${e.pinsAdded.join(', ')}`);
      if (e.pinsRemoved?.length) parts.push(`${e.change === 'changed' ? 'left: ' : 'pins '}${e.pinsRemoved.join(', ')}`);
      const board = e.board !== undefined && section !== 'boards' && section !== 'copper' ? e.board : undefined;
      const details = parts.length ? parts.join('; ') : undefined;
      rows.push({
        row: `${section}:${e.key}`,
        section,
        change: e.change,
        name: e.name,
        ...(board !== undefined ? { board } : {}),
        ...(details !== undefined ? { details } : {}),
        text: `${MARK[e.change]} ${e.name}${board !== undefined ? ` [${board}]` : ''}${details !== undefined ? `: ${details}` : ''}`,
      });
    }
  }
  return rows;
}

/** The diff as text, one line per entity (`diffRows`), grouped by what it is; "No changes." when there are none. */
export function formatDesignDiff(diff: DesignDiff): string {
  if (diff.empty) return 'No changes.\n';
  const lines: string[] = [];
  if (diff.name) lines.push(`Design renamed: ${diff.name.from} → ${diff.name.to}`, '');
  const rows = diffRows(diff);
  for (const [key, title] of SECTIONS) {
    const list = rows.filter((r) => r.section === key);
    if (!list.length) continue;
    lines.push(`${title} (${list.length})`, ...list.map((r) => `  ${r.text}`), '');
  }
  lines.push(`${rows.length} change${rows.length === 1 ? '' : 's'}${diff.name ? ' (and the name)' : ''}.`);
  return lines.join('\n') + '\n';
}
