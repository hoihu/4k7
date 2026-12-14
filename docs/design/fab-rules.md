# Manufacturer limits: fab profiles

> Part of the [architecture](../ARCHITECTURE.md). Status: first slice implemented (2026-10-09).

A board is made by someone, and every manufacturer has a floor: the narrowest track, the smallest
drill, the thinnest ring. 4k7 keeps that floor apart from the **design rules** the board is
routed with:

| | What it is | Who sets it | Where |
|---|---|---|---|
| **Design rules** (`BoardRules`) | what this board is routed and checked with: clearance, track widths, via size, edge distance | you or the agent (`set_board`) | `board.rules` |
| **Fab profile** (`FabProfile`) | what the manufacturer can make: a hard floor | a preset, or limits imported from a source (`set_fab_profile`) | `board.fab` |

The rules are always at or above the limits. The profile is what makes that true and what checks
the parts of a design the rules cannot guarantee (a footprint's hole, a net's own width, the
board size).

## The profile

`packages/schema/src/fab.ts`. A profile is a **house** and a **tier** (JLCPCB "2-layer, 1 oz
copper"; Eurocircuits "class 6C"), the layer counts the tier is made in, its limits, and where
they came from (`source.url`, `source.checked`). It is stored in the design as a **full copy**, so
a design stays reproducible when a preset is revised later.

Limits (all optional except track and clearance; an absent limit is simply not checked):

| Limit | Checked as |
|---|---|
| `track`, `clearance` | rule floors; `DRC.FAB_TRACK` for a track narrower than `track` (per-net widths) |
| `viaDrill`, `viaPad` | rule floors; `DRC.FAB_VIA` |
| `viaRing` | `DRC.FAB_VIA_RING` on every via whose (pad − drill) / 2 is below it; `set_board`, `add_vias`, `draw_via` and `edit_copper` refuse such vias or via rules (`FAB_LIMIT`), on top of the drill + 0.1 mm floor that holds without a profile |
| `annularRing` | `DRC.FAB_RING` on plated component and mounting holes, (pad − drill) / 2 |
| `pthDrill`, `npthDrill` | `DRC.FAB_HOLE` |
| `holeToHole`, `padHoleToHole` | `DRC.FAB_HOLE_SPACING`: wall between holes; the second applies when a component or mounting hole is involved |
| `holeToCopperInner`, `pthToCopperInner` | `DRC.HOLE_COPPER` (`fabdrc.ts holeCopperDrc`): a via's / component hole's wall to copper not joined to it on inner layers (tracks, vias and pads of other nets, the planes' exact shapes); one error per hole naming the nearest copper and its layer. 0.25 mm without a profile (`holeToCopper` in `packages/schema/src/fab.ts`), as `checkHoleClearance` holds the files (fab-check.md). The router keeps it for its vias and the tracks round them (layout.md) |
| `viaHoleToTrack`, `pthHoleToTrack` | the same on the outer layers |
| `copperToEdge`, `copperToEdgeInner` | the edge-clearance rule floor (the inner value applies to 4-layer boards) |
| `silkWidth` | `DRC.FAB_SILK` (outline graphics) |
| `silkHeight` | `DRC.FAB_SILK_TEXT`: a text graphic whose letters are lower than this (warning) |
| `maskBridge` | `DRC.FAB_MASK_WEB`: the solder-mask web between the openings of two pads |
| the track limit | `DRC.FAB_SPOKE` also for a pour's thermal spokes (`set_plane_style spoke_mm`) |
| the track limit | pour and plane pieces narrower than `track` are dropped; `DRC.POUR_SLIVER` (info) says where (see below) |
| `filledVia` | `DRC.FAB_VIA_FILL` on every filled and capped via (`Via.fill`): hole outside `minDrill`–`maxDrill`, ring below `ring`, or a wall below `holeToHole` to any other hole (JLCPCB POFV: 0.2–0.5 mm, 0.05, 0.45 mm) |
| `minBoard`, `maxBoard` | `DRC.FAB_BOARD_SIZE`, either orientation |
| the profile's `layers` | `DRC.FAB_LAYERS` (entity: the board's name; waivable with `add_waiver` for it) |
| rules kept below a limit (`keep_rules`) | `DRC.FAB_RULES` |

All fab diagnostics are errors, so `propose` is refused while one is open, except spacing between
two pads of one footprint, which is a warning: the footprint decides that, not the layout. The same goes for
`DRC.FAB_MASK_WEB` (warning inside a footprint, error between parts), and `DRC.POUR_SLIVER`, an info.

**Pour slivers** (`pourSlivers`, `dropSlivers`, fabdrc.ts; issue #465). A pour is first left no narrower than its own
minimum width, 0.25 mm or the fab's `track` where that is more, on every board (layout.md §5.1, a pour's minimum
width): dead-end strips and fingers go there, without a finding. What this rule still finds is a neck the router
joined the net through, kept by that step, that is narrower than the fab's `track`. A pour's exact shape (its outline less the cuts plus
the spokes, as the Gerber writes it) can keep copper the router's 0.1 mm grid never filled: a strip between a local
pour's edge and another net's clearance, or between the cuts of two tracks 0.7 mm apart. The check rasterises the shape
and opens it with a disc of the fab's `track` width: copper no such disc covers is a sliver. `layoutBoard` drops the slivers
before any check or export reads the board: each run of a sliver's pixels becomes a rectangle cut of the shape, a pixel
larger all round, so the Gerbers and the later checks have the pour without them (the rest of the pour is
unchanged; the router's `Zone.rects` and the stored copper are not touched). A thermal spoke at least `track` wide holds
the disc, so it and the pad it joins are kept. One info per pour names its net, layer, the biggest dropped sliver's place
and width, and how many there were: if the strip was to carry the net, the pour's edge or the copper beside it must move. Pixels are `track` / 8, coarser on a pour
of more than 8 million of them (about 3.5 × 3.5 cm at 0.1 mm), and a pixel is allowed on either side, so what is certainly
dropped is copper narrower than `track` less two pixels (0.075 mm at 0.1 mm on a small board, about 0.055 mm on a
6 × 7 cm one); pieces smaller than `track`² or shorter than 3 × `track` (sharp corners) are kept and not reported. Without a fab
profile nothing is checked or dropped. `get_region_ascii` and `get_region_svg` draw a pour from the router's grid (`Zone.rects`), not its exact shape, so a
sliver does not show there; the finding's place and the Gerber viewer show it.

**Mask webs** (`maskWebs`, fabdrc.ts; 2026-10-29). The mask opens 0.05 mm past a pad (`MASK_MARGIN`, shared
with the Gerber writer); the web is the copper gap between two pads of different nets on one side minus 0.1 mm.
Below `maskBridge` a house drops the web and the two pads share one opening, which bridges in reflow. JLCPCB and
PCBWay publish 0.1 mm; Eurocircuits' classification does not, so its presets carry no `maskBridge` and nothing is
checked (an imported profile can give `mask_bridge_mm`). A limit not published is left out, not guessed.
One finding per pair of parts, at the narrowest web; of equal ones the lowest pin numbers, so a turned part
names the same pair. The message gives both pads (size, centre), the copper gap, the 0.05 mm expansion, the web
and the limit; inside a footprint also the part's typical neighbour gap (median over each pad and its nearest
same-size pad in line, the named pair left out) and how many more of its pairs are too thin, so a one-off pair
("closer than the rest") stands apart from a footprint too tight everywhere (2026-12-12, #386).

**Via-in-pad** (2026-11-30; opt-in since 2026-12-01). A via whose hole lies in a pad's copper draws
some of the joint's solder down its hole unless it is filled with epoxy and capped (IPC-4761 type VII;
JLCPCB's "Epoxy Filled & Capped", POFV). Filling costs extra (JLCPCB charges for POFV on 4 layers),
and small open vias in a thermal pad, tented on the bottom with no paste of their own, are a common
and sound choice, so vias are open unless the user or the agent asks: `Via.fill: 'filled-capped'` is
set by `draw_via` `fill`, by `edit_copper` `fill` on drawn vias (`open` takes it away), and by
`add_vias` kind pad `fill` for the group's thermal vias (stored on the `ViaGroup`; the vias are
recomputed from it). Nothing sets it by itself: neither `add_vias` kind pad nor the router (`via_in_pad`,
a tie on a pad). From 2026-11-30 to 12-01 (never released) both did; a kind pad group saved then
carries no `fill`, so its vias are open now (add it again with `fill` to keep them filled), while a `fill` already stored on drawn, laid
or locked copper is kept as it is. An open via in a pad is `DRC.VIA_IN_PAD_FILL`, an `info` hint, not
an error: it names the via, its net and the pad and the three ways on (fill and cap it, leave it open,
move it out of the pad). The text is `viaInPadOpen` (packages/schema), shared with `FAB.VIA_IN_PAD_OPEN`.
JLCPCB's page allows holes of 0.15–0.55 mm; the preset checks 0.2–0.5 mm as the safe range
(`DRC.FAB_VIA_FILL`, an error, on filled vias only).

The fab files ask for it (`packages/fab`): the fab notes get a VIAS IN PADS section (how many vias,
their holes, JLCPCB's order option "Via Covering = Epoxy Filled & Capped") and a line under FOR
JLCPCB, and `<name>-filled-vias.txt` lists those vias alone, marked as a reference: `#` comments,
then one via a line, `x y hole` in mm in the Gerbers' frame (y up from the bottom-left corner). It
is a plain list, not Excellon, so neither a fab's upload nor a Gerber viewer (ours lists it as not
shown) takes it for a second plated drill layer and counts its holes twice. The vias stay in
`<name>-PTH.drl`, which is the same as for a board without filled vias: the fab drills from it. A
board with no filled via gets neither, and a panel lists every copy's. The mask stays closed over
them (vias are tented) and the paste has none. IPC-D-356A has no field for a filled or plugged via,
so the netlist is unchanged.

The export's read-back (`checkExportFiles`, docs/design/fab-check.md) holds the files against the
list: a via hole (a plated hole at no design pad) inside a pad's copper on an outer layer or in a
mask opening (its own round pad aside), and not in the list, is `FAB.VIA_IN_PAD_OPEN`, an `info` hint
like `DRC.VIA_IN_PAD_FILL` with the same advice: it is listed in the export's dialog when something else
opens it, but does not open it on its own. It catches files edited after the export or a list left out
of the upload; on the board itself `DRC.VIA_IN_PAD_FILL` says it first, so the board's own file checks
leave it out.

## Applying a profile

`set_fab_profile` (agent, or the Manufacturer picker in the Layout panel):

1. Stores the profile.
2. **Raises** every rule that is below a limit, up to the limit. It never lowers a rule, so
   choosing a more capable fab does not silently tighten a conservative design. The result names
   what was raised. With `keep_rules: true` the rules stay and the DRC reports each one as a
   violation instead.
3. From then on `set_board` and `set_net` **refuse** a value below a limit (`FAB_LIMIT`), and
   moving to 4 layers raises the edge clearance to the inner-layer limit where that is larger.
4. `none: true` removes the profile and leaves the rules as they are.

On a design of several boards it does this on every board, or with `board` on that board only (a
tier of the same house: [multi-board](multi-board.md) §5).

`set_board` also gained `via_drill_mm`, `via_pad_mm` and `edge_clearance_mm`; those three rules
were fixed defaults before. It refuses a via pad less than the drill + 0.1 mm (the rule of `add_vias` and
`draw_via`, checked on the resulting rules); a design that has such rules gets `DRC.VIA_RULE_RING`.

## Where the limits come from

Two routes, both ending in the same `FabProfile`:

**1. Presets** ship with the app (`fabPresets()`): JLCPCB (2 and 4 layers, 1 and 2 oz),
PCBWay (2 and 4 layers, 1 oz) and Eurocircuits. Each says which capabilities page it was read
from and on which date, and carries the caveats the page gives (conditions, derived values).
JLCPCB (read 2026-11-29): via ring 0.05 mm (0.075 preferred); the 4-layer 1 oz component-hole ring is
0.15 mm (it was 0.2 before, the recommended value) and 4-layer boards are at most 663 × 593 mm.

Eurocircuits does not publish one set of numbers but a **classification**: a pattern class
(3–9: track, gap, annular ring) combined with a drill class (A–E: smallest hole). Its two tables
are in the preset code, so any combination resolves ("eurocircuits/5C"); 3A, 4B, 5B, 6C, 7D, 8D and
9E are listed. Their annular ring is measured from the drill tool (finished plated hole +
0.10 mm), so the preset adds 0.05 mm to measure it from the finished hole, which is how the DRC
measures; the via pad is derived from that. The preset notes say so.

**2. Import by the agent**, for another manufacturer or newer numbers:

```
design_query get_fab_profiles          → presets, current profile, how to import
set_fab_profile { house, tier, source_url, checked, limits: { track_mm, clearance_mm, … } }
```

The agent reads the manufacturer's capabilities page (the Web setting adds WebFetch; otherwise
the user pastes the numbers) and enters the limits in mm. The kernel does not trust them
blindly: `source_url` is required, `track_mm` and `clearance_mm` are required, every number must
lie between 0.02 and 3 mm (a mil value typed as mm, or µm as mm, is refused with a hint), and a
via pad must exceed its drill. The agent's prompt says to **never fill a number from memory**, to
leave out what the page does not state and to say which values it could not find. The import
arrives as a changeset like any other change, with the source URL in its details, so the user
sees where the numbers came from before accepting.

**Refreshing** is on demand, by the user. The profile in the design is a snapshot and never updates
itself. The Manufacturer panel's **Update check** button asks the agent to read the
profile's `source_url` again, compare it with the stored limits, and import the result with
today's date (`fabRefreshPrompt` in `apps/web/src/lib/fabRefresh.ts`). It says which limits
changed, or that none did (the date is still brought up to date), and if it cannot read the page
it changes nothing. The result is an ordinary changeset to review. A refreshed built-in preset
keeps its id (same house and tier), so the picker still shows it; its origin becomes "imported" and the
Details show the new check date. Pages that are images or need a login
(Eurocircuits' classification table is an image) may not be readable; the agent then says so.

Presets are data, not code: refreshing one is editing numbers and the `checked` date in
`packages/schema/src/fab.ts`. Pages move and numbers change, so a profile always carries its
source and date, and the Manufacturer panel shows them.

## Presets and what they are not

- A preset is a **capability floor** for the standard service, not a quote: surcharges for tighter
  tiers, impedance control, special finishes and thicker copper are not modelled. Notes mention
  the common ones.
- Only what the DRC can check is checked. The reference designators' text height is not: the Gerber writer sets it
  from the part's body (0.6–1 mm, `refdesHeight`), under JLCPCB's 1 mm on small parts, and the layout cannot
  choose it; only text graphics are checked.
- 2 oz and heavier copper for PCBWay is not a preset (the page defers to a separate table); import
  it.

## Surfaces

| Surface | What it does |
|---|---|
| `set_fab_profile` op | choose a preset, import limits, or remove the profile |
| `set_board` | refuses rules below the limits; new `via_drill_mm`, `via_pad_mm`, `edge_clearance_mm` |
| `design_query get_fab_profiles` | presets (id, house, tier, limits, source, date), the current profile, how to import |
| `design_query get_board` | `fab` with limits, source and notes; the DRC list includes `DRC.FAB_*` |
| Layout panel | Manufacturer picker (house and tier); under **Details**: source link, **Update check**, limits and notes, editable design rules with each limit beside its field |
| Changeset | "made by JLCPCB, 2-layer, 1 oz copper" (imported: with its source) |
| Design document | a Manufacturer row in the Layout section |

## Not yet

- Per-net-class rules (a profile only sets the floor; per-net widths still come from `set_net`).
- Layer counts beyond 2 and 4. (The stack-up and impedance rules: [impedance](impedance.md); a board without a stack-up takes its fab's standard one.)
- Reference designator text height (see above), and a mask web check for houses that publish no limit.
- Import from KiCad `.kicad_dru` or manufacturers' rule files.
- Per-house naming and packaging of the fab export, and price or lead-time tiers.
