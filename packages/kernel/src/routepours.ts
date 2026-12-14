/**
 * One pass of the router, its planes and pours (router.ts): the areas they may fill on the grid, in
 * islands, and their exact geometry.
 */
import { boardPolygon, buttCorners, cutoutBounds, insidePolygon, trackPieces, type Track, holeToCopper, cutoutDistance, keepoutDistance, padCapsule, planeAreaGap, planeClearance, planeGoesRound, type BoardPad, type Via, type Zone, type ZoneAdd, type ZoneCut, type ZoneShape } from '@4k7/schema';
import { r3, segDist } from './geom.ts';
import { G, islandsOf, type PassGrid, type Plane } from './routegrid.ts';

export function passPours(grid: PassGrid) {
  const { input, pads, rules, W, H, N, layerIdx, netNum, numOf, padNet, padDist, cornerR, shaped, inside, groupCells, tracks, vias, solidPads } = grid;
  /*
   * Planes and pours. Inner planes are dedicated to their net (no tracks there); pours on outer
   * layers fill what the tracks leave. Every group of a plane net that does not reach its plane
   * drops onto it (short track + via). Order: inner-plane drops → pour drop sites reserved →
   * signal routing → outer-pour drops → the pour net's remaining tracks → final areas (clear of
   * every via of other nets) → connectivity.
   */
  const zones: Zone[] = [];
  const planes = (input.planes ?? []).filter((pl) => layerIdx.has(pl.layer) && netNum.has(pl.netId));
  const margin = G * 0.75; // a cell stands for a G × G square: keep its corners clear
  /*
   * The fab's distance from a plated hole's wall to other copper (inner layers: holeToCopperInner of a
   * via, pthToCopperInner of a component hole; outer: viaHoleToTrack / pthHoleToTrack; absent 0.25 mm,
   * as the file check). A plane's cut round another net's via or plated pad reaches at least this far
   * from the drill, even where its pad is smaller than the drill plus that and the clearance.
   */
  const hc = input.holeCopper ?? {};
  const toCopper = (pth: boolean, layer: string) => holeToCopper(hc, pth, layer.startsWith('In'));
  const viaReach = (v: { drill: number }, layer: string) => v.drill / 2 + toCopper(false, layer);
  /** A plated pad's hole as a capsule (a slot's, or a point for a round hole), grown by the fab's distance. */
  const holeOf = (p: BoardPad, layer: string) => {
    if (!p.drill || p.npth) return undefined;
    const c = p.slot ? padCapsule({ x: p.x, y: p.y, w: p.slot.w, h: p.slot.h }) : { ax: p.x, ay: p.y, bx: p.x, by: p.y, r: p.drill / 2 };
    return { ...c, r: c.r + toCopper(true, layer) };
  };
  /** A plane's distances as set_plane_style shaped it (never below the board's own). */
  const planeLook = (pl: Plane) => {
    const st = pl.style ?? {};
    const clear = planeClearance(rules.clearance, st);
    return {
      clear,
      edge: Math.max(rules.edgeClearance, st.edge ?? 0),
      thermal: st.thermal !== false,
      ring: Math.max(clear, 0.25),
      spoke: st.spoke ?? Math.min(0.4, Math.max(0.3, rules.track)),
    };
  };
  /** The gap round an area plane, to the plane it lies in. */
  const areaGap = (q: Plane) => planeAreaGap(rules.clearance, q.style);
  /** Whether `pl` goes round the area plane `q` on its layer (q lies on top, in pl's gap round it). */
  const goesRound = (pl: Plane, q: Plane) => planeGoesRound(planes, pl, q);
  const region = (pl: Plane) => {
    const l = layerIdx.get(pl.layer)!;
    const pnet = numOf(pl.netId);
    const ok = new Uint8Array(N);
    const look = planeLook(pl);
    const keep = look.edge + margin;
    // (cells inside the box round the outline by rows: this is millions of cells, for every pour)
    let [i0, i1] = [W, -1];
    for (let i = 0; i < W; i++) {
      if (i * G < keep || i * G > input.outline.w - keep) continue;
      i0 = Math.min(i0, i);
      i1 = i;
    }
    for (let j = 0; j < H && i0 <= i1; j++) {
      const y = j * G;
      if (y < keep || y > input.outline.h - keep) continue;
      if (!shaped) ok.fill(1, j * W + i0, j * W + i1 + 1);
      else for (let i = i0; i <= i1; i++) if (inside(i * G, y) >= keep) ok[j * W + i] = 1;
    }
    for (const c of input.cutouts ?? []) {
      const [x0, y0, x1, y1] = cutoutBounds(c);
      for (let j = Math.max(0, Math.floor((y0 - keep) / G)); j <= Math.min(H - 1, Math.ceil((y1 + keep) / G)); j++) {
        for (let i = Math.max(0, Math.floor((x0 - keep) / G)); i <= Math.min(W - 1, Math.ceil((x1 + keep) / G)); i++) if (cutoutDistance(c, i * G, j * G) < keep) ok[j * W + i] = 0;
      }
    }
    // keep-outs that hold pours off on this layer: no copper fill in them
    for (const ko of input.keepouts ?? []) {
      if (!ko.forbid.includes('pours') || !ko.layers.includes(pl.layer)) continue;
      const [x0, y0, x1, y1] = ko.bounds;
      for (let j = Math.max(0, Math.floor((y0 - margin) / G)); j <= Math.min(H - 1, Math.ceil((y1 + margin) / G)); j++) {
        for (let i = Math.max(0, Math.floor((x0 - margin) / G)); i <= Math.min(W - 1, Math.ceil((x1 + margin) / G)); i++) if (keepoutDistance(ko, i * G, j * G) < margin) ok[j * W + i] = 0;
      }
    }
    // split planes: an area plane only inside its rectangle; the layer's other planes round each
    // area on it, with the clearance
    for (const q of planes) {
      if (q !== pl && !goesRound(pl, q)) continue;
      if (q.layer !== pl.layer || !q.area) continue;
      const [a0, b0, a1, b1] = q.area;
      const grow = q === pl ? -margin : areaGap(q) + margin;
      let [ai0, ai1] = [W, -1];
      for (let i = 0; i < W; i++) {
        if (i * G < a0 - grow || i * G > a1 + grow) continue;
        ai0 = Math.min(ai0, i);
        ai1 = i;
      }
      for (let j = 0; j < H; j++) {
        const inRow = ai0 <= ai1 && j * G >= b0 - grow && j * G <= b1 + grow;
        const row = j * W;
        if (q === pl) {
          // only inside its rectangle
          if (!inRow) ok.fill(0, row, row + W);
          else {
            ok.fill(0, row, row + ai0);
            ok.fill(0, row + ai1 + 1, row + W);
          }
        } else if (inRow) ok.fill(0, row + ai0, row + ai1 + 1);
      }
    }
    const clearAround = (x0: number, y0: number, x1: number, y1: number, extra: number, dist: (x: number, y: number) => number) => {
      const reach = look.clear + extra + margin;
      for (let j = Math.max(0, Math.floor((y0 - reach) / G)); j <= Math.min(H - 1, Math.ceil((y1 + reach) / G)); j++) {
        for (let i = Math.max(0, Math.floor((x0 - reach) / G)); i <= Math.min(W - 1, Math.ceil((x1 + reach) / G)); i++) if (dist(i * G, j * G) < reach) ok[j * W + i] = 0;
      }
    };
    // (a line at a set impedance keeps its own gap, on the layers it runs on)
    const more = (netId: string | undefined) => (netId && input.pourGaps?.[netId] !== undefined && tracks.some((t) => t.netId === netId && t.layer === pl.layer) ? Math.max(0, input.pourGaps[netId] - look.clear) : 0);
    pads.forEach((p, idx) => {
      if (padNet[idx] === pnet) return;
      if (!p.drill && !p.layers.includes(pl.layer)) return;
      clearAround(p.x - p.w / 2, p.y - p.h / 2, p.x + p.w / 2, p.y + p.h / 2, more(p.netId), padDist(p));
      // (and the fab's distance from its hole's wall, where that reaches further)
      const h = holeOf(p, pl.layer);
      if (h && h.r > look.clear) clearAround(Math.min(h.ax, h.bx), Math.min(h.ay, h.by), Math.max(h.ax, h.bx), Math.max(h.ay, h.by), h.r - look.clear, segDist(h.ax, h.ay, h.bx, h.by));
    });
    for (const t of tracks) {
      if (t.netId === pl.netId || t.layer !== pl.layer) continue;
      for (let q = 0; q + 3 < t.pts.length; q += 2) {
        const [ax, ay, bx, by] = [t.pts[q]!, t.pts[q + 1]!, t.pts[q + 2]!, t.pts[q + 3]!];
        clearAround(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by), t.width / 2 + more(t.netId), segDist(ax, ay, bx, by));
      }
    }
    for (const v of vias) if (v.netId !== pl.netId) clearAround(v.x, v.y, v.x, v.y, Math.max(v.pad / 2 + more(v.netId), viaReach(v, pl.layer) - look.clear), (x, y) => Math.hypot(x - v.x, y - v.y));
    /*
     * Thermal reliefs where the plane meets its own pins: a clearance ring with four spokes (easier
     * to solder and to rework than a solid connection). Its own vias join it solid, as in KiCad: they
     * are not soldered, and a relief only thins the copper round the hole (docs/design/layout.md §5.1).
     */
    const okOthers = ok.slice(); // before the reliefs: where other nets allow copper
    const gap = look.ring;
    const spoke = look.spoke;
    const relief = (cx: number, cy: number, halfW: number, halfH: number, dist: (x: number, y: number) => number) => {
      const outer = gap + margin;
      for (let j = Math.max(0, Math.floor((cy - halfH - outer) / G)); j <= Math.min(H - 1, Math.ceil((cy + halfH + outer) / G)); j++) {
        for (let i = Math.max(0, Math.floor((cx - halfW - outer) / G)); i <= Math.min(W - 1, Math.ceil((cx + halfW + outer) / G)); i++) {
          const x = i * G;
          const y = j * G;
          const d = dist(x, y);
          if (d <= 0 || d >= outer) continue; // the pad itself stays; beyond the ring is plane
          if (Math.abs(x - cx) <= spoke / 2 || Math.abs(y - cy) <= spoke / 2) continue; // spokes
          ok[j * W + i] = 0;
        }
      }
    };
    // (joined solid: no reliefs)
    if (look.thermal) {
      pads.forEach((p, idx) => {
        if (padNet[idx] !== pnet || solidPads.has(idx) || !(p.drill || p.layers.includes(pl.layer))) return;
        relief(p.x, p.y, p.w / 2, p.h / 2, padDist(p));
      });
    }
    // islands (4-connected)
    const { island, sizes } = islandsOf(ok, W, H);
    // islands touched by the net's copper on this layer (pads, tracks) and by its vias
    const touched = new Set<number>();
    for (const [r, cells] of groupCells) {
      if (padNet[r] !== pnet) continue;
      for (const st of cells) if (Math.floor(st / N) === l && island[st % N]! >= 0) touched.add(island[st % N]!);
    }
    pads.forEach((p, idx) => {
      if (padNet[idx] !== pnet || !(p.drill || p.layers.includes(pl.layer))) return;
      const c = Math.round(p.x / G) + Math.round(p.y / G) * W;
      if (island[c]! >= 0) touched.add(island[c]!);
    });
    for (const v of vias) {
      if (v.netId !== pl.netId) continue;
      const c = Math.round(v.x / G) + Math.round(v.y / G) * W;
      if (island[c]! >= 0) touched.add(island[c]!);
    }
    const candidates = [...(touched.size ? touched : sizes.keys())];
    const main = candidates.sort((x, y) => sizes[y]! - sizes[x]! || x - y)[0];
    return { l, pnet, island, sizes, main, touched, okOthers };
  };

  /** Exact plane geometry: outline minus clearances, relief rings and dead islands, plus spokes. */
  const planeShape = (pl: Plane, rg: ReturnType<typeof region>, alive: Set<number>): ZoneShape => {
    const look = planeLook(pl);
    const c = look.clear;
    const e = look.edge;
    const cuts: ZoneShape['cuts'] = [];
    // split planes: the layer's other planes go round each area on it, with its gap
    for (const q of planes) {
      if (!goesRound(pl, q) || !q.area) continue;
      const g = areaGap(q);
      cuts.push({ k: 'rect', x: r3(q.area[0] - g), y: r3(q.area[1] - g), w: r3(q.area[2] - q.area[0] + 2 * g), h: r3(q.area[3] - q.area[1] + 2 * g) });
    }
    const adds: ZoneShape['adds'] = [];
    // (a line at a set impedance keeps its own gap, on the layers it runs on)
    const gapOf = (netId: string | undefined) => (netId && input.pourGaps?.[netId] !== undefined && tracks.some((t) => t.netId === netId && t.layer === pl.layer) ? Math.max(c, input.pourGaps[netId]) : c);
    pads.forEach((p, idx) => {
      if (padNet[idx] === rg.pnet || !(p.drill || p.layers.includes(pl.layer))) return;
      cuts.push(...padCuts(p, gapOf(p.netId), toCopper(true, pl.layer)));
    });
    for (const t of tracks) if (t.netId !== pl.netId && t.layer === pl.layer) cuts.push(...trackCuts(t, gapOf(t.netId)));
    for (const v of vias) if (v.netId !== pl.netId) cuts.push({ k: 'circle', x: v.x, y: v.y, d: r3(Math.max(v.pad + 2 * gapOf(v.netId), 2 * viaReach(v, pl.layer))) });
    // thermal reliefs round its own pads (not its vias): a ring cut, spokes back where no other net is in the way
    const gap = look.ring;
    const rings = new Set<ZoneCut>();
    const relieved: BoardPad[] = [];
    pads.forEach((p, idx) => {
      if (padNet[idx] !== rg.pnet || !(p.drill || p.layers.includes(pl.layer)) || !look.thermal || solidPads.has(idx)) return;
      let ring: ZoneCut;
      if (p.shape === 'round' && p.w === p.h) ring = { k: 'circle', x: p.x, y: p.y, d: r3(p.w + 2 * gap) };
      else if (p.shape === 'round') {
        const c = padCapsule(p); // an oval pad
        ring = { k: 'stroke', pts: [r3(c.ax), r3(c.ay), r3(c.bx), r3(c.by)], w: r3(2 * c.r + 2 * gap) };
      } else ring = { k: 'rect', x: r3(p.x - p.w / 2 - gap), y: r3(p.y - p.h / 2 - gap), w: r3(p.w + 2 * gap), h: r3(p.h + 2 * gap) };
      cuts.push(ring);
      rings.add(ring);
      relieved.push(p);
    });
    // milled cutouts and rounded board corners, with the edge clearance around them
    for (const co of input.cutouts ?? []) {
      const a = (co.angle * Math.PI) / 180;
      const along = (d: number) => [r3(co.x - (d / 2) * Math.cos(a)), r3(co.y - (d / 2) * Math.sin(a)), r3(co.x + (d / 2) * Math.cos(a)), r3(co.y + (d / 2) * Math.sin(a))];
      if (co.shape === 'circle') cuts.push({ k: 'circle', x: co.x, y: co.y, d: r3(co.w + 2 * e) });
      else if (co.shape === 'slot') cuts.push({ k: 'stroke', pts: along(Math.max(0, co.w - co.h)), w: r3(co.h + 2 * e) });
      else if (co.angle % 90 === 0) {
        const [cw, ch] = co.angle % 180 === 0 ? [co.w, co.h] : [co.h, co.w];
        cuts.push({ k: 'rect', x: r3(co.x - cw / 2 - e), y: r3(co.y - ch / 2 - e), w: r3(cw + 2 * e), h: r3(ch + 2 * e) });
      } else cuts.push({ k: 'stroke', pts: along(co.w), w: r3(co.h + 2 * e) }); // turned: a covering oblong
    }
    // keep-outs that hold pours off: their area is cut out, exactly
    for (const ko of input.keepouts ?? []) if (ko.forbid.includes('pours') && ko.layers.includes(pl.layer)) cuts.push({ k: 'poly', pts: ko.poly.map(r3) });
    // a rounded or free-form outline: the pour is clipped to it, and a band of the edge
    // clearance along it is cut
    let clip: number[] | undefined;
    if (shaped) {
      clip = boardPolygon({ outline: input.outline, cornerRadius: cornerR, shape: input.shape ?? null }).map(r3);
      cuts.push({ k: 'stroke', pts: [...clip, clip[0]!, clip[1]!], w: r3(2 * e) });
    }
    // islands that are not kept (no connection to the net): cut out with the clearance round them
    const kind = new Uint8Array(N);
    for (let c = 0; c < N; c++) {
      const isl = rg.island[c]!;
      if (isl >= 0) kind[c] = alive.has(isl) ? 1 : 2;
    }
    cuts.push(...deadIslandCuts(kind, W, H));
    const box: [number, number, number, number] = [e, e, r3(input.outline.w - e), r3(input.outline.h - e)];
    const outline: [number, number, number, number] = pl.area ? [r3(Math.max(box[0], pl.area[0])), r3(Math.max(box[1], pl.area[1])), r3(Math.min(box[2], pl.area[2])), r3(Math.min(box[3], pl.area[3]))] : box;
    if (pl.area && clip) {
      // a shaped board fills its clip polygon, not the outline rectangle: cut what lies outside the area
      const [x0, y0, x1, y1] = outline;
      const [W0, H0] = [input.outline.w, input.outline.h];
      for (const [x, y, w, h] of [[0, 0, W0, y0], [0, y1, W0, H0 - y1], [0, y0, x0, y1 - y0], [x1, y0, W0 - x1, y1 - y0]] as const) if (w > 0 && h > 0) cuts.push({ k: 'rect', x: r3(x), y: r3(y), w: r3(w), h: r3(h) });
    }
    /*
     * The spokes, once every cut is known: square-ended, one grid cell into the pour past the ring,
     * each kept where the grid has room for it along its middle and its whole copper lies in the
     * pour as the cuts other than the rings leave it (spokeClear). A round end, as spokes had up to
     * 0.7.0, reached half the spoke's width further, past a strip of pour narrower than that and
     * into another net's clearance (issues #495, #496). See docs/design/layout.md §5.1.
     */
    const others = cuts.filter((c) => !rings.has(c));
    const spokeW = look.spoke;
    for (const p of relieved) {
      const [x, y, hx, hy] = [p.x, p.y, p.w / 2, p.h / 2];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const x1 = x + dx * (hx + gap + G);
        const y1 = y + dy * (hy + gap + G);
        let clear = true;
        for (let t = 0; t <= 1.0001 && clear; t += 0.1) {
          const i = Math.round((x + (x1 - x) * t) / G);
          const j = Math.round((y + (y1 - y) * t) / G);
          if (Math.hypot((x1 - x) * t, (y1 - y) * t) <= Math.min(hx, hy)) continue; // on the pad itself
          if (i < 0 || j < 0 || i >= W || j >= H || !rg.okOthers[j * W + i]) clear = false;
        }
        const spoke: ZoneAdd = { pts: [r3(x), r3(y), r3(x1), r3(y1)], w: spokeW, square: true };
        if (clear && spokeClear(spoke, others, outline, clip)) adds.push(spoke);
      }
    }
    return { outline, ...(clip ? { clip } : {}), cuts, adds };
  };

  return { zones, planes, margin, region, planeShape };
}

export type PassPours = ReturnType<typeof passPours>;

/**
 * A plane's cuts round a pad of another net: the pad's shape grown by the gap `g` (an oval pad,
 * round a slotted hole or a USB-C shield pin, as the capsule it is: a circle of its narrow side left
 * both ends of the slot in the plane, shorting the pin's net to it), and its plated hole grown by
 * the fab's distance `toCopper` where that reaches past the pad's cut.
 */
export function padCuts(p: BoardPad, g: number, toCopper: number): ZoneCut[] {
  const out: ZoneCut[] = [];
  if (p.shape === 'round' && p.w === p.h) out.push({ k: 'circle', x: p.x, y: p.y, d: r3(p.w + 2 * g) });
  else if (p.shape === 'round') {
    const c = padCapsule(p);
    out.push({ k: 'stroke', pts: [r3(c.ax), r3(c.ay), r3(c.bx), r3(c.by)], w: r3(2 * c.r + 2 * g) });
  } else out.push({ k: 'rect', x: r3(p.x - p.w / 2 - g), y: r3(p.y - p.h / 2 - g), w: r3(p.w + 2 * g), h: r3(p.h + 2 * g) });
  if (p.drill && !p.npth) {
    const h = p.slot ? padCapsule({ x: p.x, y: p.y, w: p.slot.w, h: p.slot.h }) : { ax: p.x, ay: p.y, bx: p.x, by: p.y, r: p.drill / 2 };
    const r = h.r + toCopper;
    if (r > Math.min(p.w, p.h) / 2 + g + 1e-9) out.push(h.ax === h.bx && h.ay === h.by ? { k: 'circle', x: p.x, y: p.y, d: r3(2 * r) } : { k: 'stroke', pts: [r3(h.ax), r3(h.ay), r3(h.bx), r3(h.by)], w: r3(2 * r) });
  }
  return out;
}

/**
 * A plane's cuts round a track of another net: its copper as it is (trackPieces: a square end, a
 * taper's trapezoid, a filled polygon) grown by the gap `g`. A round-ended track is one stroke; a
 * shaped piece is the polygon itself and a stroke 2g wide round its outline, which together are
 * exactly the shape grown by g. See docs/design/layout.md.
 */
export function trackCuts(t: Pick<Track, 'pts' | 'width' | 'caps' | 'taper' | 'fill'>, g: number): ZoneCut[] {
  const grown = (c: number[]): ZoneCut[] => [
    { k: 'poly', pts: c },
    { k: 'stroke', pts: [...c, c[0]!, c[1]!], w: r3(2 * g) },
  ];
  if (t.fill) return grown(t.pts);
  const { round, butt, poly } = trackPieces(t);
  const out: ZoneCut[] = round.length ? [{ k: 'stroke', pts: round, w: r3(t.width + 2 * g) }] : [];
  for (const s of butt) out.push(...grown(buttCorners(s, t.width)));
  for (const c of poly) out.push(...grown(c));
  return out;
}

/** Whether cut `a` covers cut `b` (same centre and kind, at least as large; a rectangle round it). */
function covers(a: ZoneCut, b: ZoneCut): boolean {
  const e = 1e-6;
  if (a.k === 'circle' && b.k === 'circle') return Math.abs(a.x - b.x) < e && Math.abs(a.y - b.y) < e && a.d >= b.d - e;
  if (a.k === 'stroke' && b.k === 'stroke') return a.pts.length === b.pts.length && a.pts.every((v, i) => Math.abs(v - b.pts[i]!) < e) && a.w >= b.w - e;
  if (a.k === 'rect' && b.k === 'rect') return a.x <= b.x + e && a.y <= b.y + e && a.x + a.w >= b.x + b.w - e && a.y + a.h >= b.y + b.h - e;
  return false;
}

/** The parts of the rectangles `rects` (flat x, y, w, h) outside the box x0, y0, x1, y1. */
function rectsOutside(rects: number[], [x0, y0, x1, y1]: [number, number, number, number]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 3 < rects.length; i += 4) {
    const [x, y, w, h] = [rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!];
    if (x >= x1 || y >= y1 || x + w <= x0 || y + h <= y0) {
      out.push(x, y, w, h);
      continue;
    }
    const [ty0, ty1] = [Math.max(y, y0), Math.min(y + h, y1)];
    for (const [px, py, pw, ph] of [[x, y, w, ty0 - y], [x, ty1, w, y + h - ty1], [x, ty0, x0 - x, ty1 - ty0], [x1, ty0, x + w - x1, ty1 - ty0]] as const) if (pw > 1e-9 && ph > 1e-9) out.push(r3(px), r3(py), r3(pw), r3(ph));
  }
  return out;
}

/**
 * A design keeps its planes' shapes with its copper, under a key of the placement that holds the
 * parts' places and pads' nets but not the pads' shapes: set_footprint can widen a pad (a USB-C
 * shell's slotted pad, 1.0 → 1.1 mm) and the plane kept round it stayed cut for the old one, its
 * copper closer to the pad than the clearance. This cuts each plane again round every pad of another
 * net whose cut no longer covers it, as planeShape cuts it (the plane's clearance; the fab's distance
 * from a plated hole, `holeCopper`), and takes the fill's rectangles out of the box round that cut:
 * no routing again. A plane cut as it should be stays as it is. See docs/design/layout.md.
 */
export function padCutsNow(zones: Zone[], pads: BoardPad[], planes: Plane[], clearance: number, holeCopper?: Parameters<typeof holeToCopper>[0]): Zone[] {
  let changed = false;
  const out = zones.map((z) => {
    if (!z.shape) return z;
    const st = planes.find((pl) => pl.netId === z.netId && pl.layer === z.layer)?.style;
    const g = Math.max(clearance, st?.clearance ?? 0);
    const toCopper = holeToCopper(holeCopper, true, z.layer.startsWith('In'));
    let cuts: ZoneCut[] | null = null;
    let rects = z.rects;
    for (const p of pads) {
      if (p.netId === z.netId || !(p.drill || p.layers.includes(z.layer))) continue;
      const need = padCuts(p, g, toCopper).filter((n) => !z.shape!.cuts.some((c) => covers(c, n)));
      if (!need.length) continue;
      cuts ??= z.shape.cuts.slice();
      cuts.push(...need);
      // (the fill's rectangles, which the board's DRC measures, clear of the box round the cuts)
      let box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const n of need) {
        const b: [number, number, number, number] = n.k === 'circle' ? [n.x - n.d / 2, n.y - n.d / 2, n.x + n.d / 2, n.y + n.d / 2] : n.k === 'rect' ? [n.x, n.y, n.x + n.w, n.y + n.h] : n.k === 'stroke' ? [Math.min(n.pts[0]!, n.pts[2]!) - n.w / 2, Math.min(n.pts[1]!, n.pts[3]!) - n.w / 2, Math.max(n.pts[0]!, n.pts[2]!) + n.w / 2, Math.max(n.pts[1]!, n.pts[3]!) + n.w / 2] : box;
        box = [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])];
      }
      rects = rectsOutside(rects, box);
    }
    if (!cuts) return z;
    changed = true;
    return { ...z, rects, shape: { ...z.shape, cuts } };
  });
  return changed ? out : zones;
}

/** A dead island's cut as planes routed with 0.7.0 or earlier made it: one row of grid cells, grown by one cell. */
const oldDeadCut = (c: ZoneCut): c is Extract<ZoneCut, { k: 'rect' }> => {
  const grid = (v: number) => Math.abs(v / G - Math.round(v / G)) < 1e-6;
  return c.k === 'rect' && Math.abs(c.h - 2 * G) < 1e-6 && grid(c.x) && grid(c.y) && grid(c.w) && c.w > 1.5 * G;
};
const regrown = new WeakMap<Zone, Zone>();

/**
 * Planes routed with 0.7.0 or earlier cut their dead islands as rows of grid cells grown by one
 * cell, which left slivers of the exact shape's copper beside pads and along diagonal tracks (see
 * deadIslandCuts). A design keeps its planes' shapes with its copper, so this reads the dead cells
 * back from those cuts and the kept fill from `rects`, and cuts the islands again as planeShape now
 * does, when the board is built: no routing again. Other cuts stay as they were.
 */
export function regrowDeadCuts(zones: Zone[], outline: { w: number; h: number }): Zone[] {
  let changed = false;
  const out = zones.map((z) => {
    if (!z.shape?.cuts.some(oldDeadCut)) return z;
    changed = true;
    const done = regrown.get(z);
    if (done) return done;
    const old = z.shape.cuts.filter(oldDeadCut);
    // (the grid the plane was filled on: as big as the board, and as the copper kept, should the outline have changed since)
    let [W, H] = [Math.ceil(outline.w / G) + 1, Math.ceil(outline.h / G) + 1];
    for (let q = 0; q + 3 < z.rects.length; q += 4) [W, H] = [Math.max(W, Math.round((z.rects[q]! + z.rects[q + 2]!) / G) + 2), Math.max(H, Math.round((z.rects[q + 1]! + z.rects[q + 3]!) / G) + 2)];
    for (const c of old) [W, H] = [Math.max(W, Math.round((c.x + c.w) / G) + 1), Math.max(H, Math.round(c.y / G) + 2)];
    const kind = new Uint8Array(W * H);
    for (let q = 0; q + 3 < z.rects.length; q += 4) {
      const [i0, j0] = [Math.round((z.rects[q]! + G / 2) / G), Math.round((z.rects[q + 1]! + G / 2) / G)];
      const [n, m] = [Math.round(z.rects[q + 2]! / G), Math.round(z.rects[q + 3]! / G)];
      for (let j = Math.max(0, j0); j < Math.min(H, j0 + m); j++) kind.fill(1, j * W + Math.max(0, i0), j * W + Math.min(W, i0 + n));
    }
    for (const c of old) {
      // (cells start … end - 1 of row j were cut from x = start·G − G to end·G, y = j·G − G to j·G + G)
      const [start, j, n] = [Math.round(c.x / G) + 1, Math.round(c.y / G) + 1, Math.round(c.w / G) - 1];
      if (j < 0 || j >= H) continue;
      for (let i = Math.max(0, start); i < Math.min(W, start + n); i++) if (!kind[j * W + i]) kind[j * W + i] = 2;
    }
    const next = { ...z, shape: { ...z.shape, cuts: [...z.shape.cuts.filter((c) => !oldDeadCut(c)), ...deadIslandCuts(kind, W, H)] } };
    regrown.set(z, next);
    return next;
  });
  return changed ? out : zones;
}

/** A spoke's copper as a box x0, y0, x1, y1 (spokes run along x or y). */
function spokeBox(a: ZoneAdd): [number, number, number, number] {
  const [x0, y0, x1, y1] = a.pts as [number, number, number, number];
  const r = a.w / 2;
  const [ex, ey] = a.square ? [0, 0] : [r, r]; // (a round end reaches half the width past its point)
  return Math.abs(y1 - y0) < 1e-9 ? [Math.min(x0, x1) - ex, y0 - r, Math.max(x0, x1) + ex, y0 + r] : [x0 - r, Math.min(y0, y1) - ey, x0 + r, Math.max(y0, y1) + ey];
}

/** How far a point is from a box (0 inside). */
const boxDist = (b: readonly number[], x: number, y: number) => Math.hypot(Math.max(b[0]! - x, 0, x - b[2]!), Math.max(b[1]! - y, 0, y - b[3]!));

/** How far a segment is from a box (0 where it passes through it). */
function segBoxDist(b: readonly number[], ax: number, ay: number, bx: number, by: number): number {
  // (Liang–Barsky: whether some of the segment lies in the box)
  let [t0, t1] = [0, 1];
  let inside = true;
  for (const [q, d] of [[ax - bx, ax - b[0]!], [bx - ax, b[2]! - ax], [ay - by, ay - b[1]!], [by - ay, b[3]! - ay]] as const) {
    if (Math.abs(q) < 1e-12) {
      if (d < 0) inside = false;
      continue;
    }
    const u = d / q;
    if (q < 0) t0 = Math.max(t0, u);
    else t1 = Math.min(t1, u);
  }
  if (inside && t0 <= t1) return 0;
  const seg = (px: number, py: number) => segDist(ax, ay, bx, by)(px, py);
  return Math.min(boxDist(b, ax, ay), boxDist(b, bx, by), seg(b[0]!, b[1]!), seg(b[2]!, b[1]!), seg(b[2]!, b[3]!), seg(b[0]!, b[3]!));
}

/** Whether a cut takes copper out of the inside of box `b` (touching its edge is not). */
function cutsInto(b: readonly number[], c: ZoneCut): boolean {
  const e = 1e-6;
  if (c.k === 'circle') return boxDist(b, c.x, c.y) < c.d / 2 - e;
  if (c.k === 'rect') return b[0]! < c.x + c.w - e && b[2]! > c.x + e && b[1]! < c.y + c.h - e && b[3]! > c.y + e;
  if (c.k === 'stroke') {
    if (c.pts.length === 2) return boxDist(b, c.pts[0]!, c.pts[1]!) < c.w / 2 - e;
    for (let i = 0; i + 3 < c.pts.length; i += 2) if (segBoxDist(b, c.pts[i]!, c.pts[i + 1]!, c.pts[i + 2]!, c.pts[i + 3]!) < c.w / 2 - e) return true;
    return false;
  }
  // a polygon: an edge through the box's inside, or the box wholly in it
  const inner = [b[0]! + e, b[1]! + e, b[2]! - e, b[3]! - e];
  const n = c.pts.length;
  for (let i = 0; i + 1 < n; i += 2) if (segBoxDist(inner, c.pts[i]!, c.pts[i + 1]!, c.pts[(i + 2) % n]!, c.pts[(i + 3) % n]!) === 0) return true;
  return insidePolygon(c.pts, (b[0]! + b[2]!) / 2, (b[1]! + b[3]!) / 2) > e;
}

/**
 * Whether a thermal spoke's copper lies wholly in the pour: inside its outline (and clip polygon) and
 * clear of `cuts` (the pour's cuts other than the relief rings: other nets' copper with their
 * clearance, the edge, keep-outs, dead islands). Copper there is at the clearance from every other
 * net by the cuts' making, so no spoke reaches into a clearance band. See docs/design/layout.md §5.1.
 */
export function spokeClear(a: ZoneAdd, cuts: ZoneCut[], outline: readonly number[], clip?: number[]): boolean {
  const b = spokeBox(a);
  const e = 1e-6;
  if (b[0] < outline[0]! - e || b[1] < outline[1]! - e || b[2] > outline[2]! + e || b[3] > outline[3]! + e) return false;
  if (clip && [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].some(([x, y]) => insidePolygon(clip, x!, y!) < -e)) return false;
  return !cuts.some((c) => cutsInto(b, c));
}

const squared = new WeakMap<Zone, Zone>();

/**
 * Planes routed with 0.7.0 or earlier drew their relief spokes with round ends, half the spoke's
 * width past the pour's edge where the pour beyond the ring was narrower than that: into another
 * net's clearance (a 0603's GND spokes 0.06 mm from 0.127 mm tracks at a 0.127 mm clearance, issues
 * #495, #496). A design keeps its planes' shapes with its copper, so this squares their ends, as
 * planeShape now draws them, and drops a spoke whose copper still leaves the pour (spokeClear; a
 * relief ring is the cut centred on a pad of the plane's net), when the board is built: no routing
 * again. See docs/design/layout.md §5.1.
 */
export function squareSpokes(zones: Zone[], pads: BoardPad[]): Zone[] {
  let changed = false;
  const out = zones.map((z) => {
    const sh = z.shape;
    if (!sh?.adds.some((a) => !a.square)) return z;
    changed = true;
    const done = squared.get(z);
    if (done) return done;
    const own = pads.filter((p) => p.netId === z.netId);
    const at = (x: number, y: number) => own.some((p) => Math.abs(p.x - x) < 0.002 && Math.abs(p.y - y) < 0.002);
    const ring = (c: ZoneCut) => (c.k === 'circle' ? at(c.x, c.y) : c.k === 'rect' ? at(c.x + c.w / 2, c.y + c.h / 2) : c.k === 'stroke' && c.pts.length === 4 && at((c.pts[0]! + c.pts[2]!) / 2, (c.pts[1]! + c.pts[3]!) / 2));
    const others = sh.cuts.filter((c) => !ring(c));
    const adds = sh.adds.flatMap((a): ZoneAdd[] => {
      const along = a.pts.length === 4 && (Math.abs(a.pts[0]! - a.pts[2]!) < 1e-9 || Math.abs(a.pts[1]! - a.pts[3]!) < 1e-9);
      if (a.square || !along) return [a];
      const spoke: ZoneAdd = { pts: a.pts, w: a.w, square: true };
      return spokeClear(spoke, others, sh.outline, sh.clip) ? [spoke] : [];
    });
    const next = { ...z, shape: { ...sh, adds } };
    squared.set(z, next);
    return next;
  });
  return changed ? out : zones;
}

/** How far from the fill a cell of the clearance is still given to the nearest island, mm. */
const DEAD_REACH = 1;
/** How much each dead-island cut overlaps its neighbours, mm (abutting cuts leave a hairline when drawn). */
const DEAD_OVERLAP = 0.005;

/**
 * The cuts that take the pour islands left out of the fill (dead copper) out of the exact shape.
 * `kind` holds a plane's grid cells: 1 in the fill that is kept, 2 in a dead island, 0 no fill.
 *
 * The grid keeps its cells `margin` further from other copper than the exact shape does, so the
 * exact shape reaches past a dead island's cells into the band round it. Cutting only the cells left
 * strips of that band behind, along a pad (0.07 mm wide) or a diagonal track (a row of specks):
 * slivers of copper in the drawing and in the Gerbers. So every cell of the clearance nearer to a
 * dead island than to the kept fill (up to DEAD_REACH) is cut with it: the cut's edge then lies
 * between the two, inside the other copper's clearance, where the exact shape has no copper
 * anyway. A cell as near to both stays (copper kept rather than cut). See docs/design/layout.md §5.1.
 */
export function deadIslandCuts(kind: Uint8Array, W: number, H: number): ZoneCut[] {
  let [bi0, bi1, bj0, bj1] = [W, -1, H, -1];
  for (let c = 0; c < W * H; c++) {
    if (kind[c] !== 2) continue;
    const i = c % W;
    const j = (c - i) / W;
    bi0 = Math.min(bi0, i);
    bi1 = Math.max(bi1, i);
    bj0 = Math.min(bj0, j);
    bj1 = Math.max(bj1, j);
  }
  if (bi1 < 0) return [];
  const R = Math.round(DEAD_REACH / G);
  // the distance to the nearest filled cell and whose it is, in the dead islands' box grown by twice
  // the reach (a cell up to R out may have its nearest filled cell R further)
  const [x0, x1, y0, y1] = [Math.max(0, bi0 - 2 * R), Math.min(W - 1, bi1 + 2 * R), Math.max(0, bj0 - 2 * R), Math.min(H - 1, bj1 + 2 * R)];
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const dist = new Float32Array(w * h).fill(Infinity);
  const owner = new Uint8Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = kind[(j + y0) * W + i + x0]!;
      if (k) [dist[j * w + i], owner[j * w + i]] = [0, k];
    }
  }
  // two chamfer passes, 8 neighbours (1 and √2): near enough to the true distance for this
  const D = Math.SQRT2;
  const relax = (c: number, i: number, j: number, step: number) => {
    if (i < 0 || j < 0 || i >= w || j >= h) return;
    const n = j * w + i;
    const d = dist[n]! + step;
    // (a tie goes to the kept fill)
    if (d < dist[c]! - 1e-6 || (d < dist[c]! + 1e-6 && owner[n] === 1)) [dist[c], owner[c]] = [d, owner[n]!];
  };
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const c = j * w + i;
      relax(c, i - 1, j, 1);
      relax(c, i - 1, j - 1, D);
      relax(c, i, j - 1, 1);
      relax(c, i + 1, j - 1, D);
    }
  }
  for (let j = h - 1; j >= 0; j--) {
    for (let i = w - 1; i >= 0; i--) {
      const c = j * w + i;
      relax(c, i + 1, j, 1);
      relax(c, i + 1, j + 1, D);
      relax(c, i, j + 1, 1);
      relax(c, i - 1, j + 1, D);
    }
  }
  // the cells given to a dead island, as rectangles: runs of a row, joined down while the run repeats
  const cut = (i: number, j: number) => i >= bi0 - R && i <= bi1 + R && j >= bj0 - R && j <= bj1 + R && owner[(j - y0) * w + i - x0] === 2 && dist[(j - y0) * w + i - x0]! <= R;
  const out: ZoneCut[] = [];
  const e = DEAD_OVERLAP;
  const close = (o: { i0: number; i1: number; j0: number }, j: number) =>
    out.push({ k: 'rect', x: r3(o.i0 * G - G / 2 - e), y: r3(o.j0 * G - G / 2 - e), w: r3((o.i1 - o.i0) * G + 2 * e), h: r3((j - o.j0) * G + 2 * e) });
  let open = new Map<string, { i0: number; i1: number; j0: number }>();
  for (let j = Math.max(0, bj0 - R); j <= Math.min(H - 1, bj1 + R) + 1; j++) {
    const next = new Map<string, { i0: number; i1: number; j0: number }>();
    if (j <= Math.min(H - 1, bj1 + R)) {
      let start = -1;
      for (let i = Math.max(0, bi0 - R); i <= Math.min(W - 1, bi1 + R) + 1; i++) {
        const on = i <= Math.min(W - 1, bi1 + R) && cut(i, j);
        if (on && start < 0) start = i;
        if (!on && start >= 0) {
          const key = `${start}:${i}`;
          next.set(key, open.get(key) ?? { i0: start, i1: i, j0: j });
          start = -1;
        }
      }
    }
    for (const [key, o] of open) if (!next.has(key)) close(o, j);
    open = next;
  }
  return out;
}

/**
 * Planes routed before 0.6.1 cut a pad of another net that is round but longer one way (an oval
 * pad round a slotted hole: a USB-C shield pin) as a circle of its narrow side, so both ends of the
 * slot stayed in the plane and its net was shorted to the plane's. A design keeps its planes'
 * shapes with its copper, so this gives such a cut the pad's capsule, as planeShape now cuts it,
 * without routing again. The grid the plane was filled on already kept clear of the capsule, so the
 * plane loses no more than that cut.
 */
export function capsuleCuts(zones: Zone[], pads: BoardPad[]): Zone[] {
  const ovals = pads.filter((p) => p.shape === 'round' && p.w !== p.h);
  if (!ovals.length) return zones;
  let changed = false;
  const out = zones.map((z) => {
    if (!z.shape) return z;
    let cuts: ZoneCut[] | null = null;
    z.shape.cuts.forEach((c, i) => {
      if (c.k !== 'circle') return;
      const p = ovals.find((q) => Math.abs(q.x - c.x) < 1e-6 && Math.abs(q.y - c.y) < 1e-6 && q.netId !== z.netId && (q.drill || q.layers.includes(z.layer)));
      const gap = p ? (c.d - Math.min(p.w, p.h)) / 2 : -1;
      if (!p || gap < -1e-6) return;
      const k = padCapsule(p);
      cuts ??= z.shape!.cuts.slice();
      cuts[i] = { k: 'stroke', pts: [r3(k.ax), r3(k.ay), r3(k.bx), r3(k.by)], w: r3(2 * k.r + 2 * Math.max(0, gap)) };
    });
    if (!cuts) return z;
    changed = true;
    return { ...z, shape: { ...z.shape, cuts } };
  });
  return changed ? out : zones;
}

/**
 * Planes routed with 0.7.0 or earlier gave their own vias a thermal relief (a ring cut round the via, four
 * spokes back), which left a thin ring round the hole; planeShape joins them solid now, as KiCad
 * does. A design keeps its planes' shapes with its copper, so this takes that ring and its spokes out
 * of kept planes when the board is built: no routing again. Other nets' cuts stay as they were.
 */
export function solidVias(zones: Zone[], vias: Via[]): Zone[] {
  const at = (z: Zone, x: number, y: number) => vias.some((v) => v.netId === z.netId && Math.abs(v.x - x) < 1e-6 && Math.abs(v.y - y) < 1e-6);
  let changed = false;
  const out = zones.map((z) => {
    if (!z.shape) return z;
    const cuts = z.shape.cuts.filter((c) => c.k !== 'circle' || !at(z, c.x, c.y));
    const adds = z.shape.adds.filter((a) => !at(z, a.pts[0]!, a.pts[1]!));
    if (cuts.length === z.shape.cuts.length && adds.length === z.shape.adds.length) return z;
    changed = true;
    return { ...z, shape: { ...z.shape, cuts, adds } };
  });
  return changed ? out : zones;
}
