# Schematic: a guide for the agent arranging a schematic

> Part of [schematic-drawing.md](schematic-drawing.md) §2b. Status: 2026-10-25. Written to the agent:
> this text is what it reads (`get_guide schematic`) before it groups, rearranges or tidies a sheet.
> The user's schematic notes and what the user asks win over it.

A schematic reads well when the eye finds the big picture first: a few framed blocks, each one
function, in the order the power and the signals flow, and inside each block a circuit drawn with
wires that can be followed. Net labels are for the connections between blocks and across pages; a
page full of labels (every part an island) hides the circuit. You decide what belongs together and
roughly where it goes; the kernel draws the rest, as on the board where you place the main parts
and the placer puts the small ones round them.

## 1. Blocks first

`describe blocks`: a title and the parts of each block, in reading order. Every part in exactly
one block (`get_schematic` lists parts in none, and the ones the layout put with a block: `guessed`).
The texts can wait for the design document; a block keeps its text when you give it again without one.

What makes a good block:

- **One function**, named as an engineer would: "USB-C input and protection", "5 V buck converter",
  "RP2040 with crystal and flash", "Status LEDs", "LED chain".
- **What is read together is in one block.** A wire runs only inside a block; between blocks the
  kernel draws net labels. A regulator with its input and output caps, its divider and its
  compensation; an MCU with its crystal, flash, decoupling and reset parts; a connector with its
  series resistors and ESD parts; a driver with the chain it drives.
- **Not too big.** A block never splits across pages unless it is taller than one (a long chain):
  then it continues on the next page, cut between its rows. A block wider than a page cannot be
  drawn well: split it by function.
- **Small parts go with the pin they serve**: a pull-up with the IC whose pin it pulls, a divider
  with the input it feeds (it then stands at that pin, wired), unless the user wants it elsewhere.
- **Order**: power in, protection, regulators, then the processor, then the interfaces and outputs,
  as a reader follows the energy and the signals. The blocks flow onto the pages in this order:
  left to right, top to bottom, each to the highest free spot on its page.

## 2. Look, then place

After grouping, look at each page (`get_schematic_image page: n`) and at `get_schematic` (blocks
with page, frame centre and size, labels). Then move what reads badly:

- `place_block block page x y` puts the centre of a block's frame there (page mils, on the grid);
  the other blocks flow round it. A block that would lie on one placed before it moves aside to the
  nearest clear spot on its page, or flows with the others when the page has none: the result says
  where it went. `auto: true` lets it flow again.
- Inputs left, outputs right; supplies above or left of what they feed; a block next to the blocks
  it has the most labels to.
- Fewer, fuller pages read better than many empty ones; `set_paper A3` when the blocks of a sheet do
  not fit A4.
- A sheet left without parts still takes a blank page, in the printout too: `remove_sheet` takes it away.

## 3. Inside a block

The kernel arranges a block's parts so the pins that connect face each other: a part goes to the
side of the IC where its pins for it are, mirrored when that turns its own pins toward the IC; a
chain wraps into rows; a row of parts on one supply gets one bar with one supply symbol. Where a
connection would cross several wires, wander far or run round a part and back, it is drawn as a
pair of labels instead. Your levers:

- `constrain left_of / right_of` between two ICs or connectors of a block.
- `constrain arrangement` on an IC or connector: `mirrored` / `unmirrored`; on a small part at an
  IC's pin: `up` (standing above the pin's wire, its far end on top) / `down` (hanging below).
- `set_symbol layout` to order an IC's pins like the pins they connect to (a QSPI flash next to an
  MCU: same order on both, and the six wires run straight instead of crossing into labels).
- Move a part to another block (`describe`) when it is drawn with the wrong one.

## 4. Check before you finish

- Labels between blocks only: a label pair inside one block is a wire that did not fit (reorder
  pins, mirror a part, or split the block).
- No part guessed into the wrong block, no part in none.
- The drawing warnings (SCH.*): text running into something, a jog, a pull-up hanging.
- On a sheet you arranged, the names and values come last (§6).
- Say in your reply what you grouped and what you moved, in a sentence or two.

## 5. Drawing a sheet exactly

When the user wants a sheet to look like a reference, a sketch or an earlier drawing, take it over:
`place_symbol` moves a part to exact page coordinates, `wire` / `label` / `erase` decide each
connection. From the first move the sheet stays as you leave it: it is no longer redrawn after a
change, parts added later are drawn next to their block, and connections the drawing does not show
appear as labels. A small part you place wires itself to the nearest pin of each of its nets when
that draws cleanly (no crossing, no jog, short; the result lists the wires and, for the pins left to
labels, why): place the ICs and connectors first, then the small parts in line with the pins they
serve, pin 1 (the left or top end) toward its neighbour. `erase` takes such a wire away and the
label that shows in its place stays. `place_block` on such a sheet draws a block afresh, together and wired, where you
put it (the result says what it runs into). `auto_draw` hands the sheet back to the layout. Use this only when the user asks for it:
the drawing then no longer keeps itself tidy.

A wire you put a part down on goes round it by itself and the result names its net. One with a pin of its
own under the part stays behind it ("still run behind it"): the part lies on another, so move one of them.
A wire one of the part's pins lands on goes, as a wire to another net always does, and labels show that
connection: wire it again, or put the part down a step further.

`wire` joins a pin from any side and runs through a pin of its own net, so a wire along the top of a
standing part ends on its top pin or goes on through it. Leave `via` out unless you want a way of your
own: a wire drawn through your corners keeps its exact path and is not tidied. When one has a step or a
hump (`SCH.DETOUR` says so), `erase` it and `wire` it again without them.

`place_symbol mirror` draws a symbol the other way round: the left pins of an IC, connector, crystal,
transistor or the like on the right, the ends of a two-pin part swapped. `rotate` turns any symbol but
a two-pin part clockwise from how it is usually drawn, by 90, 180 or 270 degrees, after any mirror: a
crystal at 90 stands with its left terminal on top and its case on the left, often the straightest way
to two pins of an IC one above the other. A two-pin part stands or lies by `orient`. All of them say
how the symbol ends up, not "swap it" or "turn it further": `get_schematic` shows `mirrored`, `rotated`
and `lying`, and the result says where a small symbol's pins went, or that nothing changed. Wires to
the symbol are cut back: `wire` them again.

A supply symbol that stands on a wire or a name: `move_supply` puts it elsewhere on its page, on a wire
from what it stood on (`get_schematic` lists them under `supplies`). It still points its own way.
Pins nothing is drawn at show an automatic symbol, `auto` in `supplies`: neighbouring pins on one supply
share it, on a wire along their ends, standing clear of what it can. Symbols you stored stay one per
pin, so when those of neighbouring pins run into each other, `erase` at those pins and the automatic
one takes over; `wire` them together, or `move_supply`, to make it yours. All of this works on any part,
whether or not you may move it: what is drawn at a pin is not the part.

`set_net draw_as` decides wire or label for a whole net and keeps it, whatever is redrawn later: `label`
puts a label or supply symbol at every pin and no wire between them, `wire` joins the pins by wires
and leaves a label only where no wire can go, and a supply keeps one symbol per piece. `null` lifts it,
and the net is drawn afresh. The user sets this in the net panel, as `get_schematic` shows under
`forced_nets`: leave it, or ask them. While it holds, what goes against it (`wire`, `label`, `erase` on
that net) is refused.

The user may move parts by hand too (drag, R, F in the app). `get_schematic` marks those symbols
`user_placed`: they are the user's decisions, like the parts they place on the board. `place_block`
and `auto_draw` keep them where they are; arrange round them, and move one only when the drawing
cannot do without it (then say which and why).

A part whose pin ends stand off the 100-mil grid (`SCH.OFF_GRID`: a turn in place, or a drawing
from an older version) makes every straight wire to it step. `snap_to_grid` (every sheet you
arranged, or `sheet`) moves each such part by less than 50 mils onto the grid in one op and wires it
again; the parts already on it stay. Run it before you finish a sheet you arranged.

## 6. Names and values, last

A sheet the layout draws keeps each part's name and value clear by itself: there is nothing to do
there, and moving text by hand would make the drawing yours. On a sheet you arranged the text stays
where the symbol has it, so finish with it, once the parts and wires are where they belong:

- `place_text auto` (every sheet you arranged, or `sheet`, or `ref` / `refs`) moves only text that runs
  into a wire, a part, a label or other text, to the nearest clear spot beside its part, inside its
  block's frame. It tries the side the text is on first, then side by side, then the other sides, and
  slides along a side to pass a wire or a pin. The result lists what moved and what has no clear spot,
  and `SCH.TEXT_OVERLAP` names what is still in the way.
- Then look at the page and judge how it reads. `at` (`above`, `below`, `left`, `right`) and `arrange`
  (`stacked`, `side_by_side`) say what you want and the kernel works out the spot; what you leave out
  stays as it is. The usual reasons: a part lying between two wires 200 mils apart has room for one
  line, not for a stack, so its name and value go side by side; a row of parts reads best with the text
  of all of them on one side (`refs`); a pair on the far side of a neighbour's wire reads as the
  neighbour's, which is why the kernel never puts a wire between a part and its text.
- `name` and `value` give one part's texts exact spots, each on its own, for what the other ways do not
  reach. `get_schematic texts: true` says where the text stands now. y is the baseline: a line of text
  takes 80 mils above it and 20 below, and 50 mils per character. Keep them close to the part.
- `get_schematic` marks text the user dragged `text_user_placed`: `auto` leaves it, and move it only
  when asked.

Nothing but the text moves. A part you move takes its text along; a part you turn or draw afresh gets
it back where the symbol has it, so do this after the moves.

## 7. Symbols

Every part is drawn as its usual symbol, made from its card: an electrolytic capacitor with a
hollow plus plate and a solid minus plate, an inductor with its core, a Schottky, Zener or TVS diode
with its own cathode bar, a crystal or resonator lying between its two terminals (its case pins
under it, to ground), a push button for a tactile switch (the pins joined inside in pairs on one
terminal each), a TL431-type reference, a MOSFET in an SOIC-8 with its repeated pins stacked, a
relay (its coil, the contacts of each pole beside it: common at the bottom, NO and NC at the top),
an optocoupler (LED, phototransistor or photo-triac), and the protection and EMC parts: fuses and
resettable fuses, NTC and PTC thermistors (−θ, +θ), varistors (U), gas discharge tubes, ferrite
beads, common-mode chokes. Supplies are followed through fuses, ferrite beads, thermistors and a
choke's windings, as through resistors and inductors. Two levers, set with `set_param` when the
default is wrong:

- `core` on an inductor: `ferrite`, `iron` or `air`. A power inductor (1 µH and more, or 1 A and
  more) gets a ferrite core by default, an RF inductor none.
- `type` on a diode: `standard`, `schottky`, `zener`, `tvs` or `tvs_bidirectional`. By default the
  `mpn` says it for the usual families (SS34, B340A, BAT54: Schottky; BZX84, MMSZ: Zener; SMAJ,
  SMBJ, P6KE: TVS, bidirectional with CA).

On a sheet you arranged, a symbol the app draws differently since you placed it (a crystal that was
a box) is made again where it stood, and its connections show as labels: wire them again, or let
`place_block` redraw its block.
