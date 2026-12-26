# KiCad export

> Packages X1 (the board) and X2 (the schematic and the project) of the [roadmap](../ROADMAP.md). Status:
> design, 2026-11-27. Built: X1, steps 1 to 4 of §8 (the board file with its zones, keep-outs, stack-up and
> silkscreen graphics, the footprint library, the project file with the rules and net classes, the zip with
> its README and a project per board, `packages/fab/src/kicad/`; the button in the layout view; the
> `kicad-cli` checks as `npm run check:kicad`). Not yet opened in KiCad: the checks skip where `kicad-cli`
> is not installed and have not been run with it (§9). Decision D2 is taken: export to KiCad is wanted;
> [ARCHITECTURE](../ARCHITECTURE.md) §1 says so (no round trip; import is X5). Built: X2, steps 5 to 7
> (the symbol library, `symbol.ts`; the schematic files, `schematic.ts`; both in the zip with
> `sym-lib-table`, each footprint linked to its symbol, every net under its 4k7 name, the `kicad-cli`
> netlist check). X1 and X2 are both still waiting to be opened in KiCad 10 (§9).

## 1. What it is, and what it is not

A download, "KiCad project (.zip)", beside "Fab files" and "STEP" in the layout view: the design as a
project KiCad 10 opens, with the board as it stands and (X2) the schematic as drawn.

It is there for three things. A user can leave with their design. A change the agent cannot be talked into
is made by hand in KiCad. And a colleague or a contract manufacturer who asks for "the KiCad files" gets them.

It is one way. What is changed in KiCad does not come back; exporting again writes the project afresh from
the design in 4k7. (Reading KiCad projects is package X5 and a separate design.) The zip says so in a
`README.txt`, together with what did not carry over (§6).

## 2. The files

```text
lamp-kicad/
  lamp.kicad_pro          project: board rules, net classes                       X1
  lamp.kicad_pcb          the board                                               X1
  4k7.pretty/*.kicad_mod  one footprint per package, as on the board              X1
  fp-lib-table            names 4k7.pretty as library "4k7"                       X1
  lamp.kicad_sch          root sheet: one sheet symbol per page                   X2
  lamp-<page>.kicad_sch   one file per schematic page                             X2
  4k7.kicad_sym           the symbols, as drawn                                   X2
  sym-lib-table           names 4k7.kicad_sym as library "4k7"                    X2
  README.txt
```

A KiCad project has one board. A design of several boards is exported as one project folder per board in
the same zip, each from that board's focus (`focusBoard` in `packages/kernel/src/boards.ts`: the design seen
as if that board were its only one), so each schematic holds the parts of its board. The mates between
boards are named in the README and nowhere else.

**The format.** The files are written in the format of KiCad 10.0. The version tokens (`(version …)` of
each file type) are not taken from memory. They come from KiCad's source at tag `10.0.0` of
[KiCad/kicad-source-mirror](https://github.com/KiCad/kicad-source-mirror) (read 2026-11-27): the board and
footprint version `SEXPR_BOARD_FILE_VERSION` = 20260206 in `pcbnew/pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h`
(the `10.0` branch had the same value), the writer `pcb_io_kicad_sexpr.cpp` for the tokens, their order
and what is written in the footprint's frame, the reader `pcb_io_kicad_sexpr_parser.cpp` for how angles
and nets are read back, `common/io/kicad/kicad_io_utils.cpp` for the layout of the text,
`libs/kimath/src/trigo.cpp` and `pcbnew/footprint.cpp` for the senses of rotation and flipping,
`common/libraries/library_table.cpp` for `fp-lib-table` (version 7). The layer table and the order of the
top-level sections are those of a board saved by KiCad 10.0, `demos/pic_programmer/pic_programmer.kicad_pcb`
at that tag: an excerpt of it is kept in `packages/fab/test/kicad/reference/` (CC BY-SA 4.0, as KiCad's
demos are) and the tests hold the writer against it. The text is laid out as KiCad lays it out (one tab
per level, a list without inner lists on one line), so a file KiCad saves again differs little. KiCad
opens files older than itself and refuses newer ones, so the tokens stay those of 10.0 while later KiCad
releases come out. Every file carries `(generator "4k7")` and `(generator_version "<4k7's version>")`.

**The same design gives the same bytes.** No time and no random ids. KiCad wants a UUID on nearly
everything; they are derived (UUID version 5) from the design's name and the entity's id (`c_12`, a track's
index on its net and layer, a page's number), so a second export differs only where the design does, and a
footprint keeps its link to its symbol.

## 3. The board (X1)

4k7's board is already close to KiCad's: millimetres, y down, the copper layers under KiCad's own names
(`F.Cu`, `In1.Cu`, `In2.Cu`, `B.Cu`). The export reads a `BoardView` (routed or drawn) as the Gerber export
does, and the `Design` for what the view does not carry.

| 4k7 | KiCad | Notes |
|---|---|---|
| Board coordinates, top-left of the outline at 0, 0 | The same, shifted by a fixed offset (the outline's top-left at 100, 100 mm) so the board lies on KiCad's page; the auxiliary origin set to that point | The sheet is the smallest ISO size from A4 that holds the board there |
| `BoardView.shape`, `cornerRadius`, outline | `gr_line`, `gr_arc`, `gr_poly` on `Edge.Cuts` | The rectangle as four `gr_line` and, with rounded corners, four exact `gr_arc` (start, mid, end); a free-form `shape` as one `gr_poly` of `boardPolygon`'s points |
| `cutouts` | The same, on `Edge.Cuts` | A circle as `gr_circle`; a rectangle (rounded, turned) and a slot as lines and arcs, turned as `cutoutPolygon` turns them |
| `Stackup` (copper, dielectric with thickness and εr, mask) | `(setup (stackup …))` and the board thickness | Layers as the stack-up lists them, as KiCad's `FormatBoardStackup` writes them: silkscreen, paste and mask (`Liquid Ink`, its thickness over copper and εr; KiCad's 0.01 mm where the stack-up has no mask), the copper layers, between them `dielectric n` of type `prepreg` (where 4k7 calls it a prepreg) or `core`, `FR4` with its thickness and εr. The default stack-up where none is set. The board thickness is what KiCad adds up from those layers, the mask included (a 1.6 mm board with JLCPCB's mask is 1.6304 mm), so KiCad's board setup agrees with it |
| `BoardPart` | `(footprint "4k7:<pkg>" … (at x y rot))` on `F.Cu` or `B.Cu`, the footprint's contents inline | 4k7 turns clockwise as seen from the top; KiCad's orientation is counter-clockwise on screen (its `RotatePoint`). A top part is at −rot; KiCad flips a footprint to the bottom about its horizontal axis and turns it 180° (`FOOTPRINT::Flip`), which is 4k7's mirror left to right and turn by rot when the orientation is 180° − rot. Written in (−180°, 180°] as KiCad keeps them (270° is −90). The contents of a bottom footprint are already flipped in the file (B. layers, y mirrored in its frame), as KiCad saves them. `locked` parts carry `(locked yes)` |
| `BoardPad` | `(pad "<number>" smd|thru_hole|np_thru_hole rect|oval|circle …)` in the footprint's own frame | Pads are absolute and already turned in the view: the part's position and rotation are taken out again (KiCad's writer: the offset from the footprint turned back by its orientation). The pad's angle in the file is absolute, the footprint's orientation (KiCad reads it so: `PAD::SetOrientation`), its size in its own frame. `round` with w ≠ h is `oval`. `slot` is an oval drill (`(drill oval w h)` in the pad's frame). `npth` is `np_thru_hole` with the size of its drill: KiCad's hole has no copper, where 4k7's pad there is the copper kept clear round it. SMD pads are on `F.Cu F.Mask F.Paste` (or `B.`), through-hole pads on `*.Cu *.Mask` |
| A pad's further pins (`also`: USB-C's A1 and B12 on one pad) | One more pad of the same shape on the same spot per further pin | So every pin of the symbol has a pad of its number |
| The part's body outline, polarity mark, courtyard | Footprint graphics on `F.SilkS`, `F.CrtYd`, `F.Fab` (or the `B.` layers) | The body (`bodyOutline`, or a circle) as `fp_poly` on `F.Fab` and on `F.SilkS`, whole: the Gerber export cuts the silkscreen outline off pads, KiCad does not, so its DRC may report silkscreen over pads. The courtyard as `fp_rect` on `F.CrtYd`; the `PolarityMark`'s strokes as `fp_line` and its dots as filled `fp_circle` on `F.SilkS`. Polygons are written in one order (clockwise from the top-left corner) so a package turned is the same footprint |
| The refdes, or `silk` text | The footprint's `Reference` property on the silkscreen, at the place and height the Gerber export prints it (`silkTexts` in `gerber.ts`) | KiCad draws it in its own font; the place can differ by a little. Its angle is 0: KiCad reads a footprint text's angle as absolute. Where there was no room it is hidden. A test point's `TP_<net>` is a `fp_text user` there, and the `Reference` hidden |
| Value, MPN, LCSC and Eurocircuits numbers, `dnp`, `padOnly` | `Value` and further properties; the `dnp` and `exclude_from_bom` attributes | `Value` on `F.Fab`; `Manufacturer`, `MPN`, `LCSC`, `Eurocircuits` as hidden properties. `smd` or `through_hole`; a `dnp` part `exclude_from_pos_files exclude_from_bom dnp`, a bare pad `exclude_from_pos_files exclude_from_bom`, as 4k7's BOM and pick-and-place leave them out |
| Mounting holes | A footprint with one `np_thru_hole` pad | `4k7:MH-<d>` (`MH-<d>-PTH` plated, a `thru_hole` pad with its net), its pad numbered "1" as in 4k7, its courtyard, no silkscreen, `exclude_from_pos_files exclude_from_bom` |
| `Track` (a polyline) | One `(segment …)` per piece, with layer, width and net | `locked` tracks carry KiCad's `locked`. A piece of length 0 (a point repeated) is left out. A square end (`Track.caps`, KiCad's tracks end round) is a filled `gr_poly` on the net over its last half width, the segment starting where it ends (`trackPieces`) |
| `Via` | `(via (at …) (size pad) (drill …) (layers "F.Cu" "B.Cu") (net …))` | Every via goes through: its layers are the board's first and last copper layer |
| A plane or pour (`BoardView.planes`, `Zone`) | A `(zone …)` with the net, the layer and its outline: the board's outline, or the area's rectangle with a higher priority | See below. The priority of an area plane is the number of planes on its layer that go round it (`planeGoesRound`), so a smaller area lies over a larger one. The zone's minimum width is 4k7's (0.25 mm, or the fab's narrowest track); islands are removed |
| `PlaneStyle` (clearance, thermal reliefs or solid, spoke width) | The zone's `connect_pads`, clearance, thermal gap and spoke width | As 4k7's pours apply them: the clearance never below the board's; the relief gap the clearance but at least 0.25 mm; spokes the style's, else 0.3–0.4 mm; `connect_pads yes` (solid) where `thermal` is false. KiCad has no edge clearance and no gap round an area per zone: its board rule (`min_copper_edge_clearance`) and the zone's clearance stand for them |
| `Keepout` | A rule area: a zone with `(keepout …)` for what it forbids | No net; its copper layers listed. `tracks`, `vias` as they are, `pours` as `copperpour`, `parts` as `footprints`; `pads` allowed. A keep-out that follows a part (an antenna's clearance) is a rule area of the board: KiCad's DRC can report that part itself in it, where 4k7 lets it stand |
| `SilkGraphic` | Filled `gr_poly` on the silkscreen | On `F.SilkS` or `B.SilkS`. Filled: each figure of ink (even depth in `figureDepths`) one filled `gr_poly`, the holes directly in it joined to its outline by a cut, as KiCad keeps a polygon with holes (`SHAPE_POLY_SET::Fracture`). Outlined (and text): each figure a closed, unfilled `gr_poly` of the line's width. Not cut off pads, as the Gerbers are |
| `BoardRules` (clearance, track, power track, via, edge clearance) and the fab profile's limits | The board's constraints and the net classes in `.kicad_pro`: `Default`, `Power`, and one class per further track width set on a net | The constraints (KiCad's minimums) from the fab profile's limits where one is chosen (clearance, track, via pad and ring, the smaller of via and component drill, hole to hole, hole to copper, silkscreen), else from the board's rules; the copper to the edge the larger of the board's edge clearance and the fab's. `Default` has the signal width, the clearance and the via; `Power` the power width; `Track_<w>mm` a width set on a net (`set_net track_mm`, on this board). A net is in one class, by name (`netclass_patterns`): its impedance rule's, else its width's, else `Power` for a supply or ground. Which nets are power nets and their widths are the design's, not the view's: the caller gives them (`KicadNets`) |
| `ImpedanceRule` | A net class per rule with its width and, for a pair, its gap | `<id>_<ohms>ohm` (`Z1_90ohm`), with the width (and a pair's gap) the rule gives on its first layer (`BoardView.impedance`); a pair's width and gap also in the board's differential pair sizes |
| Nets | By name, as KiCad 10 writes them: there is no net table, every pad, segment and via says `(net "GND")` (board version 20251028 stopped writing net codes; the reader makes a net of each name it meets) | Names as in 4k7. A pad on no net has no `net` |

**Pours are KiCad's to fill.** A zone is written with its outline and its settings and without a fill:
KiCad fills it when the board is opened and refilled (the README says to press B). KiCad's fill is not
4k7's: thermal reliefs, islands and the gap round an area plane come out a little differently. What 4k7
checked on its own fill (spoke currents, a floating pour, a split under a line) is therefore not checked
for KiCad's. Writing 4k7's fill as KiCad's filled polygons needs the fill as polygons with holes. The
kernel has that since 2026-12-14 (`Zone.polys`, layout.md §20; before, an outline, cuts and added strokes);
the export does not write it yet, and it can follow if users ask.

**Not on the board file:** the panel, the fab notes, the ledger, the waivers, the spec.

### The footprint library

`4k7.pretty` holds one `.kicad_mod` per package in use, the same pads and package graphics (body,
courtyard) as inline on the board, turned to rotation 0 on the top side, without nets and without the
footprint's own uuid and position (as KiCad writes a library footprint, `CTL_FOR_LIBRARY`). What belongs to
the part on this board stays on the board: its polarity mark (placed round its neighbours) and its texts;
the library has a `Reference` of `REF**` above the courtyard and the footprint's name as `Value` below it,
as KiCad's own libraries do. A package drawn in two ways (the same name, other pads) gets a second name,
`<pkg>_2`. Characters a file name or KiCad's library id cannot hold are replaced by `_`. KiCad does not
need the library to open the board; it needs it when the user updates the board from the schematic or swaps
a footprint. `fp-lib-table` names the folder as library "4k7" (`${KIPRJMOD}/4k7.pretty`).

## 4. The schematic (X2)

The export reads the `SchematicView` (what the app draws: `kernel.state().view`), so the schematic in KiCad
is the one on screen, drawn by the layout or arranged by the agent.

- **Units.** The view is in mils on a 100 mil grid; KiCad's file is in mm (× 0.0254), and 100 mil is on
  KiCad's 50 mil grid, so every pin and wire end stays on grid.
- **Pages.** A 4k7 sheet flows onto pages; a KiCad sheet is one page. Each page becomes a `.kicad_sch` file,
  `<project>-<n>.kicad_sch` with n its number in 4k7, and the root sheet holds a sheet symbol for each, in
  order, and nothing else, also where there is only one page. The root is page 0, so each page keeps its
  4k7 number in KiCad. The sheet's name is the page's (made unique, `/` replaced). Paper as `PAPERS`; a page
  larger than the paper (`oversized`) is KiCad's `User` paper of the page's size. A page's items are in the
  page's own frame (its top-left corner at 0, 0); each item is on the page that holds it (a symbol by the
  middle of its box, a wire by its first point), as the kernel assigns them.
- **Connections.** KiCad joins wires, pins and labels where their ends meet, not where an end touches the
  middle of a wire. So a wire is cut where a point of its own net lies on it (another wire's end, a pin, a
  label, a supply symbol) and at every junction; a wire passing over a point of another net stays whole,
  as 4k7 has it.
- **Nets across pages.** A net in 4k7 is one net by name wherever it appears. In KiCad a local label joins
  only within its sheet. So every net label is written as a **global label** (its shape from the label's
  `flow`: input, output, bidirectional; passive where it has none), and supply symbols as **power symbols**,
  which are global too. A label's angle is the way it points (right 0, up 90, left 180, down 270; one on a
  wire as to the right). Each power symbol is `(power global)`, one per net and way it points (`PWR_<net>`,
  `PWR_<net>_up` or `_down` where it points the other way than usual), in the library with the parts:
  one hidden `power_in` pin named after the net at its origin, its `Value` the net's name (KiCad 10 names the
  net after the value, older versions after the pin), drawn as the app draws it (a rail's stem, arrow and
  name; a ground's stem and bars, its name hidden). The stub and extra stem the app draws before a supply
  symbol (`stub`, `rise`) are wires. Power symbols are numbered `#PWR0001` on across the pages.
- **Symbols.** KiCad places a library symbol turned by quarter turns and mirrored; 4k7 draws symbols with
  their graphics already turned (by 45° steps for some) and their pins already placed. So the library gets
  one symbol per distinct drawing: per part card and per way it is drawn (`SymbolSpec`, the unit), with the
  view's `prims` as they are (rectangle, polyline, circle; a `path` flattened to polylines; text), and it is
  placed without rotation or mirror. A split symbol (U1A, U1B) is one KiCad symbol with units.
  Two drawings are the same when their graphics and pins are, moved to the symbol's **anchor**: the middle
  of its box on the 100 mil grid, where the schematic places it. The library is in mm with y **up** (KiCad's
  writer negates every y of a library symbol), so a view point (x, y) is written as ((x − ax) · 0.0254,
  −(y − ay) · 0.0254); KiCad negates it again when it places the symbol, and each pin lands where the view
  has it. The library's symbols are named after the card (`ti:LM358DR` → `ti_LM358DR`), a second drawing
  `<name>_2`; a split part's units are `<name>_<n>_1` in the order of the card's units, with the unit's
  title as `unit_name`, and graphics every unit has alike in unit 0 (`<name>_0_1`). A symbol turned by
  `rotation` (45° steps) is written turned: its rectangles at 45° as closed polylines, its mark as text at
  the angle (tenths of a degree in the library: KiCad 10's `saveText`). The properties are the card's:
  `Reference` its prefix, `Value` its MPN (else its title), `Footprint` `4k7:<package>`, `Datasheet`,
  `Description`; the schematic (step 6) writes each placed symbol's own. `kicadSymbolLib(design, view)`
  returns the text, the symbols, and for each symbol of the view (`placementKey`: component and unit
  letter) its library symbol, unit and anchor.
- **Pins.** A pin's place is `PinView.x, y` (the end of the pin's line), its direction from `side`, its
  electrical type from the card's `PinType`:

  | 4k7 | KiCad |
  |---|---|
  | `in`, `out`, `bidir`, `tri` | `input`, `output`, `bidirectional`, `tri_state` |
  | `pwr_in`, `pwr_out` | `power_in`, `power_out` |
  | `passive`, `oc`, `nc` | `passive`, `open_collector`, `no_connect` |

  In the view the pin's line is one of the `prims` (`PIN_LEN`, 200 mil, in `packages/parts/src/symbolgen.ts`)
  and its name and number are drawn by the app. Where a pin's line is a straight stroke of that length from
  its connection point, the KiCad pin gets that length, the stroke is left out of the graphics, and KiCad
  draws name and number (hidden where `showName` or `showNumber` say so). Any other pin is written with
  length 0, with its name and number as text where the app draws them. KiCad shows or hides the names
  (and the numbers) of a whole symbol, not of one pin (its pin has no such flag; a hidden pin is another
  thing, and a hidden power pin joins a net of its name). So KiCad draws the names of a symbol only where
  every pin has the full length and shows its name, 30 mil into the body as the app draws them
  (`pin_names (offset 0.762)`); otherwise they are hidden and the names the app shows are text, where the
  app draws them. Numbers alike: a box with stacked pins, whose numbers the app leaves out, gets its
  numbers as text. Text sizes are the app's font sizes × 5/7 (KiCad's size is about the capital height:
  a pin name of 70 is KiCad's 1.27 mm).
- **Wires, junctions, no-connects.** `WireView.pts` as `wire` pieces, `junctions` as `junction`,
  `noConnects` as `no_connect`.
- **Placed symbols.** Each symbol of the view at its anchor, unturned and unmirrored, with its unit, a UUID
  derived from its component and unit letter, `Reference` and `Value` where the view has them, `Footprint`
  (the board's footprint, `4k7:<name>`: the board names a second drawing of a package `<pkg>_2`), `Datasheet`, `Description` and, hidden,
  `Manufacturer`, `MPN`, `LCSC`, `Eurocircuits` as the board's footprint has them; a part not fitted is
  `dnp` and out of the BOM and the position files, as on the board. Its instance names the project, the path
  `/<root>/<page's sheet symbol>`, the reference and the unit. Each page embeds the library symbols it uses
  as `4k7:<name>`. Items are in KiCad's order (by kind, then by UUID), so a file KiCad saves again differs
  little. `kicadSchematic(design, view, lib, project, options)` in `schematic.ts` returns the files and, per
  symbol of the view (`placementKey`), its page, sheet and symbol UUIDs and the `path` a footprint carries
  (`/<sheet>/<symbol>`; per component its first unit's), for step 7.
- **Blocks.** A block's frame (`BlockView`) is a dashed rectangle with its title as text, upper case as the
  app draws it. The description's text stays in the design document.
- **The link to the board.** Each placed symbol has its derived UUID, a `Footprint` of the board's
  `4k7:<name>` (`kicadFootprintNames` in `board.ts`), and the fields the footprint carries (value, MPN,
  LCSC). Each footprint on the board has the `path` of its symbol (the page's and the symbol's UUID; a part
  of several units its first unit's), and after it `sheetname` (`/<page's sheet>/`, KiCad's human-readable
  sheet path) and `sheetfile` (the page's file), where KiCad 10's writer puts them: after the properties,
  before `attr`. KiCad matches the two by that path, so "Update PCB from schematic" finds every footprint
  instead of adding a second set. A part the board cannot place (no package) has a symbol and no footprint;
  a mounting hole a footprint and no symbol, and no path.

**Net names.** A net with a net label or a supply symbol keeps its name: it is the label's. A net the view
names nowhere (drawn as wires only, within a block; a name the kernel made up, `N$12`, or one the user gave)
would be named by KiCad after one of its pins (`Net-(R1-Pad1)`), by rules of its own (which pin drives the
name, how a pin is written) that cannot be reproduced with certainty without KiCad at hand. So such a net
gets a small global label (`passive`, text 50 mil) of its 4k7 name at the first of its pins (pages in
order, symbols as the view lists them), pointing the way the pin points. Every net then has its 4k7 name in
the schematic, the same as on the board, which is written with 4k7's names; "Update PCB from schematic"
renames nothing. A pin on a net of its own (one pin) gets one too, as the board names its pad's net. The
README says so.

## 5. Tests

In `npm test`, with nothing installed:

- **A writer and a reader for s-expressions** (`sexpr.ts`): numbers with at most six decimals and no
  trailing zeros, strings always quoted, the same input the same text; what is written parses back.
- **Counts and nets.** For the golden designs the exported board is read back and compared with the
  `BoardView`: a footprint per part with its pads, a segment per piece of track, every via, every pad's net.
- **Pad geometry.** A part on the top and on the bottom side, at 0, 90, 180 and 270°, with a pad off centre:
  each exported pad, put through the footprint's position, rotation and side again, lands where the view has it.
- **Snapshots** of a small design's files, so a change of output is seen in review.
- **X2: the netlist.** The exported schematic is read back and its nets rebuilt from wires, pins and global
  labels alone; the sets of pins per net equal the design's.
- **X2: the link.** In the zip of the golden designs and of each board of the design of two: every footprint
  carries the path, sheet name and file of its symbol, every symbol names the board's footprint, and the
  nets read back from the schematic are the board's by name and by pins (each with one name, unlabelled
  ones included).

Where `kicad-cli` (KiCad 10) is on the path, and skipped with a note where it is not:

- `kicad-cli pcb drc --refill-zones --format json`: the report has no short and no unconnected item. KiCad
  reports other things 4k7 judges differently (silkscreen, courtyards); the test lists them and does not fail
  on them.
- `kicad-cli pcb export gerbers` on the exported board, and those Gerbers through 4k7's own read-back
  (`packages/fab/src/fabread.ts`, `netcheck.ts`) against the design's netlist: the copper KiCad makes from the
  export joins what the design joins.
- X2: `kicad-cli sch export netlist --format kicadsexpr` on each board's root sheet, and its nets against
  the design's (that board's focus) by their pins and their names. A KiCad net of pins on no design net (a
  pin left open) is not counted.

These are `scripts/check-kicad.mjs` (`npm run check:kicad [path/to/kicad-cli]`), on the buck on two and on
four layers and on the design of two boards joined by a cable, each routed. The DRC is run with
`--save-board`, so the Gerbers (`--use-drill-file-origin`, drill `--drill-origin plot`) are of the board
KiCad filled; their y runs up from the auxiliary origin at the outline's top-left, so the design's netlist
is moved down by the board's height before the comparison. Connections the board itself leaves unrouted are
not counted as KiCad's unconnected items. `KEEP=1` keeps the files. Without `kicad-cli` the script says so
and exits 0.

CI does not install KiCad at first. The checks with `kicad-cli` are run by hand before a release, like
`check:codex` ([distribution](../distribution.md)), and move into CI if they prove stable.

## 6. What does not carry over

Written into the README of every export:

- Pours are filled by KiCad, and 4k7's checks on its own fill do not apply to that fill (§3).
- 4k7's checks, waivers, constraints and spec. KiCad's ERC and DRC judge by their own rules and will report
  things 4k7 does not, and the other way round.
- The enclosure, the panel, sourcing and cost.
- 3D models: KiCad shows the board without parts. (The STEP download has them.)
- Silkscreen text is in KiCad's font.

## 7. Where the code goes

`packages/fab/src/kicad/`: `sexpr.ts` (writer, and the reader the tests use), `uuid.ts`, `footprint.ts`,
`board.ts`, `project.ts`, `project-zip.ts`, then `symbol.ts` and `schematic.ts`. One entry point,
`kicadProject(design, boards, stamp, name): FabFile[]` in `project-zip.ts`, exported from `packages/fab`
and zipped by the existing `zip.ts`: `boards` is each board in the design's order (`KicadProjectBoard`:
its name, its `BoardView`, its `KicadNets`, its `SchematicView`); `design` gives the parts and nets for
the schematic and the mates for the README. A board without a schematic is exported as the board only.
Per folder the footprints' names come first (`kicadFootprintNames`), then the symbol library and the
schematic with them (`kicadSchematic`'s `footprint` option), then the board with each part's symbol link
from the schematic's `paths` (`kicadBoardFiles`' `links`). With one board the
folder is `<name>-kicad/` and the project `<name>`; with several, `<name>-<board>-kicad/` and
`<name>-<board>`, the UUIDs derived from that project name. Each folder holds what `kicadBoardFiles(view,
project, stamp, nets, links)` in `board.ts` writes (`<project>.kicad_pro` from `project.ts`'s `kicadProjectFile`,
`<project>.kicad_pcb`, `fp-lib-table`, `4k7.pretty/*.kicad_mod`), `sym-lib-table` (`symLibTable`, as
`fp-lib-table`), `4k7.kicad_sym`, the schematic's files, and its `README.txt` (§6; a board not
routed, or with connections left open, says so; with several boards, the other folders and each mate as
"J2 on Main - J3 on LED board: cable, 120 mm"). `nets` (`KicadNets`: the power nets and each net's own
width, by id) is what the view does not carry, worked out from the board's focus (`focusBoard`) as the
router does (`isPowerNet`, `ownTrackWidth`) by `exportNets` in `packages/kernel/src/boards.ts`; without it
every net is in the Default class. `Kernel.exportBoards()` gives every board with its view (routed where
that routes nothing, else placed), its nets and its schematic (the view of its focus: with one board the
schematic shown, with several each board's parts drawn as a design of their own); the app puts the board shown, as it is laid now, in its
place. The button, "KiCad project (.zip)", is in `apps/web/src/lib/components/LayoutView.svelte` beside
the two downloads there. No op and no agent tool: it is a download the user asks for, like the fab files.

## 8. Pull requests

X1:

1. `sexpr.ts`, `uuid.ts`, `footprint.ts` with the footprint library; the fixture from KiCad 10; the pad
   geometry test.
2. `board.ts`: outline, parts, tracks, vias, nets; the counts-and-nets test on the golden designs.
3. Zones, keep-outs, stack-up, silkscreen graphics; `project.ts` with rules and net classes.
4. The button, the README, several boards, the `kicad-cli` checks as a script (`scripts/check-kicad.mjs`);
   ARCHITECTURE §1 (the non-goal becomes "no round trip; import is X5") and §7; CHANGELOG.

X2:

5. `symbol.ts`: the library from the view, pins, units.
6. `schematic.ts`: pages, the root sheet, wires, labels, power symbols, blocks; the netlist test.
7. The link between symbols and footprints, the library tables, KiCad's names for unlabelled nets, the
   `kicad-cli` netlist check; CHANGELOG.

## 9. Open points

- **Nobody has opened the output in KiCad yet.** KiCad could not be installed where steps 1 and 2 were
  built: the format was taken from KiCad 10.0's source and one board it saved (§2), and the tests read the
  files back with 4k7's own reader. Nor where step 4 was built: `npm run check:kicad` skipped. The first
  thing to do is to open an exported board (and its library) in KiCad 10 and run `npm run check:kicad`
  (the `kicad-cli` flags it uses are from KiCad's documentation, not tried); what KiCad says goes into the
  writer and this design.
- The reference is an excerpt of a demo board saved by KiCad 10.0, not a small project saved for 4k7: it
  holds the header, the layer table, a segment and a via, but no footprint of the 10.0 format (the
  footprint's tokens come from the writer's source). A footprint and a `.kicad_mod` saved by KiCad 10 could
  be added when KiCad is at hand.
- The pick-and-place file (`pickAndPlace` in `gerber.ts`) writes a bottom part's rotation as rot − 180°;
  the orientation KiCad gives the same part (§3, from `FOOTPRINT::Flip`) is 180° − rot. The two agree at
  0° and 180° and differ by 180° at 90° and 270°. Which convention the house reads is the pick-and-place's
  question ([assembly](assembly.md)); a KiCad position file of the export would show KiCad's.
- KiCad's name for an unlabelled net was not reproduced: such nets get a small global label (§4, "Net
  names"), which KiCad's ERC may report as a global label used once (a net of one pin). Reproducing
  KiCad's names instead, and dropping those labels, could follow once KiCad is at hand to compare.
- The footprint's `sheetname` is written as KiCad's human-readable sheet path (`/<sheet>/`), from its
  writer's source, not from a board KiCad saved; KiCad matches symbols by `path` alone.
- Text sizes: the app's pin names and numbers against KiCad's defaults, for symbols with many pins.
- The symbol library has not been opened in KiCad either (step 5). A diode of a bridge drawn at 45° has
  its pins off the 100 mil grid in the view itself, so off KiCad's grid too; wires still meet them, but
  KiCad's ERC may say so. Putting such a drawing on the grid would be the layout's change, not the export's.
- The schematic files (step 6) have not been opened in KiCad either: their tokens come from KiCad 10.0's
  writer (`sch_io_kicad_sexpr.cpp`, schematic version 20260306) and its demo `complex_hierarchy`, read back
  only by 4k7's reader. Whether KiCad's ERC is content with the global labels' shapes (a label at a passive
  pin written as `input` where the app shows it so) is to be seen.
- Whether the footprint library should also be offered alone, for users who only want 4k7's footprints.
