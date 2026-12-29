import type { BoardPart, CopperLayer, Design, DesignDiff, DiffEntry, Point, Rect, SheetView, Track, Via } from '@4k7/schema';
import { FIRST_BOARD } from '@4k7/schema';
import { boardList, boardOf } from './boards.ts';
import { match, trackKey, viaKey, type Look } from './changes.ts';

/**
 * The diff overlay: what the canvases draw over the newer design `b` to show how it differs from
 * `a`, worked out from a DesignDiff (diffDesigns) and the two designs' own views. Frames where things
 * are, ghosts where they were, arrows for moves, pin marks for nets that gained or lost a pin, and the
 * copper that changed. Pure: no routing, no layout, nothing read but its arguments.
 * See docs/design/diff-overlay.md.
 */

/** How an item is drawn: added green, removed red, changed and moved amber. */
export type Mark = 'added' | 'removed' | 'changed' | 'moved';

/** Shapes on a sheet, in mils. */
export type SchematicShape =
  /** A symbol's frame in `b`. */
  | { t: 'frame'; rect: Rect }
  /** Where a symbol stood in `a` (a removed part). */
  | { t: 'ghost'; rect: Rect }
  /** A pin that joined (true) or left a changed net, where it is in `b`. */
  | { t: 'pin'; at: Point; joined: boolean }
  /** A net of `b`: the canvas lights its own wires and labels (or tracks). */
  | { t: 'net'; netId: string };

/** Shapes on a board, in mm. Frames and ghosts are courtyards, already turned (axis-aligned, absolute). */
export type BoardShape =
  | SchematicShape
  /** A move, the part's old centre to its new one. */
  | { t: 'arrow'; from: Point; to: Point }
  | { t: 'track'; pts: number[]; width: number; layer: CopperLayer }
  /** A via: centre and pad diameter. */
  | { t: 'via'; x: number; y: number; d: number };

interface ItemBase {
  /**
   * The list row it belongs to: "<section>:<DiffEntry.key>" (copper: "copper:<board id>"). A part the
   * placer moved has its row "parts:<refdes>" without an entry in `diff.parts`: its pose is not stored.
   */
  row: string;
  mark: Mark;
  /** Short text by the mark: "10k → 4k7", "moved to Sensor". */
  label?: string;
}

/** On a sheet of `b` (no sheet: every sheet, as a net is), or on a board of `b`. */
export type OverlayItem = (ItemBase & { view: 'schematic'; sheet?: string; shape: SchematicShape }) | (ItemBase & { view: 'board'; board: string; shape: BoardShape });

/** One side of the comparison: the design, its sheets as drawn, and a Look of each board by id. */
export interface Side {
  design: Design;
  sheets: SheetView[];
  boards: Map<string, Look>;
}

export interface DiffOverlay {
  items: OverlayItem[];
  /** Boards of `b` that `a` has too, whose copper is not known on one side or both: not compared (nothing is routed for an overlay). */
  copperUnknown: string[];
  /** Boards where more than COLLAPSE_AT tracks and vias changed: their nets are lit instead, with the counts for the row. */
  collapsed: { board: string; tracks: number; vias: number }[];
}

/** Above this many changed tracks and vias on a board (laid again from scratch) it is not drawn track by track. */
export const COLLAPSE_AT = 500;

/** Fields of a part entry that the board draws as a pose (frame, ghost, arrow), not as a label. */
const POSE_FIELDS = new Set(['position', 'rotation', 'side', 'board']);

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r2 = (v: number) => Math.round(v * 100) / 100;
const rectOf = (c: { x: number; y: number; w: number; h: number }): Rect => ({ x: c.x, y: c.y, w: c.w, h: c.h });
const boardName = (d: Design, id: string) => boardList(d).find((x) => x.id === id)?.name ?? id;

/** "10k → 4k7" for one field, "package 0603 → 0402; resistance 10k → 4k7" for several. */
function changeLabel(fields: DiffEntry['fields']): string | undefined {
  if (!fields.length) return undefined;
  const one = (f: DiffEntry['fields'][number]) => `${f.from ?? '(none)'} → ${f.to ?? '(none)'}`;
  return fields.length === 1 ? one(fields[0]!) : fields.map((f) => `${f.field} ${one(f)}`).join('; ');
}

/** Where part `ref` stands on the boards of a side: the first board that has it. */
function partOn(s: Side, ref: string): { board: string; p: BoardPart } | undefined {
  for (const [board, look] of s.boards) {
    const p = look.b.parts.find((x) => x.refdes === ref);
    if (p) return { board, p };
  }
  return undefined;
}

const symbolsOf = (s: Side, ref: string) => s.sheets.flatMap((sh) => sh.symbols.filter((x) => x.refdes === ref).map((sym) => ({ sheet: sh.id, sym })));

/** The overlay of `diff`, read from `a` (the older design) and `b` (the one drawn). */
export function diffOverlay(diff: DesignDiff, a: Side, b: Side): DiffOverlay {
  const out: DiffOverlay = { items: [], copperUnknown: [], collapsed: [] };
  if (diff.empty) return out;
  const items = out.items;
  const bSheets = new Set(b.sheets.map((s) => s.id));
  const sch = (row: string, mark: Mark, sheet: string | undefined, shape: SchematicShape, label?: string) =>
    items.push({ row, mark, view: 'schematic', ...(sheet !== undefined ? { sheet } : {}), shape, ...(label ? { label } : {}) });
  const brd = (row: string, mark: Mark, board: string, shape: BoardShape, label?: string) => items.push({ row, mark, view: 'board', board, shape, ...(label ? { label } : {}) });
  const frameParts = (row: string, mark: Mark, refs: (string | undefined)[]) => {
    for (const ref of new Set(refs)) {
      const at = ref ? partOn(b, ref) : undefined;
      if (at) brd(row, mark, at.board, { t: 'frame', rect: rectOf(at.p.courtyard) });
    }
  };

  // parts, by refdes: what the entries say (added, removed, a value, another board) …
  const labels = new Map<string, string>();
  for (const e of diff.parts) {
    const row = `parts:${e.key}`;
    const was = partOn(a, e.key);
    const now = partOn(b, e.key);
    if (e.change === 'added') {
      for (const { sheet, sym } of symbolsOf(b, e.key)) sch(row, 'added', sheet, { t: 'frame', rect: sym.bbox });
      if (now) brd(row, 'added', now.board, { t: 'frame', rect: rectOf(now.p.courtyard) });
    } else if (e.change === 'removed') {
      for (const { sheet, sym } of symbolsOf(a, e.key)) if (bSheets.has(sheet)) sch(row, 'removed', sheet, { t: 'ghost', rect: sym.bbox });
      if (was && b.boards.has(was.board)) brd(row, 'removed', was.board, { t: 'ghost', rect: rectOf(was.p.courtyard) });
    } else {
      const label = changeLabel(e.fields.filter((f) => !POSE_FIELDS.has(f.field)));
      if (label) for (const { sheet, sym } of symbolsOf(b, e.key)) sch(row, 'changed', sheet, { t: 'frame', rect: sym.bbox }, label);
      if (was && now && was.board !== now.board) {
        // moved to another board: a ghost on the old one, a frame on the new, each naming the other
        if (b.boards.has(was.board)) brd(row, 'moved', was.board, { t: 'ghost', rect: rectOf(was.p.courtyard) }, `moved to ${boardName(b.design, now.board)}`);
        brd(row, 'moved', now.board, { t: 'frame', rect: rectOf(now.p.courtyard) }, [`moved from ${boardName(a.design, was.board)}`, label].filter(Boolean).join('; '));
      } else if (label) labels.set(e.key, label);
    }
  }
  // … and the poses, from the two looks at each board, as boardChanges reads them: a part the placer
  // moved, or one placed by a soft position constraint, has no part entry but has moved all the same
  for (const [board, lb] of b.boards) {
    const was = new Map((a.boards.get(board)?.b.parts ?? []).map((p) => [p.refdes, p]));
    for (const p of lb.b.parts) {
      const o = was.get(p.refdes);
      if (!o) continue;
      const row = `parts:${p.refdes}`;
      const label = labels.get(p.refdes);
      labels.delete(p.refdes);
      const moved = r3(o.x) !== r3(p.x) || r3(o.y) !== r3(p.y);
      const what = [
        ...(moved ? [`moved ${r2(Math.hypot(p.x - o.x, p.y - o.y))} mm`] : []),
        ...(o.rot !== p.rot ? [`turned ${o.rot}° → ${p.rot}°`] : []),
        ...(o.side !== p.side ? [`flipped to the ${p.side}`] : []),
        ...(!!o.parked !== !!p.parked ? [p.parked ? 'parked' : 'unparked'] : []),
      ];
      if (what.length) {
        brd(row, 'moved', board, { t: 'frame', rect: rectOf(p.courtyard) }, [...what, label].filter(Boolean).join('; '));
        brd(row, 'moved', board, { t: 'ghost', rect: rectOf(o.courtyard) });
        if (moved) brd(row, 'moved', board, { t: 'arrow', from: { x: o.x, y: o.y }, to: { x: p.x, y: p.y } });
      } else if (label) brd(row, 'changed', board, { t: 'frame', rect: rectOf(p.courtyard) }, label);
    }
  }

  // nets, by name: lit on both canvases, with the pins that joined or left at b's pin positions
  const netsByKey = new Map(Object.values(b.design.nets).map((n) => [n.name || n.id, n.id]));
  for (const e of diff.nets) {
    if (e.change === 'removed') continue;
    const row = `nets:${e.key}`;
    const netId = netsByKey.get(e.key);
    if (!netId) continue;
    sch(row, e.change, undefined, { t: 'net', netId });
    for (const [board, look] of b.boards) if (look.b.netNames[netId] !== undefined) brd(row, e.change, board, { t: 'net', netId });
    if (e.change !== 'changed') continue;
    const pins = [...(e.pinsAdded ?? []).map((p) => [p, true] as const), ...(e.pinsRemoved ?? []).map((p) => [p, false] as const)];
    for (const [pin, joined] of pins) {
      const dot = pin.indexOf('.');
      const ref = pin.slice(0, dot);
      const num = pin.slice(dot + 1);
      const mark: Mark = joined ? 'added' : 'removed';
      for (const { sheet, sym } of symbolsOf(b, ref)) for (const pv of sym.pins) if (pv.number === num) sch(row, mark, sheet, { t: 'pin', at: { x: pv.x, y: pv.y }, joined });
      const at = partOn(b, ref);
      const pad = at?.p.pads.find((x) => x.number === num || x.also?.includes(num));
      if (at && pad) brd(row, mark, at.board, { t: 'pin', at: { x: pad.x, y: pad.y }, joined });
    }
  }

  // mates: both connectors framed, each on its own board
  for (const e of diff.mates) {
    if (e.change === 'removed') continue;
    const m = b.design.mates?.[e.key];
    if (m) frameParts(`mates:${e.key}`, e.change, [b.design.components[m.a]?.refdes, b.design.components[m.b]?.refdes]);
  }

  // placement constraints: the parts they name
  for (const e of diff.constraints) {
    const d = e.change === 'removed' ? a.design : b.design;
    const k = d.ledger[e.key];
    if (!k || !['position', 'near', 'room', 'layer'].includes(k.kind)) continue;
    frameParts(`constraints:${e.key}`, e.change, [k.a, k.b].map((id) => (id ? d.components[id]?.refdes : undefined)));
  }

  // copper, per board both sides have, where both know it
  for (const [board, lb] of b.boards) {
    const la = a.boards.get(board);
    if (!la) continue;
    if (!la.routed || !lb.routed) {
      out.copperUnknown.push(board);
      continue;
    }
    const row = `copper:${board}`;
    const t = match(la.copper.tracks, lb.copper.tracks, trackKey);
    const v = match(la.copper.vias, lb.copper.vias, viaKey);
    const tracks = t.added.length + t.removed.length + t.changed.length;
    const vias = v.added.length + v.removed.length + v.changed.length;
    if (tracks + vias > COLLAPSE_AT) {
      out.collapsed.push({ board, tracks, vias });
      // the nets of what changed, in b's ids (a removed one's net found by its name)
      const idByName = new Map(Object.entries(lb.b.netNames).map(([id, name]) => [name, id]));
      const fromA = (netId: string) => idByName.get(la.b.netNames[netId] ?? '') ?? (lb.b.netNames[netId] !== undefined ? netId : undefined);
      const nets = new Set<string>();
      for (const [x] of [...t.added, ...v.added]) nets.add(x.netId);
      for (const x of [...t.changed, ...v.changed]) nets.add(x.to.netId);
      for (const [x] of [...t.removed, ...v.removed]) {
        const id = fromA(x.netId);
        if (id) nets.add(id);
      }
      for (const netId of [...nets].sort()) brd(row, 'changed', board, { t: 'net', netId });
      continue;
    }
    const track = (x: Track): BoardShape => ({ t: 'track', pts: x.pts, width: x.width, layer: x.layer });
    const via = (x: Via): BoardShape => ({ t: 'via', x: x.x, y: x.y, d: x.pad });
    for (const [x] of t.added) brd(row, 'added', board, track(x));
    for (const [x] of t.removed) brd(row, 'removed', board, track(x));
    for (const x of t.changed) brd(row, 'changed', board, track(x.to));
    for (const [x] of v.added) brd(row, 'added', board, via(x));
    for (const [x] of v.removed) brd(row, 'removed', board, via(x));
    for (const x of v.changed) brd(row, 'changed', board, via(x.to));
  }
  return out;
}

/**
 * For a pending changeset: the hunk (computeHunks' id) that carries each overlay row, so that a hunk
 * switched off on the changeset card hides its marks. Rows and hunks do not share keys (a row is keyed
 * by refdes or net name, a hunk by entity id), so they are paired through the two designs:
 *
 * - `parts:<refdes>`: the part's `component:<id>` hunk (added, removed, a value, another board); a part
 *   with none (a stored pose only) goes with its board's settings hunk (`board:board` for the first
 *   board, `board:<id>` for another), where the placement is kept.
 * - `nets:<name>`: the net's `net:<id>` hunk (a name or its attributes). A net whose pins alone
 *   changed has none: its pins come and go with the parts' hunks.
 * - `boards:<id>`: that board's settings hunk, else its entry (`board:<id>`, its name).
 * - `copper:<board>`: the board's settings hunk (drawn copper is kept there).
 * - `mates:<id>`, `constraints:<id>`: `mate:<id>`, `constraint:<id>`.
 *
 * A row with no hunk in `hunks` is left out: no switch on the card hides it (a part the placer moved
 * because of another change, routed copper, which is a cache and not a change).
 * See docs/design/diff-overlay.md §3 ("The list, linked to the canvas").
 */
export function rowHunks(a: Design, b: Design, rows: Iterable<string>, hunks: Iterable<string>): Record<string, string> {
  const has = new Set(hunks);
  const settings = (board: string) => (board === FIRST_BOARD ? 'board:board' : `board:${board}`);
  const comp = (ref: string) => {
    for (const d of [b, a]) for (const c of Object.values(d.components)) if ((c.refdes || c.id) === ref) return { d, c };
    return undefined;
  };
  const net = (name: string) => {
    for (const d of [b, a]) for (const n of Object.values(d.nets)) if ((n.name || n.id) === name) return n.id;
    return undefined;
  };
  const out: Record<string, string> = {};
  for (const row of rows) {
    const at = row.indexOf(':');
    const section = row.slice(0, at);
    const key = row.slice(at + 1);
    let candidates: string[] = [];
    if (section === 'parts') {
      const f = comp(key);
      if (f) candidates = [`component:${f.c.id}`, settings(boardOf(f.d, f.c))];
    } else if (section === 'nets') {
      const id = net(key);
      if (id) candidates = [`net:${id}`];
    } else if (section === 'boards') candidates = [settings(key), `board:${key}`];
    else if (section === 'copper') candidates = [settings(key)];
    else if (section === 'mates') candidates = [`mate:${key}`];
    else if (section === 'constraints') candidates = [`constraint:${key}`];
    const h = candidates.find((x) => has.has(x));
    if (h) out[row] = h;
  }
  return out;
}
