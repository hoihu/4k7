# Board layout: the agent arranges and routes

> Part of the [architecture](../ARCHITECTURE.md). Status: draft, 2026-10-13; built since, section by section (dated in each).
> The schematic counterpart is [schematic-drawing.md](schematic-drawing.md); the zoom-and-optimize button is [zoom-optimize.md](zoom-optimize.md).

## 1. Why

Three things from one session, 2026-10-13:

- **"Improve the zoomed-in area" got a question back.** The user had zoomed into a corner of the
  board and asked the agent to improve it. The agent could not tell which area: a chat message
  carried the selection but not the view. It offered four guesses (the MCU area, the buck, the USB
  corner, a schematic page). A tool that cannot see what the user is looking at makes the user
  describe it.
- **Routing stopped short of done.** The router ran up to 8 passes, gave up after the first pass
  that brought no improvement, and called the board routed with connections still open (8 of 230 on
  a 128-part, 2-layer board; 2 on 4 layers), well inside its 15 s budget. A board with one open
  connection does not work, so "88 of 91 nets" is not a result. The user's call: **the goal of
  routing is 100 %. It may take longer, but then show the user something while it works.**
- **The agent had levers on placement and none on routing.** Like the schematic before
  [schematic-drawing.md §2a](schematic-drawing.md), the agent should have the authority over the
  board that a layout engineer has: where parts go, how they are turned, how the copper runs. The
  user added: *the agent can rearrange and turn components while it optimizes the layout.*

## 2. The split

| | Agent | Kernel |
|---|---|---|
| Owns | The arrangement: where each part stands and how it is turned (`place`, `lock`), board size and layers, planes, which nets are wide, when to route, and what to change when routing leaves something open | The placer for parts nobody placed, the router, pours, DRC, the measures |
| Says it as | `place` (position constraint in the ledger), `set_board`, `set_plane`, `set_net track_mm`, `constrain near/layer`, `route` | `BoardView`: parts, copper, ratsnest, open connections with their blockers, placement measures, diagnostics |
| Checked by | The measures, the open connections, a picture (`get_board_image`), the DRC | Tests, benches (`packages/kernel/bench/`) |

Placement was already the agent's: a `position` constraint pins a part and the placer never moves
it (`placer.ts`, header). What changes is how it is told to use it (§4), what it can see (§3), and
that routing becomes a job the agent finishes, not a step it triggers (§5). Copper the agent draws
itself came later (§5.8–§5.10, §9).

## 3. Seeing what the user sees

Every chat message carries a `<view>` block (`packages/agent/src/view.ts`, `ViewInfo` in
`schema/scope.ts`): which view is open, and when the user has zoomed in, the area and the parts in
it.

```
<view kind="board" zoomed="yes">
zoomed in: x 12.3–31.8, y 4–19.5 mm (board coordinates, as place counts); get_board_image with area: true shows it
parts in view: C3 C4 R2 U1
cut by the edge: J1
</view>
```

The schematic gives the area per page in the coordinates `get_schematic` and `place_symbol` use
(mils from the paper's top-left corner). "This area", "here" and "what I see" refer to it; a
selection is more specific and wins. The view is captured when the message is sent, because the
agent may switch views while it works (`get_schematic_image` opens the schematic). Claude Code
driving the app from a terminal gets the live view from `get_context`.

`get_board_image` renders the 2D board as the user sees it (copper of every layer, pads, silkscreen,
the ratsnest of what is still open): the whole board, the user's area (`area: true`) or a region in
mm, e.g. round an open connection. It waits for routing, and for a frame only briefly (`nextFrame`
in app.svelte.ts): a hidden tab gets no frames, and a picture asked for then stood until the
agent's call timed out.

`get_board brief: true` (2026-12-11) answers with the DRC findings, the routing and the placement
measures only, for the check after an edit: on spiral2 (127 parts) the full answer is 31 000
characters, most of it the parts. A part's `belongs_to` lists the placer's guess only where it has
an effect, on a part placed automatically (it goes with that part when it moves); a part that was
placed or locked stays where it was put, and listing a guess for it misled (48 placed LEDs "belonging"
to the transistor on their rail). What `attach` declared is listed as before.

## 4. Arranging

The guide tells the agent the arrangement is its own, and what a good one is for routing: an IC's
small parts at the pins they serve, pads facing what they connect to, signal chains in order,
ratsnest lines not crossing where they need not. Three numbers on every board, before any routing
(`BoardView.measures`, `get_board` `placement_measures`):

- **ratsnest length** (mm) of the nets routed as tracks (nets on a dedicated inner plane left out),
- **ratsnest crossings**: pairs of ratsnest lines of different nets that cross,
- **congestion** (mm, §11): how much track the ratsnest wants above what the layers carry, cell
  by cell (and the worst cell's demand over its capacity).

Lower is better. Moving or turning a part and reading the numbers again tells the agent whether it
helped, before it spends a routing run on it. A move makes the routing out of date, so the board
worker only places (fast) until the next `route`.

**Test points** (`add_test_points { nets }`, 2026-11-21): one `generic:TP` per net (a bare 1.5 mm
round SMD pad, `padOnly`: out of the BOM, the pick-and-place and the 3D view), named TP<n>,
`TP_<net>` on the silkscreen in place of the refdes, attached (`belongs`) to the pin the net comes
from: an output pin, else the input connector, else the inductor or diode feeding it, else an IC.
`"rails"` is every supply net but ground (`isPowerNet`). A net with a test point already gets none.
The guide has the agent add them on the rails by default. `generic:TP_LOOP` is a through-hole
loop (a BOM part). Not yet: test points on the bottom side for a fixture, keeping them reachable
through an enclosure.

**Bring-up sheet** (`bringup.ts`, 2026-11-22): the design document's *Bring-up* section, for the
first board back from the fab. It reads the power tree (`get_power_tree`) and the test points:
the rails in power-up order (the rails no other rail feeds, those from a connector or battery
first, then down the tree breadth first), per rail its voltage, what makes it, and its test points
(refdes and `TP_<net>`) or, without one, the pin to probe (the one `add_test_points` would attach
to). For a rail that comes in from outside, the bench supply's current limit: 1.5 × the expected
draw, rounded up to 10 mA. The draw is the rail's stated loads plus what the rails it feeds draw
from it (a series part or a linear regulator passes their current; a switching regulator takes
Vout·Iout / (Vin·0.8)); a rail below without loads counts with its `max_current`; where neither
is known the limit is "unknown — start low", never a guessed number. Then the steps at the bench
in order: check each rail for a short to ground unpowered, power the inputs at that limit, check
each rail at its probe point. A design without supply rails has no such section. On a design of
several boards (2026-11-25) it is one sheet for the whole design, not of the board shown: the rails in
one power-up order across the boards (a rail fed over a mate after the rail that feeds it, as the
tree orders them), each rail and step labelled with its boards ("Check +3V3 (Main + LED board)"), each
test point or probe pin with its board, and each mate a rail crosses named with its connectors, the
source's side first, and the pin to check it at on the far board ("It reaches LED board through
J2↔J3 (1 pin): check it there too, at J3.1"). Labelling in one order was chosen over a section per
board: the order across boards is what matters at the bench, and a rail on two boards belongs to both.
The bench limit of an input rail covers every load of the rail and of the rails below it, on any
board. The document has a Board column then; a design of one board gets the sheet as before.
It is not an op:
the app asks the kernel for it when it builds the document (a `get_bring_up` query could follow).

## 5. Routing to completion

### 5.1 The router

`router.ts` keeps its structure (coarse corridor A*, fine A* on a 0.1 mm grid, 8 directions and vias,
pours last). Since 2026-12-14 the pours are made as polygons from the finished copper, not on the
grid (§20), a pass takes over the ways of the pass before that still hold (§21), and a track leaves
a fine-pitch pad on the pad's centre line (§22). What changed:

- **Negotiated congestion.** After a pass that leaves connections open, each open one is probed: the
  same search, with the other nets' tracks and vias passable at a price (pads, keep-outs and the
  edge still close the way). Along the probe's path, where it crosses copper of another net, every
  later pass pays a history cost (it only grows, as in PathFinder). The nets in the way learn to go
  round; the open connection is routed first next time. The best pass wins.
- **More passes.** Up to 40, stopping when one routes everything, when 8 in a row bring no
  improvement, or at the budget (90 s, was 15 s). The pass order no longer alternates with "longest
  first": a new order every pass undid what the history costs taught.
- **Neck-down.** A power net is drawn wide, narrowed only in a short neck into a pad too small for
  it (§5.7); a wide track that finds no way is tried again at the signal width. A width the user set
  for a net (`set_net track_mm`) is a requirement and never necked down to the signal width.
- **No vias in a pad ring** (issue #405, point 2). A part has a pad ring (QFN, QFP, BGA) where two
  or more pad centres lie on at least three edges of the box round its pad centres, away from the
  box's corners (an SOIC's end pins sit at the corners: two sides only). A via whose centre lies in
  the box round such a part's pad copper (the ring and the body inside it) costs `RING_VIA_COST`
  (10 mm of track) on top of the style's via, in the fine and the coarse search (`ringParts`,
  `ringCost`, routesearch.ts), so a signal leaves the ring outward and goes round; one that cannot
  (closed in on its layer) still gets its via there. Not charged: the nets of pads inside the ring
  (an exposed pad, a BGA's inner balls), a via the net has there already, and drops onto planes
  and stitching vias (no via steps of a search). Both copper modes route through the same search.
  Pads turned off 90° steps are not recognised as a ring. Not yet: routing a bus as parallel
  lanes (#405 point 1).
- **Square ends at a width change** (issue #381, first piece). A track's ends are round unless
  `Track.caps` says `square`: cut off square at the end point, so a wide track meeting a thinner one
  is a clean step, not a round bubble round the thinner one. `trackPieces` (schema) splits such a
  track into its round polyline and square-ended pieces (the last half width at a square end); the
  view, the 3D view, the Gerbers (a region per square end), KiCad (a filled `gr_poly` on the net) and
  `copperDrc` (a four-cornered shape, its corners measured) all draw that same copper. Set by
  `draw_track` (`cap`; by default square at an end meeting the end of a thinner track of its net,
  and the wider one's end where a thinner one is drawn to it), by the router on the wide piece of
  a laid connection (§5.8) where it necks into a pad, and by the router and the route helper on
  their own necks (`commit`, routetracks.ts: a wide piece meeting a thinner one of its path end to
  end on its layer, `squareSteps`). `edit_copper cap` sets both ends of drawn
  tracks in place (`square`, or `round`: no caps). The edge check (`edgeDrc`: the square end's
  outline) and the hole check (`holeCopperDrc`: its four-cornered piece) measure a square end as it
  is, and so does the join to pads (`trackTakesPad`, keep.ts: the round part within half the width,
  a square end or a taper as its shape, so a `draw_rect` ending short of a pad does not join it).
  Not yet: the route helper's track meeting the end of a thinner one drawn by hand (it joins
  copper along a track or by a via, rarely end to end). A pour is cut round another net's track by its true
  copper (`trackPaths`, pours.ts, §20: the round pieces as a stroke, a square end, a taper's
  trapezoid and a polygon each as the shape it is, grown by the clearance), so the pour
  comes as near a square end as the clearance allows, not round where the copper is not; the selected
  net's glow, the agent's focus glow and the current heat map draw the same shapes (`trackShape`,
  `glowShape`, apps/web).
- **Tapers at a width change** (issue #381). `Track.taper` (`{ end, mm, to }` per end) narrows a
  track over its last `mm` along its end piece from its width to `to`: `trackPieces` gives the
  trapezoid as a convex polygon (`poly`) and the track itself ends square where it begins; the
  view, the Gerbers (a region), KiCad (a filled `gr_poly` on the net, KiCad's tracks having one
  width), `copperDrc`, `edgeDrc` and the fab checks take that polygon. `draw_track taper_mm` and
  `edit_copper taper_mm` (`taperSteps`, geom.ts) set it on the widest track ending at a joint of
  their tracks' net and layer, narrowing to the next widest there; `edit_copper taper_mm 0` takes
  it away, a new width drops a taper it no longer narrows by. No default length: the agent gives it.
  The 3D view, the selected net's glow, the current heat map and a pour's cut round it (the
  trapezoid grown by the clearance) take that polygon too.
- **Into a pad narrower than the track** (issue #408). A 1.2 mm track drawn to the centre of a
  0.7 mm SOIC pad, its last piece at 45° (`bend`), ended in a wedge and a round end sticking out
  over the pad toward the next pin and the body. Now `draw_track` (`padEntry`, copperops.ts), where
  the track is wider than the pad's narrow side, brings it in straight
  along the pad's axis the way it comes from (the corner before it half the width off the pad).
  Where the pad is as wide as the track across that way, the track ends square at the centre; else
  it ends square at the pad's end, unanchored (`followParts` takes an end on a pad along), and a
  neck at the pad's narrow width, anchored, goes on to the centre. Left as given: `cap: "round"`, a
  given point inside the pad, a pad with a pad of its net beside it (a row of pins the track is
  meant to join). `DRC.PAD_OVERHANG` (`padOverhang`, drc.ts; a soft warning on drawn copper) names
  a drawn track whose copper sticks out beyond a pad it ends on, past the edge it comes in through
  (and past both edges where it comes in by a corner; the first 0.01 mm past that edge, `PAD_JOINT`,
  is the joint): track, pad and overhang. A round or oval pad is measured as its box, so a track as
  wide as its diameter on its centre line is no overhang.
- **No wider than the pad, by any amount** (issues #497, #498). The rule above held only where the
  track was wider than the pad by more than 0.1 mm a side. An RP2040 (QFN-56, 0.4 mm pitch, pads
  0.2 mm across) with +3V3 at 0.3 mm got the full 0.3 mm into each pad, 0.05 mm over each side
  toward the next pins, from `draw_track`, the route helper and the router alike, and 0.25 mm
  signal tracks did the same; the check was silent. The rule comes from the land pattern alone, no
  pitch or part: where a track meets a pad, it is at most as wide as the pad across the way it
  comes in. The only slack is `PAD_WIDTH_TOL` (drc.ts), 0.001 mm of width: sizes and coordinates
  are kept to the µm, and a 0.7 mm pad turned 90° is stored 0.699 mm wide, so a 0.7 mm track into
  it is as wide as the pad. `draw_track` necks by that rule (`padEntry`). The router and the route
  helper lay each path as before and then neck its ends (`neckEnds`, `neckToPad`, drc.ts; called
  by `commit`, routetracks.ts, and the laid connections, router.ts): an end piece wider than its
  pad stops square where its centre line crosses the pad's edge and goes on at the pad's narrow
  width to its end; one no wider than the pad across but whose round end would stick out of it is
  cut square there. The new copper lies inside the old, so every clearance holds as searched. The
  same exceptions as `padEntry`: a pad with a pad of its net beside it (`padInRow`) and a pad not
  on the piece's layer. A wide power track into a big pad is unchanged: only the last piece into a
  small pad gets narrower. Copper drawn or laid before stays as it is; `DRC.PAD_OVERHANG` now names
  it at any overhang (0.0005 mm a side, half the tolerance, aside) and tells the agent to draw the
  track again to the pad or, for the helper's copper, to route the net again with `fresh`. Router
  copper is not checked and keeps its ends until the net is routed again (no `COPPER_FORMAT` bump:
  a board's routing is not thrown away for this). Not yet: `edit_copper` (a width set on a track
  into a small pad is named by the check, not necked), the lines of controlled impedance
  (`pairroute.ts`).
- **A power track into a pad off its centre** (issue #455). `DRC.PAD_OFF_CENTRE` (`padOffCentre`,
  drc.ts; a soft warning on drawn copper, drawn or laid by the helper, on every board) names a track
  of a power net (`powerCarriers`, boards.ts: a supply or ground, a net with `max_current`, or with
  a width of its own above the signal width) whose end piece runs along x or y into a rectangular
  pad it ends on more than max(0.1 mm, 10 % of the pad across that way) off the pad's centre axis,
  where the track is narrower than the pad that way: its current crowds to one side of the pad (a
  0.8 mm SW link 0.5 mm off the axis of a 3.7 mm inductor pad). Left out: round pads, a 45° piece
  last, an end in a via or on another track of its net (a junction), a pad in a row of its net's
  pads. Named in the draw_track's effect and in the board's DRC: track, pad, offset, how to fix.
- **Antipads from the drill** (2026-11-30). A plane or pour is cut round another net's via or plated
  pad by its pad plus the clearance, and at least as far as the fab's distance from the hole's wall
  (`holeToCopperInner` of a via, `pthToCopperInner` of a component hole on inner layers;
  `viaHoleToTrack` / `pthHoleToTrack` on outer ones; 0.25 mm without them), in the pour as it is made
  (`fillPours`, pours.ts, §20) and in the router's estimate of it on the grid (routepours.ts) alike
  (`RouteInput.holeCopper` from the board's fab profile). A pad that is
  not round keeps its cut, with a circle (a slot's capsule) round the hole where that reaches further.
  0.4 / 0.3 vias at 0.1 mm clearance on JLCPCB now cut 0.35 mm round the centre, not 0.3; the default
  0.6 / 0.3 vias at 0.2 mm keep 0.5. The limits enter the copper's key only where they cut more than a
  pad plus the clearance, so other boards keep their copper. Thermal reliefs are unchanged.
- **Via spots keep the hole's distance** (2026-12-11). Where the fab's distance from a via's hole wall
  to other copper (as above) reaches past its pad plus the clearance (a 0.45 / 0.3 via at 0.1 mm keeps
  0.175 mm; 0.25 mm is asked without a profile), the grid's via class keeps a via's spot that far from
  other nets' tracks, pads and vias, and a via stamped in keeps other copper that far from its hole, per
  layer (`routegrid.ts stamp`); the route helper with drawn copper alike. `DRC.HOLE_COPPER` checks it.
- **Split planes keep 0.3 mm** (2026-12-12). The gap round an area plane (`set_plane` `under` or
  `rect`) to the plane it lies in is its `set_plane_style gap_mm`, else the board's clearance but at
  least 0.3 mm (`PLANE_SPLIT_GAP`, `planeAreaGap` in schema): the clearance suits fine-pitch signals,
  a split between two supplies wants more. The plane it lies in is made without the area's rectangle
  grown by that gap (§20). `PLANE.GAP_NARROW` (a warning, waivable) names a split
  between two nets on one layer under 0.3 mm (an explicit narrower gap), with the layer, both nets and
  the gap. `get_board` planes list `gap_mm` (area planes) and `clearance_mm` in effect, defaults included.
- **Vias join their plane solid** (2026-11-30). A plane or pour gives a thermal relief (a ring with
  four spokes, `set_plane_style thermal` and `spoke_mm`) only to its own net's pads; its own vias join
  it solid on every layer, as KiCad's zone filler does. A via
  is not soldered, so a relief only added resistance, and where its pad is missing on an inner layer
  it left about 0.06 mm of copper round the hole held by four spokes (the file check's ring). The
  relief ring is cut round the plane's pads only (§20): not round its vias, not round a pad with
  vias in it, and round none where the plane is styled `thermal: false`.
- **Spokes end square inside the pour** (2026-12-14, issues #495, #496). A relief's spokes run from
  the pad's centre 0.1 mm past the ring into the pour.
  Up to 0.7.0 they were round-ended strokes, so each reached half its width further: past a strip of
  pour narrower than that and into another net's clearance (a 0603's GND pad between two 0.127 mm
  tracks 1.1 mm off its centre, at a 0.127 mm clearance: 0.06 mm to each, in the Gerbers). Now a
  spoke is a rectangle, cut off square at its end, and it is kept only where all of its copper beyond
  the pad lies clear of other nets, the edge and the keep-outs, and its end stands in the pour, which
  is at least the minimum width wide there (`fillPours`, §20). So a spoke never comes nearer another
  net than the pour does, and one that would end in a strip too narrow to be pour is not made: that
  0603 pad keeps two spokes, not four. The kept spokes are part of the pour's polygons (and listed
  in `Zone.spokes`), so the views and the Gerber draw them with it, and `DRC.CLEARANCE` measures them
  with it and names the spoke (`copperDrc`). The production files' read-back holds copper of two nets
  to the clearance too (`FAB.CLEARANCE`, fab-check.md). The KiCad export writes no pours, so no
  spokes either.
- **Dead islands left out** (2026-12-10; as polygons since §20). A piece of a pour that touches no
  copper of its net (no pad, track or via of it) is left out, and the pieces of 1 mm² and more are
  counted (`Zone.removed`; `DRC.DEAD_COPPER` says how many and where the biggest was). While the fill
  was worked out on the grid and cut out of a separate exact shape, a dead island left the band
  between its cells and the other copper's clearance behind: 0.07 mm strips beside a row of pads,
  specks along a diagonal track. A pour's pieces are polygons now, and a piece is left out whole.
- **A pour's minimum width** (2026-12-14). Wherever two clearances came close, a pour kept whatever
  copper fitted between them: a finger 0.18 mm wide between the clearances of two pads of a row,
  open to the pour at one end; a strip between the clearances of two parallel tracks; the point
  where two clearances meet at 45°. None of it joins anything, it was in the drawing and in the
  Gerbers, and the fab's sliver rule (fab-rules.md) took out only what was narrower than the fab's
  narrowest track. Now a pour is left no narrower than `POUR_MIN_WIDTH`, 0.25 mm (KiCad's default;
  the fab's narrowest track where that is more, `RouteInput.pourMinWidth`), with or without a fab
  profile: when the pour is made, its copper is opened by a disc that wide (shrunk by half the
  width and grown back), so what no such disc covers is not there (§20). There is no exception: a
  neck narrower than that between two wider pieces goes too, and the two pieces are joined only if
  other copper of the net joins them. (Until §20 a neck the router had joined the net through on
  its grid stayed, however narrow, and `DRC.POUR_SLIVER` named it where it was narrower than the
  fab makes; that check is gone.) A convex corner of a pour comes out round, at a radius of half
  the width (0.125 mm). Not yet: a width per plane (`set_plane_style`); the cut round a
  rectangular pad has square corners, further from the pad's corner than the clearance.
- **A local pour before the plane** (2026-12-11). A pad of a net with an inner plane and a local
  pour on its own outer layer (`set_plane under`/`rect`, holding other pads of the net) joins that
  pour with a short track on its layer, within `MAX_STUB` (3 mm), instead of a via of its own down
  to the plane; only where no such track fits does it drop (`passDrops`). Before, a buck's inductor
  1.5 mm from the F.Cu pour of its output caps dropped to the In2.Cu plane through one via, and its
  3 A ran through that via and the thin plane. A pad with only other pads of its net near it, and no
  pour, still drops as before. The same holds when the route helper is asked only for drops (`route
  block` of a block whose nets all lie on planes, such as an LDO's): such a call searches with every
  width class too (issue #402, where it threw instead).
- **A bulk cap's drop beside its pad** (2026-12-13, issue #409). The via keep-out of a part with two or
  three pads is its whole courtyard (`viaBlocked` in `routesearch.ts`), so a 220 µF can whose outer pad
  end was crowded (the edge, another part) dropped 3–4 mm off the pad, round the courtyard. For a bulk
  cap (`bulkCaps`, what `DRC.BULK_CAP_VIAS` reads; `RouteInput.bulkCaps`) a via of a pad's net may stand
  in the courtyard's margin within `BULK_CAP_STUB` (1 mm) of that pad's edge, not between the pads
  (`besideOwnPad`); the drop search, nearest first, takes it where it fits, else drops as before.
  `DRC.VIA_IN_PAD` accepts such a via beside any pad of its net, so the bulk caps stay out of the
  copper's key (a `max_current` set after routing routes nothing again); `keep.ts` keeps it for a bulk cap.
- **No tracks between vias on the plane** (2026-12-11, issue #385). An outer pour of a net that also
  has a full inner plane (GND on In1.Cu and on B.Cu) lays its drops only for the groups that do not
  reach that plane (`onPlane` in `dropOnto`). Before, a pad whose drop via stood in a part of the pour
  cut off from its main area (by signals or pads on that layer) got a track to another via of the net
  there: both ends on the plane, carrying nothing, cutting the pour. The pour still fills round the via.
- **Why it is open.** Each open connection says what blocks it (`RouteBlockage`): the nets whose
  copper lies across its way and where it first meets them, `enclosed` if no way exists even with all
  copper gone (pads or the edge close the pad off), or `plane` if a pad found no room for its via
  down to a dedicated plane. `BoardView.unrouted` adds the pad names and the parts within 3 mm of the
  spot: the candidates to move or turn. The diagnostic reads, from the 4-layer bench:
  `1 connection of IN510 could not be routed (U202.5 → R511.1); FB504 is in the way near R511, R105, C300.`

Benches (`packages/kernel/bench/board.ts`, 128 real parts; before → after):

| | open connections | time |
|---|---|---|
| 2 layers | 8 → **0** | 2.5 s → 2.6 s (3 passes) |
| 4 layers | 2 → 1 | 2.6 s → 15 s |

On the synthetic two-QFP bench (`bench/route.ts`, random nets) it closes 3 of 11 (2 layers) and 4 of 7
(4 layers) in about 35 s. What is left there needs a different placement, which is the agent's
part.

### 5.2 The loop

1. Arrange (§4), then `route`.
2. `get_board` waits for the router and lists every open connection: net, pads, blocking nets, the
   spot, the parts near it, and what to do next.
3. Look (`get_board_image region`), make room (move or turn the parts near the spot, move the
   blocking net's parts, more board, as a last resort 4 layers), `route` again.
4. `propose` refuses a routed board with an open connection, listing them, unless the agent gives
   `open_connections`: why it could not close them and what the user could decide. The user sees
   that text with the changeset.

### 5.3 Watching it route

The router reports the copper of the pass so far a few times a second and once at the end of each
pass (`RouteInput.onProgress`). The board worker posts it, and the Layout view draws it over the placed
board with a card: pass, connections done, elapsed time, and "best pass so far left n open; trying
again". Elsewhere in the app a header chip shows "routing 62 %" and opens the layout.

**Stop** (on the card) keeps the best pass so far. A running route cannot be told to stop (it is
one synchronous call in the board worker), so the router hands over its best result as it goes
(`RouteInput.onBest`: nothing routed before the first pass, then every pass that improves on it), the
worker posts it, and Stop ends the worker and keeps that result as the board's copper, marked
`stopped`. The board then shows it with its open connections and "Routing stopped"; the agent's
`get_board` says the user stopped it; **Route again** (the `route` op drops stopped copper) starts from
the beginning.

### 5.4 The copper is kept

The router's result is stored in the design (`BoardSettings.copper`, `StoredCopper`): tracks, vias,
which pads each pad's copper joins, and the open connections with their blockers, under a key
of the placement, rules, planes and net widths. A board is routed once, not every time it is shown,
and a project opens routed. It is a cache, not a change: written by the app when the board worker
finishes (`Kernel.keepCopper`, to the working copy and to the committed design if its board is the
same), left out of the changeset diff, ignored once the key differs, and written to the file on one
line (`canonicalJson`) so it does not dominate the file or its git diffs. The buck: 13 KB → 20 KB.

The pours are not stored (since 2026-12-14, §20; before, they were kept with the copper as `zones`,
which a file written then still holds and which is no longer read). They are made from the kept
tracks and vias and the board as it is now whenever the board is built (`pourZones` in board.ts,
remembered by what they are made from).

Found on the way: the placement key hashed the board rules in their key order, and a design read back
from its file has them sorted, so every routed project opened as "routing out of date". Keys are now
hashed from sorted JSON (`stableJson`), which leaves the keys of designs already saved unchanged.

### 5.5 Routing incrementally

A `route` after a change keeps the copper the change did not touch and routes only what is open.
The copper kept with the design (§5.4) records what it was routed under (`StoredCopper.basis`): a
hash of the board's layers and rules, and one per net of its width, power class, current and
planes. A route for another placement hands the router that copper, less the nets whose hash
changed (`RouteInput.keep`); another board hash routes everything again. The outline is not in the
hash: an auto-sized board grows when a part moves (39 × 55 → 43 × 61 mm for a 1.5 mm move on the
bench), so the copper is checked against the edge as it is instead.

`keep.ts` decides what still holds, on exact geometry, against the board as it is now:

- a track goes where it comes too close to a pad of another net (a moved part), to a via placed on
  purpose or to the edge, a cutout or a rounded corner; a via also where it now stands in a pad or
  a small part's land pattern (the router's rules for a new via);
- then what that leaves hanging, until nothing more does: a track end must meet copper of its net
  (a pad on its layer, a via, another track on its layer), a via must join two things (a drop to
  a plane: one);
- the rest is grouped by the pads it joins; a group joining no pad goes, and one joining a single
  pad unless it is that pad's drop to its plane.

Only tracks and vias are kept. The pours are made anew for the copper the route ends with (§20).

The router stamps the kept copper before anything else is routed (not into the map the probe uses:
a kept net can still be let go), joins its pads, counts its drops for the pads they serve (so
`moreDrops` does not add more), and routes the connections still open. A pass that leaves one
open lets go of the kept nets its probe names as in the way, once; if that does not close it, the
board is routed from scratch (connection order, history costs and staleness reset, as a fresh
route). Letting go net by net could run for a dozen passes, each naming the next.

Bench (`bench/board.ts 2|4 3 6`: route, then move six small parts across the board 1.5 mm each,
routing after each move, incrementally and from scratch for comparison):

| | incremental | from scratch |
|---|---|---|
| 2 layers | 0.5–1.5 s for 4 of 6 moves (1–2 passes, 385–500 of ~510 tracks kept); 3.9 s and 12.6 s for two that fell back to scratch | 2–10 s |
| 4 layers | 0.3–0.4 s for 4 of 6 moves; 2.1 s and 11.7 s for two that fell back | 1.7–10 s |

No DRC errors; one move leaves a connection open either way (the placement's, not the kept
copper's). Routing a board for the first time was unchanged (the benches' route hashes the same
before and after). `get_board` says how much was kept (`routing.incremental`).
`route { fresh: true }` (2026-12-11, issue #366) drops the router's copper kept from before
(`board.copper`) and routes the whole board from scratch, or with `nets` only those nets (the rest
kept); laid connections (§5.8) and locked copper (§5.9) stay. `rect`, `parts` and `from`/`to` with
`fresh` are refused here: they are for drawn copper.
Found on the way: `DRC.VIA_IN_PAD` measured a round pad as its square, so a via the router put
legally beside a header pin was an error.

### 5.6 Placement first

The user, after incremental routing: *the agent does not move or turn parts into better places
when the layout runs into trouble, and the trials of other arrangements show no real improvement;
placement and orientation should come first, before the agent fights with vias; resistors could
be moved a little or turned.* Three things were in the way:

- **Trials on another board.** `propose_placement` with the main parts given (what
  `try_placements` does for each option) proposed a board 1.7 times the size: when a few small
  parts stayed wedged against a main part, `settle` grew the outline by 10 %, six times, which
  moves nothing. The same main parts where they stood came back on 127 × 111 mm instead of
  74 × 69. Every option was measured on that, against the current placement on the real one.
  `settle` now moves the parts still in the way to the nearest free spot (`legalize`, as for the
  user's size) and grows the outline only if that is not enough. (The plain proposal on the
  128-part bench shrank from 74 × 69 to 67 × 62 mm; its one wedged pair had grown it too.)
- **Nobody searched.** The agent varied the main parts by hand, a few options at a time.
  `try_placements` now improves on the best option itself (`explore`, trial.ts, on by default):
  `exploreMain` (refine.ts) turns each main part by 90°, 180° and 270° round its centre, shifts it
  1 and 3 mm, and swaps two of one package or within 25 mm, each with the parts that follow it,
  keeping every change that lowers 4 × crossings + ratsnest mm; only main parts, locked parts and
  holes count as obstacles (the placer puts the small parts round them again). The changes are
  tried on a model of the ratsnest (the nets a change touches drawn again, only the lines that
  change counted against all others: thousands a second), then placed by the placer and measured
  for real, and explored again from there while that improves. The result is one more option,
  named by its changes, with its `parts` to apply. Its measure weighs each power net's ratsnest
  by its current (`netWeights`, trial.ts: 1, +1 for a supply rail other than ground, +1 per amp
  of `max_current`; nets on an inner plane left out), drawn from a part's tab where it has one on
  that net (`tabOf`, refine.ts: the largest pad, twice any other's area; SOT-223's pin 2 beside
  the VOUT tab left out), so it no longer turns an LDO's tab away from its load to save a few mm
  of pull-up lines (hoihu/4k7#375). A part with such a tab it does turn is named in the option's
  `turned` ("U2 turned 90→270: its +3V3 tab faces another way …").
- **Small parts stayed where the placer guessed.** `refinePlacement` (refine.ts) moves each small
  part the placer put down (2–3 pads, no connector, nobody's choice) by up to 2 mm and turns it,
  keeping the move that lowers the same cost most, a decoupling cap's distance to its pin weighed
  3 times. `propose_placement` does it with the main parts given (`refine`), `refine_placement`
  on its own (`parts`, or `near` some parts: the ones round an open connection), kept only if the
  placement as the placer then makes it measures better. From a stored placement the placer no
  longer flips two-pin parts that did not move (`flipTwoPin`), which turned refined parts back.

Six bench boards (2 and 4 layers, 1–3 clusters, 56–128 parts), each routed after placing; totals:

| | crossings | open | vias | track | routing |
|---|---|---|---|---|---|
| the placer's proposal | 1074 | 0 | 1039 | 7137 mm | 7.7 s |
| … small parts refined | 823 | 0 | 1237 | 7187 mm | 17.0 s |
| `try_placements` explored, small parts refined | 590 | 0 | 987 | 6092 mm | 5.2 s |

Refining the placer's own proposal lowers the crossings but routed no better (more vias on the
big boards: the ratsnest crossings are a weak measure of routability at that scale), so
`propose_placement` without parts does not refine by default. Explored and refined, the track is
15 % shorter and routing faster; on the 4-layer 128-part board 1539 → 1210 mm of track and 249 →
221 vias. The guide now puts placement first: the crossings are the number to get down before
planes, vias and routing, and an open connection is fixed by placement (`refine_placement near`,
a part turned or moved, `try_placements`) before anything is done to the copper.

    node --experimental-transform-types packages/kernel/bench/board.ts 4 3 place

### 5.7 Necks

A track runs at its net's width (`set_net track_mm`, else the power width on a power net) and
narrows only near a pad too small for it: a neck. Before, the router chose one width per
connection. A power net went at the signal width all along whenever one of its two pads was
smaller than the power width (every QFN pin, a SOT-23 pin, a regulator's SW pin). A net with a set
width was searched at the widest width both pads take, then widened where the laid track left
room; one tight spot anywhere along a layer's run kept that run narrow from end to end.

Now the search itself knows the necks (`routesearch.ts`, zone set per connection by `routeConn`
in `router.ts`). While a connection is routed, the grid points round each pad of either end's
copper that cannot take the width (within `neckReach`: 1 mm, or twice the width if more) are its
neck zone, each with the width it may narrow to there (the widest the pad takes, never below the
signal width). The search may use a zone point at that width where the full width does not fit,
at a small cost per step (`NECK_COST`: the full width is preferred wherever it fits); a point
where the full width would reach onto the pad takes the neck width too (the copper would stick out
of the pad). A pad in a row of its part's pads of its net (each at most its short side from the
next, `rowOf`) whose box is as long as the width is no small pad there: the track lands on the row
at its full width, over the other pads of the row too, wherever that keeps its clearance; it narrows
only where it does not fit, and on the pad itself where the wide end on its centre would not (the
last source pin of a SOIC-8 beside its gate pin, `wideAt`). A 2 mm VBUS track into a MOSFET's source
pins 1-3 came out with a 0.65 mm neck 1.5 mm long into pin 1 (`DRC.TRACK_CURRENT`, issue #377). A
single small pad necks as before. Whatever width the search ends with, the last piece into a pad
narrower than it necks to the pad's width from the pad's edge (`neckEnds`, issues #497, #498; see
drawn copper above): the search's necks never go below the signal width, a 0.25 mm signal track
into a 0.2 mm QFN pad among them. `commit` (`routetracks.ts`) lays the path in runs per layer and width, each
straightened and checked at its own width; a narrow run meets the wide one on its last grid point
(the narrow track fits wherever the wide one does), and a stretch of fewer than `NECK_MIN` grid
steps at the full width between two necks is laid narrow. A drop to a plane (`routedrops.ts`) is not
widened: it is one track at one width all along, the net's where its pads take it, else the widest
narrower one they take (`dropClass`), so a 0603 pad on a 1 mm ground drops at the power width, not
in a signal-width neck ending in a 1 mm stub as wide as two vias at the via (issue #359). The route
helper adds no track or via that lies there exactly so already (the rest of a drop an erase left).
A path that ends on, or changes layer at, a grid point where a via of its net already is (the grid
knows a via only by its cell) joins that via, even where it lies a few hundredths off the point: a
placed or thermal via, or a drop via moved onto its pad's centre line (`alignEnd`). Before, `addVia`
added a second via there, a hole on top of a hole (`DRC.FAB_HOLE_SPACING`, issue #379).

When the width with necks finds no way, a power track is still necked to the signal width all
along. A net with a set width goes as before: at the widest width both end pads take, widened
again where it fits once laid. `DRC.NECK` (`neckDrc` in drc.ts) names what is left narrow for
longer than a neck: a narrow track is let be only with an end on or within `neckReach` of a pad
too small for the width, and no longer than twice that. For copper the router laid, the message
tells the agent to make room there and route again rather than lower the width. `COPPER_FORMAT` 2:
copper routed before this is routed again.

Benches: the six `bench/board.ts` boards route to the same copper as before (their pads all take
their nets' widths). `bench/route.ts` (two QFP-48 with 0.25 mm pins, VCC and GND supplies at a
0.4 mm power width): on 2 layers VCC was 0.15 mm for 136 mm of its track and is now 0.15 mm for 26
mm, the rest at 0.4 mm. On 4 layers both supplies are planes and their copper is the same as
before. This bench's open count depends on timing (the probes have a time budget): on 4 layers it
came out 0 or 2 open on main from run to run, and 2 or 3 with necks.

| `bench/route.ts 2`, run alone | nets | open | tracks | vias | length | VCC at 0.4 / 0.15 mm |
|---|---|---|---|---|---|---|
| before | 63/63 | 0 | 334 | 238 | 3229 mm | 164 / 136 mm |
| necks | 63/63 | 0 | 355 | 244 | 3248 mm | 253 / 26 mm |

### 5.8 Connections the agent lays (draw_track with router copper)

The user: *sometimes the agent knows how to wire a certain segment better, but can't convince the
autorouter to do it.* With router copper the agent could only steer the router from afar
(placement, widths, planes, vias), never say "this connection goes here"; drawn copper (§9) lets it
say so, but then it lays every track. Now `draw_track` with router copper (no `set_copper_mode
drawn`) lays one connection as the agent wants it, and the router does the rest. It is the same
op, not a second one: `from` and `to` are two pads of one net, `via` the points it must pass
through (`[x, y]`, or `[x, y, layer]` to go on on that layer from there), `layer` and `width_mm`
as asked; `erase_copper` takes it away.

- **What is kept** (`BoardSettings.laid`, `LaidTrack`, part of the design, unlike the copper
  cache): the two pads (`PadAnchor`, as drawn copper's ends), the layer and width if given, and the
  points, each relative to the end pad it was nearer when laid (not turned with the part: a point
  10 mm out would swing round the pad). A part moved moves the points near it. Ids `t1`, `t2`, …
  (the smallest free). Giving the same two pads again replaces it; `erase_copper` by id, net,
  part, rect (a point or end pad inside) or `all` removes it. The op checks what it can against
  the board as it stands (both ends pads of one net, the layers on the board and not a dedicated
  plane, an SMD pad on the layer the track leaves or reaches it on, the points on the board, the
  width); `bend`, via ids and points as ends are for drawn copper and refused here.
  `set_copper_mode drawn` drops the list: the routed copper it laid is taken over as the agent's
  own drawn copper (the rest as the helper's).
- **How it is laid** (`RouteInput.laid`, `layLaid` in router.ts): before anything else in every
  pass, each stretch from point to point at the connection's width (the asked width, else the
  net's, else the power or signal width), held to its layer where one is given (no vias), the
  router's choice where not. A stretch whose two ends lie on one line at 0, 45 or 90° (two
  points, or a pad's centre and a point: a stub straight out of the pad) is that straight line
  where the track fits along it; otherwise, or where it does not fit, it is a search of its own.
  A point's layer starts at that point, with a via there. The stretches ignore the history costs
  and use the free style, so the connection lies the same way in every pass. `commit` lays the
  whole path with the points as pins: a run ends at each and the next begins, so the
  straightening, which cuts corners wherever it can, keeps them, and the runs are one track again
  afterwards. It is there in every pass and no rip-up clears it, but its cells are not in
  `fixedMap` (since §5.9): where it is in the way, the probe names its net (`DRC.UNROUTED` adds
  "a track you laid", `get_board` `blocked_by` "your track"), not a pad or the edge. Its tracks and vias carry the connection's id (`Track.laid`, `Via.laid`): incremental
  routing does not keep them (they are laid afresh), and the net's basis includes the
  connection, so changing it routes that net again; the placement key includes the list, so a
  change shows the routing out of date.
- **When it finds no way** (a point too close to other copper, no room for a via, a pad on
  another layer): it is not laid, the router routes the connection its own way (the board still
  works), and `DRC.TRACK_NOT_LAID` (warning) and `get_board` `laid_tracks` say why and where,
  naming what is in the way, nearest first (at most three): a pad (`pad U1.7 (GND)`), a track
  or via of a net (and whether it is locked or laid before this one), a small part's land
  pattern (no vias), the board edge, a cutout, a keep-out or a plane layer, each with how far it
  is and the clearance needed. For a stretch that finds no way, the place is the first point
  where the track does not fit along the probe's way (§5.9: other nets' tracks and vias
  passable) or, with none, along the straight line; for a pad with no way out, along its escape.
  This is only said: what is laid does not change. (Until 2026-12-11 one whose width did not fit
  was laid at the widest width both pads take, all along, and said so; it is not laid now, see
  §5.8.1.) A pass that leaves fewer connections open wins; of two that leave as
  many, the one that lays more of them. With copper kept from the routing before, one that finds
  no way lets go of the kept net it names as in the way (routed again round it, the rest kept,
  once, as for an open connection, §5.5); failing that, or with no net named, the router routes
  from scratch. (Found on the bike lamp: a hop laid through a point on another net's kept track
  sent the router to scratch, and since laying it won over leaving fewer open, a board with every
  connection made came back with 3 open; on that board 6 of 36 such tracks, one per connection,
  0.6 mm off the router's way, each opened 1 to 4 connections of other nets. Now none does, and
  2 of the 6 are laid in one more pass in about 1 s, where routing from scratch took 12 to 17 s.)
- **It looks like any other copper** (the user's choice: nothing marks what the agent laid).

The guide: route first and look, then lay only the few connections that matter (the switching
loop, the high-current path, a sensitive trace), with only the points where the way matters.

Nothing changes for a board without such connections: the bench boards route to the same copper.

#### 5.8.1 One width, straight lines, junctions laid once (2026-12-11)

Found on spiral2's VBUS: J2.3 → Q1.1 and J2.13 → J2.3 laid at 1.2 mm through points on one line
(J2 a USB-C receptacle: VBUS on two 0.6 mm pads among 0.3 mm signal pads at 0.5 mm pitch, the
locating pegs' NPTH holes beside them; Q1 an SOIC-8 MOSFET). The router took the points as
suggestions. The two connections share a point, but each was laid on its own: two parallel 1.2 mm
runs 0.5 mm apart (y = 140.6 and 140.1) that merged into a lumpy blob, both going down to J2.3.
The trunk dipped 0.2 mm off the line and jogged 0.2 mm beside J2.3: copper of GND kept from the
routing before stood on the line, and the search went round it. The width changed along the way:
the neck zone (§5.7, 2.4 mm at 1.2 mm) let the track go narrow anywhere near a pad, and one that did
not fit at its width was laid narrow all along. Hand-drawn instead, the 0.6 mm stubs drew
`DRC.CLEARANCE` against the NPTH holes' keep-out, though their copper lay on the pads. Now:

- **One width.** A laid connection keeps its width all along. It narrows only into an end pad
  smaller than the track, only in the stretch that starts or ends on that pad (a stretch between
  two points has no neck zone), only within 1.5 times the width of the pad's edge (a
  fine-pitch connector's neighbours keep their escapes, §5.1, so the stub out of a USB-C VBUS pad
  needs about 1.3 times), and only as narrow as the clearance needs: the neck is as wide as the
  pad (a width class of the pad's size, 0.05 mm below, `routegrid.ts`). Where it would have to
  narrow anywhere else it is not laid (`DRC.TRACK_NOT_LAID` says what is in the way), never laid
  narrow all along.
- **Straight lines.** As above: the straight line between two points on one, where it fits. Kept
  copper of another net on that line (not locked) is let go: `laidWants` names its nets,
  `routeNets` routes them again round the line, and of two passes alike, the one with fewer lines
  bent round kept copper wins. Only where the line does not fit for anything else does a search
  find another way.
- **Junctions laid once.** Points of two connections of a net within half the wider track's
  width of each other are one point (`snapLaid`, the earlier connection's). A connection whose
  point lies on copper laid before for its net, as wide as it, that joins its other pad ends there
  (a T: the stretch to that pad is laid already); one whose point lies on such copper joining its
  first pad starts there. Its last stretch may end on such copper rather than on the pad (a thin
  branch to a pad already reached meets the trunk where it is nearest). Then, as a last step in
  every pass, `trimOverlaps` (geom.ts) takes out of the pass's own tracks every stretch that runs
  along a track of the net on its layer at least as wide (an equally wide one: the later gives
  way); kept, locked and drawn tracks stay as they are.
- **Exact** (`draw_track exact: true`, `LaidTrack.exact`): the polyline from pad centre through
  the points to pad centre as given (any angle, off the grid), narrowed only into a small end pad
  as above, the rest of the board routed round it. Checked exactly against everything laid before
  it (pads, holes, tracks, vias, the edge, cut-outs, keep-outs, plane layers) but the escapes
  kept for other pads (what it walls off stays open and says so): where it does not keep the
  clearance, it is not laid, naming the first point and what is in the way. One exact path no
  longer needs the whole board in drawn copper.
- **Copper on its own pad.** `DRC.CLEARANCE` judges a track's copper that lies wholly on a pad of
  its net as that pad (`offPads` in drc.ts; the router already lets a track lie anywhere on its
  own pad): a footprint whose pad stands in a hole's keep-out is the footprint's, not the track's.
  The current check counts a piece as short (up to 1 mm, not counted) by its length off its net's
  pads.

On spiral2, VBUS laid through (57.6, 139.6) and (40.4, 139.6) from J2.3 to Q1.1 and through
(62.4, 139.6) and (57.6, 139.6) from J2.13 to J2.3, and a 0.4 mm branch from C78.1 to J2.3: one
straight 1.2 mm trunk from x = 62.4 to 40.4, a single T where J2.3's 0.6 mm stub meets it, the
stubs 1.06 and 1.36 mm past their pads' edges, the branch a T onto the trunk, a 0.65 mm neck
into Q1.1; no copper laid twice. Before, through the same points: a jog to x = 57.8 beside J2.3,
the second connection laid down to J2.3 again beside the first, 0.5 mm necks, and three findings
on VBUS (`DRC.NECK` on the C78 and R25 branches, `DRC.TRACK_CURRENT` on two necks carrying 2 and
3 A). Now one: `DRC.NECK` on R25's 0.25 mm sense branch, laid thin on purpose on a 1.2 mm net. Through the points the user gave first, on y = 140.8, the trunk from J2.3 is
straight (GND let go), but between J2.3 and J2.13 that line runs over the escapes of the six
signal pads (0.11 mm short of the clearance), so the second connection goes round at y = 140.4 and
ends on the trunk at the shared point. The six `bench/board.ts` boards have no laid connections:
they route as before (the same connections, vias and open count), but `trimOverlaps` takes out
copper the router laid twice on four of them (3.5, 0.8, 1.7 and 0.4 mm of track on the 2-layer
boards of 1, 2, 3 clusters and the 4-layer one of 2).

### 5.9 Locked copper

Often the router gets a net right on one route and the next route, after some other change,
lays it differently. `lock_copper { nets }` keeps the router's copper of those nets exactly as it
lies (`BoardSettings.locked`, `LockedCopper`: tracks and vias in board mm; not the connections laid
with `draw_track` nor the vias and stubs of `add_vias` groups, which are laid as asked anyway). Only
from routing done for the board as it stands (the copper kept with the design under the current
key, not a stopped one): the op refuses otherwise, and refuses a net with no routed tracks.
Locking a net again takes its copper as it lies then; `unlock_copper { nets | ["all"] }` lets it go.

The router (`RouteInput.locked`) checks it as kept copper is checked (`keep.ts`: clearance to other
nets' pads, vias placed on purpose and the edge, then what that leaves hanging), and lays what
holds before anything else in every pass, through the same path as the kept copper (it joins its
pads, the escapes and every search keep clear of it), marked `Track.locked` / `Via.locked`. Unlike
the kept copper it is never let go (`letGo` and a route from scratch keep it), and the kept copper
keeps its clearance from it (`keptCopper`'s `held`): copper routed while a piece was broken is not
kept where it would short that piece once it holds again. Like a connection the agent laid it is not in
`fixedMap`, so the probe names its net where it is in the way ("its copper is locked", `blocked_by`
"(locked)"). What does not hold (a part moved off it, or another net's pad now too close) is not
laid, and the connections it made are routed as any other; `DRC.LOCKED_BROKEN` (warning) and
`get_board` `locked_copper` say how much still holds. The lock is not changed: put the part back and
it all holds again. With a lock, the lines at a set impedance are routed with the rest, round it (as
with kept copper, §5.5), not coupled first.

The lock is in the copper key, not in the placement key: locking or unlocking re-routes the board
(incrementally: the other nets are kept) without making the routing out of date. The net's basis
includes it, so its copper from before is not kept beside the locked copper. `set_copper_mode
drawn` drops the lock: the locked copper, as laid, becomes the agent's own drawn copper (as a laid
connection's does). The copper of a board without locks is produced as before (`COPPER_FORMAT`
unchanged): the bench boards route to the same copper.

### 5.10 Route first and a net's layer

Steering softer than laying copper (built 2026-11-20):

- **`set_net route_first`** (`NetAttrs.routeFirst`, `RouteInput.routeFirst`): the net's
  connections come first in the router's order (before the shortest-first order of the rest), in
  every pass: after a pass the open connections move to the front as before, but behind those of
  the nets routed first. So the switching node, a clock or the high-current path gets the short,
  clean ways, and the others go round it.
- **`set_net layer`** (`NetAttrs.layer`, `RouteInput.netLayers`): each step of the net's tracks
  off that layer costs one more grid step (`LAYER_COST`, routegrid.ts): a cost, not a ban. It
  keeps to the layer where that is about as short, and still changes layer where it must (two
  vias to reach B.Cu between SMD pads 2 mm apart cost more than the steps on F.Cu, so such a
  connection stays on top). Not for connections the agent laid with `draw_track` (§5.8): they take
  the layers they are given. A layer the board does not have is refused (`BOARD_INVALID`); one
  left over after `set_board layers: 2` is ignored by the router.

Both are in the copper key, not in the placement key (the board routes again without going out of
date), and in the net's basis (its copper is routed again, the other nets' kept). Boards whose nets
set neither route to the same copper as before (the bench boards do). The third steering tool,
keeping copper out of an area, is the keep-outs of §13: the router keeps a net routed first or
kept to a layer out of them like any other (a net kept to a layer a keep-out closes routes on
another).

Locked copper (§5.9) wins: a locked net routed first or kept to a layer keeps its locked copper
as it lies, on the layers it lies on; the two steer only what the router lays for it (the
connections a broken piece no longer makes, the net once unlocked).

## 6. What the agent cannot do yet

- Optimize a zoomed area of the board with the scope guard the schematic has (`zoom-optimize.md`
  steps 3–4).

## 8. Open questions

- The budget. 90 s covers the benches; a real 300-part board may need more (the user can stop it
  and keep the best pass). With incremental routing (§5.5) a long first route matters less.
- The placer moved parts a move did not touch (a 1.5 mm move nudged up to 20 others by 0.1–1.4 mm).
  Fixed for the placer, §11.1: a move touches the part, the parts that follow it and what it
  pushes into. What is left: a part placed into a dense pack still pushes a chain of neighbours
  (each by what it must), and a main part's followers move with it by design; whether they should
  keep their place relative to their parent after a long move is the placer's old guess
  (`NUDGE_MM`).
- A stopped routing is still routed again from scratch (`route` drops it); it could be kept as the
  start of an incremental route instead.
- A better measure of routability than crossing ratsnest lines: congestion (§11.2) predicts how
  hard the router finds a placement (passes, connections left open) better than crossings do, but
  not its vias or track length, and the vias swing with a small move whatever the measure (one
  board: 211 vias placed one way, 318 refined). A measure that sees the escape of a pin row, or
  the router's own cost map after a few passes, is the next candidate.
- Should open connections block `propose` for the in-app agent too? Today the rule is in the
  Claude Code path (`propose` is its tool); the in-app agent's turn ends with the changeset whatever
  the board says.
- History costs only grow. On boards that need hundreds of passes PathFinder also uses a present-
  congestion cost (sharing allowed, priced). Our passes forbid sharing, which keeps every pass a
  legal routing (the best pass is always usable) at the price of slower convergence.

## 9. Drawn copper (spike, 2026-10-23; follow-up the same day)

The user, after the work on vias placed on purpose (`add_vias`): *the rules are too strict and the agent cannot shape
the copper as it means to; what if the agent takes control of everything, with only the rules and
the layout notes it is given?* Time is not the constraint (30 s for a better board is fine), tokens
neither. This spike lets the two ways run side by side on one design, so they can be compared.

**The mode.** `set_copper_mode drawn` makes the copper the agent's: `BoardSettings.drawn`
(`DrawnCopper`: tracks and vias with ids `t1`, `v2`, …) is design data, in the changeset diff,
undo and the file like everything else. `keep` (default) starts from the router's copper when it
is for the placement as it is; `router` drops the drawn copper and goes back. With drawn copper
the board is always `routing: 'done'` and `BoardView.drawn` carries it. Ids go on past any a
waiver names, so a waiver of copper that is gone never covers new copper; the router's copper keeps
none of them (nor the anchors and the helper mark) when the board goes back to the router.
The switch freezes the placement as shown, the placement choices (`place`) with it, rotation
included: the router-mode placer may turn a two-pin part round by 180° from its choice, the frozen
placer does not, so a choice left at the old turn put the part back under the router's tracks
reversed, shorting them (issue #370).

**The ops** (`copperops.ts`):

- `draw_track { from, to, via?, bend?, layer?, net?, width_mm? }`: one polyline, exactly as
  given. An end given as a pad (`"U1.3"`) lies on the pad's centre and is anchored (`PadAnchor`);
  an end given as a via id (`"v4"`) lies on that via and takes its net. `bend` (`diagonal_first`,
  `straight_first`) puts a 45° corner between two points that are not on one horizontal, vertical
  or 45° line, so the agent gives waypoints, not corners. Refused only for what cannot be meant: an
  unknown pad, via or net, a pad or via of another net (a short by construction), an inner layer
  that is a plane. (With router copper the same op lays one connection for the router, §5.8.)
- `draw_via { at, net, drill_mm?, size_mm? }`: a through via.
- `draw_rect { from, to, net?, layer? }` (issue #381): a filled rectangle of copper, sides along x
  and y, between two corners; a corner given as a pad takes in the whole pad (the box of both). It
  is stored as a track along its long side, as wide as its short side, square at both ends
  (`Track.caps`), so it is exactly the rectangle and the view, Gerbers, KiCad, DRC, the join to the
  pads and tracks it overlaps, `edit_copper` and `erase_copper` treat it as the track it is. Not
  anchored to the pads (it stays where it is drawn when a part moves). `drawnDrc` takes such a track
  (one straight piece, square at both ends) as a shape: no `DRAW.DANGLING` where it overlaps copper
  of its net anywhere, no `DRC.PAD_OVERHANG` (it is drawn as meant); `get_copper` gives its `rect`.
  The current and glow overlays, a pour's cut round it, the join to pads and the edge and hole
  checks take its ends square (a pad 0.2 mm beyond an end is not joined). Not yet: diagonal
  rectangles (`draw_polygon` draws those), tapers.
- `draw_polygon { points, net, layer? }` (issue #381): a filled polygon of copper, any angles, its
  corners in order (at least 3, no edges that cross or touch, refused with `INVALID_OP`). It is a
  drawn track with `fill` (`Track.fill`): `pts` its outline closed, width 0, so ids, `erase_copper`,
  `edit_copper` (move and layer only), keep-outs and the route helper take it as a track (the
  helper keeps clear of its outline; a track of another net cannot get inside without crossing
  it, and a via inside it would be a layer change for nothing, so the inside needs no mark). Its area counts where a track's width would: the join to pads, vias
  and tracks of its net it overlaps (one wholly inside too; `fillTakes*`, keep.ts), the clearance
  check (`copperDrc`: its triangles, so copper of another net inside it is a short), the edge check
  (its outline). `drawnDrc` only warns `DRAW.DANGLING` when it touches no copper of its net; the
  neck, acid-trap and fab-width checks leave it out (`DRC.FAB_TRACK` on the board and in the check
  each edit returns, issue #451). The current check (`polygonCurrent`,
  current.ts) judges it as a track as wide as its narrowest section between the copper of its net
  it touches: the widest disc that gets inside it from each of those to the others (on a grid of
  at most 40000 cells, so a little narrower, never wider), for the net's whole current (it is not
  in the split); `get_current_map` lists it as `kind: polygon`, the fix is to draw it again wider
  (no `edit_copper width_mm`). Touching fewer than two, nothing flows through it and it is not judged. The Gerbers draw it as a region, KiCad as a filled `gr_poly` on its net (as a square end),
  the view and get_region_svg as the filled polygon; `get_copper` gives its `polygon`. Not anchored
  to pads: a part moving leaves it where it is. It has no ends, so `taper_mm` neither tapers it nor
  tapers a track to it (`taperSteps` skips it; `edit_copper taper_mm` on it is refused). The 3D
  view draws it as a slab of its outline, the selected net's glow round its outline, and a pour of
  another net is cut by its area and the clearance round it. Not yet: the split of the current
  through it (the load split and IR drop take the net's other copper only).
- `edit_copper { ids, move?, via?, bend?, width_mm?, layer?, drill_mm?, size_mm?, align_to_pad?, straighten? }`: changes in
  place, keeping the ids. A move shifts the tracks and vias named; the ends of other tracks on a
  moved via go along, a track end on a pad (or on a via that stays) stays and the piece next to it
  stretches. `bend` without `via` (or with `via: []`), the fix `DRAW.ANGLE` names, keeps a track's
  corners and turns each piece off 45° into a 45° and a straight piece: the way asked for, else the
  other where that one comes too near other nets' copper or the edge; refused, naming the copper in
  the way, where neither is clear (before, `via: []` drew the track straight from end to end).
  `via` with corners is for one track; `via: []` (each track straight from end to end) and `bend`
  take any number of tracks in one op. `align_to_pad` (vias) puts each drop via (a via with a track
  to a pad of its net) on that pad's axis where it lies within its own radius of it: the via moves
  across, the drop runs straight, the other ends on it go along; a via whose move would come too
  near other copper or the edge stays, and the effect names it and what is in the way (issue #413).
  `straighten` (the tracks named, and those on the vias named; `straighten` in copperops.ts, issue
  #406) takes out jogs as the helper's merge does (`mergeJogs`, the same clearance, keep-out and
  connectivity test, `clearOf`), lets an end on a pad slide within the pad onto the line of the
  piece after a short first piece (the issue's drop 0.01 mm off its pad's axis), and draws each
  diagonal/straight/diagonal staircase as one straight and one diagonal piece (straight first, else
  diagonal first). Ends on vias never move. The effect gives the tracks changed and the pieces gone,
  and names each track left with a jog or staircase and what is in the way.
- `tune_length { track? | net?, target_mm? | match?, tolerance_mm?, gap_mm?, height_mm?, side?, near? }`
  (`tune.ts`): a meander of square bumps with 45° corners into a straight stretch of a drawn track,
  to reach a length or match a pair member or a group (docs/design/impedance.md §6); checked
  exactly against all other copper before it is put in, refused with where and why where there is
  no room, and checked at once like the other drawing ops.
- `erase_copper { ids? | nets? | parts? | rect? | all? }`.
- `route { nets? | from, to, width_mm?, fresh? }`: the router as a helper. It routes only those
  connections (nothing given: every open one), round the drawn copper, which it never moves; what
  it lays is added as drawn copper with ids, marked as the helper's (`by: 'helper'`, as is the
  router's copper taken over), for the agent to keep, edit (then it is the agent's) or erase.
  `fresh` first takes up the helper's copper of those nets (nothing given: all of it; for one
  connection, its whole net) and lays it again round the agent's own: for when the helper's copper
  is in the way, or should adapt to a path the agent redrew. A fresh run the user stops changes
  nothing (its best pass so far is no better than what it would take up).
  With `rect` or `parts` (2026-12-11), `fresh` takes up only the helper's copper there: the tracks
  that run through the rectangle, or end on those parts' pads, and the vias in it or by them, of
  the nets given or of any net, with what that leaves hanging (below), so each connection goes back
  to its next pad or junction and the rest of the net stays as it lies. Before, laying two ground
  tracks again by a regulator meant `fresh` on GND: the whole board's ground taken up.
  Nets with an impedance rule are routed first, as one unit: a pair with a gap as a coupled pair
  (one search for its centre line, the two tracks drawn either side at the rule's gap, its via
  transitions together), a single line before the rest, so the plane under it stays whole; the
  effect names a pair it had to route apart, and why (`RouteResult.lines`, `pairroute.ts`).
- `design_query get_copper { nets?, rect? }` lists the drawn copper by id (and `by`). On the
  router's copper it lists it read-only, at most 100 tracks and 100 vias (`more` says how many
  matched), by the ids `set_copper_mode drawn keep: true` gives them (`routerCopperIds` in board.ts,
  shared by both, so the listing and the takeover agree); a group's vias by `group`, its stubs not
  listed. Routing again may renumber them. `DRC.FAB_HOLE_SPACING` names each via by the same id (or
  its group and the pad it is at) and where it stands, one finding per pair of holes;
  `get_diagnostics code: "DRC.…"` lists a board finding the design's list does not carry.

**What the helper cleans up and sizes** (2026-12-11, `routeDrawn` in copperops.ts). Before it
searches for nets (not for one connection), the helper takes up its own copper left hanging on
them (`hangingHelper`): a track with an end that meets no copper of its net (a pad on its layer, a
via, another track on its layer; the net's pour on its layer only where the other end meets one of
those), a via that joins fewer than two things (one where its net has a plane or pour to drop
onto), and so on until nothing more hangs. A piece that touches nothing but the pour is a leftover
(issue #361: a ground drop left under an inductor after its part moved away). Only copper marked
`by: 'helper'`; the agent's own counts as copper to land on and never goes. The effect names what
went. Found on spiral2: three VBUS tracks erased by id left a fourth as a stub, which the next
`route nets` routed past. A net of at most four pads with `max_current` and no width of its own
(`set_net track_mm`, an impedance rule, `width_mm` on the op) is laid at the width that current
needs (`currentWidth`: `trackWidthFor` at the board's allowed heating, on the thinnest copper of
the layers that take tracks, 3 mm at most), where that is more than its class's width; the search
necks it at a pad too small (§5.7) and falls back as for any set width. The effect names the width.
Four pads, because such a net carries its whole current between them (a switch node, the way
through an inductor or a fuse), while a rail branches and what a branch carries is not known:
tried on every net with a current, +3V3 (2 A, pull-ups all over the 56-part bench) came out at
0.8 mm to each of them with 24 more tracks and 4 more single vias, each a `DRC.VIA_CURRENT` error
(10 errors against the router's 6). A rail gets its width from the agent (`set_net track_mm`) or a
plane, as before. Only the helper does this: the router's copper is unchanged (a net's width is in
its copper's key, so sizing there would route every kept board again). A pad whose copper already lies on its pour's layer (a drop drawn
before, a pad on that layer) waits for the pour like a pad with a reserved drop site, however close
the two pads are (`onPour` in router.ts): asked for GND again on a finished 2-layer board, the
helper laid a track beside every drop (7 on the buck) and now lays none.
The helper's tracks then lose their jogs (`withoutJogs` in copperops.ts, issue #406): where an
off-grid pad centre met the grid, a run of pieces with one shorter than the width (as `DRAW.JOG`)
that lies along a single straight or 45° piece, every corner within half the width of it, becomes
that piece. The ends never move, and a merge is kept only where the copper stays clear (`firstClash`,
keep-outs) and meets every piece of its net the old one met. On the buck, FB between R1 and R2
(pads on one line) was laid out 0.028 mm onto the grid and back and is now one straight piece.
Before that, the router lays the last piece into a pad onto the pad centre itself (`alignEnd` in
routetracks.ts, issue #406): the last corner slides, never the pad end. A drop's own new via moves
onto the pad's line before a step is hidden under its ring; a corner that already turned on or next
to a pad may still slide (only a move that brings it nearer the edge is refused); and a run across a
pad's long side with a sub-jog step on the pad ends in one 45° or square piece inside the pad. On
the buck FB no longer steps 0.01 mm onto R2's pad; on twoBoards() the GND drop from U1.7 had its via
0.03 mm off the pad's line. A step stays only where the two ends admit no track without a short
piece (pad centres 0.07 mm off one line), and `DRAW.JOG` names it. A track that leaves a fine-pitch
pad by its escape keeps to the pad's centre line instead, and a small step just before a pad big
enough goes into the pad (§22).
Last, the route op tidies what it laid as `edit_copper align_to_pad` and `straighten` would
(`tidyDrops` in copperops.ts, issue #462), for the helper's new copper only: a new via whose tracks
are all new and end at its centre, with a track from a pad, moves across onto that pad's axis or a
45° line from its centre where that is within the via's radius and adds no clearance finding; then
each new track with a piece shorter than its width is straightened where clear, kept only where it
adds no piece off 45° and leaves its pad-anchored ends at the pad centres. With a GND plane on B.Cu
the buck's U1.7 drop had its via at 17.6, 10.3 (the pin at y 10.27, a 0.08 mm piece) and C2.2's a
0.1 mm piece below a 45° one; both now run in one piece.
Then it takes out a layer hop it did not need (`dropHops` in copperops.ts, issue #456): where a new
track on one layer ends on a new via, a piece of 10 mm or less on another layer runs from it to a
second new via, and a new track goes on from there on the first layer (each via met by just those two
tracks, at its centre, on no pad), the piece is laid on the first layer instead and both vias go, if
it keeps clear there of other nets' copper, the edge and the keep-outs. Never a placed or thermal
via, a plane net's (its vias are drops), a net with an impedance rule, or copper the agent drew,
laid or locked. The effect says so (`1 layer hop laid on F.Cu instead (2 vias fewer)`). A CC1 laid
F.Cu → via → 2.5 mm B.Cu → via → F.Cu, crossing nothing on F.Cu, now stays on F.Cu.

**Nets that look bad, named** (`laidNetsText` in copperops.ts, issue #405). The effect ends with the
nets the helper laid now (not those with a plane, whose vias are drops) that have 2 or more vias laid
now, or a detour of 1.5× and 2 mm or more: all the net's drawn track length over its pads' shortest
tree (the ratsnest's lines). Worst first (vias, then detour), 8 at most and "and N more", e.g.
`PD_SDA (3 layer changes, detour 1.8×)`; nothing when none. It says what was laid, it changes
nothing. Router copper is routed by the board view after the op, so its effect has no such list.

**A bus as lanes** (`route nets: [...] together: true`; `lanes.ts`, issue #405). The nets' start part
is the one with most of them on it (ties: by refdes), the end part the next; a net without a pad on
both is routed on its own afterwards and named. The nets are ordered by their pins across the line
from start to end at each part; the pairs the two orders swap are the crossings no one layer avoids,
and orders that disagree are named (laid in the start's order). The layer is the outer one all their
pads at both ends are on (top first). They are routed one after another, one router run each, from
the edge whose net runs shortest (the inside of a turn), held to that layer (as `set_net layer`), each
seeing the lanes before as drawn copper and following the last one (`RouteInput.lane`): steps on a
band at the lane pitch (half of both widths plus the clearance, ± one grid step) beside it cost 0.5
less (`LANE_GAIN`, in the fine search and the coarse way). The tracks are straightened as always, so
the bias decides which side of something in the way a lane takes (the bus stays together), not its
exact spacing. A net that finds no way so is routed on its own after the lanes; if that leaves a
connection open, the whole group is routed as usual instead and the effect says so. The effect: `4
nets as lanes on F.Cu from RN1 to RN2 (B0, B1, B2, B3), 0 crossings, vias 0/0/0/0`. Differential
pairs are not planned here (see `draw_pair` and the impedance rules).

**Checked at once.** What `draw_track`, `draw_pair`, `draw_via`, `edit_copper` and `tune_length` laid, and what a move dragged
along, is checked when the transaction is applied (`annotateChecks`: the copper DRC, edge, fab
limits and the soft checks, focused on those ids, on the placement as it is; pours fill round the
copper later and never clash). The op's effect ends in `check: clear` or names the findings, so the
agent fixes a short in the next call instead of finding it in `get_board`. A track and the via it
ends on drawn in one transaction are judged together. The board's own findings name drawn copper
by id (`track t7 (SS)`) and carry the ids as entities: a soft rule can be waived per track.

**Parts and copper.** With drawn copper the placement is frozen: from the stored placement only
what is moved on purpose moves (the part placed, and rigidly the small parts that follow it); the
placer's clean-up passes (nudging followers back, flipping two-pin parts, settling overlaps,
aligning rows) do not run, so an overlap shows as a DRC error instead of moving a neighbour that
has copper on it. Switching to drawn stores the placement as shown (the stored one is not quite a
fixed point of those passes; without this the router's copper taken over came out with 2 errors).
After an op that moves parts, `followParts` moves the copper by each moved part with it: the
tracks ending on its pads, from that end as far as their points stay within 1 mm of its old
courtyard, the vias such a track ends on and, in turn, the tracks ending on those (a pad's drop, a
fanout). A track whose two ends go with parts moved alike moves whole. Where a piece runs between a
point that moved and one that did not (or moved otherwise), a corner is put back next to the point
that moved least, keeping its piece's direction, so a piece that ran at 45° does again. Joints
are kept: before the move every place where copper of one net touches is noted (a track end on
another track, as the router joins copper; a via on a track, where it changes layer mid-track; a
track end on a via), and after it what lost its contact goes back onto what it touched (a via onto
the nearest point of its track, a track end onto its via or track, the piece to it bent to 45°
where it can be). Without that, 25 random moves on the router's copper broke a signal net; with
it none (the GND pour still loses pads on that test, where the moves pile parts onto each other).
After it, a corner where a track now turns back on itself is cut and the pieces joined at 45°
(`unspike`: on the 56-part bench, 448 moves and turns leave no sharp corner, spike or self-crossing),
and a track whose ends met (a via landing on the pad it was joined to) is gone. A new part goes to
the nearest free spot (`legalize`), the others staying. A part turned over to the other side takes
nothing along (its tracks would be on the wrong layer; their ends on its pads follow the pads).
The move's effect says what followed, and the copper where a moved, turned or new part now stands
is checked with it (a part put onto a track: the op says so). A part that was not on the board when the transaction
began (added in it, or placed from parked) takes only the track ends anchored to its pads (drawn
`from`/`to` its pads): where the placer first put it is no position of the user's, and copper that
merely lay on its pads there stays (issue #469: 48 LEDs removed, added again and placed at their
old centres in one transaction dragged a 1.1 mm supply rectangle into a 219 mm track with 40
shorts). The design_edit answer keeps a long transaction short (`compactTx`): the effects are cut
to one length so they take at most 6000 characters together, and the introduced findings are
listed while they fit in 5000, the rest counted by code.

**Laid again after a move** (2026-12-11, `relayBroken`, called by `Kernel.transact` once all ops of a
transaction are applied). Following keeps the copper attached, not legal: on spiral2 three moves
left VBUS across a resistor's pads and two ground tracks, and the agent erased 19 tracks and vias
by id before routing them again. Now the helper's copper the moves broke is taken up and laid
again by itself. Broken is copper marked `by: 'helper'` named in a `DRC.SHORT`, `DRC.CLEARANCE`,
`DRC.EDGE_CLEARANCE` or `DRC.KEEPOUT` finding of the check on what the moves touched: of two
pieces the one the moves touched (the track that came, not the one it now crosses; both where both
were touched), and a stationary piece only where what came to it is not the helper's to take up
(the agent's own copper, a pad of a moved part). Out of shape
is a helper via that moved into a land pattern (`DRC.VIA_IN_PAD`) and a helper track the move
stretched (not one that went along whole) into `DRC.NECK`, `DRAW.ANGLE`, `DRAW.DANGLING` or
`DRC.ACID_TRAP`. With them goes what they leave hanging, and the helper routes those nets' open
connections round everything else (every open connection of those nets, so one open before is
closed too). Where that leaves a connection open, the copper that was only out of shape goes back
as it followed (it connects, with a warning) and only the broken copper is laid again. The agent's
own copper is never taken up: it follows, and the op's check names what is wrong with it. The
effect of the last op that moved parts on the board says what went and what was laid; `place
reroute: false` leaves all copper as the move left it. Any op that moves parts does it (a part
added onto a track, a footprint that grows), and so does the user's drag. The check names one
finding per pair of nets at a spot, so two tracks stretched along the same way show as one: for
this every piece too close to other copper is asked for (`copperDrc` with `every`). On spiral2
(two of the session's moves back and a third, on the board as it was saved) the transaction takes
1.2 s instead of 0.3 s and no connection is left open: 15 of the helper's pieces are laid again,
8 that followed the parts and 7 that a track the agent had drawn itself came to lie across; the
one short that stays is that track on a pad of the moved transistor, the agent's to redraw. On the buck, each part moved 3 mm
along an axis or 5 mm diagonally: of the 42 moves that left a short, 25 come out with no short and
no open connection, and the other 17 put a part onto another part or against the board's edge,
which no copper mends.

The search runs as a route step after the transaction's ops (`tx.ops.length + 2 × board`, and one
more for the second try), so the app's helper worker carries it like any `route` op: a
transaction without a `route` op is first applied with `HelperHooks.defer`, the kernel refuses it
with `HELPER_NEEDED` where it would have to search, and the app then searches in the worker and
applies it with the results (`transactEdit`). A stop leaves the broken copper as it lies.

A move's effect also names the parts it put on top of each other, off the board or too near the
edge (`placement: error DRC.COURTYARD_OVERLAP: …`): the placement is frozen, so nothing gives way,
and before this the overlap showed only in `get_board` (C6 carried into L1 with U1).

**The helper off the kernel.** A transaction with a `route` op on drawn copper is run first in a
worker of its own (`helper.worker.ts`, a copy of the working design): the kernel stays responsive
(a query answered in 9 ms while the helper searched the bench board), the Layout view shows the
copper laid so far with a Stop, and the result per route op (`RouteHelperResult`) is then handed to
the kernel's transaction (`HelperHooks.results`), which lays the same copper without routing again.
Stop hands over the best the running op had found (`stopped`, the effect says so). The results
are laid only on the working copy they were found for: the kernel counts its revisions
(`draftSnapshot`), and a transaction given results for an earlier one is refused (`STALE`); the
app then searches again on the design as it is (a drag or an undo during the search), three times
at most, then the kernel routes itself. Route requests run one after the other. The route ops of
one transaction share 40 s, well inside the server's minute for a tool call. The agent's
`design_edit` and the app's buttons both go this way (`transactEdit` in the app).

**In the Layout view.** The side panel's Copper section switches modes (the agent draws, from the
routing as it is or from scratch; back to the router after a confirm), asks the agent to draw
(✦), and lays the helper's copper again (route fresh). Its Route becomes Route open (the helper on
every open connection). Hovering a drawn track or via shows its id.

**The router as a fixed engine.** `RouteInput.drawn` hands the router the copper verbatim
(`keptCopper(…, asDrawn)`: nothing checked or dropped, pieces joining no pad included, stamped as
obstacles) and the scope it may lay copper for (`only`: nets, or pairs of pads). Out of scope it
lays nothing: no connections, no drops to planes (`mayDrop`), so the board view of drawn copper
is one pass without a search, then the pours made for that copper and what it joins (§20). Open connections are counted
between the pieces each net's copper is in (`openBetween`), not the router's spanning tree, so a
net drawn in another order than the tree's is not reported open.

**Hard and soft rules.** Errors are hard and refuse `propose` (the app's propose checks the routed
board's errors with drawn copper; before, copper DRC errors did not block it at all): `DRC.SHORT`,
`DRC.CLEARANCE`, `DRC.EDGE_CLEARANCE` (now on straight edges too: the router never went near them,
the agent may), the fab's limits, parts off the board or overlapping, `DRC.UNROUTED` ("not drawn
yet", unless `propose open_connections` says why). Warnings are soft, the agent's judgement:
`DRAW.DANGLING` (a track end meeting no copper of its net; an end in the net's pour counts as
joined only where the track's other end meets a pad, via or track of the net), `DRAW.ANGLE` (a piece off 45°, the
short jog onto a pad aside), `DRAW.JOG` (a piece shorter than the track's width, at most 0.25 mm, that is
not the whole track, as where an off-grid pad centre meets the grid; or a piece that turns back by more
than 90° on the one before, an out-and-back zigzag), `DRAW.REDUNDANT_VIA` (a drawn via that joins nothing a plated hole or
another via of its net within 3 mm already joins: on every layer what it touches, also a track running on beyond the 3 mm, reaches that hole without it (so neither via of a
layer hop between two pieces of one layer is named), and a pour it
lies in holds the hole too, unbroken between them; add_vias' vias aside, and of two that make each other redundant the one drawn
later is named; it is never removed by itself), `DRC.PAD_OVERHANG` (a track's copper beyond a pad it ends on, by any amount), `DRC.PAD_OFF_CENTRE` (a power track into a pad more than 0.1 mm or 10 % of it off its centre axis), `DRC.VIA_IN_PAD` in a small part's land pattern (a via over another
net's pad is a short anyway), `DRC.PLANE_VIAS`, `DRC.BULK_CAP_VIAS`, `PLANE.SPLIT_CROSSING`, `PLANE.GAP_NARROW`, `DRC.ACID_TRAP`, `DRC.NECK`, `DRC.THERMAL_SPOKES`, the user's rules (`RULE.*`, §19), silkscreen.

**Shorts in `get_diagnostics`.** The board's copper-to-copper findings (`DRC.SHORT`, `DRC.CLEARANCE`:
pads, tracks, vias and pours of two nets, a pad on no net counting as a net of its own) are also in
`get_diagnostics`, from the copper where the board is routed or drawn (`routedNow`), else from the
placement (pads that touch, `padShorts`). Through 0.6.1, `get_diagnostics` carried the schematic's
and cross checks and the production files' read-back, not the board DRC: on a drawn board a land pattern
edit (`set_footprint`) that moved an unconnected pad under a GND track, and two parts' pads touching,
showed only as `FAB.SHORT`. Each message names both copper items (`U1.3 (not connected)`, `track t1
(GND)`) and what to do: move or erase the drawn copper by id, else move the part or route again.
A transaction counts them too (2026-12-11, `Kernel.counted`): its `counts`, `introduced` and
`resolved` are worked out from the design's findings plus these and the assembly's checks, the list
`get_diagnostics` pages. Before, a move that shorted VBUS to ground answered "errors: 0" with the
shorts only in the effect's text. For the transaction they come from the placement (pads, drawn
tracks and vias, `quickShorts`), not from the filled board: pours fill round the copper and never
clash, and filling them would double the time of an edit (0.2 to 0.6 s on spiral2).

**A footprint that changes under the copper.** A value can change a part's package (`set_param`
voltage 50V on a generic 0603 capacitor sizes it up to 0805, `packageChoice`). The placement key
leaves pad sizes out, so the routing stays done and the copper kept with the design is checked
against the bigger land as it is: `get_diagnostics` and the board find a pad now over or too close
to a via, the same in the session as after a reload. The transaction's own checks are the
schematic's, so such an edit used to answer with nothing new. Now the `set_param` effect names the
change (`C1: voltage=50V; package 0603 → 0805 (50V rating): …`), and where the board's copper is
current (kept for this placement, or drawn) the transaction lays it once more and adds the
`DRC.SHORT`, `DRC.CLEARANCE` and `DRC.VIA_IN_PAD` findings at that part's land to `introduced`
(those that were not there before), also where `set_footprint` changes the pads under the same
package name. An edit that changes no package and no pad lays nothing. The planes are not kept with
the copper: they are made again from the kept tracks and vias and the pads as they are now (§20),
so a plane keeps its clearance round a pad that changed, without routing again (while planes were
stored, a USB-C shell's slotted pad widened 1.0 → 1.1 mm left the In2 plane 0.11 mm from it until
the stored shape was mended).
`get_board` answers from that kept copper too, as `get_diagnostics` and `propose` do (it used to say
"not computed here" with no findings until the board was routed or shown). A finding between a pour
and other copper is placed at that other copper.

Bench (`bench/drawn.ts`, the 128-part board of `bench/board.ts`, 3 clusters):

| | router | drawn, empty | helper on everything | view after it | taken over from the router | U10 moved 0.5, 0.5 mm |
|---|---|---|---|---|---|---|
| 2 layers | 7.9 s | 0.1 s, 282 open | 8.2 s, 0 open | 0.2 s | 0.2 s, 0 errors, 0 warnings | 0.2 s: 30 tracks, 14 vias followed |
| 4 layers | 1.8 s | 0.2 s, 282 open | 1.9 s, 0 open | 0.3 s | 0.3 s, 0 errors, 0 warnings | 0.2 s: 15 tracks, 6 vias followed |

The move puts U10 and the parts that follow it into their neighbours on this dense board: the
errors after it are those overlaps and what the copper meets there, for the agent to settle.
Before the placement was frozen, the same move nudged dozens of parts and broke 250 tracks.

What to find out with it: how many tool calls and tokens a board takes when the agent draws the
critical paths and leaves the rest to the helper; whether its boards are better where the user
cares (switching loops, drops, returns); and so whether the router's machinery (§5.1–§5.5,
incremental routing, the copper cache, progress and stop) can go. Not done yet: the user cannot
draw or drag copper in the view (only the agent draws; the user moves parts), a track of the
agent's own is not pushed aside by a part moved onto it (it is only reported; the helper's is laid
again), and turned-over parts leave their copper behind.

    node --experimental-transform-types packages/kernel/bench/drawn.ts 2 3

## 10. Placement and copper hand in hand (suggest_moves, 2026-10-23)

The user: *people place and route in parallel and iterate; the rough outline (which block goes
where) stays, but single parts change while the layout goes on. The agent treats the placement as
fixed, so the simple fixes while routing are not considered.* Three reasons it did: the guide
told the story as a waterfall (placement, planes, then route as the last step, once the
arrangement is final); a placement change meant working out coordinates without seeing the
effect; and each attempt cost a routing round trip.

**Two levels.** The floorplan (the main parts: ICs, connectors, regulators; where each block sits)
is settled first and changes on purpose (try_placements compares arrangements). The detail (the
small parts round them) stays open until the copper is done. The guide now says so, in router and
drawn mode.

**The kernel finds the simple fixes** (`suggest.ts`, `design_query suggest_moves { parts? | at?,
radius_mm?, max? }`; nothing given: the parts at the first open connections). The small parts
there (two or three pads, not connectors, not locked, not the user's) are tried turned (90°, 180°,
270°), swapped with an identical part within 6 mm, and shifted 0.5 and 1 mm each way; behind those,
the far tries: 0.5, 1 and 2 mm along x, y and diagonally, turned or not. Each try is screened on
refine.ts's ratsnest model (`screenMoves`: it must fit, and it may tangle the ratsnest only a
little: room for a path can cost some). A try is applied as a `place`, so it must fit as a placed
part must, not as the placer keeps its own: its courtyard clear of the others' (not 0.3 mm off) and
the edge clearance from the edge (not the placer's 1.5 mm more). The best twelve are routed, the
small changes first with four kept for the far ones; a try after which the placer moves more than
three other parts (a placement that is not settled) is skipped, since its rip-up would be most of
the board. The routing is a local rip-up round
the moved parts (router copper within 1 mm of where they stood, and copper of other nets their
pads now meet, taken up; drawn copper follows the part instead) and their nets routed again round
everything else, three passes. Each is measured against the same rip-up without the change (one
per set of parts), so a try counts only for what the change itself closes; with drawn copper, the
errors the moved copper makes count against it. What closes connections comes back best first,
each with the place ops to apply (and with drawn copper the route to run after). When routing
alone closes them, it says so. When nothing was routed, it says why: the parts at the open
connections that stay (each with its reason: locked, placed by the user, a connector, a main
part), no room round the parts tried, or tries that overlap or set the placer moving once placed.
The app runs it in the trial worker, as try_placements.

*Pin and gate swaps (2026-11-22).* Next to the moves, `swaps`: for the parts named or round the spot
(nothing given: every part on the board), each swap of two members of a swap group the part card
declares (`data-model.md` §2; an LM358's channels, a resistor array's resistors and ends) is applied
with `swap_pins` itself on a copy, so a swap it refuses is never offered and no rule is kept twice,
and the board placed again. A swap is kept when it gains at least 0.5 on placement_measures (4 ×
crossings + ratsnest mm) and adds no placement finding; best first, each with its `swap_pins` op, the
crossings and ratsnest mm before and after (as get_board measures them once it is applied), and
`schematic_change: true`: it changes the netlist, so it is the user's to review in the changeset,
then routed again. They are measured on the ratsnest, not routed, so the turns and shifts and their
order stay as they were; members with the same nets (both unconnected) are not tried, and at most
24 swaps are, so it stays fast.

*MCU GPIO swaps (2026-11-22).* A swap group can be a set of MCU GPIOs with `functions`: what each
member pin offers besides plain digital I/O, copied from the datasheet's pin-function table. A wrong
GPIO swap is a dead board (a UART RX moved to a pin without the UART), and nothing in a design says
which function a net uses, so the net says it: `set_net needs` (`"GPIO"` for plain digital I/O, a
function such as `"SCL"` or `"OC0B"`, or `"ADC*"` where any channel of a kind serves; never `*` for
paired roles like the comparator's AIN0/AIN1). `swap_pins` moves each net of the swap (both ways)
only to a pin offering all it needs; a net without `needs` moves only between pins offering the
same functions. On the ATtiny85 no two GPIOs offer the same, so its swaps need the nets' needs set
first, and `suggest_moves` offers none until they are (it applies `swap_pins`, so the rule is kept
once). The bundled `microchip:ATTINY85-20SU` groups PB0–PB4 from Atmel-2586Q Table 10-3 (p. 60);
PB5/RESET, VCC and GND are in no group. Imported MCUs get no groups yet: their functions come in as
pin text (`alt: …`), not as a checked group.

*Too few tries (2026-11-21).* Dogfooding found "none of 0 tries" and "none of 2 tries" with
connections open. The screen held the tried parts to the placer's own spacing (0.3 mm between
courtyards, 1.5 mm plus the edge clearance from the edge), but the placer packs its parts closer
(0.03 to 0.25 mm apart), so on a crowded board nearly every turn and shift was dropped unrouted.
On a placement that is not settled, each try also set the placer moving a dozen other parts, and
the trial routed some 80 nets at 2.3 s a time against its 800 ms budget: two tries in the 15 s. On
the 128-part bench at 51 × 57 mm, `parts` R508, R104, C51, R118: 81 of 402 tries fit (9 of 50
before), the best 12 are routed in 9.6 s (9 in 4.7 s before), and "R508 1 mm left, turned to 180°"
comes back.

On the 128-part bench routed for only 1.5 s (8 open connections), it tries 12 changes in 8 s and
finds "R104 0.5 mm right"; applied and routed again with the same 1.5 s, the board is complete.

Next steps, not done: offer the suggestions unasked (get_board's open connections could carry the
best one, computed in the board worker after routing); let the router try them itself when it is
stuck (with the user's parts out of bounds, reported in the effect); equivalent MCU pins as swaps
(swap groups with their alternate functions, from the datasheet's pin table); and blocks as areas the parts keep to (rooms, done: §15).

## 11. A steadier placer, and congestion as a placement measure (2026-10-29)

Two follow-ups of §8, both measured on the benches (`packages/kernel/bench/`).

### 11.1 A move touches what it needs

**Measure.** `bench/board.ts 2|4 1|2|3 steady 6` places the bench board, then moves six small parts
(two-pin) and six main parts, one at a time by 1.5 mm with `place` (the user's choice), and counts
the other parts that moved by more than 0.05 mm or turned, not counting the parts that follow the
one moved (they move with it, by design), and the furthest any of them went.

**Causes** (found by following one nudge through the placer):

- *A choice and the placement disagreed.* A part the user placed keeps its spot in the ledger; the
  placer then nudged it clear of a neighbour and stored the result. Laid out again from the stored
  placement, the choice was applied again at the old spot, pushed the neighbour again, and so on:
  every layout re-pushed the same parts, and each later move started from a board that was not at
  rest.
- *The clean-up ran on the whole board.* From a stored placement `settle` and `alignSimilar` still
  ran over every part: `separate` snapped even the part that stayed (a user's choice, 0.05 mm off
  its pad-1 grid), `alignSimilar` picked the line of each row or column of similar parts again (1–2
  mm when a group changed), and parts the alignment had left 0.03 mm off the grid were snapped back
  at the next layout, so five parts shifted on every layout, with no move at all.
- *Followers were relaxed again.* The parts that follow a moved part (a connector's 38 small parts)
  went through 60 relaxation steps towards their nets and the small parts of an IC were put at its
  pins again: 1–15 mm for a 1.5 mm nudge of the parent.
- *No room meant a jump.* A pair the separation could not pull apart went to the nearest free spot
  (`legalize`), wherever that was, or grew the outline by 10 %. (The outline did not grow in these
  runs; §8 named it from an earlier one.)

**Fixes** (`board.ts`, `apply.ts`):

- From a stored placement, the parts that moved (the part placed, its followers, new parts, those
  off the board or in someone's way already) are *active*; every other part is held still while the
  board is settled and aligned. A held part that an active one overlaps joins the active ones and
  gives way; that repeats, round by round, so a nudge into a pack pushes a chain, each part by what
  it must. Only when that finds no room are the parts in the way moved to the nearest free spot,
  and only then is the whole board settled again (it may grow).
- Choices are recorded where their part ended up (`choicesWhereTheyStand`; relative ones in the
  anchor's frame; a two-pin part turned round by 180° keeps the direction chosen), and a choice
  within 0.005 mm of the stored place is not a move. The placement shown is the stored one.
- Parts held still are neither re-snapped nor re-aligned; `separate` snaps only what it moved.
- Followers move with a parent that went less than 3 mm without turning exactly as it did; the
  relaxation and the re-hugging of an IC's small parts only follow a longer move or a turn.
- Two-pin parts that share a small net with a part that moved are tried turned by 180° (they may
  face it the other way round now).

On a dense board (103 parts on 65 × 30 mm with four mounting holes) adding or replacing one or two
parts still moved 30 to all 103 parts already placed, up to 56 mm, on every edit: parts packed
closer than the spacing (0–0.2 mm between courtyards, no overlap) or inside the edge margin counted
as "in someone's way already" and were settled again each time; a new part left on a placed one
pushed that one, and the chain went through the pack; and the mounting-hole pass pushed every pair
on the board apart once anything overlapped a hole. Now (`placer.ts`, `test/dense-add.test.ts`):

- Only a part that truly overlaps another, is off the board, outside its room, or outside the
  margin of an outline that changed starts active. A tight pack and an edge that stayed are left
  as they are. On an outline that stayed, a stored part counts as off the board only when its
  body leaves the board or its pads come closer to the edge than the edge clearance: a connector
  or switch flush with the edge has its courtyard 0.05–0.6 mm past it, and is where it belongs
  (it used to start active, was pushed into the row behind it and took 9–54 parts with it, up to
  48 mm). The parts only turned round by 180° are not active (their footprint stays put).
- A new part that still lands on a placed part or a keep-out (hole, cutout, keep-out, rounded
  corner) after its relaxation goes to the nearest free spot itself, the placed parts held. It
  does not pull placed parts in to give way afterwards, nor does a placed part it overlaps start
  active: on a board with no free spot left it stays where it landed (its overlap shows as a
  check) and nothing else moves.
- Every nearest-free-spot search from a stored placement has the keep-outs standing in as fixed
  parts, so no part goes onto a mounting hole.
- The keep-out pass moves only the active parts and those on a keep-out; on the user's outline
  what cannot clear goes to the nearest free spot, on a proposed one a part pushed onto another
  takes it along (as before). A stored part already on a keep-out (a short with a hole) moves off
  it on the next edit, wherever that edit is: it is an error, not a choice.

What is left: a part added in one edit is not stored, so the next edit places it again with the
next new parts (it may land elsewhere) until the placement is stored (a `place`, `route`, …).

Six moves of 1.5 mm; other parts disturbed (furthest), before → after:

| | small parts moved | main parts moved |
|---|---|---|
| 2 layers, 3 clusters (130 parts) | 69 (7.1 mm) → **6** (2.6 mm) | 326 (10.2 mm) → **26** (5.1 mm) |
| 4 layers, 3 clusters | 167 (10.0 mm) → **17** (8.2 mm) | 216 (17.6 mm) → **30** (3.5 mm) |
| 2 layers, 1 cluster (56 parts) | 16 (1.5 mm) → **4** (3.0 mm) | 55 (8.4 mm) → **7** (1.4 mm) |

A move takes the same time or less (160 ms against 160–320 ms on the 130-part board). Incremental
routing profits: after the same six moves on the 56-part board (`bench/board.ts 2 1 6`) the router
kept 157, 188, 74, 168, 147 and 206 of about 200 tracks before and 157, 189, 181, 197, 200 and 197
after; every move now needs one pass (two of them needed two), 0.9 s in all against 1.4 s. What is
left: a part dropped on a pack still pushes its neighbours, and a part pushed against a held one can
jump past it (the furthest values above). `test/board.test.ts`: the buck's eleven two-pin parts moved
in turn disturb at most six others (the placer moved 22), and the board shown is the stored
placement.

### 11.2 Congestion

`congestion.ts`, RUDY-style, in milliseconds: every ratsnest line (the nets routed as tracks, as for
the other two measures) spreads its Manhattan length evenly over its bounding box (at least 1 × 1
mm) on a grid of 3 mm cells; a cell's capacity is the track its signal layers fit in it, the free
area over the pitch (track + clearance), with pads and their clearance taken out on their own layer
(a dedicated inner plane carries no signal). What counts is the demand above 40 % of the capacity
(the router never fills a layer: vias, detours, escapes): `overflowMm` summed over the cells, with
`peak` (the worst cell's demand over its capacity) and `hot` (cells over). It is in
`BoardView.measures.congestion`, `get_board` `placement_measures` (`congestion_mm`,
`congestion_peak`) and `try_placements` (`congestion_mm`, `routability`).

One score for the searches, `routability` = 4 × crossings + ratsnest mm + 8 × congestion mm (lower
is better). It is the cost of `refinePlacement` and `exploreMain` (their model keeps the grid and
draws again only the lines a move changes: `Grid.delta`), the screening of `suggest_moves`, what
`refine_placement` and `propose_placement` accept (a refinement is kept if the placement as the
placer then makes it scores lower), the explore step of `try_placements` and, after the open
connections and the placement problems, the order of its options.

**Validation** (`bench/congest.ts`): the bench board placed 24–40 ways each (the main parts shifted
and turned at random, the placer putting the small parts round them), each routed to completion, then
Spearman's rho between each measure of the placement and what routing gave. Four sets, 124
placements: 2 layers 1 cluster on the proposed size and squeezed to 80 %, 4 layers 1 cluster squeezed
to 80 %, 2 layers 2 clusters squeezed to 85 %. Mean over the sets:

| measure | vias | track mm | router passes | open connections |
|---|---|---|---|---|
| crossings | 0.44 | 0.63 | 0.43 | 0.35 |
| ratsnest mm | 0.34 | 0.67 | 0.26 | 0.28 |
| 4 × crossings + ratsnest mm (the old score) | 0.43 | **0.68** | 0.40 | 0.33 |
| congestion mm | 0.32 | 0.41 | **0.52** | **0.51** |
| routability (the old score + 8 × congestion mm) | 0.40 | 0.59 | **0.53** | **0.50** |

(Open connections: the unsqueezed set routes everything, so that column is the mean of the other
three.) Congestion is the better predictor of how hard the router finds a placement, the passes it
needs and the connections it leaves open, and a poorer one of the track length, where the ratsnest
stays best; no measure here predicts the vias (they swing with a small move). So the score helps
where routing is the problem and costs a little rank correlation with track length where it is not.
The weight 8 is a compromise: from 1 to 16, more congestion predicts passes and open connections
better and the track length worse. Straight-line fits of the outcomes on the measures explain little
(leave-one-out R² mostly under 0.5), so these are rankings of placements, not predictions of numbers.

On the routed benches (`bench/board.ts … place`): the refined placement of the 2 layer, 2 cluster
board routes with 124 vias instead of 131 and `try_placements` now finds an improvement on it (115
vias and 1006 mm of track; it found none before); on the 4 layer, 3 cluster board the refined
placement routes about the same (237 vias, 1516 mm against 232, 1465) and so does the explored one
(204, 1266 against 202, 1249).

    node --experimental-transform-types packages/kernel/bench/board.ts 2 3 steady 6
    node --experimental-transform-types packages/kernel/bench/congest.ts 2 1 30     (env SQUEEZE=0.8)

## 12. Parts on the bottom side (2026-10-29)

A part's side is a placement property the agent decides: `place` takes `side` (`top` or `bottom`; omitted, the
part keeps its side), so do the parts of `propose_placement` and `try_placements` (a trial can measure a
board with the decoupling caps under their ICs), and `constrain layer` sets the same thing (one `layer` entry
per part; top, the default, leaves none; a hard one is not overridden by `place`). Existing projects have no
`layer` entries and load unchanged. The placer never flips a part itself: an automatic part stays where its
side says. `get_board` says each part's `side` and lists the parts on the bottom (`bottom_side`), so a part
that is there by accident is seen.

**The footprint** (`mirrored`, `placer.ts`): pads, pin 1 and the body's chamfered corners are mirrored about the
footprint's vertical axis, then the part is turned clockwise by `rot` as on the top (KiCad's convention: a
bottom footprint is the mirror image, then turned). `rot` is counted clockwise from the top on both sides, and turning a
part over keeps it, so placing a part on the bottom at a rotation, turning it on the top and then over, and turning it
over and then turning it all give the same pads (`bottom.test.ts`); the agent's `place` op and layout guide say so
(2026-11-23: an agent found turning bottom parts inconsistent; every path agreed, only this was unsaid). Pin numbers stay. SMD pads are on B.Cu; through-hole pads
on every layer. Courtyard and body are centred, so they do not change. A drop via's spot and a part's keep-out
in the footprint's frame are mirrored the same way (`dropSpot`).

**Placement.** Courtyards collide only with parts on the same side; a through-hole part takes both sides
(`collide`). The separation, the settling, the legalizing of overlaps and the DRC (`DRC.COURTYARD_OVERLAP`)
use that one rule, so an SMD part can sit right under an IC on the other side. Turning a part over keeps
the rest of the placement as it is (`keepPlacement` first), and `propose_placement` sets the sides before it
stores the agent's choices, so a part given under an IC is not pushed off it by a pass that still saw it on top.
The congestion estimate (§11.2) takes a pad's room from the layers the pad is on (a bottom pad from B.Cu only,
a through-hole pad from every signal layer).

**Routing.** The router and the copper checks treat B.Cu pads like any outer-layer pad: a track starts on the
pad's layer, a via takes it to another, the pour of that layer clears it. Drawn copper starts on the layer of
the pad it leaves (`draw_track from C3.1` runs on B.Cu); turning a part over leaves its tracks where they are
and says so, only their ends on its pads follow (mirrored).

**Fab files.** Each side has its own copper, mask, paste and silkscreen file; the bottom silkscreen is written
only when something is printed there. The files are in the board's top-view frame, as KiCad writes them
(`FileFunction` says Bot; the viewer mirrors); text on the bottom (refdes, `add_graphic` text) is mirrored in
the file so it reads from below. The pick-and-place has `Bottom` in the Layer column, see
[assembly](assembly.md) §6. The STEP file hangs the part's body below the board, turned over about the vertical
axis. The 2D view draws the parts on the bottom in the bottom copper's colour with a dashed outline; the
Top and Bottom copper checkboxes show and hide each side's parts (pads, silkscreen, courtyards) with the layer,
so unchecking the top copper shows the underside alone.

**The cost.** A part on the bottom makes a second side at the assembly house: `bottomRefs` in the cost check
(`parts/cost.ts`). JLCPCB's Economic assembly takes one side only (the check says why it cannot take the order),
Standard charges the setup and the stencil for both sides (`setupBothSides`, the stencils), PCBWay is quoted by
sides, Eurocircuits charges the second side. The numbers are each house's entry in the repo; moving the bottom
parts to the top is one of the savings the check lists (`kind: 'side'`).

**When to use it** (the agent's guide): the user asks; a dense board whose top has no room (decoupling caps
right under the IC's pins); a quiet side for sensitive analogue parts, with the ground plane between; connectors,
switches or a battery holder that belong on the underside. Keep the parts on the bottom together and few,
leave connectors and large parts on top unless the design needs them below, say what was moved and why.

Not done: the placer proposing a side by itself; rules for parts on the bottom of a board that stands on its
feet (clearance to the table, in the enclosure's `lowest_bottom`); mask and paste DRC beyond what the Gerbers
write per side; a bottom-side view of the 2D board (mirrored, as seen from below).
## 13. Copper keep-outs (add_keepout, 2026-10-29)

An antenna wants nothing under or round it, a wide pad or a coil wants the plane cleared below it,
a sensitive node wants no via near. These are one thing: an area on some layers where some kinds of
things may not be. Before, the guide made do with area pours that left the zone free, and said so.

**The data** (`BoardSettings.keepouts`, `Keepout`): an id (`KO1`…), a polygon (a rectangle is four
corners; flat x, y in mm), `layers` (a list or `'all'`), `forbid` (any of `tracks`, `vias`,
`pours`, `parts`; default tracks, vias and pours) and a name for the label. With `part` the polygon
is in that part's own frame (origin at the part, the footprint as drawn, mirrored on the bottom and
turned with the part), so an antenna's clearance moves and turns with the antenna; the part itself,
and its pads, may stand in it. A keep-out whose part is gone is inert. The placement turns them into
`BoardKeepout`s on the `BoardView` (absolute corners, the layers that exist, bounds); the placement
key includes them, so a change makes the routing out of date.

**Ops** (`keepout.ts`): `add_keepout` (rect or polygon, layers, forbid, part, name), `edit_keepout`
(only the fields given; attaching or detaching changes the frame, so the area is given again),
`remove_keepout` (id or `all`). Refused with the reason: no area, both rect and polygon, fewer than
three corners, a polygon with no area or crossing itself, a layer the board does not have, an
unknown part. No buttons: the user asks, the agent adds it.

**Who honours it**

| What | How |
|---|---|
| Pours and planes (also inner planes) | `fillPours` takes the polygon out of where the pour may be (§20); pieces that leaves joined to no copper of the net are left out as always. The router's estimate on the grid clears the cells in it (`region`, routepours.ts). In the Gerber the keep-out is where the pour's polygons have no copper (a hole in a pour is written as a clear-polarity region); the keep-out itself is not artwork. |
| The router | Tracks: cells within half a track width of it are closed on its layers (the attached part's own pads stay reachable). Vias: `viaBlocked` (a via goes through every layer). Kept copper that lies in a new keep-out is not taken over (`keep.ts`). |
| Drawn copper | `draw_track`, `draw_pair` and `draw_via` are refused (`KEEPOUT_HIT`) with where and a fix hint; `edit_copper` is judged after the move (the effect's check). |
| The placer | A keep-out that holds parts off is a blocker like a cutout's box, on the sides its layers name (both outer layers: a through-hole part counts on either); the attached part is exempt; `refine_placement` and `try_placements` keep out of it too. |
| DRC.KEEPOUT (`keepoutDrc`) | Error: a track on a layer that forbids tracks, a via where vias are forbidden, a part whose courtyard lies in a zone that forbids parts. Finds kept, imported and drawn copper and locked parts; the router never makes one. |

**2D view**: hatched, translucent, dashed outline and a label (id and name, what it forbids and on
which layers), shown with the copper layers it holds on. The hatch is plain lines clipped to the area:
a pattern fill is lost in the PNG the agent looks at. The design document's board table lists them.

**Limits**: inner-layer-only keep-outs hold no parts; a polygon's bounding box is what the placer
keeps parts out of (the check is exact); the router keeps its grid's distance, not the exact one.

## 14. Copper against the net's current (2026-11-20)

The user: show how much current flows in the power copper, and catch a track too narrow for its
current or a single via joining two planes. Before, nothing compared the copper as laid with
`max_current`: `get_net` suggested a width (outer layer, 1 oz, whatever the stack-up), and the
agent could take it or not. This section is the first step (tier 3a of the design proposal):
every check uses the net's whole `max_current` as an upper bound on what flows anywhere in its
copper. `current.ts` (`currentCheck`, `currentDrc`), called from `layoutBoard` with the other
copper checks, so it reads only the board and the nets: setting `max_current` or the allowed
heating after routing checks the copper again without routing (neither is in the copper key).

**The current here.** Each piece of a net's copper has an amps value with a basis: `bound` (at most
the net's `max_current` flows here: no piece can carry more than the whole net) or `unknown` (no
`max_current`). A net's status follows: `ok` (every piece checked carries the bound: honestly fine,
because the bound is conservative), `unverified` (some piece carries less than the bound, and
nobody has said whether that much flows there) or `unknown`. Only `ok` is ever reported as fine;
a power net (supply or ground, `isPowerNet`) with copper and no `max_current` is `unknown`, never
`ok`.

**The formula.** IPC-2221's external curve, I = 0.048 · ΔT^0.44 · A^0.725 (A the cross-section in
mil²), for every layer, with that layer's copper from the stack-up in effect (`boardStackup`:
JLCPCB's 4 layers are 35 / 15.2 / 15.2 / 35 µm, a 2 oz tier 70 µm outside). `trackCurrentFor`,
`trackRiseFor` and `trackWidthFor` in `packages/schema/src/model.ts` are that one curve. Inner
layers use the external curve, not 2221's halved internal one: IPC-2152 measured inner conductors
no worse than outer ones. Which way it errs: conservative near a plane (most boards have one, and a
plane cools the track a lot), about right for a long isolated outer track; so a board that passes
would pass a 2152 calculator with plane modifiers too, and some warnings are stricter than needed.
Vias: `viaCurrentFor` as before (the plated barrel, π · drill · 25 µm, on 2221's internal curve,
about 0.9 A for a 0.3 mm drill at 10 °C); vias of a net within 1 mm of each other, edge to edge,
count as one group whose capacity is the sum.

**Allowed heating** is a board rule: `set_board current_rise_c` 10, 20 or 30 °C (default 10,
`BoardRules.currentRise`, absent at 10). A dense board can trade copper for heat. It is in every
number of the check (findings, `get_net`'s widths, `get_current_map`'s basis) and left out of the
placement key: it changes findings, not copper.

**The copper graph** (per net with a current, only where it has vias). On each layer its tracks,
pads, vias and each connected piece of its pours (on a 0.1 mm grid, `zoneRects` in schema: the cells
whose centre lies in the pour's polygons, §20; islands joined where they touch)
are joined where they touch (a pour reaches a pad or via up to 0.5 mm off, the relief ring); a
through-hole pad joins its layers. The via groups are the edges between the layers. A via group is
checked where it is a cut: without it, the copper falls apart into pieces on both sides that carry
current, each with a pad and either a pour, two pads, or a pad where current comes in (a `pwr_out`
pin, a connector's or an inductor's pin). That is where the whole current must cross; a group with
a second way round is not checked (the bound would say nothing about how the current splits), nor
is one that only drops a single pull-up or decoupling pad to its plane (*every pad drops with one
via* unless `add_vias drop` asks for more: the user did not want those flagged).

**Findings**

| Code | When | Severity | Fix hints |
|---|---|---|---|
| `DRC.CURRENT_UNVERIFIED` | Track pieces of a net narrower than its `max_current` needs on their layer: one finding per net, listing how many, how long, the narrowest, the width needed per layer and the worst rise. Not counted: a piece inside its own pour on its layer, a piece up to 1 mm long off its net's pads (a neck into a pad, held by its ends) | error when the worst piece is over twice its capacity, else warning | drawn: `edit_copper` with the width needed (one per width); router copper: `set_net track_mm` (and "make room and route again; do not lower the net's width", as `DRC.NECK`) |
| `DRC.VIA_CURRENT` | A via group that is a cut (above) and carries less than `max_current` | error over twice, else warning | `add_vias kind: "tie"` at the group's centre with the net's amps |
| `DRC.CURRENT_UNKNOWN` | A power net with copper and no `max_current`, once per net | info | none: the kernel cannot guess the number; the agent sets it |
| `DRC.BULK_CAP_VIAS` | A bulk cap (≥ 10 µF, or electrolytic / tantalum / polymer) on a supply with `max_current` ≥ 1 A, one finding per pad that drops onto its net's plane through fewer vias than that current wants (`viasForCurrent`), or whose nearest via sits more than 1 mm off the pad's edge (a stub). Not: a pad in its own pour on its layer, a pad whose `add_vias drop` asks for enough (`DRC.PLANE_VIAS` checks those). Per board; `get_net plane_vias.bulk_caps` lists every such pad with its vias, stub and the count wanted (issue #409); `plane_vias.power_pads` lists the same for the other pads on such a net (`powerPads`: an inductor's pads, a regulator's `pwr_in`/`pwr_out` pins on rails other than ground, a connector's pins on a power net; a through-hole pad sits in the plane and is left out), listed only, no finding | warning (soft, waivable) | `add_vias kind: "drop"` with the rail's amps right beside the pad |

The router sizes nothing for a current: it runs supplies at their width and drops a pad
with one via. So a routed board with a 2 A rail usually shows these findings, and they are the
agent's to work through: widen (`set_net track_mm`, `edit_copper`), add a tie or drops where the
current crosses layers, or raise the allowed heating where the board can take it. The route helper
on drawn copper does size the tracks of a net of a few pads (2026-12-11, §9): with `max_current`
and no width of its own it is laid at the width that current needs, necked only at a small pad.

**What the agent reads.** `design_query get_current_map` (`nets`, `rect`, `worst` default 20,
`include_ok`): the basis (rise, curve, each layer's copper, via plating), every net with a current
and every unknown power net (never cut by `worst`), and the hotspots worst first: tracks (`id` for
drawn copper, the pads at its ends, width, length, copper, amps, capacity, ratio, estimated rise,
the width it needs, the finding's code and its fix) and via groups (layers, count, drill, capacity,
ratio, `only_path`, the vias needed, the fix). `get_net` gives the width the current needs per layer
(`track.suggested_mm`, with the copper and rise it used) and a short `current` block (status, worst
ratio). Both answer only on a routed board whose copper is kept (or drawn): they never route.

**Sizing before drawing.** `calc track_current` (`packages/agent/src/calc.ts`, next to `calc
impedance`) is the agent's calculator for the same curve: two of `width_mm`, `amps` and `rise_c`
give the third (`trackCurrentFor`, `trackWidthFor`, `trackRiseFor`; no second formula), on a
layer's copper from the stack-up in effect (`layer`, default F.Cu) or `copper_um` as given, at the
board's `current_rise_c` unless `rise_c` is given (`DesignSummary.currentRise`). `via_drill_mm` adds
one via's capacity (`viaCurrentFor`, `per_via_a`) and `vias_needed` for the current. Its note says
which way it errs (conservative near a plane). The guide has the agent size with it before drawing,
then work through `get_current_map`: errors first, then the unverified pieces, then the unknown rails.

**One check, three readers.** `layoutBoard` works the check out once per routed board and keeps it
as `BoardView.current` (`CurrentView` in `packages/schema/src/board.ts`: the allowed rise, each
layer's copper, the nets with basis and status, every track counted with its index into
`BoardView.tracks`, amps, ratio and estimated rise, the via groups that are cuts). The findings,
`get_current_map`, `get_net`'s `current` block and the heat map all read it, so the user and the
agent see the same numbers. It is part of the routed board, not cached apart: a design with another
`max_current` or `current_rise_c` is another board (both are in the placement memo's key with the
rest of the design, `boardInputs`), so `test:derived` checks it with the board.

**The heat map** (Layout → layers → Current · heat map; `apps/web/src/lib/currentMap.ts`, drawn by
`BoardCanvas.svelte`). The power copper of `BoardView.current` is drawn over the layers in a
sequential scale of its estimated heating against the allowed rise: under ¼, ¼–½, ½–1×, 1–2×, over
2× (blue, green, yellow, orange, red); the rest of the copper is faint. A track that carries the
whole `max_current` is solid; one that does not (`unverified`) is dashed in its colour, with "?" in
its tooltip; a power net without `max_current` (`unknown`) is grey and dashed. Neither is ever in
the cool end. The via groups that are cuts get a ring in the same scale (heating as the ratio to the
power 1/0.44, the curve's exponent) with their count. Dashes, not pattern fills: the PNG snapshot
the agent sees keeps them. Pours and planes stay in their layer colour, "not solved" in the legend.
Tooltips read like "+5V · 0.25 mm · 35 µm · 2 A (bound?) · needs 0.8 mm · ≈ +66 °C". The map is on
by itself while a current finding is open (`DRC.CURRENT_UNVERIFIED`, `DRC.VIA_CURRENT`,
`DRC.CURRENT_UNKNOWN`, `DRC.TRACK_CURRENT`, `DRC.IR_DROP`, `DRC.SPOKE_CURRENT`), off when none is; the user's switch holds for
the session either way. `get_board_image` shows it as the view does; `overlay: "current"` or
`"none"` forces it on or off for one picture, and its text then names the colours.

**Loads, sources and the split** (2026-11-20, the second step). `set_net loads: [{ pin: "U3.VDD",
amps: 0.35 }]` (`NetAttrs.loads`; each pin on the net, more than 0 A, `null` clears; a name on several
pins shares the current between them) says what the net's pins draw, from their datasheets. A pad
with `add_vias kind: "drop"` and `amps` counts as a load already, so the agent never states one
current twice; where a stated load names the same pad, the stated load wins. Not on a capacitor's pad
(it draws no DC) or on a pad of the net's own source (a connector's supply pin, an inductor feeding
the rail, a regulator's output): there `amps` sizes the drop's vias only (2026-12-14, #493: on a 2 A
VBUS a bulk cap's drop at 2 A, as `DRC.BULK_CAP_VIAS` suggests, two 22 µF caps at 1 A and the USB-C
connector's second VBUS pin at 1 A made 6.776 A of loads, the trunk was flagged for 3.3 A and the
connector's via for 2.46 A). The sources are inferred, never asked (`power.ts`, the power walk that
`powerChecks` uses too, moved out of `checks.ts`): a net's `pwr_out` pins, a connector's pins on an
external net, and the far pin of an inductor, ferrite bead, fuse or diode whose other end is nearer
the supply (not a resistor: that is a divider or a pull-up more often than a rail). A rail the walk
does not reach that an inductor feeds from a regulator's switch node (a net on an IC's pin named SW,
LX or PH, whatever its type) has that inductor as its source (2026-12-11, spiral2: its buck's SW pin
is a plain output, so the walk from VBUS stopped at the buck, +5V had no source and fell back to
`bound`, and every decoupling stub, divider and sense pin on it was "unverified" at 3 A); the walk
goes on from the rail, never back into the switch node (a catch diode from SW to GND would make GND
a "rail"). The walk never enters a ground net either, and that inductor counts also where the walk
reaches the rail another way (2026-12-13, #450: a TVS on the input and one on +4V5_LED joined both
to GND, so the walk went VBUS → GND → +4V5_LED, the rail's TVS became its source and SW got the
inductor; a real second feed, a diode from another supply, now gives two sources). A part marked
DNP (`set_dnp`) is left out of the BOM and the pick-and-place, not out of the board: the copper must
carry its current whenever it is fitted, so a net no fitted part feeds takes its sources from the walk
with the DNP parts in (2026-12-14, #494: the USB-C input, hand-soldered and so marked DNP, left VBUS
without a source; its stated loads no longer split, the trunk was lost and 105 `DRC.NECK`, 5
`DRC.VIA_CURRENT` and a `DRC.CURRENT_UNVERIFIED` followed). A net a fitted part feeds keeps that one: a
DNP part beside it is an assembly option, not a second source. Loads on DNP parts count as stated
(they always did). With exactly one
source (one part: its pads joined), the net's copper graph above becomes a resistor network: each
track piece between the points where something meets it at w·t/(ρ·L) (ρ = 1.72e-8 Ω·m, t the
layer's copper), each via's barrel (π · drill · 25 µm, the board's thickness long), pads and each
pour island one node. The source is held at 0 V, each load draws its current from its pads, and
conjugate gradients solve the Laplacian (a tree, most nets, comes out as the sum of the loads
downstream; a loop splits by conductance). A connector source with several pads on the net (a USB-C
receptacle's two VBUS pads) is fed in parallel by its mating plug: each pad hangs off the 0 V node
through 40 mΩ per contact it carries (its pins on the net), so the current enters split by contacts
and a crossbar between the pads carries only what the copper beyond makes it (#382); the IR drop is
measured from the pads, without the contacts'. Each track then carries its largest piece's current,
basis `split`. Loads that add up to less than `max_current` leave the rest unplaced ("0.6 of 2 A
placed"): it may flow anywhere, so each piece is checked for its share plus that rest, and is
`over` only where its share alone is too much. Loads the copper does not reach (not routed yet)
count as unplaced. More than `max_current` is the power budget's check (F1), not this one: the
loads are used as given. A net with loads and no `max_current` is checked for its loads. Two
sources or more (no ratio between them), none found, or none on the board: the net stays `bound`,
and `get_current_map` says why.

Status per piece: `over` when too small for its split share, `unverified` when too small for what
it is checked for (the bound, or its share plus the unplaced rest), `ok` otherwise. Copper that
carries its split share is `ok` even where it would fail the bound: that is the point of the loads
(a stub to a pull-up stops being flagged). Via groups on a split net: a cut is checked for what
crosses it (plus the unplaced rest), and every other group that carries a share is checked for that
share alone (`shared`, `only_path: false`). **GND** with no `max_current` of its own is bound by the
sum of the rails' `max_current` when every rail with copper has one (`fromRails`), else unknown.
Its split from the loads' returns is not done: which ground pins of the source the returns go back
to is not simple to say, so GND stays on its bound.

| Code | When | Severity | Fix hints |
|---|---|---|---|
| `DRC.TRACK_CURRENT` | Track pieces too narrow for their split share (one finding per net, listing net, id, layer, width, copper, amps, the width needed and the estimated rise) | error when the share is over twice the capacity, else warning | as `DRC.CURRENT_UNVERIFIED`: `edit_copper` (drawn), `set_net track_mm` with "make room and route again; do not lower the net's width" (router copper) |
| `DRC.IR_DROP` | Split net whose drop from the source to a load pad is over 3 % of its `voltage` (one per net, naming the load, mV, %, budget and the pieces that drop most) | error over 6 %, else warning | widen those pieces (`edit_copper` / `set_net track_mm`), `add_vias tie` at a via |

`DRC.CURRENT_UNVERIFIED` now names `set_net loads` as the other way out, and on a split net says how
much of `max_current` the loads place. `DRC.VIA_CURRENT` uses the split current where known.

**The drop.** The solve gives the voltages too: each track's `dropMv` (the drop along it) and each
split net's drop to the load pad furthest down (`irDrop`: the pad, the drop, and the pieces on its way
that drop the most, found by walking back from the pad to the source along the piece that brings the
most current). In the heat map's tooltip per track. `get_current_map` adds per net `basis`,
`loads_a`, `unplaced_a`, `ir_drop_mv`, `ir_load`, `ir_worst` and `why`; per hotspot `status`,
`split_a`, `drop_mv`; `over` sorts first. On the heat map a split piece is solid in its colour (its
current is known, over or not); "(split)" in its tooltip.

**IR drop** (2026-11-20, Martin: a fixed budget). `DRC.IR_DROP`, once per split net: the drop from
the source to the load pad furthest down is over **3 % of the rail's voltage** (`IR_BUDGET`; no
per-net setting, no board rule). The voltage is the net's `voltage` attribute, the one the rating
checks read; no other is guessed (not from the net's name, nor from a regulator's feedback divider).
A net without one gets no finding, and `get_current_map` says `ir_budget: "unknown"` and why (never
fine); with one, `ir_drop_pct`, `ir_budget_mv` and `ir_status`. Warning over the budget, error over
twice it (6 %), as the other current checks. The message names the load pad, the drop in mV and %,
the budget and the (up to three) pieces that drop the most on the way; `at` is the worst of them.
Its fix hints widen those pieces in turn (`edit_copper` drawn, `set_net track_mm` router copper; a
via: `add_vias tie` with that much more current), each at most four times, until the drop is under
90 % of the budget. Only on a `split` net (bound and unknown nets, and so GND, have no drop to
judge), and only from the stated loads: where loads under `max_current` leave a rest unplaced, the
message and `ir_note` say the real drop can be higher. It errs low in two ways: a pour or plane is
one node and carries no drop (a necked pour looks lossless), and copper is taken at 20 °C (a hot
track drops about 4 % more per 10 °C).

**Load scenarios** (2026-12-11, hoihu/4k7#376). A load may name a `scenario` (`set_net loads [{ pin,
amps, scenario }]`, `NetLoad.scenario`): loads of different scenarios never draw at once (a bypass
switch on a 5 V input, a buck on a 15 V one). The split is solved once per scenario (its loads and
those without a scenario; no scenarios: one run, as before) and each track, via group and relief
takes its largest share, naming that scenario (`scenario` on the piece, in get_current_map and the
DRC messages); the net's `loads` is the heaviest scenario's, the unplaced rest is `max_current`
less that, and the IR drop is the worst scenario's (`ir_scenario`). What the loads draw at once
(`loadsDraw`: the heaviest scenario's sum) stands for their sum wherever one was used: a net's
current without `max_current`, the power tree's budget, `ERC.MATE_CURRENT`, `SEM.PIN_CURRENT`. The
trunk below is the way to any scenario's loads.

**Branch widths from the loads** (2026-12-11, hoihu/4k7#380). A net with stated loads, one source
on the board (as the split's) and no rest of `max_current` too much for the class width (power or
signal) on any track layer has a *trunk* (`routeTrunks`, current.ts): the router and the route
helper lay its own width (`track_mm`, or the helper's width for the current) only on the
connections of the net's tree (its minimum spanning tree of pads) that have a source or load pad on
both sides, i.e. that lie on the way from the source to a load. The other connections, a stub to an
0603 capacitor or a pull-up, and a drop to a pour or plane from pads that are neither source nor
load, run at the class width. The trunk's connections are routed before the net's branches, so a
branch joins the trunk's copper, not the other way round. `DRC.NECK` then holds such a net to its
class width (the current check judges the trunk). A net without stated loads is laid as before.

**Small pads are branches, not stops on the trunk** (2026-12-14, hoihu/4k7#458). The tree above is
a minimum spanning tree of the pads by distance, so a pad lying between the source and a load (the
VBUS end of an ADC divider between the USB connector and the LDO) was a stop on it: the 3 A trunk
ran into R25.1 and on out of it, through the 0603's pad (and two vias where it changed layer). Now,
on a net of 1 A or more (`max_current`, else the sum of its stated loads), the pads that draw
little (`branchPads`, current.ts: a stated load under a tenth of that, or with none stated on the
pad, a resistor's, capacitor's or LED's pad) are leaves of the tree: it spans the other pads first,
then joins each of these to the nearest pad already in it, and these connections are routed after
all others (in every pass), so each starts at its pad and ends on the nearest copper of the net, a
T. Their width is as before (the trunk rules above decide it). A net with fewer than two other
pads, and a net under 1 A or without `max_current` and loads, is laid as before. Not in the copper
key: setting `max_current` lays nothing again until the net is routed again.

**Relief joints** (2026-11-21, `DRC.SPOKE_CURRENT`). A pad or via of a net with a current that
joins its pour through thermal-relief spokes (a ring with four spokes, drawn back where no other
net is in the way) is often the narrowest copper on the current's way. Its capacity is the spokes
that connect (the pour's spokes starting at its centre, `Zone.spokes`, on every pour it joins) times one
spoke's, on the same curve as a track: the spoke's width, the layer's copper from the stack-up, the
allowed rise (four 0.25 mm spokes on 35 µm carry about 3.5 A at 10 °C). Never checked: a pad or via
joined solid (a plane with `thermal: false`, a pad with vias in it, every via, so
`add_vias drop` on a pad clears it), one with no spoke at all (`DRC.THERMAL_SPOKES`), and one whose
pour other copper of the net reaches too (a drop's stub to its grouped vias, a track into the
pour), because the spokes are not its only way. The current is the numbers above, no second solve:
on a `bound` net a joint is checked for `max_current` only where its spokes are a cut in the sense
of the via groups (the pad's side carries current: where current comes in, a second pad or a pour;
the pour's side has a pad), so a decoupling pad on its pour is not flagged; on a `split` net it
carries what the loads on its side draw less what the source there gives (plus the unplaced rest
where it is a cut), and is listed only where that is more than nothing. A net without a current
has no joints: no finding, and nothing reported as fine. One finding per joint, `at` the pad or via,
entities the net and the pad (`U3.4`) or the via's id; warning over the capacity, error over twice.
Fix hints: `add_vias kind drop` beside a pad (one via per spoke side, where the pour reaches it) or
a tie at a via, and `set_plane_style spoke_mm` with the width that carries it (up to 2 mm); never a
lower current. `get_current_map` lists them as `kind: "relief"` (spokes, `spoke_mm`, amps, capacity,
`needs_spoke_mm`), the heat map draws a ring with the spoke count round each one flagged, and the
finding turns the map on like the others.

| Code | When | Severity | Fix hints |
|---|---|---|---|
| `DRC.SPOKE_CURRENT` | A pad or via joined to its pour only through relief spokes, on the current's way (above), that carry less than its current | error over twice the capacity, else warning | `add_vias kind: "drop"` beside the pad (grouped vias join solid), `add_vias kind: "tie"` at a via, `set_plane_style spoke_mm` |
| `SEM.PIN_CURRENT` | An output or I/O pin whose card states its most current (`maxCurrent`, from the import's `max_ma`) drives a signal net (not a power rail) whose stated loads draw more: the load stated on the pin itself, else the sum of the other parts' loads (a GPIO lighting a 30 mA LED, rated 12 mA). A pin without a limit is not checked. Schematic only | error over twice the limit, else warning | none: drive the load through a transistor or driver, or lower its current |

**Not yet** (follow-ups of the proposal): GND's split from the loads' returns, a ratio between two sources and a DC solve of pours and planes.
Until that solve, a pour or plane counts as one node: a pour necked between two vias looks fine
here, and carries no drop.

## 15. Rooms: a block keeps its parts inside an area (constrain room, 2026-11-21)

Keeping a functional block together on the board used to take many `near` / `left_of` constraints,
and the next `propose_placement` partly undid them. A room says it once: `constrain { kind: 'room',
block, rect: { x, y, w, h } }`, the block's title as in the description (`describe`, matched like
`place_block`, case-insensitive as a fallback) and a rectangle of the board in mm (top-left corner
from the board's top-left, width, height). Rectangles only. One room per block: a new one replaces
the old (`remove_constraint` takes it away). The ledger entry is `kind: 'room'`, `key` = the
block's title, `xMm`/`yMm`/`wMm`/`hMm`. An unknown block is refused (`REF_UNKNOWN` with the closest
titles), as is a room without `rect` (`CONSTRAINT_INVALID`). On a board that is placed already the
op keeps the placement, so only the block's parts move (into the room) and what they push into.

**The placer** (`placer.ts`) clamps each of the block's parts into the room wherever it clamps parts
into the outline (`contain`: during the relaxation, the settling, the alignment and the keep-out
pass), the courtyard inside with half a grid step to spare for the snapping; where the outline and
the room disagree the room wins. `within`, which `legalize` and the stored-placement path use to
decide what fits and what is out of place, also asks for the room, so a part outside its room on a
stored placement is moved in. A proposed (auto-sized) board grows to cover the rooms. Locked parts
and parts someone placed (`position` constraints) stay where they are; a room does not move them.

**A room too small** for its parts: they are clamped in and pushed apart; what still overlaps goes
to the nearest spot in the room where it fits, and when there is none, to the nearest free spot
outside it (that part is then left out of the room for the rest of that placement, so the
alignment does not pull it back onto the others). Placement stays deterministic and a stored
placement is stable under later changes.

**DRC.ROOM** (warning, `board.ts roomChecks`): the block's parts whose courtyard is not inside the
room (no space left, or placed there by hand), named with the block, the room and its id; also a
room whose block the description no longer has (renamed or removed).

**Not done**: the congestion estimate (§11.2), `refine_placement`, `suggest_moves` and the
`try_placements` explore step do not know about rooms (a refined part may step out by a millimetre;
DRC.ROOM says so). No polygons, no rooms in the 2D view yet.

## 16. Patterns: arrange (2026-12-06)

A ring of 24 LEDs took 24 `place` ops with coordinates the agent worked out. `arrange { parts, pattern }`
places parts in order on a `ring` (centre, `radius_mm`, `start_deg`, `sweep_deg`: 360 spreads n parts
evenly without doubling the last onto the first, an arc takes both ends; `rotate` radial, tangent or
none, plus a `rot` offset), a `grid` (`origin` = the first part, `columns`, filled row by row at
`pitch_x_mm`/`pitch_y_mm`) or a `line` (`start`, `pitch_mm`, `angle_deg`). Angles run clockwise from +x
(y down), as `rot` does. Each part is placed by `place` itself (same ledger entry, side, quote, undo), so
the usual checks apply; the placement is stored once all stand, so none is nudged by a neighbour still at
its old spot. It is a board op: on several boards its parts must be on one (BOARD_AMBIGUOUS, or
BOARD_INVALID with a board named). The board turns parts by quarter turns only, so a ring's turns are
rounded to the nearest 90° (the effect says so); true radial turns need any-angle rotation in the
footprint, courtyard and DRC code, which is not done.

## 17. A part near a pin, and DRC.NEAR (constrain near, 2026-12-08)

`constrain { kind: 'near', a, b, max_mm? }` kept two parts' centres within `max_mm` (default 3) and
nothing checked it. Now ([datasheet reviewer](datasheet-reviewer.md), A4a):

- **A pin of `b`** (`pin`, near only; its number goes in the entry's `key`, as `belongs` keeps its pin):
  `a` is kept near that pin. Refused: a pin `b` does not have (`PIN_UNKNOWN`), a name several pins share
  (`PIN_UNKNOWN`, give the number), a pin `a` shares no net with, and `pin` on any other kind
  (`CONSTRAINT_INVALID`). Parts on two boards stay refused (`BOARD_INVALID`).
- **A datasheet page** (`from: { part, page }`): the entry's source is `{ type: 'agent', datasheet: { card,
  page } }`, so it counts as the agent's; the ledger, `get_ledger` and `explain` show "TPS54331DR datasheet
  p. 31" (the card's MPN, else its id).
- **The placer** (`placer.ts`, the relax loop): with a pin, `a`'s pad on the pin's net nearest the pin's pad
  is pulled towards that pad (pad centre to pad centre) instead of the part centres. It is one force among
  the others: it brings a part the placer would set elsewhere (an input connector) much closer, it does not
  guarantee the limit, and a part someone placed stays where it was put.
- **DRC.NEAR** (`board.ts nearChecks`, per board beside `roomChecks`): each `near` entry whose two parts are
  on this board, as placed. With a pin: `a`'s nearest pad on the pin's net to the pin's pad, copper edge to
  copper edge (`padGap`, as the clearance check measures pads); without one, centre to centre, as the placer
  pulls. Over `maxMm`: a warning when the entry is soft, an error when hard; entities `a`, `b.<pin>` (or `b`)
  and the entry's id; the message gives the distance, the limit and the datasheet page. On a design of
  several boards the finding carries `board` (the board's name). Entries written before pins existed are
  checked centre to centre.

## 18. Layout by blocks (spike, 2026-12-12)

The user, on why layouts still come out wrong: *the work order is too strict: first all the parts are
placed, then the board is routed. A person places the main parts with the schematic in mind, then lays
out one block, sees that a small turn of a resistor simplifies it, and goes back and forth; define the
blocks roughly, settle the planes, place a block's parts, route it, rearrange until the block is
perfect, then the next.* Six layout chats of December showed the same from the other side: the agent
went back to the placement only when a connection stayed open, and the router closes nearly every
board, so it never did (one `place` after the first route on a 127-part board laid out from scratch).
The guide told it that completion is all that counts, and `suggest_moves` drops a move that closes
nothing. Measures for a kernel-side loop (how strained is a connection) were judged hard to define; the
agent gets full control instead, as §9 gave it over the copper.

**What the spike adds.** Nothing is taken away: the placer, the router and the three steps of the
general guide stay, and a board is laid out this way only when the user asks ("block by block", "by
hand", "the way a person would").

- **The guide** [layout-blocks](layout-blocks.md) (`get_guide layout_blocks`), written to the agent:
  the floor plan (the main part of each block, roughly), the planes, then one block at a time, placed,
  routed, looked at and rearranged until it is right, then joined to the blocks done before. It has no
  score and few rules; §7 of it says what a good block looks like.
- **`get_block`** (`blocklayout.ts`): one functional block (`describe`) on the board in numbers, the
  agent's main view. Its text, each part with centre, turn, courtyard and every pad (net, position),
  each net as inside the block, leaving it (the nearest pins elsewhere, with their block and position)
  or on a plane (which pads are not joined yet), and for routed nets the copper against the straight
  distance (`detour` = copper over the shortest tree through the pads) and its vias; what overlaps, the
  other blocks' parts within 2 mm, the findings at its parts. Without a block: every block with its box,
  what is open inside it and to which blocks.
- **`place_at`**: a part by a pad, not by coordinates. `ref`'s pad (`pad`, default its pad on the same
  net) faces the pad `at`, in line with it, in direction `dir` (default out of that pad's part: the
  courtyard edge the pad is nearest), `gap_mm` between their copper (default: the courtyards touching,
  at least 0.2 mm), shifted `along_mm` off the line; turned so the pad named is the part's nearest
  (or as `rot` says). Placed by `place` itself, so the ledger, the side and the checks are the same.
- **`place` says when a two-pin part faces the wrong way** (issue #404): where the part's pad on a signal
  net (not a supply or ground net) has the nearest pin of that net on another part within 15 mm, and that
  pad is more than 0.5 mm further from the pin than the other pad, the effect adds "pad 1 (PD_VSET) faces
  away from U6.8, 2.1 mm; rot 0 turns it toward the pin" (`padFacing`, `boardops.ts`; the turn of 0/90/
  180/270 that brings the pad nearest, named only if it differs). Both pads on such nets, or neither:
  nothing. The part stays where it was put; only `place` says it, in both copper modes, on any board.
- **Orientation facts** (issue #414): `get_component` (a placed part) and `get_block` (each placed part)
  give `orientation`: `facing`, per signal pad of a two-pin part with a pin of its net within 15 mm, that
  pin, `faces` (as `place` judges it above) and `angle_deg` between the centre→pad and centre→pin
  directions; `mark`, for a part with a polarity (`polarityOf`, as the silkscreen mark), its pad and
  the board direction of that pad from the centre (N/NE/E/… with y down). Left out when neither applies (`orientationOf`, `boardops.ts`).
- **`park`** (drawn copper, added after the trial below on the user's word: a new layout starts with
  the parts off the board, where they are in nobody's way): every part that is not locked, or the parts
  named (`refs`), goes into rows below the outline, a block's parts together. Their placement choices
  are dropped; without `refs` all drawn copper is erased (a new layout), with `refs` the drawn tracks
  on their pads and the vias of their nets right at them. (First it left the parts the user had placed
  on the board too, and the guide did not forbid `refs` at the start: in the user's first run the agent
  parked 59 small parts by name and kept the main parts "where they already sit", against what the
  user expected. Now only a lock keeps a part, and the guide says so.)
  The run after that parked everything, and nine seconds later placed all eight main parts back at the
  coordinates it had read with `get_board` before, to the micron: the floor plan was copied, not
  worked out. The guide now empties the board before the agent looks at it, says that where a part
  stood is no reason for a spot, and asks for the floor plan in words (per block where and why) in
  the summary of the transaction that places the main parts. Nothing is stored for it: a part whose courtyard lies wholly beside
  the outline's box is `parked` in the board view (`board.ts`), and it stays there because drawn copper
  freezes the placement, which is why `park` needs drawn copper (the router's placer would pull the
  parts back). The placer lets no part follow its parent onto or off the board (`placer.ts`, so an IC
  placed from the rows comes alone). A parked part is not checked as placed: one error `DRC.NOT_PLACED`
  lists them, and what a check says of a parked part alone is dropped; keep-outs and drop vias attached
  to it are inert; the route helper leaves it out of its input and says what waits for it; `get_block`
  gives it as `placed: "not placed"`, without coordinates, outside the block's box. The Layout view
  fits the rows in and titles them "Not placed yet". The guide's floor plan starts with it, in place of
  `propose_placement parts`, which nudged the parts it was given by up to 0.45 mm and spread the small
  parts over the board. Not yet run on a whole board by an agent.
- **`route` with `block`** (drawn copper): the helper routes only the connections between the block's
  own parts (the shortest tree through its pads of each net) and drops only its pads onto their planes
  (`RouteInput.drawn.only.drops`, `routedrops.ts`); `nets` narrows it. Before, the helper took whole
  nets: `nets: ["GND"]` dropped every ground pad of the board, those of blocks not placed yet too.
- **`stage`** on a transaction: what the agent is working on, in a few words ("USB hub: placing"). The
  kernel ignores it; the app shows it in a card over the Layout view with Stop (in the header on other
  views) and frames the block whose title it names (`AppState.agentStage`, `stageBlock`). It goes when
  the turn ends or the agent proposes.
- **A message typed while the agent works** is handed to it with its next tool result, as a
  `<user_message>` block (`AppState.midRunNotes`, `runTool`), and shown in its turn. Before, the chat
  dropped it. A note the agent never read (it finished first) goes back into the input.

**Result: a whole board** (a real 56-part, 4-layer board, 45 × 28 mm, 8 blocks, the locked connectors
and buttons kept). A fresh agent with only the guide and the ops laid it out from scratch through a
headless harness (one call = one tool call), against the pipeline's board of the same design. Measured
with one script on both boards, the board checks the kernel's own:

| | placed, then routed (the pipeline) | by blocks (the agent) |
|---|---|---|
| open connections, errors | 0, 0 | 0, 0 |
| vias | 166 | 79 |
| … of them on signal nets | 82 | 19 |
| track | 767 mm | 546 mm |
| signal nets with copper over 1.5 × the straight distance | 8 of 37 | 2 of 37 |
| RP2040 crystal, XOUT | 28.7 mm, 2 vias | 4.0 mm, none |
| the 30 mm USB pair to the phone | on the bottom, 6 vias | on top, none |
| warnings | 4 (2 necks, a current, a track not laid) | 2 (a via in a pad's land pattern, twice) |

It took 96 harness calls (24 edit transactions, 51 queries, 10 pictures), 47 minutes and 410 000
tokens; 121 of the 160 tracks are the agent's own, 39 tracks and 39 vias the helper's (the drops).
What it changed after seeing copper: the flash moved 0.55 mm for two QSPI lines, a resistor 0.3 mm to
make room for a via beside its capacitor, the hub 0.6 mm so its pair narrows before it turns, two
bottom test points swapped so their tracks do not cross, and a dozen of the helper's vias moved off
the lanes later blocks needed. Not judged here: the pairs' widths are the agent's estimate, not a
checked impedance (no `set_impedance` in its op list); three tracks pass between the pads of a part;
it had no datasheets.

The hub block alone, laid out by the session that built the tools (3 edits, 3 `get_block`, 2
pictures): its five inside nets went from 42.0 mm and 9 vias to 34.3 mm and 1.

**What it showed** (the agent's notes and the session's own, most important first).

- The board was decided in the floor plan, before the first block: which side each pair leaves its
  part, and where the long pair runs. The guide's floor plan said nothing of corridors; it does now.
- The helper works against the order. `route block` says how much it laid, not where; its drop vias
  land wherever there is room, several times on the lane a later block needed. Wanted: the via's place
  per pad in the effect, and a way to keep a corridor free before calling it (a keep-out does it today).
- A `place` on a part with hand-drawn copper was applied although it left seven shorts, and took the
  part's followers along unasked; nine tracks were drawn again. Wanted: a refusal or a dry run when a
  move leaves shorts, and a move without the followers.
- A move laid the helper's copper of a whole net again (GND, in blocks not started), §9's relay: on
  this path it should stay inside the block.
- Nothing answers "must these cross?". That a pair's order is reversed for every turn of a part, or
  that a pad is closed in by a pair, was worked out by hand and was most of the thinking; a pin or
  gate swap would have removed some vias and no query offers it here.
- Placing by pad worked for the parts in line with a pin; for a column of capacitors along a pin row,
  or a part standing on a track, the agent went back to `place` with its own coordinates (two thirds
  of the parts). `place_at` does not know keep-outs.
- Numbers were enough for the agent's own tracks (nearly all "check: clear"); pictures were needed to
  see what the helper had laid and to judge an arrangement (a four-pad crystal lying across a pair's
  way out).
- Each op's note on what a part overlaps is of the moment the op ran; `get_block`'s `overlapping`
  after the transaction is the truth.
- Fixed since: `get_block` listed a finding of C12 under the block of C1, named joined pads of a plane
  net as not joined (it lists the open connections now), and rounded pad positions to 0.01 mm.

**Open.** One board, one run: the same on a second design and on a 2-layer board; the notes above
as ops (where the helper put its vias, a corridor, a move that refuses shorts, fanning parts along a
pin row, the crossing question); a whole-board run that starts from `park`; whether the general guide's long layout paragraph can shrink to this
guide; the router's negotiated passes are not used on this path, so `route` without `block` could
become the simple helper for good; the stage card was looked at in a browser with a test server
(card, frame and header), the notes typed during a run not yet in a live chat.

## 19. The user's own rules (set_rule, 2026-12-13)

A rule the user states for the layout ("caps of 10 µF and more: 3 vias per pad", "tracks enter pads
along the long axis") is stored on the design (`Design.rules`, by id `rule_…`; `set_rule`, `remove_rule`)
and held with the DRC on every board after every edit (`userRuleDrc`, `packages/kernel/src/userrules.ts`).
Each rule has a kind and a filter of parts: `refs` (a refdes, or a prefix: `C` holds C1, C2, …),
`min_capacitance` (capacitors of at least that value) and `net` (only the parts' pads on that net, stored
by id); no filter holds every part. Two kinds:

- `min_vias_per_pad` (`count`): each held pad that drops onto its net's plane reaches it through at least
  `count` vias of its own, counted as `DRC.BULK_CAP_VIAS` counts them (`padDrop`: in the pad, or at the end of
  a track of up to 3 mm from it). A pad in its own pour, or with no plane of its net under it, is left out.
  `RULE.MIN_VIAS_PER_PAD`, one per pad, entities the part.
- `track_entry_long_axis`: every track that ends on a held rect pad with a long axis (sides differing by
  0.05 mm or more) comes in through one of its short ends: the edge its centre line crosses into the pad
  (as `padOverhang` finds it). `RULE.TRACK_ENTRY_LONG_AXIS`, one per track end, entities the track (drawn
  copper) and the part; on drawn copper the check of `draw_track` and `edit_copper` names it too.

Both are warnings, waivable like any soft check, and per board (a rule holds the parts of each board's
focus). The design summary lists the rules in words. Left for later: a detour ratio per net (the numbers of
`get_net_quality`), per-board rules, rules on the schematic.

## 20. Pours as polygons (2026-12-14)

**Before.** A pour (`Zone`) existed three times. The router filled it on its 0.1 mm grid (the cells,
`rects`), and what a net joined through its pour was decided there. Beside the cells stood an exact
shape for the views and the Gerbers: an outline rectangle, a list of cuts (other nets' copper with
the clearance, the relief rings, the dead islands) and the spokes added back. And that shape was
trimmed after the routing, first to the pour's minimum width, then by the fab's sliver rule. All of
it was stored with the routed copper, and five functions mended stored shapes when a board was built
(a slotted pad's cut, vias joined solid, dead islands, square spokes, a pad changed by
`set_footprint`). Most geometry faults of the last releases came from the grid and the exact shape
disagreeing: the shape reaching past the cells into strips and fingers the grid never filled, a
spoke ending beyond the pour, a plane left as it was after a pad under it changed.

**Now** a pour is made once, as polygons, from the copper as it lies: `fillPours(input, tracks,
vias)` in `packages/kernel/src/pours.ts`, polygon arithmetic with clipper2 (`clipper2-ts`, a
dependency already), no grid. For each plane on a layer the board has:

1. *Where it may be.* The board's outline less the edge clearance (the plane's own where
   `set_plane_style` asks for more), less the cutouts with that clearance and the keep-outs that
   forbid pours on the layer (§13). An area plane only inside its rectangle; the other planes of the
   layer that go round an area, without its rectangle grown by its gap (§5.1, split planes).
2. *Less the other nets' copper* on the layer, grown by the plane's clearance: pads (a rectangular
   pad's cut keeps square corners), tracks as the copper they are (square ends, tapers, drawn
   polygons), vias. A plated hole is cut at least the fab's distance from its wall (§5.1, antipads),
   a line at a set impedance by its own gap on the layers it runs on (impedance.md §6). On top of
   the clearance comes 0.004 mm of slack: an arc is a polygon whose edges lie up to 0.002 mm off it,
   and the result is kept to the µm.
3. *Less the relief ring* round each pad of its own net (the clearance, at least 0.25 mm): not round
   its vias, not round a pad with vias in it, and none where the plane is styled `thermal: false`.
4. *Opened by a disc of the minimum width*, 0.25 mm (`POUR_MIN_WIDTH`) or the fab's narrowest track
   where that is more: shrunk by half the width and grown back. Nothing narrower is left, so no
   sliver pass follows, and a convex corner of a pour gets a radius of 0.125 mm.
5. *Plus the spokes.* Four per relieved pad, each a square-ended rectangle from the pad's centre to
   0.1 mm past the ring (as wide as `set_plane_style spoke_mm` says, else the signal track's width
   held between 0.3 and 0.4 mm; on its pad no wider than the pad). A spoke
   is kept where all of its copper beyond the pad lies in what step 2 left, clear of other nets, and
   its end stands in the pour of step 4.
6. *Its pieces.* Those that touch copper of the net (a pad, a track, a via) stay. The others are
   left out, and those of 1 mm² and more are counted (`Zone.removed`, `DRC.DEAD_COPPER`). A pour that
   touches nothing keeps its largest piece and is marked `floating` (`DRC.FLOATING_PLANE`). A pour
   whose largest piece is under 1 mm² is not made.

So the pour keeps its clearance by construction, and what it joins is what its polygons touch.
`copperDrc` still measures it, independently of the filler (below).

**The type.** `Zone` is `{ netId, layer, polys, spokes, removed?, floating? }`. `polys` are closed
polygons (flat x, y lists) filled by the even-odd rule: a piece's outline, the holes in it, copper
inside a hole. They neither cross nor touch. `spokes` lists the kept spokes (from the pad's centre
outward, with their width) for what asks about them (`DRC.THERMAL_SPOKES`, `DRC.SPOKE_CURRENT`,
`DRC.FAB_SPOKE`); their copper is in `polys`. Helpers in schema (`board.ts`): `zoneContains` (a
point), `zoneBox`, `zonePath` (SVG path data) and `zoneRects`, the pour on a grid for what reads it
cell by cell: the cells whose centre lies in the copper, as rectangles, remembered per pour.

**Never stored.** Pours are made whenever the board is built (`layoutBoard`, board.ts). A board just
routed gets them with the router's result. For copper the design keeps (§5.4) they are made from
that copper and the board as it is now, and remembered by what they are made from (a `Memo`), so a
board built again unchanged does not fill them again. `StoredCopper` has no `zones` any more, and
the `zones` of a file written before are not read. A pad that `set_footprint` changed can
therefore no longer leave a stale plane, and the five functions that mended stored shapes are gone.

**Copper routed before is routed again** (`COPPER_FORMAT` 3, board.ts). Copper routed up to 0.7.0
could join a pad to its net through a passage of the pour narrower than the minimum width, which no
longer exists, and it recorded what was joined from the router's grid. Such copper is not kept: a
board routed before is routed again when it is opened (the bench board takes 13 s), and its
production files are to be exported again. Copper drawn by the agent or the user is not the
router's and stays as it lies; its pours are made anew like any other.

**What a net with a plane joins** is decided from the polygons, not from the grid. For each such net
`fillPours` puts together its copper on every layer (pads, tracks, vias and the pour; a via and a
drilled pad are on every layer) and returns the pads of each piece (`groups`). The router's `result`
(router.ts) takes these as the truth for those nets and lists their open connections from them
(`openBetween`). While it routes, the router still estimates each pour on its grid (`region`,
routepours.ts: where a pad drops, what waits for the pour). The estimate errs on the narrow side: a
cell now keeps half the minimum width (0.125 mm, before 0.075 mm) beyond the clearance, so a disc
of the minimum width fits round its centre and what joins on the grid joins in the polygons.

**What follows from it.**

- A neck or finger narrower than the minimum width always goes. Before, a neck the router had
  joined the net through on its grid stayed, however narrow. Two pieces such a neck joined are now
  two pieces, each kept if it touches copper of the net, and a connection that ran only through the
  neck is open and listed.
- `DRC.POUR_SLIVER` no longer exists: the fab's narrowest track is the minimum width where it is
  more than 0.25 mm (fab-rules.md).
- A spoke exists only where a pour at least the minimum width wide lies beyond the ring. In the
  geometry of issue #495 (a 0603 pad between two tracks 1.1 mm off its centre) the pad keeps two
  spokes, not four; `DRC.THERMAL_SPOKES` counts them as they are.

**Who reads the polygons.**

- The Gerber writer (`packages/fab/src/gerber.ts`: `pourDepths`, `nested`) draws each polygon as a
  region, dark at an even nesting depth and clear at an odd one (a region has no holes), from the
  outermost in. All pours of a layer come before its pads, vias and tracks, a plane before those it
  goes round, so a clear polygon erases no copper drawn before it.
- The 2D view draws one even-odd path per pour (`zonePath`). The mask per pour, and the cells drawn
  in its place while the view moved (a mask is drawn again on every frame, slow in Safari), are
  gone. The 3D view triangulates the polygons (`pourGeometry`, three-body.ts).
- `drc.ts` measures a pour's polygons against other nets' copper and against another net's pour on
  the layer (`inPour`, `pourGap`, `pourPairs`): `DRC.CLEARANCE` and `DRC.SHORT` as for any copper,
  named as the thermal spoke where that is the pour's copper nearest.
- The current analysis (§14), the lines' check (impedance.md), `get_neighbourhood`,
  `get_region_ascii` and `get_region_svg` read the pour on a 0.1 mm grid (`zoneRects`).
- The KiCad export writes a zone's outline and settings and no fill, as before (kicad-export.md).

**Measured** on the bench (`packages/kernel/bench/board.ts`, 128 parts, 67 × 70 mm): a pour is
filled in 80–120 ms and has about 20,000 points. The old trimming alone took about 0.4 s per pour.
The code: routepours.ts 682 → 192 lines, pourwidth.ts (387 lines) deleted, pours.ts 292 lines new,
fabdrc.ts 719 → 431.

**Not done.** A minimum width per plane (`set_plane_style`). The cut round a rectangular pad keeps
square corners, further from the pad's corner than the clearance. For copper the design keeps and a pad
whose shape `set_footprint` changed afterwards, the pours are made for the pad as it is now, but
which pads are joined and what is open is still as the route found it (`StoredCopper.groups`,
`open`) until the board is routed again; the read-back of the production files (fab-check.md)
holds the copper against the netlist either way. A pour still
counts as one node in the current analysis (§14).

## 21. Passes that keep what still holds (2026-12-14)

**Before.** Every pass of a route (§5.1) started from nothing and searched a way for every
connection, also for the many that came out the same as in the pass before.

**Now** a pass still routes the whole board in its order, but a connection takes the way it took in
the pass before, without a search, where that way still holds (`ways` in `routeNets`, `again` in
`routeConn`, router.ts). It holds when:

- it starts and ends on the same pads' copper, where a way may end;
- a track of its width class fits on every step of it as the search asks (a diagonal step's two
  neighbours, a via's spot);
- it meets no copper of its own net on the way (a search would end there);
- no history cost was added along it since: a net in the way of an open connection searches again,
  which is how the negotiation moves it.

Only what the connections before it displaced is searched anew. The ways are forgotten when the
passes change to the grid style or start afresh. This is within one route: copper kept from one
`route` to the next is §5.5.

Three smaller things, all in every pass:

- The probe that says what blocks an open connection (§5.1) weighs its distance estimate by 2
  (`PROBE_GREED`). Its way need not be the cheapest to say what is in the way, and it looks at far
  fewer states.
- A cell's distance to a shape is worked out once for all width classes when the clearance maps are
  stamped (`stamp`, routegrid.ts), not once per class.
- The exact clearance check (`clearOf`, routetracks.ts) skips what lies farther from a segment's
  box than it must keep.

The last two give identical routes.

**Tried and not kept.**

- Keeping the copper of the pass before and letting go only of the nets in the way of an open
  connection: twice as fast on two bench boards, but the tracks came out 25 % longer on one, and a
  synthetic board took three times as long.
- One clearance field in place of the maps per width class: the profile showed stamping at about
  10 % of the time, and the search's inner loop would have paid for it.

**Measured** (single runs differ; sums over the boards):

| | before | after |
|---|---|---|
| Six bench boards (`bench/board.ts`, 2 and 4 layers, 1 to 3 clusters) | 33.8 s, one connection open | about 23 s, every connection routed |
| Twelve synthetic boards (`bench/route.ts`, SEED 1–6, 2 and 4 layers) | 377 s, 7 connections open | 232 to 242 s in two runs, 6 open |

## 22. Out of a pad on its centre line (2026-12-14)

**Before.** A track left a fine-pitch pad by its escape stub (`escapes`, routegrid.ts): along the
pad's centre line to a point beyond its end, then a short piece to the nearest grid point. A pad's
centre line is rarely on the 0.1 mm grid, so that piece ran at no angle of the grid (for example
0.15 mm long and 0.01 mm across), and where the track then ran on, a small step followed. On the
bench boards that was about 20 segments per board not at 0, 45 or 90°, and most of the 35–45 small
steps (under 0.3 mm between two parallel runs).

**Now** the track keeps to the pad's centre line and its first corner takes up the difference
(`escapeEntry`, routetracks.ts):

- where the path turns at the escape's grid point, the corner moves onto the centre line;
- where it runs straight on, that run moves onto the centre line and its far corner slides along
  the next piece.

Only with exact clearance for the copper that moves. Failing that, two pieces: at 45° onto the grid
row, then along it. Failing that too, as before.

**A step hidden in a pad** (`hideStep`). Two pads rarely lie on one line of the grid, so a track
between them has a small step somewhere. Where the step lies just before a rectangular pad big
enough to hide it, the run goes straight on into the pad, and one piece at 45°, wholly on the pad's
copper, takes it to the centre. The run then enters the pad beside its centre line, by at most what
`DRC.PAD_OFF_CENTRE` allows (0.1 mm, or a tenth of the pad across; §5.1). Only with exact clearance.

**Measured** on four bench boards (2 layers with 1, 2 and 3 clusters, 4 layers with 3), counting
only what is not hidden inside a pad or via:

| | before | after |
|---|---|---|
| Segments off the grid's angles | 8 / 21 / 22 / 22 | 0 on each |
| Small steps | 15 / 34 / 43 / 37 | 10 / 20 / 31 / 25 |
| Segments under 0.1 mm | 10 / 10 / 16 / 10 | 3 / 3 / 8 / 2 |

What is left are steps the geometry needs (two parallel diagonals into a pad) and stair-steps the
search makes along a row of pads.

**Not done.** The other fix-ups at a track's end stay as they are (`alignEnd`, §9; `joinTrack`,
`squareJoin` and `dejog`, routetracks.ts). T-joins at 45° that `squareJoin` cannot turn square
remain: 2 `DRC.ACID_TRAP` on the largest 2-layer bench board, as before.
