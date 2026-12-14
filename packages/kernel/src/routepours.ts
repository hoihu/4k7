/**
 * One pass of the router, its planes and pours (router.ts): where they will fill, on the grid and in
 * islands, for the router's own decisions (where a pad drops, what waits for the pour). It errs on
 * the narrow side: what joins here joins in the pour as it is made (pours.ts), which alone says
 * what the pours are and join. See docs/design/layout.md §20.
 */
import { cutoutBounds, holeToCopper, cutoutDistance, keepoutDistance, padCapsule, planeAreaGap, planeClearance, planeGoesRound, type BoardPad } from '@4k7/schema';
import { segDist } from './geom.ts';
import { POUR_MIN_WIDTH } from './pours.ts';
import { G, islandsOf, type PassGrid, type Plane } from './routegrid.ts';

export function passPours(grid: PassGrid) {
  const { input, pads, rules, W, H, N, layerIdx, netNum, numOf, padNet, padDist, shaped, inside, groupCells, tracks, vias, solidPads } = grid;
  /*
   * Planes and pours. Inner planes are dedicated to their net (no tracks there); pours on outer
   * layers fill what the tracks leave. Every group of a plane net that does not reach its plane
   * drops onto it (short track + via). Order: inner-plane drops → pour drop sites reserved →
   * signal routing → outer-pour drops → the pour net's remaining tracks → final areas (clear of
   * every via of other nets) → connectivity.
   */
  const planes = (input.planes ?? []).filter((pl) => layerIdx.has(pl.layer) && netNum.has(pl.netId));
  // a cell stands for a G × G square: keep its corners clear; and a disc of the pour's minimum width
  // fits round its centre, so cells side by side lie in one piece of the pour as it is made
  const margin = Math.max(G * 0.75, Math.max(POUR_MIN_WIDTH, input.pourMinWidth ?? 0) / 2);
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
    return { l, pnet, island, sizes, main, touched };
  };

  return { planes, margin, region };
}

export type PassPours = ReturnType<typeof passPours>;
