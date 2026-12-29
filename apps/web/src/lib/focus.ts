/**
 * Resolving a changeset hunk or ledger entry's FocusHint into a concrete zoom box and highlight
 * on the schematic or the 2D board layout. Pure functions, unit-tested independently of Svelte.
 * See docs/design/ui.md.
 */
import { zoneBox, type BoardView, type CopperLayer, type Diagnostic, type FocusHint, type Point, type Rect, type SheetView, type Track, type Via } from '@4k7/schema';

export interface SchematicFocus {
  /** Index into `SchematicView.sheets`. */
  sheetIndex: number;
  /** Padded view box in mils, or null to fit the whole sheet. */
  rect: Rect | null;
  /** Component refdes to highlight on the schematic. */
  refs: string[];
  /** Net id to highlight on the schematic (wires & labels). */
  netId: string | null;
  /** Specific pin position (mils) to ring, when a pin was named. */
  pin: Point | null;
  /** Functional block frame (mils) to highlight, when a block was named. */
  blockRect: Rect | null;
}

export interface BoardFocus {
  /** Padded view box in mm, or null to fit the whole board. */
  rect: Rect | null;
  /** Component refdes to select/highlight on the board. */
  refs: string[];
  /** Net id to highlight on the board. */
  netId: string | null;
  /** Specific drawn or laid track ids to highlight prominently. */
  trackIds: string[];
  /** Specific drawn via ids to highlight prominently. */
  viaIds: string[];
  /** Copper layers involved (so hidden layers can be shown). */
  layers: CopperLayer[];
  /** Specific focus spot (mm) to ring on the board. */
  spot: Point | null;
  /** Optional focus outline rectangle (mm), e.g. a room, keep-out or silkscreen graphic. */
  area: Rect | null;
  /** True when the board is only placed so far and the target needs routed copper or diagnostics. */
  needsRouted?: boolean;
}

/** Board checks whose `at` pinpoints a single pad/spot rather than a whole part courtyard. */
const SPOT_CODES = new Set([
  'DRC.FAB_MASK_WEB',
  'DRC.FAB_HOLE_SPACING',
  'DRC.HOLE_COPPER',
  'DRC.VIA_IN_PAD',
  'DRC.VIA_IN_PAD_FILL',
  'DRC.THERMAL_SPOKES',
  'DRC.FAB_HOLE',
  'DRC.FAB_RING',
  'DRC.EDGE_CLEARANCE',
  'DRC.ACID_TRAP',
  'DRC.CLEARANCE',
  'DRC.SHORT',
  'DRC.NECK',
  'DRC.PAD_OVERHANG',
  'DRC.BULK_CAP_VIAS',
  'RULE.MIN_VIAS_PER_PAD',
  'RULE.TRACK_ENTRY_LONG_AXIS',
  'DRC.TRACK_CURRENT',
  'DRC.VIA_CURRENT',
  'DRC.SPOKE_CURRENT',
  'DRC.CURRENT_UNVERIFIED',
  'DRC.CURRENT_UNKNOWN',
  'DRC.FAB_TRACK',
  'DRC.FAB_VIA',
  'DRC.FAB_VIA_RING',
  'DRC.FAB_VIA_FILL',
  'DRAW.DANGLING',
  'DRAW.ANGLE',
  'DRAW.JOG',
  'DRAW.REDUNDANT_VIA',
  'PLANE.SPLIT_CROSSING',
]);

interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function addPoint(b: Bounds | null, x: number, y: number, pad = 0): Bounds {
  const x0 = x - pad;
  const y0 = y - pad;
  const x1 = x + pad;
  const y1 = y + pad;
  return b ? { x0: Math.min(b.x0, x0), y0: Math.min(b.y0, y0), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) } : { x0, y0, x1, y1 };
}

function addRect(b: Bounds | null, r: Rect): Bounds {
  return b ? { x0: Math.min(b.x0, r.x), y0: Math.min(b.y0, r.y), x1: Math.max(b.x1, r.x + r.w), y1: Math.max(b.y1, r.y + r.h) } : { x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h };
}

function unionBounds(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a) return b;
  if (!b) return a;
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

function toRect(b: Bounds): Rect {
  return { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 };
}

function boundsToRect(tuple: readonly [number, number, number, number]): Rect {
  return { x: tuple[0], y: tuple[1], w: tuple[2] - tuple[0], h: tuple[3] - tuple[1] };
}

function polylineBounds(b: Bounds | null, pts: number[], pad = 0): Bounds | null {
  let out = b;
  for (let i = 0; i + 1 < pts.length; i += 2) out = addPoint(out, pts[i]!, pts[i + 1]!, pad);
  return out;
}

function polylineMidpoint(pts: number[]): Point | null {
  if (pts.length < 2) return null;
  if (pts.length === 2) return { x: pts[0]!, y: pts[1]! };
  let total = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) total += Math.hypot(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!);
  if (total === 0) return { x: pts[0]!, y: pts[1]! };
  let half = total / 2;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const seg = Math.hypot(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!);
    if (half <= seg) {
      const t = seg > 0 ? half / seg : 0;
      return { x: pts[i]! + (pts[i + 2]! - pts[i]!) * t, y: pts[i + 1]! + (pts[i + 3]! - pts[i + 1]!) * t };
    }
    half -= seg;
  }
  return { x: pts.at(-2)!, y: pts.at(-1)! };
}

/** Decide whether a focus hint opens the schematic or the 2D board layout. */
export function chooseFocusView(hint: FocusHint, currentView: string, board?: BoardView | null, shownBoard?: string): 'sch' | 'lay' {
  if (hint.view === 'board') return 'lay';
  if (hint.view === 'schematic') return 'sch';
  if (currentView === 'lay') {
    // stay on layout when the item exists on the shown board (or belongs to another board to switch to)
    if (board && (!hint.board || hint.board === shownBoard)) {
      if (hint.refs?.length && !hint.refs.some((r) => board.parts.some((p) => p.refdes === r))) return 'sch';
      if (hint.net && !hasNetOnBoard(board, hint.net)) return 'sch';
    }
    return 'lay';
  }
  return 'sch';
}

function hasNetOnBoard(b: BoardView, netId: string): boolean {
  if (b.tracks.some((t) => t.netId === netId) || b.vias.some((v) => v.netId === netId) || b.ratsnest.some((r) => r.netId === netId) || b.zones.some((z) => z.netId === netId)) return true;
  return b.parts.some((p) => p.pads.some((q) => q.netId === netId));
}

/** Comfortable zoom frame around a schematic item (mils). */
export function padSchematicRect(rect: Rect): Rect {
  const pad = Math.max(400, Math.max(rect.w, rect.h) * 0.35);
  const w = Math.max(rect.w + 2 * pad, 2400);
  const h = Math.max(rect.h + 2 * pad, 1600);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Comfortable zoom frame around a board item (mm). */
export function padBoardRect(rect: Rect, outline: { w: number; h: number }): Rect {
  const minSize = Math.min(10, Math.max(outline.w, outline.h, 4));
  const pad = Math.max(2.5, Math.max(rect.w, rect.h) * 0.35);
  const w = Math.max(rect.w + 2 * pad, minSize);
  const h = Math.max(rect.h + 2 * pad, minSize);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Resolve a FocusHint to a sheet, zoom rectangle and highlights on the schematic. */
export function resolveSchematicFocus(hint: FocusHint, sheets: SheetView[], currentSheet: number, diagnostics: Diagnostic[] = []): SchematicFocus | null {
  if (!sheets.length) return null;
  const waived = hint.waiver ? diagnostics.filter((d) => d.waivedBy === hint.waiver) : [];
  const entities = [...new Set([...(hint.entities ?? []), ...waived.flatMap((d) => d.entities)])];

  const refSet = new Set<string>(hint.refs ?? []);
  const pinRefs: { ref: string; pin: string }[] = [];
  const netNames = new Set<string>();
  for (const e of entities) {
    if (e.startsWith('net:')) {
      netNames.add(e.slice(4));
    } else if (e.includes('.')) {
      const dot = e.indexOf('.');
      const ref = e.slice(0, dot);
      pinRefs.push({ ref, pin: e.slice(dot + 1) });
      refSet.add(ref);
    } else {
      refSet.add(e);
    }
  }

  const resolveNetId = (s: SheetView): string | null => {
    if (hint.net) return hint.net;
    if (!netNames.size) return null;
    for (const l of s.labels) if (netNames.has(l.text)) return l.netId;
    for (const other of sheets) for (const l of other.labels) if (netNames.has(l.text)) return l.netId;
    return null;
  };

  // search order: explicit sheet first, else current sheet first, then the rest
  const indices: number[] = [];
  const pushIdx = (i: number) => {
    if (i >= 0 && i < sheets.length && !indices.includes(i)) indices.push(i);
  };
  if (hint.sheet) pushIdx(sheets.findIndex((s) => s.id === hint.sheet));
  pushIdx(currentSheet);
  for (let i = 0; i < sheets.length; i++) pushIdx(i);

  const inspectSheet = (sheetIndex: number): SchematicFocus | null => {
    const s = sheets[sheetIndex]!;
    let box: Bounds | null = null;
    const matchedRefs = new Set<string>();
    let pinPoint: Point | null = null;
    let blockRect: Rect | null = null;

    for (const { ref, pin } of pinRefs) {
      for (const sym of s.symbols) {
        if (sym.refdes !== ref) continue;
        const p = sym.pins.find((q) => q.number === pin || q.name === pin);
        if (!p) continue;
        matchedRefs.add(sym.refdes);
        box = addRect(box, sym.bbox);
        box = addPoint(box, p.x, p.y, 120);
        pinPoint ??= { x: p.x, y: p.y };
      }
    }

    for (const sym of s.symbols) {
      if (!refSet.has(sym.refdes)) continue;
      matchedRefs.add(sym.refdes);
      box = addRect(box, sym.bbox);
    }

    if (hint.sheetRect && (!hint.sheet || hint.sheet === s.id)) box = addRect(box, hint.sheetRect);

    if (hint.block) {
      const blk = s.blocks?.find((b) => b.title === hint.block);
      if (blk) {
        blockRect = blk.rect;
        box = addRect(box, blk.rect);
      }
    }

    const netId = resolveNetId(s);
    let netHit = false;
    if (netId) {
      let netBox: Bounds | null = null;
      for (const w of s.wires) if (w.netId === netId) netBox = polylineBounds(netBox, w.pts);
      for (const l of s.labels) if (l.netId === netId) netBox = addPoint(netBox, l.x, l.y, 180);
      if (netBox) {
        netHit = true;
        if (!box) box = netBox;
      }
    }

    if (!box) return null;
    return {
      sheetIndex,
      rect: padSchematicRect(toRect(box)),
      refs: [...matchedRefs],
      netId: netHit ? netId : null,
      pin: pinPoint,
      blockRect,
    };
  };

  for (const idx of indices) {
    const hit = inspectSheet(idx);
    if (hit) return hit;
  }

  // sheet-level targets (sheet hunk, drawing hunk with only wires/labels, schematic paper, whole-design review)
  if (hint.sheet) {
    const idx = sheets.findIndex((s) => s.id === hint.sheet);
    if (idx >= 0) return { sheetIndex: idx, rect: null, refs: [], netId: null, pin: null, blockRect: null };
  }
  if (hint.view === 'schematic') {
    const idx = Math.max(0, Math.min(currentSheet, sheets.length - 1));
    return { sheetIndex: idx, rect: null, refs: [], netId: null, pin: null, blockRect: null };
  }
  return null;
}

type IdTrack = Track & { id?: string };
type IdVia = Via & { id?: string };

/** Resolve a FocusHint to a zoom rectangle, highlights and spot marker on the 2D board. */
export function resolveBoardFocus(hint: FocusHint, board: BoardView, stage: 'placed' | 'routed' = 'routed'): BoardFocus | null {
  const waived = hint.waiver ? board.diagnostics.filter((d) => d.waivedBy === hint.waiver) : [];
  const diagAts = waived.map((d) => d.at).filter((p): p is Point => !!p);
  const spotCheck = waived.some((d) => SPOT_CODES.has(d.code));
  const entities = [...new Set([...(hint.entities ?? []), ...waived.flatMap((d) => d.entities)])];

  const partByRef = new Map(board.parts.map((p) => [p.refdes, p]));
  const trackById = new Map<string, IdTrack>();
  for (const t of board.tracks as IdTrack[]) if (t.id) trackById.set(t.id, t);
  for (const t of board.drawn?.tracks ?? []) trackById.set(t.id, t);
  const viaById = new Map<string, IdVia>();
  for (const v of board.vias as IdVia[]) if (v.id) viaById.set(v.id, v);
  for (const v of board.drawn?.vias ?? []) viaById.set(v.id, v);
  const netByName = new Map(Object.entries(board.netNames).map(([id, name]) => [name, id]));

  const matchedRefs = new Set<string>();
  const trackIds = new Set<string>();
  const viaIds = new Set<string>();
  const layers = new Set<CopperLayer>();
  let copperBox: Bounds | null = null;
  let partBox: Bounds | null = null;
  let areaRect: Rect | null = hint.boardRect ?? null;
  let copperSpot: Point | null = null;
  let netId: string | null = hint.net ?? null;
  let impNetIds: string[] = [];

  const addPart = (ref: string) => {
    const part = partByRef.get(ref);
    if (!part) return;
    matchedRefs.add(part.refdes);
    partBox = addRect(partBox, part.courtyard);
    if (!part.pads.some((q) => q.drill)) layers.add(part.side === 'bottom' ? 'B.Cu' : 'F.Cu');
  };

  for (const e of entities) {
    if (e.startsWith('net:')) {
      const id = netByName.get(e.slice(4));
      if (id && !netId) netId = id;
      continue;
    }
    const tr = trackById.get(e);
    if (tr) {
      trackIds.add(e);
      layers.add(tr.layer);
      copperBox = polylineBounds(copperBox, tr.pts, tr.width / 2);
      copperSpot ??= polylineMidpoint(tr.pts);
      continue;
    }
    const laidTracks = board.tracks.filter((t) => t.laid === e);
    if (laidTracks.length) {
      trackIds.add(e);
      for (const t of laidTracks) {
        layers.add(t.layer);
        copperBox = polylineBounds(copperBox, t.pts, t.width / 2);
        copperSpot ??= polylineMidpoint(t.pts);
      }
      continue;
    }
    const laid = board.laid?.find((t) => t.id === e);
    if (laid?.at) {
      copperBox = addPoint(copperBox, laid.at.x, laid.at.y, 0.5);
      copperSpot ??= laid.at;
      continue;
    }
    const via = viaById.get(e);
    if (via) {
      viaIds.add(e);
      copperBox = addPoint(copperBox, via.x, via.y, via.pad / 2);
      copperSpot ??= { x: via.x, y: via.y };
      continue;
    }
    if (e.includes('.')) {
      const dot = e.indexOf('.');
      const ref = e.slice(0, dot);
      const pin = e.slice(dot + 1);
      const part = partByRef.get(ref);
      if (part) {
        matchedRefs.add(part.refdes);
        const pad = part.pads.find((q) => q.number === pin);
        if (pad) {
          copperBox = addRect(copperBox, { x: pad.x - pad.w / 2, y: pad.y - pad.h / 2, w: pad.w, h: pad.h });
          copperSpot ??= { x: pad.x, y: pad.y };
          for (const l of pad.layers) layers.add(l);
        } else {
          addPart(ref);
        }
        continue;
      }
    }
    if (partByRef.has(e)) {
      addPart(e);
      continue;
    }
    const ko = board.keepouts.find((k) => k.id === e);
    if (ko) {
      areaRect ??= boundsToRect(ko.bounds);
      for (const l of ko.layers) layers.add(l);
      continue;
    }
    const gfx = board.graphics.find((g) => g.id === e);
    if (gfx) {
      areaRect ??= boundsToRect(gfx.bounds);
      continue;
    }
    const imp = board.impedance?.find((z) => z.id === e);
    if (imp) {
      impNetIds.push(...imp.nets);
      continue;
    }
  }

  for (const ref of hint.refs ?? []) addPart(ref);

  const netBoundsOf = (ids: string[]): Bounds | null => {
    const wanted = new Set(ids);
    let out: Bounds | null = null;
    for (const t of board.tracks) if (wanted.has(t.netId)) out = polylineBounds(out, t.pts, t.width / 2);
    for (const v of board.vias) if (wanted.has(v.netId)) out = addPoint(out, v.x, v.y, v.pad / 2);
    for (const r of board.ratsnest) if (wanted.has(r.netId)) out = polylineBounds(out, [r.x1, r.y1, r.x2, r.y2]);
    for (const p of board.parts) {
      for (const q of p.pads) if (q.netId && wanted.has(q.netId)) out = addRect(out, { x: q.x - q.w / 2, y: q.y - q.h / 2, w: q.w, h: q.h });
    }
    if (!out) {
      for (const z of board.zones.filter((q) => wanted.has(q.netId))) {
        const box = zoneBox(z);
        if (box) out = addRect(out, boundsToRect(box));
      }
    }
    return out;
  };

  let diagBox: Bounds | null = null;
  for (const p of diagAts) diagBox = addPoint(diagBox, p.x, p.y, 0.5);

  // choose the most specific framing box: copper/pad > spot diagnostic > part > area > net > point
  let box: Bounds | null = null;
  let spot: Point | null = diagAts[0] ?? copperSpot;
  if (copperBox) {
    // non-waiver constraints like `near(C1, U1.3)` frame both the part and the target pad together
    box = !hint.waiver && partBox ? unionBounds(copperBox, partBox) : copperBox;
  } else if (diagBox) {
    box = !spotCheck && partBox ? unionBounds(partBox, diagBox) : diagBox;
  } else if (partBox) {
    box = partBox;
  } else if (areaRect) {
    box = addRect(null, areaRect);
  } else if (impNetIds.length) {
    box = netBoundsOf(impNetIds);
  } else if (netId) {
    box = netBoundsOf([netId]);
  } else if (hint.boardAt) {
    box = addPoint(null, hint.boardAt.x, hint.boardAt.y, 0.5);
    spot ??= hint.boardAt;
  }

  const waitingForRouted = stage !== 'routed' && ((!!hint.waiver && !waived.length && !copperBox) || (!box && entities.some((e) => /^[tv]\d+$/.test(e))));

  if (!box) {
    if (hint.view === 'board' || waitingForRouted) {
      return {
        rect: null,
        refs: [...matchedRefs],
        netId,
        trackIds: [...trackIds],
        viaIds: [...viaIds],
        layers: [...layers],
        spot,
        area: areaRect,
        ...(waitingForRouted ? { needsRouted: true } : {}),
      };
    }
    return null;
  }

  return {
    rect: padBoardRect(toRect(box), board.outline),
    refs: [...matchedRefs],
    netId: copperBox ? null : netId,
    trackIds: [...trackIds],
    viaIds: [...viaIds],
    layers: [...layers],
    spot,
    area: areaRect,
    ...(waitingForRouted ? { needsRouted: true } : {}),
  };
}
