# Production files checked against the design

Built 2026-11-06, after a post-mortem: spiral2's boards were ordered with two faults that only the
files had, and nothing ever read the files back. Every check looked at the board model, so a fault in
the model (a plane cut round J2's slotted shield pads as a circle) or in the writer (a later plane's
clearances erasing an earlier plane's spokes) passed the board view, the DRC and the tests alike. The
tests checked the files' form (headers, apertures, coordinates in range, counts), not their copper.

## The netlist check (`packages/fab/src/netcheck.ts`)

It holds the files against the design the way a fab house's netlist test does, from the files alone:

1. Each copper layer is read back (`readGerber`) and drawn on a grid of 20 µm (coarser on a board
   too big for 40 M cells a layer), its objects in order: dark ones add, clear ones erase what the
   file drew before them. Its copper becomes runs of cells per row, joined into islands (4-connected).
2. The plated holes (`readExcellon`, slots along their length) join the islands their walls touch on
   every layer: samples round the wall, 25 µm outside it (drill tolerance and plating).
3. The design's pads (`NetDesign`, `netdesign.ts` from a board view; `ipcNetDesign` from an
   IPC-D-356 file) are looked up by a flash centred where the board has them on an outer layer. A pad
   the files lack is left out and named (a part moved since files were made); in files just made from
   the design it is a finding.
4. Findings: pads of two nets on one piece of copper (a **short**); a net on pieces of copper not
   joined, beyond the connections the design leaves unrouted itself (an **open**; those it leaves are
   counted, not reported); a pad with no copper on a layer it is on (something drawn after it cleared it);
   copper of 2 mm² and more joined to no pad (**floating**, named after the design's plane or pour
   there); a plated hole's pad whose layers no hole joins (a hole missing from the drill file); copper
   of two nets nearer each other than the clearance (**clearance**, below).

Where a short is: on each island holding sources of two nets (pads, and the walls of holes the design
has), the copper is split among the sources by distance along it (breadth first from all at once, cells
of up to 40 µm so two never span a gap between copper), and every pair of sources of different nets
whose parts touch is a meeting. Two nets joined only through a third's copper do not meet: the third
meets each of them. The spot is the meeting itself where the two sources touch (two pads overlapping),
else the source whose net has fewer sources on that island (the shield pad in a plane). The finding
says which pad touches which net's copper on which layer; at most three spots per pair of nets.

**Copper of two nets too close** (`gapFindings`; issues #495, #496: a relief spoke's round end
0.06 mm from a 0.127 mm track that neither the board's DRC nor this check saw). `NetDesign.clearance` is
the limit: `boardNetDesign` gives the fab profile's `clearance` where there is one (the board's rule is
at least that), else the board's rule; an IPC-D-356 netlist gives none and the check is skipped. Each
island takes its net from the pads on its piece of copper (none, or two: not held to it; two is a
short). On each layer the islands' runs are compared with the runs of the rows up to the limit below
them: two copper cells of different nets whose centres are nearer than the limit (less 5 µm, the
design's rounding, as its DRC allows) are a finding, unless both lie on a pad (a footprint's pads keep
the spacing it gives them, as in the DRC). A cell is copper where its centre is, so the gap there is
narrower for certain; a gap narrower than the limit by less than about two cells (0.04 mm) may pass,
and the gap given ("0.08 mm apart or less") is the cells' distance, which the copper's is at most. At
most three spots per pair of nets on a layer, 2 mm apart, narrowest first. It adds no time that
shows: about 190 ms for the whole check either way on a 110 × 150 mm four-layer board with pours.

spiral2 (110 × 150 mm, four layers, 455 pads, 348 plated holes) takes about 0.4 s. The app runs it in a
worker (`apps/web/src/lib/netcheck.worker.ts`): on the routed board for its checks (below), on every
export (it asks before the download when the files have findings: below), in the Gerber viewer beside the files (every finding ringed at its spot on the layers it names,
its text in the status bar under the cursor; picking one shows its layers, the holes and the outline, and
rings it larger), and for the agent in `view_gerbers` and in
`<view>` (with the finding the user picked).

Files opened in the viewer are held against the IPC-D-356 netlist among them, if there is one (as the
house does), else against the board; when fewer than half the board's pads are where the files have
pads, they are another board's files (or in other coordinates) and are not held against it.

Its blind spot is the reader, shared with the viewer. `packages/fab/test/oracle.test.ts` reads the same
files with tracespace's gerber-parser and gerber-plotter (MIT, development only) and asks for the same
copper per layer (area to 0.1 %, the same number of pieces) and the same findings.

## In the board's checks (`FAB.*`)

The check also runs by itself on the board as it is (`apps/web/src/lib/fabFindings.ts`): when the
board worker has routed the board (its routing done, not stale), a moment later (0.8 s; edits in a row
check only the last board) the netlist check's worker makes the board's files as the export does,
reads them back and holds them against the board (`checkBoardFiles`). Nothing runs on the kernel's
worker. `fabDiagnostics` (`packages/fab/src/fabdiag.ts`) turns each finding into a diagnostic, one
code per kind:

| Code | Severity | Finding |
|---|---|---|
| `FAB.SHORT` | error | pads of two nets on one piece of copper |
| `FAB.OPEN` | error | a net in pieces the board has joined |
| `FAB.PAD_MISSING` | error | a pad with no copper on a layer it is on |
| `FAB.CLEARANCE` | warning | copper of two nets nearer each other than the fab's clearance (the board's rule without a profile); the board's `DRC.CLEARANCE` holds the copper to the rule itself |
| `FAB.FLOATING` | warning | copper joined to no pad (not where the board marks its plane floating itself: `DRC.FLOATING_PLANE` says that) |
| `FAB.HOLE_RING` | warning | a plated hole's ring thinner than the profile asks, no copper round it on a layer, or the hole off its pad's centre (`checkHoleRings`: RING, NO_PAD, OFFSET) |
| `FAB.HOLE_COPPER` | warning | copper not joined to a plated hole nearer its wall than the profile asks (`checkHoleClearance`) |

`checkBoardFiles` runs `checkHoleRings` and `checkHoleClearance` on the same read-back set as the netlist
check (`rings`, `holeCopper` in its result; about 70–100 ms more on a small 4-layer board), with the limits of
the board's fab profile: `viaRing` and `annularRing` (0.05 mm without one), and the hole-to-copper limits
(0.25 mm without them). One code for the three ring findings: each is the ring the fab measures falling
short. Each hole gives one diagnostic per finding with its layers listed and the worst of them measured;
the entities are the pin's pad (none for a via) and `net:` its net. Warnings, never refused: the model's
own DRC (`DRC.FAB_VIA_RING`, the clearance, `DRC.HOLE_COPPER` with the same limits) already holds the vias and pads to the profile, and these show
what the files make of it.
`DRC.HOLE_COPPER` goes by the nets, the files by the copper: a via beside a pad of its own net that the
copper joins only beyond the raster round the hole (JOIN) is `FAB.HOLE_COPPER` alone.

The message is the finding's text after "Production files:", the entities its pads (up to six) and
`net:` its nets, `at` the spot in the board's coordinates. The findings are held under the board's
fingerprint (`boardFingerprint`, the copper it was found on) and shown only while the board has that
copper: a placed board not routed yet has none, a change of copper drops them until its own check is
done, an undo to copper checked before brings its findings back at once. They are listed with the DRC
in the layout's checks (not waivable: a fault of the files is fixed, not marked intended), counted in
the header's issues, and `get_diagnostics` adds them to the kernel's when the board is current
(waiting for a check under way). They are not in `BoardView.diagnostics`, so `propose` asks for them
itself: on a routed or drawn board it waits for the board and its check, and refuses while a `FAB.*`
error is open (`fabRefusal`), listing each with its spot; no argument lets the agent past it, since the
files' faults are fixed, not waived. `FAB.FLOATING` and `FAB.CLEARANCE` (warnings) do not block.

One message per problem (`mergeFindings`, where the layout's checks, the header's count and
`get_diagnostics` put the two lists together): a `FAB.HOLE_RING` within 0.05 mm of a `DRC.FAB_VIA_RING`
or `DRC.FAB_RING` in the list is left out (the DRC names the via or pin and its fix), and two `FAB.HOLE_*`
of one code at one hole are one. `get_diagnostics` has no board DRC, so it keeps the file finding. In the
DRC itself a via in a land pattern while vias in pads are off is `DRC.VIA_IN_PAD` only, not also the
hint `DRC.VIA_IN_PAD_FILL` (vias are open unless filled on purpose; the hint must not hide that finding).

## At the export

Layout → Files' export (the board's zip, or the panel's) reads the files it is about to download back
once, in the same worker: the netlist check and the holes' rings and walls against the board's fab
profile, and the vias in pads against `<name>-filled-vias.txt` (`checkExportFiles`, `checkFileSet`; the
export's files are stamped, a panel's in the panel's frame). A via in a pad's copper or mask opening
that the list lacks is `FAB.VIA_IN_PAD_OPEN`, an `info` hint (fab-rules.md, Via-in-pad). Any `FAB.*`
finding but a hint (as `fabDiagnostics` gives them), or a check that failed to run, opens a dialog before the
download (`apps/web/src/lib/fabExportWarning.ts`): one line per finding (code, spot in the board's
coordinates except for a panel, the message; at most 20) and one line of advice per kind. A panel's
findings go through `mergeFindings` with the board: each is taken to its place on the board, and a
problem on several copies is one line, "(on all 4 copies)" or "(on copies 1, 3 of 4)". "Export
anyway" downloads as before; "Cancel" (or Esc) downloads nothing. It warns, never refuses. No findings:
no dialog, and the flash says the files join every net. The agent has no export; it sees the hole
findings in `get_diagnostics` (above) and in `view_gerbers`' text (below).

The Gerber viewer checks this board's files and its panel's the same way (`checkExport`, with the
filled-vias list the export would write beside them): `fileMarks` (fabdiag.ts) gives every finding at
its spot in the files with the layers it names, the netlist check's and the holes' (on a panel, one on
each copy), and the viewer rings them all on the layers shown. `view_gerbers` adds one line per hole
or via-in-pad finding after the netlist check's (code, spot in board coordinates, message; the first
20), from `mergeFindings([], …)` as the export's dialog lists them: a panel's once, "(on all 4 copies)".
Files the user opened get the netlist check only.

## The netlist file (`packages/fab/src/ipc356.ts`)

`fabFiles` and `panelFabFiles` put `<project>-IPC356.ipc` in the zip: IPC-D-356A, 80 fixed columns, units
of 0.0001 inch (`P  UNITS CUST 0`), every pad (327 on the surface with its side, 317 round a plated hole)
and via (317, a midpoint, tented) with its net, position in the Gerbers' frame, size, hole and mask. A
net's name of more than 14 characters, or one that only differs from another in case, goes by an alias
`N0001` spelled out by a `P  NNAME` record. A panel's netlist has each copy's nets apart (`GND_2`).
It is written from the format; `readIpc356` reads ours and other programs' files back.

The house compares it with the netlist it extracts from the Gerbers before it builds anything, so a
fault only the files have stops the order. Whether a house uses it on every order is its own business
(JLCPCB's blog recommends sending one; the electrical test of the bare boards checks them against the
Gerbers, so without it a wrong Gerber gives boards that pass).

## The stamp

Every file says which version wrote it (`%TF.GenerationSoftware,4k7,4k7,0.6.1*%`; it said 0.1 for every
version until 0.6.1), when (`%TF.CreationDate`), and from which board: `G04 spiral2, board f40fdf10*`, a
hash of what the copper is made of (`boardFingerprint`: outline, layers, pads and nets, tracks, vias,
planes), the same for the same board on every export. The drill files and the netlist carry the same
lines as comments. A build not released says `-dev` after the version.

## The faults it found, and what changed with them

- **A plane round a slotted pad of another net** was cut as a circle of
  the pad's narrow side, so both ends of the slot stayed in the plane: spiral2's USB-C shield (GND) on
  In2.Cu's +3V3 area, since slotted pads came in (0.4.0). It is cut as the pad's capsule now, as the
  thermal reliefs already were (`padPaths`, pours.ts). A design kept its planes' shapes with its copper
  then, and such a cut was mended in kept copper when the board was built. Since 2026-12-14 no plane is
  kept: each is made from the pads and the copper as they are whenever the board is built (layout.md
  §20), so a design routed before the fix opens with the right cut, without routing again.
- **Two planes on one layer.** Each plane was written as its fill, its cuts in clear polarity and its
  spokes drawn back, so the cuts of a later plane erased spokes and joints of an earlier one; the
  writer then kept a plane drawn over another to its own outline. Since 2026-12-14 a pour is written
  as the polygons it is (layout.md §20; `pourDepths`, `nested` in gerber.ts): each polygon a region,
  dark at an even nesting depth and clear at an odd one, from the outermost in; all pours of a layer
  before its pads, vias and tracks, a plane before those it goes round. A clear polygon is a hole of
  its own pour, where the plane round it has no copper.
- **Pads of two nets that touch** (C13's ground pad 25 µm over U2's +3V3 tab) were reported only as
  courtyards overlapping and a mask web. `padShorts` (drc.ts) calls it `DRC.SHORT`, an error, from the
  placement on.
- **A plane its net never reaches** (an area under parts with none of its pins, a local pour away from
  its pads) was kept as copper joined to nothing, without a word: the biggest piece of a pour is kept
  when none touches copper of its net. `Zone.floating` marks it and `DRC.FLOATING_PLANE` warns.

## The ring round each plated hole (`packages/fab/src/filecheck.ts`)

A CAM-style annular-ring check of the files (2026-11-30), beside the model's
`DRC.FAB_VIA_RING`: in the board's checks as `FAB.HOLE_RING` / `FAB.HOLE_COPPER` (above); in the export's dialog, the Gerber viewer and
`view_gerbers`' text (above). `checkHoleRings(set,
{ viaRing, pthRing }, design?)` takes every plated hole of the drill files to every copper layer:

- **RING**: the narrowest copper from the hole's wall outwards, 0 where the wall is not all in copper;
- **NO_PAD**: no copper at the hole on that layer (a via's pad missing from an inner layer);
- **OFFSET**: the hole more than 0.01 mm off its round pad's centre (the drill file rounds to 0.001).

A hole in a round flash that nothing cleared after it is measured exactly (the pad's radius less the
hole's and the offset); copper joined to the pad (a track, a plane) does not count, as in a fab's
check. Everything else (a plane, a square or oval pad, a slot, a cleared flash) is drawn with the
netlist check's raster on a 5 µm grid round the hole and sampled along rays out of the wall, about one
per cell of the wall: right to within a cell. The rule: `pthRing` for a hole at a pad with a drill of
the design, `viaRing` for the design's vias and for holes at no pad (our drill files mark neither),
and for every hole without a design. `filecheck.test.ts` has hand-written cases (a good via, an
eccentric drill, pad = drill, a missing In1.Cu pad, a via in a plane and near its cut-out) and the
files 4k7 writes: 4 and 2 layers, a 0.55 / 0.5 via flagged on all four layers (0.025 against 0.05),
both boards of a design of two and a panel, clean.

`checkHoleClearance(set, limits, design?)` (same file, same raster and rays) measures each plated
hole's wall to the nearest copper **not joined to it** on every layer, **HOLE_COPPER** where it is
nearer than the limit: `holeToCopperInner` / `pthToCopperInner` on inner layers, `viaHoleToTrack` /
`pthHoleToTrack` on outer ones, 0.25 mm without a profile. "Joined" is decided on the raster round
the hole (the limit plus 0.5 mm): the islands (netcheck.ts's `islandsOf`) at the wall, and those
holding a pad or via of the hole's net in the design, are its own; any other copper counts, so own-net
copper joined only farther away is flagged too where the design does not place a pad of it there.
A wall within half a cell of the limit passes. Not measured: a via's pad to other copper (the model's
clearance DRC covers that) and non-plated holes. On the files 4k7 writes, B3 shows on tight rules
only: 0.4 / 0.3 vias at 0.1 mm clearance left the other net's plane 0.15 mm from the wall (antipads
cut round the pad), against JLCPCB's 0.2; the default 0.6 / 0.3 vias at 0.2 mm leave 0.35 mm. Since
the antipads are cut from the drill too (layout.md §5.1), the tight board measures 0.1975 mm (0.2 to
one cell) and passes.
`holeclear.test.ts` has both, hand-written cases and the 2-layer, two-board and panel files (clean).

## Inner pads are kept on every layer

KiCad can leave out a via's or plated pad's ring on an inner layer where nothing connects to it (its
default keeps them all, "KEEP_ALL"). 4k7 always keeps them all, on every board of a design and on
the panel, and has no option to remove them:

- Every via goes through all copper layers (no blind or buried vias), and `gerbers()` flashes its pad on
  each copper layer, connected there or not (`packages/fab/src/gerber.ts`, the copper loop). A pad with
  a drill is on every copper layer too (`onLayer`). Another net's plane is cut round the pad
  (layout.md §5.1), so an unused inner pad stands alone in its antipad.
- The KiCad export says the same: vias span the first to the last layer, through-hole pads carry
  `remove_unused_layers no` (`packages/fab/src/kicad/`).

Why: one rule, simpler to write and to check; a pad on every layer anchors the plating of the hole's
wall, which fab houses prefer; and the ring rules hold on every layer. So `checkHoleRings` expects a
pad at every plated hole on every copper layer (NO_PAD where one is missing, as in files from another
program that removed them), and a via whose ring is short is short on all its layers: one
`FAB.HOLE_RING` naming them all. `filecheck.test.ts` shows it on a 4-layer board: a +3V3 via with no
track, in the antipads of the GND and +12V planes, has its full pad on In1.Cu and In2.Cu.

## Tests

`netcheck.test.ts`: the check on hand-written Gerbers (a short and its spot, overlapping pads, an open and
the design's own opens, layers joined only through holes, a stray hole, a slot's end in a plane, a pad
cleared, floating copper, moved parts); the files 4k7 writes for a split-plane board, a USB-C board at
0° and 90° (and its plane as 0.6.0 cut it: the short is found), a design routed before the
fix (its plane is made anew from the kept copper), and a panel; a pad short in the DRC. `ipc356.test.ts`: the columns of each field, the read-back,
aliases, the same check through the netlist as through the board. `oracle.test.ts`: six generated
boards (2 and 4 layers, planes, areas set twice, pours, keep-outs, cutouts, round corners, the USB-C
turned every quarter, panels), each held against its netlist, and three read by tracespace. With the
0.6.0 circle cut put back, all six fail on the shield pads.

`fabFindings.test.ts` (app): the findings shown for the routed board's copper only, one check for
edits in a row, none for a board not routed; `propose` refused on a `FAB.*` error, not on a warning. `netcheck.test.ts` also holds the 0.6.0 cut through
`fabDiagnostics`: a `FAB.SHORT` at the shield pad, and none for the board as built now. `fabdiag.test.ts`:
a 0.55 / 0.5 via on a 4-layer JLCPCB board is one `FAB.HOLE_RING` naming its four layers, a profile asking
0.5 mm from the wall gives `FAB.HOLE_COPPER` at the vias, and 2-layer, two-board and panelled boards are quiet;
`fabFindings.test.ts` shows both as warnings that `propose` is not refused for.

Not done: the check on a panel's
files in the checks (the export and the viewer check those). The check knows nothing of the mask,
paste and silkscreen files.
