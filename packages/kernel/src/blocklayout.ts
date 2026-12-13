/**
 * Laying a board out block by block (a spike, 2026-12-12): the agent's view of one functional block
 * on the board (get_block) and placing a part by a pad instead of by coordinates (place_at).
 * See docs/design/layout-blocks.md.
 */
import { type BoardPad, type BoardPart, type BoardView, type Design, type EditOp, type OpResult, padHasPin } from '@4k7/schema';
import { keepPlacement, placedOf } from './board.ts';
import { orientationOf, place } from './boardops.ts';
import { boardCopy, closest, natCmp, queryError, reject, resolveComponent, resolvePins } from './doc.ts';
import { rotate } from './placer.ts';

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

type Block = NonNullable<Design['description']>['blocks'][number];

/** A functional block by its title, as place_block and a room find it: exactly, else whatever the case. */
export function findBlock(d: Design, title: string): Block | undefined {
  const blocks = d.description?.blocks ?? [];
  return blocks.find((b) => b.title === title) ?? blocks.find((b) => b.title.toLowerCase() === title.toLowerCase());
}

/** A pad of a part by number or pin name. */
function padOfPart(d: Design, part: BoardPart, ref: string, key: string): BoardPad | undefined {
  const k = key.toUpperCase();
  let pad = part.pads.find((p) => p.number.toUpperCase() === k) ?? part.pads.find((p) => padHasPin(p, k));
  if (!pad) {
    try {
      const pins = resolvePins(d, `${ref}.${key}`).map((h) => h.pin.number);
      pad = part.pads.find((p) => pins.some((n) => padHasPin(p, n)));
    } catch {
      /* no such pin: the caller says so */
    }
  }
  return pad;
}

const DIRS = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] } as const;
type Dir = keyof typeof DIRS;

/** The side of its part a pad is on: the courtyard edge it is nearest to. */
function outward(part: BoardPart, pad: BoardPad): Dir {
  const c = part.courtyard;
  const d: [Dir, number][] = [
    ['left', pad.x - c.x],
    ['right', c.x + c.w - pad.x],
    ['up', pad.y - c.y],
    ['down', c.y + c.h - pad.y],
  ];
  return d.sort((a, b) => a[1] - b[1])[0]![0];
}

/** Two courtyards overlap (touching is fine). */
const overlap = (a: BoardPart, b: BoardPart) =>
  a.courtyard.x < b.courtyard.x + b.courtyard.w - 1e-6 && b.courtyard.x < a.courtyard.x + a.courtyard.w - 1e-6 && a.courtyard.y < b.courtyard.y + b.courtyard.h - 1e-6 && b.courtyard.y < a.courtyard.y + a.courtyard.h - 1e-6;

const collide = (a: BoardPart, b: BoardPart) => a.side === b.side || a.pads.some((p) => p.drill) || b.pads.some((p) => p.drill);

/**
 * place_at: a part by a pad. Its pad `pad` faces the pad `at`, `gap_mm` between their copper, in
 * direction `dir` from that pad, the two in line; the part is turned so the rest of it points away.
 * Then placed as place does.
 */
export function placeAt(d: Design, op: Extract<EditOp, { op: 'place_at' }>, by: 'user' | 'agent' = 'agent'): OpResult {
  const comp = resolveComponent(d, op.ref);
  if (!d.board?.placement) keepPlacement(d);
  const now = placedOf(d);
  const me = now.parts.find((p) => p.componentId === comp.id);
  if (!me) reject({ code: 'BOARD_INVALID', message: `${comp.refdes} is not on the board.` });
  const dot = op.at.lastIndexOf('.');
  if (dot <= 0) reject({ code: 'PIN_UNKNOWN', message: `"${op.at}" is not a pad: use "<refdes>.<pad>", e.g. "U1.3".` });
  const host = resolveComponent(d, op.at.slice(0, dot));
  const hostPart = now.parts.find((p) => p.componentId === host.id);
  if (!hostPart) reject({ code: 'BOARD_INVALID', message: `${host.refdes} is not on the board.` });
  if (host.id === comp.id) reject({ code: 'INVALID_OP', message: `${comp.refdes} cannot stand by its own pad.` });
  const target = padOfPart(d, hostPart!, host.refdes, op.at.slice(dot + 1));
  if (!target) reject({ code: 'PIN_UNKNOWN', message: `${host.refdes} has no pad "${op.at.slice(dot + 1)}".`, candidates: hostPart!.pads.map((p) => `${host.refdes}.${p.number}`).slice(0, 40) });
  let mine: BoardPad | undefined;
  if (op.pad) {
    mine = padOfPart(d, me!, comp.refdes, op.pad);
    if (!mine) reject({ code: 'PIN_UNKNOWN', message: `${comp.refdes} has no pad "${op.pad}".`, candidates: me!.pads.map((p) => p.number) });
  } else {
    const shared = me!.pads.filter((p) => p.netId && p.netId === target!.netId);
    if (shared.length !== 1) {
      reject({
        code: 'INVALID_OP',
        message: shared.length ? `${comp.refdes} has ${shared.length} pads on that net (${shared.map((p) => p.number).join(', ')}): say which with pad.` : `${comp.refdes} has no pad on the net of ${op.at}: say which of its pads faces it with pad.`,
        candidates: me!.pads.map((p) => p.number),
      });
    }
    mine = shared[0];
  }
  const dir: Dir = !op.dir || op.dir === 'out' ? outward(hostPart!, target!) : op.dir;
  const [ux, uy] = DIRS[dir];
  // the part's pads about its centre at rot 0, on the side it will stand on
  const flip = !!op.side && op.side !== me!.side;
  const base = (p: BoardPad): [number, number] => {
    const [x, y] = rotate(p.x - me!.x, p.y - me!.y, (360 - me!.rot) % 360);
    return [flip ? -x : x, y];
  };
  const b = base(mine!);
  const size = (rot: number): [number, number] => ((((rot - me!.rot) % 180) + 180) % 180 ? [mine!.h, mine!.w] : [mine!.w, mine!.h]);
  // the turn: the pad named nearest the pad it stands by (its offset from the centre points back at it)
  const rots = op.rot !== undefined ? [op.rot] : [me!.rot, 0, 90, 180, 270];
  let rot = rots[0]!;
  let best = -Infinity;
  for (const cand of rots) {
    const [ox, oy] = rotate(b[0], b[1], cand);
    const score = -(ox * ux + oy * uy) - 0.5 * Math.abs(ox * uy - oy * ux);
    if (score > best + 1e-9) {
      best = score;
      rot = cand;
    }
  }
  const [ox, oy] = rotate(b[0], b[1], rot);
  const [mw, mh] = size(rot);
  const ext = (w: number, h: number) => (ux ? w / 2 : h / 2);
  // without a gap: as close as the two courtyards allow (touching), the pads at least 0.2 mm apart
  let gap = op.gap_mm;
  if (gap === undefined) {
    // my courtyard about my centre at the new turn, and how far it reaches back towards the pad
    const c = me!.courtyard;
    const corners = ([[c.x, c.y], [c.x + c.w, c.y + c.h]] as const).map(([cx, cy]) => {
      const [bx, by] = rotate(cx - me!.x, cy - me!.y, (360 - me!.rot) % 360);
      return rotate(flip ? -bx : bx, by, rot);
    });
    const back = Math.max(...corners.map(([cx, cy]) => -((cx - ox) * ux + (cy - oy) * uy))); // from my pad's centre, against dir
    const hc = hostPart!.courtyard;
    const front = ux > 0 ? hc.x + hc.w - target!.x : ux < 0 ? target!.x - hc.x : uy > 0 ? hc.y + hc.h - target!.y : target!.y - hc.y; // from the pad's centre to its part's courtyard edge, along dir
    gap = Math.max(0.2, r2(front + back - ext(target!.w, target!.h) - ext(mw, mh)));
  }
  const reach = ext(target!.w, target!.h) + gap + ext(mw, mh);
  // sideways: to the right for up and down, down for left and right
  const [px, py] = ux ? [0, 1] : [1, 0];
  const along = op.along_mm ?? 0;
  const padX = target!.x + ux * reach + px * along;
  const padY = target!.y + uy * reach + py * along;
  const x = r3(padX - ox);
  const y = r3(padY - oy);
  const placed = place(d, { op: 'place', ref: comp.refdes, x_mm: x, y_mm: y, rot: rot as 0 | 90 | 180 | 270, ...(op.side && { side: op.side }) }, by);
  const after = placedOf(d);
  const stands = after.parts.find((p) => p.componentId === comp.id)!;
  const over = after.parts.filter((p) => p !== stands && collide(p, stands) && overlap(p, stands)).map((p) => p.refdes);
  const moved = Math.hypot(stands.x - x, stands.y - y) > 0.01 ? `; the placer nudged it to (${r3(stands.x)}, ${r3(stands.y)})` : '';
  const net = mine!.netId ? ` (${d.nets[mine!.netId]?.name ?? mine!.netId})` : '';
  const word = dir === 'up' ? 'above' : dir === 'down' ? 'below' : `to the ${dir} of`;
  return {
    op: 'place_at',
    effect:
      `${placed.effect}: its pad ${mine!.number}${net} ${gap} mm ${word} ${host.refdes}.${target!.number}${along ? `, ${along} mm off the line` : ''}${moved}` +
      (over.length ? `; its courtyard overlaps ${over.join(', ')}: move it (another dir, along_mm, a larger gap) or them` : ''),
    ids: placed.ids ?? [],
  };
}

/* -------------------------------- get_block ------------------------------- */

/** Length of the shortest tree joining the points (mm). */
function treeLength(pts: [number, number][]): number {
  if (pts.length < 2) return 0;
  const inTree = new Array<boolean>(pts.length).fill(false);
  const dist = new Array<number>(pts.length).fill(Infinity);
  dist[0] = 0;
  let total = 0;
  for (let n = 0; n < pts.length; n++) {
    let i = -1;
    for (let j = 0; j < pts.length; j++) if (!inTree[j] && (i < 0 || dist[j]! < dist[i]!)) i = j;
    inTree[i] = true;
    total += dist[i]!;
    for (let j = 0; j < pts.length; j++) {
      if (inTree[j]) continue;
      const v = Math.hypot(pts[i]![0] - pts[j]![0], pts[i]![1] - pts[j]![1]);
      if (v < dist[j]!) dist[j] = v;
    }
  }
  return total;
}

/** The rows of parked parts: the gaps between two parts, two blocks and two rows, from the board to the first row, the least row width, and how far round a part its vias go with it (mm). */
const PARK = { part: 0.6, block: 3, row: 1, board: 5, minWidth: 40, via: 0.5 };

/**
 * park: parts off the board, in rows below the outline (a block's parts together, the largest
 * first), where they are in nobody's way until they are placed. Only on drawn copper: there the
 * placement is frozen, so a part stays where it is stored, beside the board too. Without `refs` a
 * new layout: every part that is not locked, and all drawn copper. With `refs` those parts: their
 * placement choices go (a choice of another part kept relative to one of them becomes a spot on the
 * board), and so do the drawn tracks that end on their pads and the vias of their nets right at
 * them. See docs/design/layout.md §18.
 */
export function park(d: Design, op: Extract<EditOp, { op: 'park' }>): OpResult {
  if (!d.board?.drawn) reject({ code: 'BOARD_INVALID', message: 'park needs drawn copper: parts beside the board stay there only while nothing but you moves a part. Switch first: set_copper_mode mode "drawn" (keep: false for a new layout).' });
  keepPlacement(d); // what is shown now is what is stored
  const now = placedOf(d);
  const real = now.parts.filter((p) => !p.componentId.startsWith('hole:'));
  const locked: string[] = [];
  let take: BoardPart[];
  if (op.refs) {
    take = [];
    for (const ref of op.refs) {
      const comp = resolveComponent(d, ref);
      const part = real.find((p) => p.componentId === comp.id);
      if (!part) reject({ code: 'BOARD_INVALID', message: `${comp.refdes} is not on the board.` });
      if (part!.locked) locked.push(part!.refdes);
      else if (!take.includes(part!)) take.push(part!);
    }
  } else take = real.filter((p) => !p.locked && !p.parked); // a new layout: only what is locked stays
  const ids = new Set(take.map((p) => p.componentId));
  if (!ids.size && (op.refs || !(d.board!.drawn!.tracks.length + d.board!.drawn!.vias.length))) return { op: 'park', effect: `nothing to take off the board${locked.length ? `: ${locked.join(', ')} ${locked.length === 1 ? 'is' : 'are'} locked` : ''}`, ids: [] };

  // the rows: every parked part, those parked before too, so the rows stay closed up
  const blocks = d.description?.blocks ?? [];
  const blockOf = (p: BoardPart) => blocks.findIndex((b) => b.components.includes(p.componentId));
  const rows = [...take, ...real.filter((p) => p.parked && !ids.has(p.componentId))].sort((a, z) => {
    const [ba, bz] = [blockOf(a), blockOf(z)].map((i) => (i < 0 ? blocks.length : i)) as [number, number];
    return ba - bz || z.courtyard.w * z.courtyard.h - a.courtyard.w * a.courtyard.h || natCmp(a.refdes, z.refdes);
  });
  const b = boardCopy(d);
  d.board = b;
  const placement = { outline: { ...b.placement!.outline }, parts: { ...b.placement!.parts } };
  const width = Math.max(now.outline.w, PARK.minWidth);
  let x = 0;
  let y = now.outline.h + PARK.board;
  let rowH = 0;
  let last = -2;
  for (const p of rows) {
    const c = p.courtyard;
    const blk = blockOf(p);
    if (last !== -2 && blk !== last) x += PARK.block - PARK.part;
    last = blk;
    if (x > 0 && x + c.w > width) {
      x = 0;
      y += rowH + PARK.row;
      rowH = 0;
    }
    placement.parts[p.componentId] = { x: r3(x + p.x - c.x), y: r3(y + p.y - c.y), rot: p.rot };
    x += c.w + PARK.part;
    rowH = Math.max(rowH, c.h);
  }
  b.placement = placement;

  // their choices go; a choice of a part that stays, kept relative to one of them, becomes a spot on the board
  let choices = 0;
  for (const k of Object.values(d.ledger)) {
    if (k.kind !== 'position') continue;
    if (k.a && ids.has(k.a)) {
      delete d.ledger[k.id];
      choices++;
    } else if (k.rel && ids.has(k.rel)) {
      const stands = now.parts.find((p) => p.componentId === k.a);
      delete k.rel;
      if (stands) Object.assign(k, { xMm: stands.x, yMm: stands.y, ...(k.rot !== undefined ? { rot: stands.rot } : {}) });
    }
  }
  // the tracks that end on their pads would be dragged off the board with them
  const tracks = b.drawn!.tracks.filter((t) => (t.from && ids.has(t.from.componentId)) || (t.to && ids.has(t.to.componentId)));
  // … and the vias of their nets right at them (a pad's way down to its plane) would be left over
  const at = (p: BoardPart, x: number, y: number) => x >= p.courtyard.x - PARK.via && y >= p.courtyard.y - PARK.via && x <= p.courtyard.x + p.courtyard.w + PARK.via && y <= p.courtyard.y + p.courtyard.h + PARK.via;
  const vias = b.drawn!.vias.filter((v) => take.some((p) => at(p, v.x, v.y) && p.pads.some((pad) => pad.netId === v.netId)));
  // a new layout (no parts named) starts without copper: what is left between parts that moved away means nothing
  const copper = op.refs ? 0 : b.drawn!.tracks.length + b.drawn!.vias.length;
  if (!op.refs) b.drawn = { ...b.drawn!, tracks: [], vias: [] };
  else if (tracks.length || vias.length) b.drawn = { ...b.drawn!, tracks: b.drawn!.tracks.filter((t) => !tracks.includes(t)), vias: b.drawn!.vias.filter((v) => !vias.includes(v)) };
  const refs = take.map((p) => p.refdes).sort(natCmp);
  const stay = op.refs ? [] : real.filter((p) => p.locked).map((p) => p.refdes).sort(natCmp);
  return {
    op: 'park',
    effect:
      `${refs.length} part${refs.length === 1 ? '' : 's'} off the board, in rows below it (from y ${r2(now.outline.h + PARK.board)} mm): ${refs.slice(0, 12).join(', ')}${refs.length > 12 ? ` and ${refs.length - 12} more` : ''}` +
      `${choices ? `; ${choices} placement choice${choices === 1 ? '' : 's'} dropped` : ''}${!op.refs ? (copper ? `; all drawn copper erased (${copper} tracks and vias)` : '') : tracks.length || vias.length ? `; ${tracks.length} drawn track${tracks.length === 1 ? '' : 's'} on their pads and ${vias.length} via${vias.length === 1 ? '' : 's'} at them erased (other copper stays: get_copper)` : ''}` +
      `${locked.length ? `; ${locked.join(', ')} ${locked.length === 1 ? 'is' : 'are'} locked and stay${locked.length === 1 ? 's' : ''}` : ''}${stay.length ? `; locked, so still on the board: ${stay.slice(0, 20).join(', ')}${stay.length > 20 ? ` and ${stay.length - 20} more` : ''}` : ''}` +
      '. Each comes onto the board when you place it (place, place_at); DRC.NOT_PLACED lists what is still off it',
    ids: take.map((p) => p.componentId),
  };
}

const trackLength = (pts: number[]) => {
  let s = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) s += Math.hypot(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!);
  return s;
};

const placedBy = (p: BoardPart) => (p.parked ? 'not placed' : p.locked ? `locked${p.by ? ` by the ${p.by}` : ''}` : !p.intent ? 'auto' : (p.by ?? 'user'));

interface Extent {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function boxOf(parts: BoardPart[]): Extent | null {
  if (!parts.length) return null;
  return {
    x0: Math.min(...parts.map((p) => p.courtyard.x)),
    y0: Math.min(...parts.map((p) => p.courtyard.y)),
    x1: Math.max(...parts.map((p) => p.courtyard.x + p.courtyard.w)),
    y1: Math.max(...parts.map((p) => p.courtyard.y + p.courtyard.h)),
  };
}

const boxText = (e: Extent | null) => (e ? [r2(e.x0), r2(e.y0), r2(e.x1), r2(e.y1)] : null);

/**
 * get_block: one functional block on the board as the agent needs it to place and route it, or
 * (no block named) every block with where it stands and how far it is.
 */
export function blockView(d: Design, board: BoardView, q: { block?: string | undefined; pads?: boolean | undefined }): unknown {
  const blocks = d.description?.blocks ?? [];
  if (!blocks.length) return queryError('The design has no functional blocks yet: group its parts with design_edit describe blocks first.', 'REF_UNKNOWN', []);
  const partOf = new Map(board.parts.map((p) => [p.componentId, p]));
  const blockOfComp = new Map<string, string>();
  for (const b of blocks) for (const id of b.components) blockOfComp.set(id, b.title);
  const padRef = new Map<BoardPad, string>();
  const padPart = new Map<BoardPad, BoardPart>();
  for (const p of board.parts) for (const pad of p.pads) (padRef.set(pad, `${p.refdes}.${pad.number}`), padPart.set(pad, p));
  const byRef = new Map(board.parts.map((p) => [p.refdes, p]));
  const netName = (id: string) => board.netNames[id] ?? d.nets[id]?.name ?? id;
  const blockOfRef = (pin: string) => {
    const part = byRef.get(pin.slice(0, pin.lastIndexOf('.')));
    return part ? blockOfComp.get(part.componentId) : undefined;
  };
  const rooms = new Map<string, Extent>();
  for (const k of Object.values(d.ledger)) if (k.kind === 'room' && k.key && k.xMm !== undefined && k.yMm !== undefined && k.wMm !== undefined && k.hMm !== undefined) rooms.set(k.key, { x0: k.xMm, y0: k.yMm, x1: k.xMm + k.wMm, y1: k.yMm + k.hMm });
  const drawn = !!board.drawn;

  if (!q.block) {
    return {
      board_mm: [board.outline.w, board.outline.h],
      copper: drawn ? 'drawn by you' : "the router's",
      blocks: blocks.map((b) => {
        const parts = b.components.flatMap((id) => (partOf.has(id) ? [partOf.get(id)!] : []));
        const mine = new Set(parts.map((p) => p.refdes));
        const refOf = (pin: string) => pin.slice(0, pin.lastIndexOf('.'));
        let inside = 0;
        const to: Record<string, number> = {};
        for (const u of board.unrouted) {
          const a = mine.has(refOf(u.from));
          const z = mine.has(refOf(u.to));
          if (a && z) inside++;
          else if (a || z) {
            const other = blockOfRef(a ? u.to : u.from) ?? '(no block)';
            to[other] = (to[other] ?? 0) + 1;
          }
        }
        const nets = new Set(parts.flatMap((p) => p.pads.flatMap((pad) => (pad.netId ? [pad.netId] : []))));
        const links: Record<string, number> = {};
        for (const n of nets) {
          if (board.planes.some((pl) => pl.netId === n)) continue;
          const others = new Set(board.parts.filter((p) => !mine.has(p.refdes) && p.pads.some((pad) => pad.netId === n)).map((p) => blockOfComp.get(p.componentId) ?? '(no block)'));
          for (const o of others) links[o] = (links[o] ?? 0) + 1;
        }
        const room = rooms.get(b.title);
        return {
          block: b.title,
          parts: parts.length,
          box_mm: boxText(boxOf(parts.filter((p) => !p.parked))),
          ...(room ? { room_mm: boxText(room) } : {}),
          placed_by: Object.fromEntries(['not placed', 'auto', 'agent', 'user', 'locked'].flatMap((w) => { const n = parts.filter((p) => placedBy(p).startsWith(w)).length; return n ? [[w, n]] : []; })),
          open_inside: inside,
          ...(Object.keys(to).length ? { open_to: to } : {}),
          ...(Object.keys(links).length ? { signal_nets_shared_with: links } : {}),
        };
      }),
      ...(board.parts.some((p) => !blockOfComp.has(p.componentId)) ? { not_in_a_block: board.parts.filter((p) => !blockOfComp.has(p.componentId)).map((p) => p.refdes) } : {}),
      note: 'box_mm: x0, y0, x1, y1 of the parts\' courtyards as they stand. open_inside: connections between two of its parts not made yet; open_to: those to other blocks. get_block with block gives one block in full.',
    };
  }

  const block = findBlock(d, q.block);
  if (!block) return queryError(`No block "${q.block}".`, 'REF_UNKNOWN', closest(q.block, blocks.map((b) => b.title)));
  const parts = block.components.flatMap((id) => (partOf.has(id) ? [partOf.get(id)!] : []));
  const mine = new Set(parts);
  // (parts not placed yet stand beside the board: neither in the block's box nor in anybody's way)
  const onBoard = parts.filter((p) => !p.parked);
  const box = boxOf(onBoard);
  const planeLayers = (netId: string) => board.planes.filter((pl) => pl.netId === netId).map((pl) => `${pl.layer}${pl.area ? ' (area)' : ''}`);

  // nets
  const netIds = [...new Set(parts.flatMap((p) => p.pads.flatMap((pad) => (pad.netId ? [pad.netId] : []))))];
  const openOf = new Map<string, { from: string; to: string }[]>();
  for (const u of board.unrouted) {
    if (!openOf.has(u.netId)) openOf.set(u.netId, []);
    openOf.get(u.netId)!.push({ from: u.from, to: u.to });
  }
  const nets = netIds
    .map((id) => {
      const pads = board.parts.flatMap((p) => p.pads.filter((pad) => pad.netId === id));
      const here = pads.filter((pad) => mine.has(padPart.get(pad)!));
      const away = pads.filter((pad) => !mine.has(padPart.get(pad)!));
      const planes = planeLayers(id);
      const open = openOf.get(id) ?? [];
      const attrs = d.nets[id]?.attrs ?? {};
      const notes = [attrs.maxCurrent ? `${attrs.maxCurrent} A` : '', attrs.trackWidth ? `${attrs.trackWidth} mm wide` : '', attrs.routeFirst ? 'critical (route_first)' : '', board.impedance?.some((v) => v.nets.includes(id)) ? 'impedance rule' : ''].filter(Boolean);
      const base = { net: netName(id), ...(notes.length ? { notes: notes.join(', ') } : {}) };
      if (planes.length) {
        // joined through its plane: each pad needs its way down (a via beside it), or lies on the layer
        const mineRef = new Set(here.map((pad) => padRef.get(pad)!));
        const ends = open.filter((u) => mineRef.has(u.from) || mineRef.has(u.to)).map((u) => `${u.from} → ${u.to}`);
        return { ...base, kind: 'plane', on: planes, pins: here.map((pad) => padRef.get(pad)!), ...(ends.length ? { open: ends } : { joined: true }) };
      }
      const tracks = board.tracks.filter((t) => t.netId === id);
      const vias = board.vias.filter((v) => v.netId === id).length;
      const copper = tracks.reduce((s, t) => s + trackLength(t.pts), 0);
      const direct = treeLength(pads.filter((pad) => !padPart.get(pad)!.parked).map((pad) => [pad.x, pad.y]));
      const closeBy = (pad: BoardPad) => (box ? Math.max(box.x0 - pad.x, 0, pad.x - box.x1) + Math.max(box.y0 - pad.y, 0, pad.y - box.y1) : 0);
      const elsewhere = [...away].sort((a, z) => closeBy(a) - closeBy(z));
      return {
        ...base,
        kind: away.length ? 'leaves' : 'inside',
        pins: here.map((pad) => padRef.get(pad)!),
        ...(away.length
          ? {
              elsewhere: elsewhere.slice(0, 5).map((pad) => ({ pin: padRef.get(pad)!, block: blockOfComp.get(padPart.get(pad)!.componentId) ?? null, at: [r3(pad.x), r3(pad.y)] })),
              ...(away.length > 5 ? { more_elsewhere: away.length - 5 } : {}),
            }
          : {}),
        direct_mm: r2(direct),
        ...(tracks.length || vias ? { copper_mm: r2(copper), vias, ...(open.length ? {} : { detour: direct > 0.5 ? r2(copper / direct) : 1 }) } : {}),
        ...(open.length ? { open: open.filter((u) => mine.has(byRef.get(u.from.slice(0, u.from.lastIndexOf('.')))!) || mine.has(byRef.get(u.to.slice(0, u.to.lastIndexOf('.')))!)).map((u) => `${u.from} → ${u.to}`) } : {}),
      };
    })
    .sort((a, z) => ['inside', 'leaves', 'plane'].indexOf(a.kind) - ['inside', 'leaves', 'plane'].indexOf(z.kind));

  // the other blocks' parts within 2 mm of one of its own
  const M = 2;
  const nearPart = (p: BoardPart) => onBoard.some((o) => p.courtyard.x < o.courtyard.x + o.courtyard.w + M && p.courtyard.x + p.courtyard.w > o.courtyard.x - M && p.courtyard.y < o.courtyard.y + o.courtyard.h + M && p.courtyard.y + p.courtyard.h > o.courtyard.y - M);
  const others = box
    ? board.parts
        .filter((p) => !mine.has(p) && !p.parked && nearPart(p))
        .map((p) => ({ ref: p.refdes, block: blockOfComp.get(p.componentId) ?? null, box_mm: [r2(p.courtyard.x), r2(p.courtyard.y), r2(p.courtyard.x + p.courtyard.w), r2(p.courtyard.y + p.courtyard.h)], ...(p.side === 'bottom' ? { side: 'bottom' } : {}) }))
    : [];
  const overlaps = onBoard.flatMap((p) => board.parts.filter((o) => o !== p && !o.parked && collide(o, p) && overlap(o, p) && (!mine.has(o) || o.refdes > p.refdes)).map((o) => `${p.refdes} and ${o.refdes}`));
  const refs = new Set(parts.map((p) => p.refdes));
  const touches = (e: string) => refs.has(e) || (e.includes('.') && refs.has(e.slice(0, e.lastIndexOf('.'))));
  const findings = board.diagnostics.filter((x) => !x.waivedBy && x.code !== 'DRC.UNROUTED' && x.severity !== 'info' && x.entities.some(touches));
  const room = rooms.get(block.title);
  const copperHere = box ? { tracks: board.tracks.filter((t) => t.pts.some((v, i) => i % 2 === 0 && v >= box.x0 && v <= box.x1 && t.pts[i + 1]! >= box.y0 && t.pts[i + 1]! <= box.y1)).length, vias: board.vias.filter((v) => v.x >= box.x0 && v.x <= box.x1 && v.y >= box.y0 && v.y <= box.y1).length } : { tracks: 0, vias: 0 };
  const padSize = (p: BoardPart) => {
    const count = new Map<string, number>();
    for (const pad of p.pads) count.set(`${r2(pad.w)}x${r2(pad.h)}`, (count.get(`${r2(pad.w)}x${r2(pad.h)}`) ?? 0) + 1);
    return [...count].sort((a, z) => z[1] - a[1])[0]?.[0];
  };
  return {
    block: block.title,
    about: block.text,
    box_mm: boxText(box),
    ...(room ? { room_mm: boxText(room) } : {}),
    board_mm: [board.outline.w, board.outline.h],
    parts: parts.map((p) => {
      const common = padSize(p);
      const orientation = orientationOf(d, board.parts, p);
      return {
        ref: p.refdes,
        value: p.value,
        pkg: p.pkg,
        ...(p.parked ? {} : { at: [r3(p.x), r3(p.y)] }),
        rot: p.rot,
        ...(p.side === 'bottom' ? { side: 'bottom' } : {}),
        size_mm: [r2(p.courtyard.w), r2(p.courtyard.h)],
        placed: placedBy(p),
        ...(orientation ? { orientation } : {}),
        ...(p.follows ? { serves: `${p.follows}${p.followsPin ? `.${p.followsPin}` : ''}${p.belongsDeclared ? '' : ' (guessed)'}` } : {}),
        ...(q.pads === false
          ? {}
          : {
              pad_mm: common,
              pads: Object.fromEntries(
                p.pads.map((pad) => [pad.number, p.parked ? [pad.netId ? netName(pad.netId) : null] : [pad.netId ? netName(pad.netId) : null, r3(pad.x), r3(pad.y), ...(`${r2(pad.w)}x${r2(pad.h)}` !== common ? [`${r2(pad.w)}x${r2(pad.h)}`] : []), ...(pad.drill ? ['hole'] : [])]]),
              ),
            }),
      };
    }),
    nets,
    copper_in_box: copperHere,
    ...(overlaps.length ? { overlapping: overlaps } : {}),
    ...(others.length ? { other_parts_here: others } : {}),
    ...(findings.length ? { findings: findings.slice(0, 15).map((x) => `${x.severity} ${x.code}: ${x.message}`), ...(findings.length > 15 ? { more_findings: findings.length - 15 } : {}) } : {}),
    note:
      'Coordinates in mm from the board\'s top-left corner, y down; pads: number → [net, x, y] (its size when not pad_mm; "hole": through-hole). A part "not placed" stands beside the board (park) and has no coordinates: place it. ' +
      'detour: copper_mm over direct_mm (the shortest tree through the net\'s pads): near 1 is a straight connection, above about 1.5 look whether a part turned or moved makes it straight. ' +
      'plane nets join through their plane: open lists the connections of the net not made yet that end in this block (one of the two pads still needs its way down).',
  };
}
