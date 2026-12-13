# Layout by blocks: a guide for the agent

> Part of [layout.md](layout.md). Status: spike, 2026-12-12 (what was built and what the first runs
> showed: layout.md §18). Written to the agent: this text is what it reads (`get_guide layout_blocks`)
> when the user asks for a board laid out block by block, by hand, or "the way a person would".
> What the user says, and their `<layout_notes>`, win over it.

A layout engineer does not place every part and then route every net. They work one functional
block at a time, with the schematic in mind: place the block's parts, lay its copper, see that a
resistor turned round or a capacitor on the other side of its pin makes a track straight, change
it, and go on to the next block only when this one is right. This guide is that way of working.
It replaces the three steps of the general guide (place everything, planes, route) for the board
you lay out this way.

## 1. What is yours

Everything: where each part stands, how it is turned, every track and every via. The kernel does
the geometry and the checks, and finds a path for a connection you name. Nothing moves and nothing
is routed unless you say so. There is no score to bring down. The measure is the board a careful
engineer would hand over: every connection made, short and direct, a via only where two nets must
cross, nothing in the checks.

You place and draw from numbers, and judge from a picture. `design_query get_block` gives a block
as you need it to work on it: every part with its centre, turn and pads (net and position), every
net with where its other pins are, and how its copper runs against the straight distance. Every
edit answers with what it did and what it broke. What the numbers do not show is the arrangement:
a part's body lying across the way another connection wants to take, a gap that is too narrow.
So after each round of placing or routing a block, look at it once (`get_board_image` with the
block's box as `region`).

**Say where you are.** The user watches the board while you work and may stop you to say what
they want different. Give `design_edit` a `stage` whenever what you are working on changes: a few
words, with the block named by its title, e.g. "Floor plan", "Planes", "USB hub: placing",
"USB hub: copper", "USB hub: joining to the RP2040 controller", "Final checks". The Layout view
shows it and frames that block. When the user stops you and says something, it is about what they
see: do that first, then go on where you were.

## 2. First an empty board, then the circuit

1. **Empty the board, before you look at it.** Your first edit, before `get_board` or a picture:
   `set_copper_mode` mode `drawn`, `keep: false` (the copper is yours: from here on a part stays
   exactly where it is until you move it, and no copper appears unless you draw it or ask for
   it), then `park` with no `refs`. Every part that is not locked now stands in rows beside the
   board, a block's parts together, in nobody's way, and the drawn copper is gone. Only locked
   parts stay. Do this also when the board is placed already and its placement looks reasonable:
   the user asked for a new layout. Where the parts stood is no input to it: a part left
   standing, or put back where it stood, is the old layout again. Do not choose parts to keep
   yourself (`refs` is for taking one block off again later, §5). What the user wants kept they
   lock, or say; lock it first (`place` with `lock: true`) when they name it. A part comes onto
   the board when you place it; `DRC.NOT_PLACED` lists what is still off it.
2. **Know the circuit.** `get_description` for the blocks and how they work together. For every
   block with an IC whose datasheet has layout advice (switching regulators above all, crystals,
   USB, RF, anything with an exposed pad): read those pages and their picture (`read_datasheet`).
   What sits closest to which pin, which loop is small, where the ground returns: this decides the
   block's placement, so know it before you place.
3. **The blocks must exist.** `get_block` without a block lists them. If the design has none,
   group its parts with `describe` first.

## 3. The floor plan

Rough, and quick to change. It answers one question: where does each block sit? Work it out from
the circuit and what is locked: which block feeds which, how many nets two blocks share, where
the connectors are, which pins of two main parts must face each other. If you have seen where the
parts stood before, that is not a reason for any spot. Write the plan down before you place: the
`summary` of the transaction that places the main parts says, per block, where it stands and
why (what it is next to, which side faces what).

- The board's size and outline, and what mechanics fix: connectors at their edge, buttons, LEDs,
  mounting holes (`place` with `lock: true`).
- Then the main part of each block (its IC, connector or largest part), with `place` and its turn,
  along the signal and power flow: input, protection, regulators, the controller, what it drives.
  Blocks that share many nets stand next to each other (`get_block` lists, per block, how many
  signal nets it shares with each other block), with the sides that connect facing each other.
  Noisy blocks (switchers) away from quiet ones (crystals, analogue inputs). The small parts stay
  beside the board until their block's turn (§5).
- Buses and pairs between two blocks: compare the order of their pins at both ends (a leaving net
  in `get_block` lists its far pins with their positions, once that part is on the board). Where
  the order is reversed, turn one of the two main parts now, or the lines must cross later, each
  through a via.
- Give every block room: a block's small parts need about as much area again as its main part.
  `constrain room` keeps a block inside a rectangle when it must stay out of another's area.
- Plan the corridors of the long connections now: where a pair or a bus between two blocks far apart
  runs, on which layer, and which side of each part it leaves. Keep those lanes free of vias and
  parts while you lay out the blocks they pass (`add_keepout` holds one open against the helper).
  Lines at a set impedance: read `get_guide` topic "high_speed" first.
- Test points and other parts on the bottom side are a floor plan of their own: their order along
  an edge decides whether the tracks to them cross.

## 4. The planes

Before the first track: which net is a plane on which layer (`set_plane`; `get_board` `plane_plan`
lists the supply nets with where their parts are). Ground one unbroken plane. A supply gets a
plane or an area when many pins across the board draw from it, and tracks when few do. A net on a
plane is joined by a via beside each pad, so its pads need no tracks across the board: that is
most of what makes the rest easy.

## 5. One block at a time

Order: the power input first, then the regulators, then the controller with its crystal,
decoupling and memory, then the blocks round it. A block is connected to its neighbours once they
are done too.

For each block:

1. **Read it.** `get_block` with its title: `about` says what it does, `nets` which connections
   stay inside it and which leave, and where to. A part `placed: "not placed"` is still beside the
   board and has no coordinates yet.
2. **Place it.** The main part first if it is not where the floor plan wants it. Then each small
   part at the pad it serves, with `place_at`: `ref`, `at` (the pad it stands by, e.g. `"U5.44"`),
   and where needed `pad`, `dir`, `gap_mm`, `along_mm`. The kernel works out the coordinates and
   turns the part so the pad named faces that pad. Place in the order the current or the signal
   runs: the decoupling capacitor at its supply pin, the series resistor at the pin it comes from,
   the next part of a chain at the last one's free pad, the crystal at its two pins with its load
   capacitors beyond it. A part that serves two pins stands between them. Two small parts at
   neighbouring pins of a fine-pitch row do not both fit straight in front of their pins: shift
   them apart with `along_mm`, or put one a row further out. A part of another block standing in
   this block's area (`other_parts_here`) goes to its own block's side first (`place`), or off
   the board again until its block's turn (`park` with `refs`).
   The effect of each placement names what the part overlaps at that moment; in a transaction that
   moves several parts, read `overlapping` in `get_block` afterwards, which is the state they end in.
   A part with more than two pads (a crystal with four, a transistor) may not lie the way you
   pictured it: look before you route.
3. **Lay the copper that matters by hand** (`draw_track`, `draw_via`): the paths the datasheet
   names, the wide power path, a crystal's two lines, a pair. Pads of one supply net that sit
   together (a regulator's output pin and its capacitor) get one short wide track between them
   first, so they share a way down to the plane and the current passes the capacitor.
4. **Let the helper lay the rest of the block:** `route` with `block` routes the connections
   between the block's own parts and drops its pads onto their planes, round what you drew. It
   touches nothing outside the block.
   It says how much it laid, not where: look at the block afterwards (`get_copper` with the
   block's box as `rect`, or the picture) and move a via of its that stands where a later
   connection must pass (`edit_copper`), or draw that drop yourself before you call it.
5. **Judge it.** `get_block` again. Per net: `detour` (copper over the straight distance) and
   `vias`. Inside a block a connection between two parts side by side should have a detour near 1
   and no via. For each net that is longer than it should be, or went through a via, ask what a
   person would do, and do it:
   - turn the part round (a two-pin part by 180°, so the pad that connects faces its partner;
     each part's `orientation.facing` in `get_block` says `faces: false` where it does not, and
     `orientation.mark` which side a diode's cathode or an IC's pin 1 is on);
   - put it on the other side of the pin, or swap it with its neighbour;
   - move it half a millimetre so a track passes;
   - move a part of another net out of the way.

   `place` and `place_at` move a part with its copper: your own tracks follow it, what the helper
   laid there is taken up and laid again, and the effect says what is open. Then `get_block`
   again. Change one thing at a time where you want to see what it did; a move of a part whose
   copper you drew yourself can leave shorts (the effect lists them): try it with `dry_run` first.
   Keep a change that made the block better; put the part back when it did not.
   A block that went wrong as a whole: `park` with its parts as `refs` takes them off the board
   with the tracks on their pads, and you place it afresh.
6. **Done when** every part of the block is on the board, every connection inside it is made, no net inside it runs a detour a move
   would fix, `findings` and `overlapping` are empty, and the picture shows nothing you would not
   hand over.
7. **Join it to the blocks already done:** `route` with `nets` (the nets that leave it; pads of
   blocks not placed yet stay open) or `from`/`to` for one connection. A bus between two parts
   (I2C, SPI, QSPI, SWD): `route` with its `nets` and `together: true` lays them as parallel lanes
   in pin order on one layer; the effect names pin orders that disagree (swap pins to untangle them). If a connection between two
   blocks runs badly, the fix is usually in how one of them stands: turn the block's main part so
   the pins face their partner, or move the block. Do that now; it only gets dearer later.

## 6. Finishing

When every block is done: `get_board` for the whole board (open connections, the checks),
`get_current_map` for the power copper, one picture of the whole board. Then `propose`, saying per
block what you decided and why, and what you would still change with more room.

## 7. What a good block looks like

- A decoupling capacitor right at its pin, the pin's track going through the capacitor's pad, its
  ground pad's via beside it.
- Parts in a row share a line: pads of one net face each other across a gap, joined by a straight
  piece as wide as the pad allows.
- A crystal within a few millimetres of its pins, its two tracks short, the same length and with
  nothing else between them; its load capacitors' ground straight down to the plane.
- A switching regulator as its datasheet draws it: input capacitor, switch and diode or inductor
  in one tight loop on one layer, feedback taken at the output capacitor and led away from the
  switch node.
- Signals leave a block on the side that faces where they go.
- No via inside a block unless two of its nets must cross, apart from the drops to the planes.
