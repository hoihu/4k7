/**
 * Changesets: entity-level diff between the committed design and the agent's working
 * copy, and merging of a user-selected subset of hunks.
 */
import { openQuestions, planeStyleText, scriptPieces, type Component, type Constraint, type Design, type DrawnCopper, type FocusHint, type Hunk, type SpecItem, type Waiver } from '@4k7/schema';
import { layoutText } from '@4k7/parts';
import { describeConstraint } from './netops.ts';
import { clone, gcNets, gcParts, natCmp, valueOf } from './doc.ts';
import { FIRST_BOARD, type BoardEntry, type BoardSettings } from '@4k7/schema';
import { boardList, boardNameOf, boardOf, boardsNow, findBoard, FIRST_BOARD_NAME, formatFor, leftBoard, multiBoard, settingsOf, tidyBoards, tidyPlacements } from './boards.ts';
import { tidyMates } from './mates.ts';
import { describeVerifier } from './spec.ts';

const netName = (d: Design, id?: string) => (id ? d.nets[id]?.name ?? '?' : '∅');
/** Board-side check codes: waivers and spec checks for these belong on the layout view. */
const isBoardCode = (code: string) => /^(DRC|DRAW|FAB|PANEL|IMP|ASM|PLANE)\./.test(code);
const SCHEMATIC_CONSTRAINT = new Set<Constraint['kind']>(['left_of', 'right_of', 'above', 'below', 'arrangement', 'sch_position', 'sch_block']);
const BOARD_CONSTRAINT = new Set<Constraint['kind']>(['position', 'near', 'layer', 'room', 'belongs']);

/** Where a constraint sits on the schematic or the board (for ChangesetCard and Inspector → Ledger). */
export function constraintFocus(d: Design, k: Constraint): FocusHint | undefined {
  const view: FocusHint['view'] = SCHEMATIC_CONSTRAINT.has(k.kind) ? 'schematic' : BOARD_CONSTRAINT.has(k.kind) ? 'board' : 'either';
  if (k.kind === 'room') {
    const blk = d.description?.blocks.find((b) => b.title === k.key);
    const first = blk?.components.map((id) => d.components[id]).find((c): c is Component => !!c);
    const boardRect = k.xMm !== undefined && k.yMm !== undefined && k.wMm !== undefined && k.hMm !== undefined ? { x: k.xMm, y: k.yMm, w: k.wMm, h: k.hMm } : undefined;
    if (!boardRect && !k.key) return undefined;
    return {
      view: 'board',
      ...(k.key ? { block: k.key } : {}),
      ...(boardRect ? { boardRect } : {}),
      ...(first ? { board: boardOf(d, first) } : {}),
    };
  }
  if (k.kind === 'sch_block') {
    const sheet = k.sheet && d.sheets[k.sheet] ? k.sheet : undefined;
    if (!sheet && !k.key) return undefined;
    return { view: 'schematic', ...(sheet ? { sheet } : {}), ...(k.key ? { block: k.key } : {}) };
  }
  const ca = k.a ? d.components[k.a] : undefined;
  const cb = k.b ? d.components[k.b] : undefined;
  const entities: string[] = [];
  if (k.kind === 'near' && cb && k.key) {
    if (ca) entities.push(ca.refdes);
    entities.push(`${cb.refdes}.${k.key}`);
  }
  // for pin-level `near`, entities carries the exact pad so zooming does not drag in a whole IC courtyard
  const refs = entities.length ? [] : [...new Set([ca, cb].filter((c): c is Component => !!c).map((c) => c.refdes))];
  const boardAt = k.kind === 'position' && !k.rel && k.xMm !== undefined && k.yMm !== undefined ? { x: k.xMm, y: k.yMm } : undefined;
  if (!refs.length && !entities.length && !boardAt) return undefined;
  const first = ca ?? cb;
  return {
    view,
    ...(refs.length ? { refs } : {}),
    ...(entities.length ? { entities } : {}),
    ...(first && d.sheets[first.sheet] ? { sheet: first.sheet } : {}),
    ...(first ? { board: boardOf(d, first) } : {}),
    ...(boardAt ? { boardAt } : {}),
  };
}

/** Which board a waiver's entities sit on, when the waiver itself does not name one (multi-board designs). */
function waiverBoard(d: Design, w: Waiver): string | undefined {
  if (w.board && (!multiBoard(d) || d.boards?.[w.board])) return w.board;
  if (!multiBoard(d)) return undefined;
  const byRef = new Map(Object.values(d.components).map((c) => [c.refdes, c]));
  for (const e of w.entities) {
    const comp = byRef.get(e) ?? (e.includes('.') ? byRef.get(e.slice(0, e.indexOf('.'))) : undefined);
    if (comp) return boardOf(d, comp);
    const named = findBoard(d, e);
    if (named) return named.id;
    if (/^[tv]\d+$/.test(e)) {
      for (const bd of boardList(d)) {
        const s = settingsOf(d, bd.id);
        if (s?.drawn?.tracks.some((t) => t.id === e) || s?.drawn?.vias.some((v) => v.id === e) || s?.laid?.some((t) => t.id === e)) return bd.id;
      }
    }
  }
  return undefined;
}

/** Where a waiver sits on the layout or schematic. */
function waiverFocus(d: Design, w: Waiver, liveId?: string): FocusHint {
  const board = waiverBoard(d, w);
  return {
    view: isBoardCode(w.code) ? 'board' : 'schematic',
    ...(liveId ? { waiver: liveId } : {}),
    ...(w.entities.length ? { entities: [...w.entities] } : {}),
    ...(board ? { board } : {}),
  };
}

/** Where a spec item's verifiers point, when any names a net, board or entity. */
function specFocus(d: Design, it: SpecItem): FocusHint | undefined {
  let fallback: FocusHint | undefined;
  for (const v of it.verify) {
    if (v.kind === 'check' && v.entities?.length) {
      const ents: string[] = [];
      for (const e of v.entities) {
        if (e.startsWith('net:')) {
          const n = d.nets[e.slice(4)];
          if (n) ents.push(`net:${n.name}`);
        } else {
          const dot = e.indexOf('.');
          const comp = d.components[dot >= 0 ? e.slice(0, dot) : e];
          if (comp) ents.push(dot >= 0 ? `${comp.refdes}${e.slice(dot)}` : comp.refdes);
          else ents.push(e);
        }
      }
      if (ents.length) return { view: isBoardCode(v.code) ? 'board' : 'schematic', entities: ents };
    }
    if (v.kind === 'measure') {
      if (v.net && d.nets[v.net]) return { view: 'either', net: v.net, ...(v.board ? { board: v.board } : {}) };
      if (v.of.startsWith('board.')) fallback ??= { view: 'board', ...(v.board ? { board: v.board } : {}) };
    }
    if (v.kind === 'part' && v.board) fallback ??= { view: 'board', board: v.board };
  }
  return fallback;
}

/** Where a review scope sits (schematic block, mate or datasheet IC). */
function reviewFocus(d: Design, key: string): FocusHint | undefined {
  if (key.startsWith('schematic:block:')) return { view: 'schematic', block: key.slice('schematic:block:'.length) };
  if (key.startsWith('schematic:mate:')) {
    const m = d.mates?.[key.slice('schematic:mate:'.length)];
    const refs = m ? [d.components[m.a]?.refdes, d.components[m.b]?.refdes].filter((r): r is string => !!r) : [];
    return refs.length ? { view: 'schematic', refs } : undefined;
  }
  if (key.startsWith('datasheet:part:')) {
    const c = d.components[key.slice('datasheet:part:'.length)];
    return c ? { view: 'either', refs: [c.refdes], sheet: c.sheet, board: boardOf(d, c) } : undefined;
  }
  if (key === 'schematic:design' || key === 'schematic:loose') return { view: 'schematic' };
  return undefined;
}

/** The single board a net belongs to when it only touches parts on one board of a multi-board design. */
function netBoard(d: Design, netId: string): string | undefined {
  if (!multiBoard(d)) return undefined;
  const boards = new Set<string>();
  for (const c of Object.values(d.components)) if (Object.values(c.pins).includes(netId)) boards.add(boardOf(d, c));
  return boards.size === 1 ? [...boards][0] : undefined;
}

export function computeHunks(base: Design, draft: Design): Hunk[] {
  const hunks: Hunk[] = [];

  /* components */
  const ids = new Set([...Object.keys(base.components), ...Object.keys(draft.components)]);
  for (const id of ids) {
    const a = base.components[id];
    const b = draft.components[id];
    const compFocus = (c: Component): FocusHint => ({ view: 'either', refs: [c.refdes], sheet: c.sheet, board: boardOf(draft, c) });
    if (!a && b) {
      const conns = Object.entries(b.pins)
        .sort(([x], [y]) => natCmp(x, y))
        .map(([pin, net]) => `${pin}→${netName(draft, net)}`);
      hunks.push({
        id: `component:${id}`,
        kind: 'component',
        change: 'add',
        entityId: id,
        title: `${b.refdes} ${valueOf(draft, b)}`,
        details: [b.part, ...paramsList(b), ...(b.dnp ? ['do not populate'] : []), ...(conns.length ? [conns.join(', ')] : [])],
        focus: compFocus(b),
      });
    } else if (a && !b) {
      hunks.push({ id: `component:${id}`, kind: 'component', change: 'remove', entityId: id, title: `${a.refdes} ${valueOf(base, a)}`, details: [a.part] });
    } else if (a && b) {
      const details = componentChanges(base, draft, a, b);
      if (details.length) {
        const va = valueOf(base, a);
        const vb = valueOf(draft, b);
        const title = a.refdes !== b.refdes ? `${a.refdes} → ${b.refdes}` : va !== vb ? `${b.refdes} ${va} → ${vb}` : `${b.refdes} ${details[0]}`;
        hunks.push({ id: `component:${id}`, kind: 'component', change: 'change', entityId: id, title, details, focus: compFocus(b) });
      }
    }
  }

  /* part cards changed in the design (set_symbol, set_footprint, set_pin_descriptions); cards come and go with their components */
  for (const id of Object.keys(draft.parts)) {
    const a = base.parts[id];
    const b = draft.parts[id]!;
    if (!a || JSON.stringify(a) === JSON.stringify(b)) continue;
    const userComps = Object.values(draft.components).filter((c) => c.part === id).sort((x, y) => natCmp(x.refdes, y.refdes));
    const users = userComps.map((c) => c.refdes);
    const what: string[] = [];
    const details: string[] = [id];
    const ua = a.units?.length ?? 0;
    const ub = b.units?.length ?? 0;
    if (JSON.stringify(a.units ?? null) !== JSON.stringify(b.units ?? null)) {
      what.push(`symbol: ${ua ? `${ua} units` : 'single'} → ${ub ? `${ub} units` : 'single'}`);
      details.push(...(b.units?.map((u) => `${u.name}: ${u.title}`) ?? []));
    }
    if (JSON.stringify(a.symbolLayout ?? null) !== JSON.stringify(b.symbolLayout ?? null) && !b.units?.length) {
      what.push(b.customSymbol ? 'symbol: pins arranged' : 'symbol: generated arrangement');
      if (b.symbolLayout) details.push(layoutText(b, b.symbolLayout));
    }
    if (JSON.stringify(a.packageInfo ?? null) !== JSON.stringify(b.packageInfo ?? null)) {
      const pkg = b.packageInfo;
      what.push(`footprint: ${a.packageInfo?.name ?? a.package ?? 'none'} → ${pkg?.name ?? 'none'}`);
      if (pkg?.pads) details.push(`${pkg.pads.length} pads${pkg.body_mm ? `, body ${pkg.body_mm[0]} × ${pkg.body_mm[1]} mm` : ''}${pkg.height_mm ? `, ${pkg.height_mm} mm high` : ''}`);
    }
    const described = b.pins.filter((p) => (p.description ?? '') !== (a.pins.find((q) => q.number === p.number)?.description ?? ''));
    if (described.length) {
      what.push(`${described.length} pin description${described.length === 1 ? '' : 's'}`);
      details.push(...described.map((p) => `${p.number} ${p.name}: ${p.description ?? ''}`));
    }
    if ((a.mpn ?? '') !== (b.mpn ?? '')) what.push(`name: ${a.mpn ?? a.id} → ${b.mpn ?? b.id}`);
    if ((a.title ?? '') !== (b.title ?? '')) what.push(`title: ${b.title ?? 'none'}`);
    if (!what.length) what.push('part card changed');
    const first = userComps[0];
    const partBoards = new Set(userComps.map((c) => boardOf(draft, c)));
    hunks.push({
      id: `part:${id}`,
      kind: 'part',
      change: 'change',
      entityId: id,
      title: `${users.join(', ') || id} ${what.join('; ')}`,
      details,
      ...(first ? { focus: { view: 'either', refs: users, sheet: first.sheet, ...(partBoards.size === 1 ? { board: [...partBoards][0] } : {}) } } : {}),
    });
  }

  /* package defaults for generic parts */
  if (JSON.stringify(base.packageDefaults ?? null) !== JSON.stringify(draft.packageDefaults ?? null)) {
    const pd = draft.packageDefaults ?? {};
    const set = Object.entries(pd).filter(([k]) => k !== 'autoSize').map(([k, v]) => `${k} ${v}`);
    hunks.push({
      id: 'board:packages',
      kind: 'board',
      change: base.packageDefaults ? 'change' : 'add',
      entityId: 'packages',
      title: `package defaults: ${set.join(', ') || 'library'}${pd.autoSize === false ? ', no automatic sizing' : ''}`,
      details: [],
    });
  }

  /* standard-value series of generic passives */
  if (JSON.stringify(base.valueSeries ?? null) !== JSON.stringify(draft.valueSeries ?? null)) {
    const set = Object.entries(draft.valueSeries ?? {}).map(([k, v]) => `${k}s ${v}`);
    hunks.push({
      id: 'board:series',
      kind: 'board',
      change: base.valueSeries ? 'change' : 'add',
      entityId: 'series',
      title: `value series: ${set.join(', ') || 'any value'}`,
      details: [],
    });
  }

  /* the paper of the schematic pages */
  if ((base.paper ?? null) !== (draft.paper ?? null)) {
    hunks.push({
      id: 'board:paper',
      kind: 'board',
      change: base.paper ? 'change' : 'add',
      entityId: 'paper',
      title: `schematic paper: ${draft.paper ?? 'A4'}`,
      details: [],
      focus: { view: 'schematic' },
    });
  }

  /* the description (the words of the design document) */
  if (JSON.stringify(base.description ?? null) !== JSON.stringify(draft.description ?? null)) {
    const blocks = draft.description?.blocks ?? [];
    hunks.push({
      id: 'description:description',
      kind: 'description',
      change: base.description ? 'change' : 'add',
      entityId: 'description',
      title: `design description: overview, ${blocks.length} block${blocks.length === 1 ? '' : 's'}`,
      details: blocks.map((b) => b.title),
    });
  }

  /* board settings */
  // (the routed copper is a cache kept with the board, not a change: see BoardSettings.copper)
  const bare = (b: Design['board']) => (b ? { ...b, copper: undefined } : null);
  if (JSON.stringify(bare(base.board)) !== JSON.stringify(bare(draft.board))) {
    const b = draft.board;
    const named = multiBoard(draft) ? `board "${draft.boards![FIRST_BOARD]!.name}"` : 'board';
    hunks.push({
      id: 'board:board',
      kind: 'board',
      change: base.board ? 'change' : 'add',
      entityId: 'board',
      title: `${named} ${b?.width && b?.height ? `${b.width} × ${b.height} mm` : 'sized to fit'}, ${b?.layers ?? 2} layers`,
      details: boardDetails(draft, base.board, b),
      focus: { view: 'board', board: FIRST_BOARD },
    });
  }

  /* the other boards of a design of several (an entry each: name, settings), and the first board's name */
  const bareEntry = (e?: BoardEntry) => (e ? { ...e, settings: bare(e.settings) } : null);
  for (const id of new Set([...Object.keys(base.boards ?? {}), ...Object.keys(draft.boards ?? {})])) {
    const a = base.boards?.[id];
    const e = draft.boards?.[id];
    if (JSON.stringify(bareEntry(a)) === JSON.stringify(bareEntry(e))) continue;
    if (id === FIRST_BOARD && (a?.name ?? FIRST_BOARD_NAME) === (e?.name ?? FIRST_BOARD_NAME)) continue;
    const b = e?.settings;
    hunks.push({
      id: `board:${id}`,
      kind: 'board',
      change: !a ? 'add' : !e ? 'remove' : 'change',
      entityId: id,
      title: !e
        ? `board "${a!.name}" removed`
        : id === FIRST_BOARD
          ? `board "${a?.name ?? FIRST_BOARD_NAME}" renamed "${e.name}"`
          : `board "${e.name}"${a && a.name !== e.name ? ` (was "${a.name}")` : ''} ${b?.width && b?.height ? `${b.width} × ${b.height} mm` : 'sized to fit'}, ${b?.layers ?? 2} layers`,
      details: e && id !== FIRST_BOARD ? boardDetails(draft, a?.settings, b) : [],
      ...(e ? { focus: { view: 'board', board: id } } : {}),
    });
  }

  /* nets: attribute and name changes only (membership is carried by components) */
  for (const id of new Set([...Object.keys(base.nets), ...Object.keys(draft.nets)])) {
    const a = base.nets[id];
    const b = draft.nets[id];
    if (!b) continue;
    const details: string[] = [];
    if (a && a.name !== b.name) details.push(`renamed ${a.name} → ${b.name}`);
    const keys = new Set([...Object.keys(a?.attrs ?? {}), ...Object.keys(b.attrs)]) as Set<keyof typeof b.attrs>;
    for (const k of [...keys].sort()) {
      const va = a?.attrs[k];
      const vb = b.attrs[k];
      if (va !== vb) details.push(`${k}: ${va ?? '∅'} → ${vb ?? '∅'}`);
    }
    if (details.length) {
      const board = netBoard(draft, id);
      hunks.push({ id: `net:${id}`, kind: 'net', change: a ? 'change' : 'add', entityId: id, title: `net ${b.name}`, details, focus: { view: 'either', net: id, ...(board ? { board } : {}) } });
    }
  }

  /* ledger, waivers, sheets */
  for (const id of new Set([...Object.keys(base.ledger), ...Object.keys(draft.ledger)])) {
    const a = base.ledger[id];
    const b = draft.ledger[id];
    if (!a && b) {
      const focus = constraintFocus(draft, b);
      hunks.push({ id: `constraint:${id}`, kind: 'constraint', change: 'add', entityId: id, title: describeConstraint(draft, b), details: [b.strength, ...(b.source.quote ? [`“${b.source.quote}”`] : [])], ...(focus ? { focus } : {}) });
    }
    if (a && !b) {
      const focus = constraintFocus(draft, a);
      hunks.push({ id: `constraint:${id}`, kind: 'constraint', change: 'remove', entityId: id, title: describeConstraint(base, a), details: [], ...(focus ? { focus } : {}) });
    }
  }
  for (const id of new Set([...Object.keys(base.waivers), ...Object.keys(draft.waivers)])) {
    const a = base.waivers[id];
    const b = draft.waivers[id];
    if (!a && b) hunks.push({ id: `waiver:${id}`, kind: 'waiver', change: 'add', entityId: id, title: `waive ${b.code}`, details: [b.entities.join(', '), b.reason], focus: waiverFocus(draft, b, id) });
    if (a && !b) hunks.push({ id: `waiver:${id}`, kind: 'waiver', change: 'remove', entityId: id, title: `waive ${a.code}`, details: [], focus: waiverFocus(draft, a) });
    if (a && b && a.entities.join(',') !== b.entities.join(',')) {
      hunks.push({ id: `waiver:${id}`, kind: 'waiver', change: 'change', entityId: id, title: `waive ${b.code}`, details: [`${a.entities.join(', ')} → ${b.entities.join(', ')}`], focus: waiverFocus(draft, b, id) });
    }
  }
  /* the spec: what the product must do (docs/design/spec.md §4) */
  for (const id of new Set([...Object.keys(base.spec ?? {}), ...Object.keys(draft.spec ?? {})])) {
    const a = base.spec?.[id];
    const b = draft.spec?.[id];
    const who = (q: NonNullable<typeof b>) => (q.source.type === 'agent' ? ['assumed: not confirmed by the user'] : q.source.quote ? [`“${q.source.quote}”`] : []);
    if (!a && b) {
      const focus = specFocus(draft, b);
      hunks.push({ id: `spec:${id}`, kind: 'spec', change: 'add', entityId: id, title: `spec: ${b.text}`, details: [...(b.verify.length ? b.verify.map((v) => describeVerifier(draft, v)) : ['nothing verifies it yet']), ...who(b)], ...(focus ? { focus } : {}) });
    }
    if (a && !b) {
      const focus = specFocus(draft, a);
      hunks.push({ id: `spec:${id}`, kind: 'spec', change: 'remove', entityId: id, title: `spec: ${a.text}`, details: [], ...(focus ? { focus } : {}) });
    }
    if (a && b && JSON.stringify(a) !== JSON.stringify(b)) {
      const was = a.verify.map((v) => describeVerifier(base, v));
      const now = b.verify.map((v) => describeVerifier(draft, v));
      const details = [
        ...(a.text !== b.text ? [`“${a.text}” → “${b.text}”`] : []),
        ...now.filter((x) => !was.includes(x)).map((x) => `+ ${x}`),
        ...was.filter((x) => !now.includes(x)).map((x) => `− ${x}`),
        ...(a.source.type === 'agent' && b.source.type === 'user' ? [`confirmed by the user${b.source.quote ? `: “${b.source.quote}”` : ''}`] : []),
      ];
      const focus = specFocus(draft, b);
      hunks.push({ id: `spec:${id}`, kind: 'spec', change: 'change', entityId: id, title: `spec: ${b.text}`, details, ...(focus ? { focus } : {}) });
    }
  }
  /* reviewer runs, one hunk per scope key (docs/design/reviewers.md §3) */
  for (const key of new Set([...Object.keys(base.reviews ?? {}), ...Object.keys(draft.reviews ?? {})])) {
    const a = base.reviews?.[key];
    const b = draft.reviews?.[key];
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    const n = (r: NonNullable<typeof b>) => `${r.findings.length} finding${r.findings.length === 1 ? '' : 's'}`;
    const focus = reviewFocus(draft, key);
    hunks.push({ id: `review:${key}`, kind: 'review', change: !a ? 'add' : !b ? 'remove' : 'change', entityId: key, title: `review ${key}`, details: b ? [n(b)] : [], ...(focus ? { focus } : {}) });
  }
  for (const id of new Set([...Object.keys(base.mates ?? {}), ...Object.keys(draft.mates ?? {})])) {
    const a = base.mates?.[id];
    const b = draft.mates?.[id];
    const refs = (d: Design, m: { a: string; b: string }) => `${d.components[m.a]?.refdes ?? '?'} ↔ ${d.components[m.b]?.refdes ?? '?'}`;
    const mateFocus = (m: { a: string; b: string }): FocusHint | undefined => {
      const rs = [draft.components[m.a]?.refdes, draft.components[m.b]?.refdes].filter((r): r is string => !!r);
      return rs.length ? { view: 'either', refs: rs } : undefined;
    };
    if (!a && b) {
      const focus = mateFocus(b);
      hunks.push({ id: `mate:${id}`, kind: 'mate', change: 'add', entityId: id, title: `mate ${refs(draft, b)}`, details: [b.kind, ...(b.map ? ['pins as mapped'] : [])], ...(focus ? { focus } : {}) });
    }
    if (a && !b) {
      const focus = mateFocus(a);
      hunks.push({ id: `mate:${id}`, kind: 'mate', change: 'remove', entityId: id, title: `mate ${refs(base, a)}`, details: [], ...(focus ? { focus } : {}) });
    }
    if (a && b && JSON.stringify(a) !== JSON.stringify(b)) {
      const focus = mateFocus(b);
      hunks.push({ id: `mate:${id}`, kind: 'mate', change: 'change', entityId: id, title: `mate ${refs(draft, b)}`, details: [`${a.kind} → ${b.kind}`], ...(focus ? { focus } : {}) });
    }
  }
  for (const id of Object.keys(draft.sheets)) {
    if (!base.sheets[id]) hunks.push({ id: `sheet:${id}`, kind: 'sheet', change: 'add', entityId: id, title: `sheet ${draft.sheets[id]!.name}`, details: [], focus: { view: 'schematic', sheet: id } });
  }
  for (const id of Object.keys(base.sheets)) {
    if (!draft.sheets[id]) hunks.push({ id: `sheet:${id}`, kind: 'sheet', change: 'remove', entityId: id, title: `sheet ${base.sheets[id]!.name}`, details: [] });
  }
  for (const [id, b] of Object.entries(draft.sheets)) {
    const a = base.sheets[id];
    if (a && (a.board ?? FIRST_BOARD) !== (b.board ?? FIRST_BOARD)) {
      hunks.push({ id: `sheet:${id}`, kind: 'sheet', change: 'change', entityId: id, title: `sheet ${b.name} on board "${boardNameOf(draft, b.board)}"`, details: [`was on "${boardNameOf(base, a.board)}"`], focus: { view: 'schematic', sheet: id } });
    }
  }

  /* stored schematic drawings (drawing.ts), one hunk per sheet; a sheet's goes with the sheet */
  for (const id of new Set([...Object.keys(base.drawing ?? {}), ...Object.keys(draft.drawing ?? {})])) {
    const a = base.drawing?.[id];
    const b = draft.drawing?.[id];
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null) || !draft.sheets[id]) continue;
    const sheet = draft.sheets[id]!.name;
    const where = (x: typeof a) => new Map((x?.symbols ?? []).map((s) => [`${s.comp}#${s.unit ?? ''}`, `${s.x},${s.y},${s.rot ?? 0},${JSON.stringify(s.spec)}`]));
    const [wa, wb] = [where(a), where(b)];
    const ref = (k: string) => {
      const [comp, unit] = k.split('#') as [string, string];
      return `${(draft.components[comp] ?? base.components[comp])?.refdes ?? comp}${unit}`;
    };
    const movedKeys = [...wb].filter(([k, v]) => wa.has(k) && wa.get(k) !== v).map(([k]) => k);
    const addedKeys = [...wb.keys()].filter((k) => !wa.has(k));
    const moved = movedKeys.map(ref).sort(natCmp);
    const added = addedKeys.map(ref).sort(natCmp);
    // a part's text as it stands to the part, so a moved part's does not count
    const texts = (x: typeof a) => new Map((x?.symbols ?? []).map((s) => [`${s.comp}#${s.unit ?? ''}`, JSON.stringify([s.ref.x - s.x, s.ref.y - s.y, s.ref.anchor, s.value.x - s.x, s.value.y - s.y, s.value.anchor])]));
    const [ta, tb] = [texts(a), texts(b)];
    const textKeys = [...tb].filter(([k, v]) => ta.has(k) && ta.get(k) !== v && wa.get(k) === wb.get(k)).map(([k]) => k);
    const text = textKeys.map(ref).sort(natCmp);
    const details = [moved.length ? `moved: ${moved.join(', ')}` : '', text.length ? `name or value moved: ${text.join(', ')}` : '', a && added.length ? `drawn in free space: ${added.join(', ')}` : ''].filter(Boolean);
    const title = !a ? `schematic ${sheet}: arranged by the agent from here on` : !b ? `schematic ${sheet}: drawn by the auto-layout again` : `schematic ${sheet}: drawing`;
    const changedRefs = a && b ? [...new Set([...movedKeys, ...addedKeys, ...textKeys].map((k) => draft.components[k.split('#')[0]!]?.refdes).filter((r): r is string => !!r))] : [];
    hunks.push({ id: `drawing:${id}`, kind: 'drawing', change: 'change', entityId: id, title, details: details.length ? details : ['wires and labels'], focus: { view: 'schematic', sheet: id, ...(changedRefs.length ? { refs: changedRefs } : {}) } });
  }

  /* the enclosure: its brief and its script, each a hunk of its own */
  const encBrief = (d: Design) => JSON.stringify(d.enclosure?.brief ?? null);
  if (encBrief(base) !== encBrief(draft)) {
    const b = draft.enclosure?.brief;
    const open = openQuestions(b).length;
    hunks.push({
      id: 'enclosure:brief',
      kind: 'enclosure',
      change: !b ? 'remove' : base.enclosure?.brief ? 'change' : 'add',
      entityId: 'brief',
      title: b ? `enclosure brief: ${b.items.length} item${b.items.length === 1 ? '' : 's'}${open ? `, ${open} question${open === 1 ? '' : 's'} open` : ''}` : 'enclosure brief removed',
      details: (b?.items ?? []).map((i) => `${i.topic}: ${i.decision ?? `? ${i.question}`}`),
    });
  }
  if ((base.enclosure?.script ?? null) !== (draft.enclosure?.script ?? null)) {
    const sc = draft.enclosure?.script;
    hunks.push({
      id: 'enclosure:script',
      kind: 'enclosure',
      change: !sc ? 'remove' : base.enclosure?.script ? 'change' : 'add',
      entityId: 'script',
      title: sc ? `enclosure script: ${scriptPieces(sc)?.join(', ') ?? 'pieces'} (${sc.split('\n').length} lines)` : 'enclosure script removed',
      details: [],
    });
  }

  const encGraphics = (d: Design) => JSON.stringify(d.enclosure?.graphics ?? []);
  if (encGraphics(base) !== encGraphics(draft)) {
    const before = new Map((base.enclosure?.graphics ?? []).map((g) => [g.name, JSON.stringify(g)]));
    const after = draft.enclosure?.graphics ?? [];
    const changed = after.filter((g) => before.get(g.name) !== JSON.stringify(g));
    const gone = [...before.keys()].filter((n) => !after.some((g) => g.name === n));
    hunks.push({
      id: 'enclosure:graphics',
      kind: 'enclosure',
      change: !after.length ? 'remove' : before.size ? 'change' : 'add',
      entityId: 'graphics',
      title: after.length ? `enclosure graphics: ${after.map((g) => g.name).join(', ')}` : 'enclosure graphics removed',
      details: [...changed.map((g) => `${g.name}: ${g.source ?? 'graphic'}, ${g.w} × ${g.h}`), ...gone.map((n) => `${n}: removed`)],
    });
  }

  const order = { component: 0, part: 1, board: 2, net: 3, sheet: 4, constraint: 5, waiver: 6, mate: 7, description: 8, drawing: 9, enclosure: 10, spec: 11, review: 12 };
  const changeOrder = { add: 0, change: 1, remove: 2 };
  return hunks.sort((x, y) => order[x.kind] - order[y.kind] || changeOrder[x.change] - changeOrder[y.change] || natCmp(x.title, y.title));
}

/** What a board hunk lists: the board's rules, maker, planes, copper. */
function boardDetails(draft: Design, before: BoardSettings | undefined, b: BoardSettings | undefined): string[] {
  return b
    ? [
        `clearance ${b.rules.clearance} mm`,
        `track ${b.rules.track} / ${b.rules.powerTrack} mm`,
        ...(b.fab ? [`made by ${b.fab.house}, ${b.fab.tier}${b.fab.origin === 'imported' ? ` (limits imported from ${b.fab.source.url})` : ''}`] : []),
        ...(b.stackup ? [`stack-up ${b.stackup.name}${b.stackup.origin === 'imported' && b.stackup.source ? ` (imported from ${b.stackup.source.url})` : ''}`] : []),
        ...(b.impedance?.length ? [`impedance: ${b.impedance.map((r) => `${r.id} ${r.nets.map((id) => draft.nets[id]?.name ?? id).join('/')} ${r.ohms} Ω${r.nets.length > 1 ? ' differential' : ''}`).join(', ')}`] : []),
        ...(b.holes?.length ? [`${b.holes.length} mounting hole${b.holes.length > 1 ? 's' : ''} (${[...new Set(b.holes.map((x) => `Ø${x.d}`))].join(', ')})`] : []),
        ...(b.planes ? [`planes: ${b.planes.map((p) => `${draft.nets[p.netId]?.name ?? p.netId} on ${p.layer}${p.area ? (p.area.under ? ` under ${p.area.under.map((id) => draft.components[id]?.refdes ?? id).join(', ')}` : ' (an area)') : ''}${p.style ? ` (${planeStyleText(p.style)})` : ''}`).join(', ') || 'none'}`] : []),
        ...(b.drawn ? [drawnDetail(before?.drawn, b.drawn)] : before?.drawn ? ['copper back to the router (the drawn copper dropped)'] : []),
        ...(b.laid?.length ? [`connections laid by the agent: ${b.laid.map((t) => `${t.id} ${draft.components[t.from.componentId]?.refdes ?? '?'}.${t.from.pad} → ${draft.components[t.to.componentId]?.refdes ?? '?'}.${t.to.pad}`).join(', ')}`] : []),
        ...(b.locked?.length ? [`copper locked: ${b.locked.map((l) => `${draft.nets[l.netId]?.name ?? l.netId} (${l.tracks.length} tracks, ${l.vias.length} vias)`).join(', ')}`] : []),
    ]
    : [];
}

function paramsList(c: Component): string[] {
  return Object.entries(c.params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
}

function componentChanges(base: Design, draft: Design, a: Component, b: Component): string[] {
  const out: string[] = [];
  if (a.refdes !== b.refdes) out.push(`refdes ${a.refdes} → ${b.refdes}`);
  if (a.part !== b.part) out.push(`part ${a.part} → ${b.part}`);
  if (a.sheet !== b.sheet) out.push(`sheet ${base.sheets[a.sheet]?.name} → ${draft.sheets[b.sheet]?.name}`);
  if ((a.board ?? '') !== (b.board ?? '')) out.push(`board ${boardNameOf(base, a.board ?? base.sheets[a.sheet]?.board)} → ${boardNameOf(draft, b.board ?? draft.sheets[b.sheet]?.board)}`);
  for (const k of [...new Set([...Object.keys(a.params), ...Object.keys(b.params)])].sort()) {
    if (a.params[k] !== b.params[k]) out.push(`${k} ${a.params[k] ?? '∅'} → ${b.params[k] ?? '∅'}`);
    // the calc call behind a value (set_param calc) is part of the change, also when the value stays
    else if (JSON.stringify(a.calc?.[k]) !== JSON.stringify(b.calc?.[k])) out.push(`${k}: ${b.calc?.[k] ? `from calc ${b.calc[k].fn}` : 'calc dropped'}`);
  }
  for (const pin of [...new Set([...Object.keys(a.pins), ...Object.keys(b.pins)])].sort(natCmp)) {
    const na = netName(base, a.pins[pin]);
    const nb = netName(draft, b.pins[pin]);
    if (na !== nb) out.push(`pin ${pin}: ${na} → ${nb}`);
  }
  const ncA = [...a.noConnect].sort().join(',');
  const ncB = [...b.noConnect].sort().join(',');
  if (ncA !== ncB) out.push(`no-connect ${ncA || '∅'} → ${ncB || '∅'}`);
  if (!!a.dnp !== !!b.dnp) out.push(b.dnp ? 'do not populate' : 'fitted again (was DNP)');
  return out;
}

/**
 * Build a new committed design from `base` plus the accepted hunks of `draft`.
 * Entity states are taken from the draft, so accepted hunks are applied exactly.
 */
export function mergeHunks(base: Design, draft: Design, accepted: Set<string>): { design: Design; notes: string[] } {
  const d = clone(base);
  const notes: string[] = [];
  d.seq = Math.max(base.seq, draft.seq);
  d.name = draft.name;

  const ensureNet = (id: string) => {
    if (!d.nets[id] && draft.nets[id]) d.nets[id] = clone(draft.nets[id]!);
  };

  for (const id of accepted) {
    const [kind, entity] = id.split(/:(.*)/s) as [string, string];
    switch (kind) {
      case 'sheet':
        if (draft.sheets[entity]) d.sheets[entity] = clone(draft.sheets[entity]!);
        else delete d.sheets[entity];
        break;
      case 'net':
        if (draft.nets[entity]) d.nets[entity] = clone(draft.nets[entity]!);
        break;
      case 'component': {
        const c = draft.components[entity];
        if (!c) {
          delete d.components[entity];
          break;
        }
        const copy = clone(c);
        for (const n of Object.values(copy.pins)) ensureNet(n);
        if (!d.sheets[copy.sheet]) d.sheets[copy.sheet] = clone(draft.sheets[copy.sheet]!);
        if (!d.parts[copy.part] && draft.parts[copy.part]) d.parts[copy.part] = clone(draft.parts[copy.part]!);
        d.components[entity] = copy;
        break;
      }
      case 'board':
        if (entity === 'packages') {
          if (draft.packageDefaults) d.packageDefaults = clone(draft.packageDefaults);
          else delete d.packageDefaults;
        } else if (entity === 'series') {
          if (draft.valueSeries) d.valueSeries = clone(draft.valueSeries);
          else delete d.valueSeries;
        } else if (entity === 'paper') {
          if (draft.paper) d.paper = draft.paper;
          else delete d.paper;
        } else if (entity !== 'board') {
          // a board of several, or the first board's name
          const e = draft.boards?.[entity];
          if (e) d.boards = { ...d.boards, [entity]: clone(e) };
          else if (d.boards) delete d.boards[entity];
          if (d.boards && !d.boards[FIRST_BOARD] && Object.keys(d.boards).length) d.boards[FIRST_BOARD] = clone(draft.boards?.[FIRST_BOARD] ?? { id: FIRST_BOARD, name: FIRST_BOARD_NAME, order: 0 });
        } else if (draft.board) d.board = clone(draft.board);
        else delete d.board;
        break;
      case 'part':
        if (draft.parts[entity]) d.parts[entity] = clone(draft.parts[entity]!);
        break;
      case 'description':
        if (draft.description) d.description = clone(draft.description);
        else delete d.description;
        break;
      case 'enclosure': {
        const key = entity as 'brief' | 'script' | 'graphics';
        const value = draft.enclosure?.[key];
        const next = { ...d.enclosure };
        if (value === undefined) delete next[key];
        else (next as Record<string, unknown>)[key] = clone(value);
        if (!next.graphics?.length) delete next.graphics;
        if (next.brief || next.script || next.graphics) d.enclosure = next;
        else delete d.enclosure;
        break;
      }
      case 'constraint':
        if (draft.ledger[entity]) d.ledger[entity] = clone(draft.ledger[entity]!);
        else delete d.ledger[entity];
        break;
      case 'waiver':
        if (draft.waivers[entity]) d.waivers[entity] = clone(draft.waivers[entity]!);
        else delete d.waivers[entity];
        break;
      case 'spec': {
        const it = draft.spec?.[entity];
        if (it) d.spec = { ...d.spec, [entity]: clone(it) };
        else if (d.spec) {
          delete d.spec[entity];
          if (!Object.keys(d.spec).length) delete d.spec;
        }
        break;
      }
      case 'review': {
        const r = draft.reviews?.[entity];
        if (r) d.reviews = { ...d.reviews, [entity]: clone(r) };
        else if (d.reviews) {
          delete d.reviews[entity];
          if (!Object.keys(d.reviews).length) delete d.reviews;
        }
        break;
      }
      case 'mate': {
        const m = draft.mates?.[entity];
        if (m) d.mates = { ...d.mates, [entity]: clone(m) };
        else if (d.mates) delete d.mates[entity];
        break;
      }
      case 'drawing': {
        // the caller brings it in step with what else was accepted (syncDrawing)
        const sd = draft.drawing?.[entity];
        if (sd) d.drawing = { ...d.drawing, [entity]: clone(sd) };
        else if (d.drawing) {
          delete d.drawing[entity];
          if (!Object.keys(d.drawing).length) delete d.drawing;
        }
        break;
      }
    }
  }

  // refdes collisions can only arise from partially accepted renames
  const seen = new Map<string, string>();
  for (const c of Object.values(d.components).sort((a, b) => natCmp(a.id, b.id))) {
    if (seen.has(c.refdes)) {
      const prefix = c.refdes.replace(/\d+$/, '');
      let i = 1;
      while ([...Object.values(d.components)].some((x) => x.refdes === `${prefix}${i}`)) i++;
      notes.push(`${c.refdes} renamed to ${prefix}${i} to avoid a duplicate`);
      c.refdes = `${prefix}${i}`;
    }
    seen.set(c.refdes, c.id);
  }
  // a sheet whose removal was accepted stays while a part is on it (taking the part off or away
  // was not accepted), and the design keeps one
  const keepSheet = (id: string, why: string) => {
    d.sheets[id] = clone(base.sheets[id]!);
    notes.push(`kept sheet ${d.sheets[id]!.name} (${why})`);
  };
  for (const c of Object.values(d.components)) if (!d.sheets[c.sheet]) keepSheet(c.sheet, 'parts stay on it');
  if (!Object.keys(d.sheets).length) keepSheet(Object.values(base.sheets).sort((a, b) => a.order - b.order)[0]!.id, 'a design keeps one');
  // constraints must not point at components that were not accepted
  for (const k of Object.values(d.ledger)) {
    if ((k.a && !d.components[k.a]) || (k.b && !d.components[k.b])) {
      delete d.ledger[k.id];
      notes.push(`dropped constraint ${k.id} (its component was not accepted)`);
    } else if (k.sheet && !d.sheets[k.sheet]) {
      delete d.ledger[k.id];
      notes.push(`dropped constraint ${k.id} (its sheet is gone)`);
    }
  }
  // a part or sheet on a board whose adding was not accepted is on the first board
  for (const x of [...Object.values(d.sheets), ...Object.values(d.components)]) if (x.board && !d.boards?.[x.board]) delete x.board;
  tidyBoards(d);
  d.format = formatFor(d);
  // a part on another board than the draft put it (its board not accepted): what it had there goes
  leftBoard(d, boardsNow(draft));
  tidyPlacements(d);
  // a mate whose connector or second board was not accepted goes
  tidyMates(d);
  gcNets(d);
  gcParts(d);
  return { design: d, notes };
}

/** The drawn copper in a board hunk: how much there is, and what changed since the committed design. */
function drawnDetail(a: DrawnCopper | undefined, b: DrawnCopper): string {
  const head = `copper drawn by the agent: ${b.tracks.length} track${b.tracks.length === 1 ? '' : 's'}, ${b.vias.length} via${b.vias.length === 1 ? '' : 's'}`;
  if (!a) return `${head} (drawn copper on)`;
  const before = new Map([...a.tracks, ...a.vias].map((x) => [x.id, JSON.stringify(x)]));
  const after = new Map([...b.tracks, ...b.vias].map((x) => [x.id, JSON.stringify(x)]));
  const added = [...after.keys()].filter((id) => !before.has(id)).length;
  const removed = [...before.keys()].filter((id) => !after.has(id)).length;
  const changed = [...after].filter(([id, j]) => before.has(id) && before.get(id) !== j).length;
  const what = [added && `${added} new`, changed && `${changed} changed`, removed && `${removed} erased`].filter(Boolean);
  return what.length ? `${head} (${what.join(', ')})` : head;
}
