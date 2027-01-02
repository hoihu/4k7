# Simulation netlist and models

> Package P2 of the [roadmap](../ROADMAP.md). Status: in progress, 2027-01-01. Built: step 1
> (`spiceNetlist` in `packages/kernel/src/spice.ts`: the writer for generic R, C, L and the resistor array, with
> its goldens and lint in `packages/kernel/test/spice.test.ts`) and step 2a (the params `esr`, `dcr`, `vf`; ESR
> and DCR in series; LEDs and diodes from `vf` at `current`), so step 2 is built with step 2b (tolerance comments,
> `opts.values`), step 3 (`design_query get_netlist`, with `board` to narrow a block to one board) and step 5a (`PartCard.model`, `set_model`/`remove_model` and `readModel`, which checks a
> model's text; tests in `packages/kernel/test/spicemodel.test.ts`) and step 5b (the model in the netlist: X lines
> per instance, `.model` for D/Q/M, its source in the answer, the guide's sentence; tests in `spice.test.ts`), so
> step 5 is built. Step 4 (`check:ngspice`) is in its own PR, and the optional UI step 6 is next. It comes after P1
> ([tolerances](tolerances.md), built) in milestone 4 ("Proved before built"), and P3 (ngspice in a worker, the
> `simulate` tool) builds on it. D3 put simulation in the core (ROADMAP §8).
>
> In short: before step 1, 4k7 had no SPICE code at all. A grep for `spice`, `ngspice` and `subckt` across `packages`, `tools`
> and `apps` found nothing. The only mention outside the roadmap is a user's own MCP server named `spice.simulate`
> ([ai-loop](ai-loop.md) §5). The netlist the writer needs is already in the design: `Component.pins` and
> `netMembers`, with blocks from `blockAssignment` as the reviewers' scopes use them. The KiCad export (X2)
> gives nothing to reuse here, because it writes a drawn schematic and lets KiCad make the netlist. The part
> cards give the generic values (`resistance`, `capacitance`, `inductance`, an LED's `vf` and `current`) and P1's
> `tolerance`. They have no ESR, no DCR, no diode `vf` and no slot for a model. P2 is therefore four pieces:
> - a pure writer from a design and a selection to SPICE text;
> - generic models from the cards' params, with three new params;
> - an optional `PartCard.model` with where it came from and its licence;
> - a query, `get_netlist`.
>
> It is tested in `npm test` against goldens and in CI by Ubuntu's own ngspice. That is five small PRs, the
> roadmap's **M**, as long as a vendor model is pasted in as text. Fetching, checking and converting vendor
> models is P5's work. A model read from the datasheet import would make P2 an L (§5, question 4).

## 1. What exists

**Nets, parts, pins.** `Design.components` (`Component`, `packages/schema/src/model.ts`) map each pin
number to a net id (`pins`). Unconnected pins are absent, deliberate ones are in `noConnect`, and `dnp` marks a
part as not fitted. `Design.nets` (`Net`) carry a name and `NetAttrs`: `voltage` (declared, nominal),
`external` (driven from outside), `power`. `netMembers(d)` (`packages/kernel/src/doc.ts`) lists every net's
pins in refdes order. `isGroundNet` (`GND`, `0V`, `VSS`, `AGND`, `GND_\w+` …) and `isPowerNet` classify nets. A
design can have several ground nets: the isolated RS-485 brief has `GND` and `GND_ISO`. Nets are logical and
design-wide: a net through a mate is one net with pins on two boards ([multi-board](multi-board.md) §3.1). Each
component's board is `boardOf` (`packages/kernel/src/boards.ts`).

**Part cards.** `PartCard` (`packages/schema/src/part.ts`) has `category` (`resistor`, `capacitor`,
`inductor`, `diode`, `led`, `ic`, `connector`, `transistor`, `crystal`, `other`), `pins` (number, name,
`PinType`), `params` (`ParamSpec`: unit, required, description), `datasheet`, `provenance` (`source:
'builtin' | 'datasheet' | 'user' | 'kicad'`, `document` the PDF's hash), and `kicad` (where a KiCad
footprint or symbol came from, with a hash: the nearest existing pattern for a model's source). Values are free
text as entered ("100nF", "4k7") and are read with `parseAs` (`packages/schema/src/units.ts`), which also takes
RKM notation. `paramsOf` (`doc.ts`) adds params by category (`CATEGORY_PARAMS` in `part.ts`, and
`SYMBOL_PARAMS` in `packages/parts/src/symbolgen.ts`), so a design saved before keeps working.

The generic cards (`GENERIC_PARTS`, `packages/parts/src/library.ts`), and what a model needs from them:

| Card | Params today | For a model | Missing |
|---|---|---|---|
| `generic:R` | `resistance` (required), `tolerance`, `power` | the value | nothing |
| `generic:R_ARRAY_4` | `resistance` (each of four), `tolerance` | four resistors, the pairs in its swap group `resistors` | nothing |
| `generic:C`, `generic:CP` | `capacitance` (required), `voltage`, `dielectric`; `tolerance` by category (P1) | the value | ESR; a ceramic's loss under DC bias |
| `generic:L` | `inductance` (required), `current` (saturation), `core`; `tolerance` by category | the value | DCR; saturation is not modelled |
| `generic:LED` | `vf`, `current` (operating); `tolerance` (Vf's spread) | one point of the diode curve | none for a forward model (no breakdown) |
| `generic:D` | `mpn`, `type` (standard, schottky, zener, tvs …), `vr`, `current` (rating) | | `vf`: no forward point at all |
| `generic:BRIDGE`, `generic:NMOS` | ratings only | | everything |
| connectors, `generic:TP*` (`padOnly`) | | no element | |

So "generic parts modelled from their parameters (ESR, DCR, tolerance)" needs new params: `esr` on capacitors,
`dcr` on inductors, `vf` on diodes. A grep for `esr` and `dcr` finds nothing. The imported ICs (TPS54331,
AMS1117, MCP1700, NE555, LM358, ATtiny85) have only pins, `maxVoltage`/`maxCurrent`, `requirements` and P1's
`regulates`, and nothing a simulator can use.

**Tolerance (P1).** `parseTolerance` (`packages/parts/src/sourcing.ts`), and in
`packages/kernel/src/tolerance.ts` `band`, `pctBand` and the source of a tolerance (stated, series, default,
exact). In P2 the netlist uses nominal values, or the ones `opts.values` gives (§3, "What tolerance does here").

**Blocks.** A functional block is a `DescriptionBlock` in `Design.description.blocks` (`describe`): a `title`,
its parts as component ids, and a text. It has no id, so ops find a block by title (`findBlock`,
`packages/kernel/src/blocklayout.ts`). `blockAssignment(d, sheet)` (`packages/kernel/src/layout.ts`) adds the
parts the schematic guesses into a block (a decoupling capacitor goes with its IC). `reviewScopes`
(`packages/kernel/src/review.ts`) collects these per title across sheets, and so across boards. It also gives
a block's fingerprint: its circuit (parts, params, cards, nets, the spec items on them), hashed. P4 needs
exactly that to rerun a bench when its block changes. A block has no notion of a boundary yet. The optimize
scope (`resolveScope`, `packages/kernel/src/scope.ts`) has the same idea for a zoomed area: `boundaryNets` are
nets with a pin on a part inside and a pin on a part outside.

**Netlist writers.** None makes a circuit netlist:
- The KiCad export (X2, `packages/fab/src/kicad/schematic.ts`) writes `.kicad_sch` as drawn. `npm run
  check:kicad` (`scripts/check-kicad.mjs`) has `kicad-cli` export the netlist and compares it with the design's
  (`netlistDiff`), skipping when `kicad-cli` is not installed. That script is the pattern for an ngspice check
  (§4).
- `ipc356.ts` (IPC-D-356A) and `netdesign.ts` (`packages/fab/src`) are netlists of pads for the board test and
  the read-back check.

**Queries.** `design_query` ops are dispatched in `Kernel.query` (`packages/kernel/src/kernel.ts`, e.g.
`get_tolerances` → `tolerancesAnswer`). Their schema is `QueryOp` (`packages/schema/src/ops.ts`), with hints in
`QUERY_HINTS` (`packages/schema/src/tools.ts`). MCP exposes the same `design_query`, so a query is the whole
agent surface.

**What is missing**, in the order it matters:
1. A writer: nodes from nets, elements from components, a deck ngspice reads.
2. A selection's boundary: which nets are ground, which are supplies (an ideal source), and which are ports
   left for a bench.
3. Generic models from params, and the params `esr`, `dcr`, and `vf` on a diode.
4. A model slot on the card with its source, licence and pin map, and an op that sets it and refuses what
   ngspice or 4k7 must not run.
5. A check that ngspice accepts the output.

Nothing of this overlaps built work. One thing nearby is outside P2: X2's KiCad symbols could later carry
KiCad's `Sim.*` fields from the same generic models, so KiCad's own simulator would work on the export.

## 2. User stories

1. **The done-when: a block of generic parts.** The op-amp front end brief (`opamp-frontend.json`) describes
   a block "Anti-alias filter" of R6 (1 kΩ) and C5 (10 nF). `design_query get_netlist { block: "Anti-alias
   filter" }` returns:

   ```spice
   * 4k7: opamp-frontend, block "Anti-alias filter" (C5 R6)
   * node adc_in = net ADC_IN (port: J2.2)
   * node 0 = net GND
   * node amp_out = net AMP_OUT (port: R4.2, U1.OUTA)
   C5 adc_in 0 10n
   R6 amp_out adc_in 1k
   .options rshunt=1e12
   .end
   ```

   It also returns `ports: ["AMP_OUT", "ADC_IN"]`, no sources, and each element with its model and where the
   model came from: "C5: ideal capacitor 10 nF (no esr)". ngspice reads it. With `V1 amp_out 0 DC 1` and `.op`
   added by a test, ADC_IN is 1 V. A second golden takes the feedback divider of the test fixture's 12 V → 3.3 V
   buck (`buck()`) as a list of parts, because its regulator has no model (story 3): `get_netlist { refs: ["R1", "R2"] }` gives
   `V_p3v3 p3v3 0 DC 3.3` from the declared +3V3 and `fb` as a port. ngspice's `.op` gives FB =
   3.3 × 10.2 / 41.8 = 0.80526 V.
2. **A part with a vendor model.** The user has TI's LM358 macro-model. The agent calls `set_model { ref:
   "U1", text: "<the .subckt>", instances: [["3","2","8","4","1"], ["5","6","8","4","7"]], from: { kind:
   "vendor", url: "https://www.ti.com/…", licence: "TI evaluation model terms" } }`. The op reads the
   `.subckt` line and its five ports, maps them twice (one X line per channel), checks the text (§3, "What a
   model may contain") and stores it on the card with its hash and date. Now "Mid-rail bias and gain stage"
   (R1–R5, C3, C4, U1, J1) exports, and the answer says "U1: vendor model LM358 (ti.com, TI evaluation model
   terms), 2 instances, not checked against the datasheet". Checking it is P5. The card goes back to the user's
   library with the model (`adoptParts`), so the next design has it.
3. **A part with no model.** The 12 V buck brief describes no blocks. Say the agent groups U1 and its parts as
   "5 V supply". Then `get_netlist { block: "5 V supply" }` returns no text.
   Instead it gives `unmodelled: [{ ref: "U1", part: "ti:TPS54331DR", why: "no model on its card
   (set_model)" }, { ref: "D1", why: "a diode without vf" }]`, and says the block can't be simulated. It never
   drops the part and never puts in an ideal switch. The agent can still export the divider (story 1), or the
   output filter `refs: ["L1", "C7", "C8"]`, where U1's PH net becomes a port.
4. **Several boards.** In the two-board stack (`two-board-stack.json`) the block "LEDs and button" is on the
   LED board: J3 (connector, mated to J2), R4/D1 and R5/D2, SW1. `get_netlist { refs: ["R4", "D1"] }` with `vf`
   set on D1 gives `V_p3v3 p3v3 0 DC 3.3`. That rail is made on the main board, and the export says it crossed
   the J2–J3 mate. LED1 is a port ("driven by U2.PB0 on Main, through J3"). The connector has no element: the
   net is one logical net. Over the whole block SW1 is unmodelled (a switch: no model) and so is D2 without
   `vf`. The mate's contact and cable resistance are not counted (question 6).

## 3. Design

### The selection and its boundary

`get_netlist` takes either `block` (a title, found like `findBlock`, with the guessed parts that
`reviewScopes` adds) or `refs` (a list of refdes), not both. Parts marked `dnp` are left out, as on the board.
Each net with a pin of a selected part gets one role:

| Role | Rule | In the deck |
|---|---|---|
| Ground | A ground net (`isGroundNet`). If the selection touches several, the one named `GND`, else the one with the most pins | node `0` |
| Supply | A power net with a declared `voltage` that no selected part drives (no `pwr_out` pin of the selection on it) | node, plus `V_<node> <node> 0 DC <voltage>`, an ideal source, named as such |
| Port | Any other net with a pin outside the selection, a connector pin (the outside world), or `external`; a supply without a voltage; another ground net | node, listed in `ports`, driven by nothing |
| Internal | Everything else | node |

A pin that is in `noConnect` or on no net gets a node of its own (`nc_<ref>_<pin>`), as SPICE needs a node on
every terminal. A model's port left open (`null` in its instance) has no pin, so it gets
`nc_<ref>_<instance>_<port>` (`nc_u5_2_vcc`: instance 2's port `vcc`).

The roles come from facts the design states, not from a guess: a supply's voltage is the declared one
(`set_net voltage`), and a port carries no source. A bench drives a port, and benches are P3/P4. Every node
needs a DC path to ground, so a port that only a capacitor holds would make ngspice's operating point fail
(singular matrix). For that the deck carries `.options rshunt=1e12`: ngspice's own option that puts 1 TΩ from
every node to ground. It is stated in the answer, and step 4's run confirms it.

### The writer

`spiceNetlist(d, sel, opts?)` lives in a new module, `spice.ts` in `packages/kernel/src`. It is pure: no I/O, no clock, the
same text for the same design. It is in the kernel because it needs `netMembers`, `cardOf`, `paramsOf`,
`blockAssignment` and `boardOf`. It returns `{ text, nodes, ports, sources, elements, unmodelled, notes }` or,
when anything is unmodelled, everything but `text`.

- **Deck.** The first line is a comment title (ngspice always takes line 1 as the title). Then the node map as
  comments, then models (one per modelled diode or LED, `dm_<ref>`, in refdes order, as its IS comes from the
  component's own `vf` and `current`), then elements in refdes order (`natCmp`), then
  sources and `.options rshunt`, then `.end`. The node map lists the nodes in the order the elements first use
  them, and the deck is ASCII (a card's model text is copied as given) (a mate is `J2-J3` in its comments). The deck has no analysis: P3 adds `.op`/`.tran`/`.ac`, and the
  tests add theirs. It is flat, not a `.subckt`, so ngspice's results say `v(fb)` and map straight back to
  nets. A `.subckt` form with the ports in order, for a user's own simulator, is question 3.
- **Nodes.** Node names are stable and readable. Ground is `0`. Any other node is the net's name lowercased
  (ngspice folds case), with `+` → `p`, `-` → `n` and any other character outside `[a-z0-9_]` → `_`. `+3V3` →
  `p3v3`, `D-` → `dn`, `/SDA` → `_sda`. A name that would be `0`, `gnd` (ngspice's other ground) or start with
  the reserved prefixes `nc_`/`x_` gets `n_` in front. Collisions (`VOUT` and `Vout`) get `_2`, `_3` in net id
  order. `nodes` maps every node to its net name and id, so a result always comes back to a 4k7 net. Nodes
  inside a model (ESR, DCR) are `x_<ref>_<k>` (`x_c2_1`).
- **Elements.** The element is named by its SPICE letter and the refdes: the refdes as it is where it already
  starts with the letter (`R6`, `C5`, `L1`, `D1`), else letter + refdes (`XU1`, `DLED3`). The parts of one
  component get suffixes (`RN1_1` … `RN1_4`, `XU1_1`, `XU1_2`: one X line per instance of a card's model, numbered
  in the order of its `instances`; one instance is `XU1`). A card's `.model` gives a `D`, `Q` (NPN, PNP) or `M`
  (NMOS, PMOS) line on its terminals, with the letter put before the refdes as above (`MQ1`). An ESR or DCR is `R<ref>_esr` / `R<ref>_dcr`
  (`RC2_esr`), so it cannot take the name of a resistor in the design.
- **Values.** Numbers are written with SPICE suffixes `f p n u m k meg g t`, never `M` (milli in SPICE, mega
  in 4k7's `parseQuantity`) and never `µ`. A value goes through `parseAs` → number → SPICE text, so "4k7", "4.7k"
  and "4700" all give `4.7k`.

### Generic models from parameters

Any card of these categories with two pins (or the array) is modelled from its component's params, whatever its
namespace: an imported resistor with a `resistance` too.

| Category | Element(s) | Unmodelled when |
|---|---|---|
| resistor | `R a b <resistance>` | no `resistance` |
| resistor array | one `R` per pair of its `resistors` swap group | no `resistance` |
| capacitor | `C a b <capacitance>`; with `esr`: `C a x <c>` + `R x b <esr>` | no `capacitance` |
| inductor | `L a b <inductance>`; with `dcr`: `L a x <l>` + `R x b <dcr>` | no `inductance` |
| led | `D a k dm_<ref>`, `.model dm_<ref> D (IS=… N=2)` from `vf` at `current` | no `vf` or no `current`; pins that do not say the cathode |
| diode (`type` standard or schottky, else as its symbol reads it: `diodeKind`) | as the LED, N = 1.8 standard, 1.05 Schottky, `vf` at `current` | no `vf` or `current`, or a zener/tvs, or not two pins (a bridge) |
| connector, `padOnly` | no element; their nets are ports | |
| anything else | the card's model (below) | no model on the card |

A card's model takes precedence over all of this: a diode whose card has a `.model` is written from it, not
from `vf`, and its element says "used instead of its params".

A diode's IS comes from its one point: IS = I / (exp(Vf / (N·Vt)) − 1) at 25 °C. This is the "LED/diode from
Vf" of the brief, and it is labelled: "D1: LED from vf 2V at 20mA, slope not known (N = 2 taken)". There
is no series resistance and no breakdown. IS is written as `2.4976e-19` (five figures), not with a suffix. ngspice
simulates at 27 °C unless told otherwise, so step 4's check of the fitted point sets `.temp 25` (or the fit is
off by about a quarter). Without `esr`/`dcr` a capacitor or inductor is ideal, and the answer
says so for each part ("C5: ideal, no esr"). That holds the line P1 drew: what is taken, not stated, is named in
every answer. A ceramic's DC-bias loss, an inductor's saturation and temperature coefficients are not modelled,
and the notes say so once.

The new params, by category in `CATEGORY_PARAMS` so cards and older designs take them without a migration:
- `esr` (Ω) on capacitors;
- `dcr` (Ω) on inductors;
- `vf` (V, "at `current`") on diodes (and on LEDs, for an imported LED card that does not declare it).

`generic:D`'s `current` is its rating, and a datasheet's Vf is usually stated at the rated current (B340A 0.5 V
at 3 A), so `vf` is "at `current`" there. On an LED, `current` is its operating current, as P1 reads it.

### What tolerance does here

Nominal values only. Each R, C or L line whose value has a tolerance ends in a comment that gives it, with
P1's source of a tolerance (`valueTolerance` in `tolerance.ts`, the recogniser's own reading):
`R1 p3v3 fb 31.6k ; +/-2 % series` (31.6k is in E48, so P1 takes 2 %), `C5 adc_in 0 10n ; +/-20 % default`. A reader of the deck
sees the spread. The comment is ASCII (`+/-`, not `±`), as the rest of the deck, and starts with `;`, which
ngspice reads as an end-of-line comment. A resistor or capacitor always has one, as P1 always takes one for them;
an inductor only when its `tolerance` is stated, since P1 takes no default there. ESR and DCR lines and diodes
get none: the comment is about the line's value, and a diode's tolerance is on its `vf`, not on a value in
the deck.

The writer also takes `opts.values`, a value per component id (Ω, F, H, as a number) that replaces the nominal
resistance, capacitance or inductance. The line then says so (`R1 p3v3 fb 32.232k ; set, nominal 31.6k +/-2 %
series`), and the notes name each value set. An array's resistors all take the one value: an override is per
component, and per resistor of an array is not offered. An override for a component that is not in the deck
(outside the selection, DNP, or no such id), for a part with no value to replace, or that is not a number above
0, is an error, not a note: a corner written at nominal by a typo would look like a result. P4's corners and
Monte Carlo then write decks with P1's `band` inputs (`lo`/`hi`) without `.param` expressions and without a
second writer. `.param` and ngspice's `agauss` are not used: P4 decides how it varies parts, and the same writer
serves either way.

P3 adds `opts.free`, net ids of rails the selection makes (a bench's `outputs`, [simulator](simulator.md) §3): such a
rail is a port marked `free`, no `V_` line holds it, its node comment says `left free`, and a note says so.

### The model slot on the card

One new optional field on `PartCard`, optional so `LIBRARY_FORMAT_VERSION` stays 1 and the design format
does not change (like `kicad`):

```ts
// packages/schema/src/part.ts
/** A SPICE model of the part, with where it came from (set_model). See docs/design/simulation-netlist.md. */
model?: {
  /** The model as given: one .subckt … .ends (with any .model lines it uses), or one .model line. */
  text: string;
  /** What text defines and instantiates: a subckt's name, or a .model's name and its type. */
  name: string;
  kind: 'subckt' | 'D' | 'NPN' | 'PNP' | 'NMOS' | 'PMOS';
  /** A subckt's ports in order, read from its .subckt line (for a .model: the element's terminals). */
  ports: string[];
  /** One instance per gate or channel: for each port, the card pin number on it, or null for a port left open. */
  instances: (string | null)[][];
  /** The dialect it was written in; P3 sets ngspice's compatibility mode from it. */
  dialect: 'spice3' | 'pspice' | 'ltspice';
  from: {
    kind: 'vendor' | 'user' | 'kicad';
    url?: string;
    file?: string;
    /** "sha256:<hex>" of text, so a changed model is noticed. */
    hash: string;
    /** The terms it is used under, as the vendor states them: an SPDX id or the terms' name and URL. */
    licence?: string;
    /** When it was set (ISO date). */
    got: string;
    note?: string;
  };
};
```

**The op.** `set_model { ref, text, name?, instances, dialect?, from }` goes in `partops.ts` and applies to
every component of the part. It goes back to the user's library part through `adoptParts`, like
`set_pin_descriptions`, and is listed in [ops-api](ops-api.md) §2, Library. `remove_model { ref }` undoes it.
The op takes text only, as `use_kicad_footprint` did first (kicad-import step 3a). Reading a file or a URL is
P5. A built-in card keeps its model in the design only. No vendor model is bundled in 4k7: P5 decides that,
licence by licence.

**What a model may contain** (checked by `set_model`, by one small reader in `spice.ts`). These lines are
allowed:
- `.subckt`/`.ends`, with nested subckts;
- `.model`;
- `.param` and `.func` inside a subckt;
- element lines;
- comments and `+` continuations.

These are refused, each with its line:
- `.control`/`.endc`: ngspice scripts can run shell commands, and CI runs a real ngspice;
- `.include` and `.lib <file>`: no files outside the text;
- analyses, `.options`, `.temp`, `.end`: they belong to the deck, not a part;
- an encrypted PSpice model (`$CDNENCSTART`);
- text past 256 kB.

It also refuses an `instances` row whose length differs from the ports, a pin the card does not have, a pin in
two instances on different ports where neither is a supply or ground pin, and a generic card shared with parts
of other values (as `set_footprint` refuses). Two cards whose models define the same subckt name (or `.model`
name, of a card or a fitted diode's `dm_<ref>`) with different text are refused at export, naming both parts
(`PARAM_INVALID`). That is rare, and renaming inside vendor text is not worth the risk. The same text on two
cards goes into the deck once.

**In the deck**, each model's text goes in once, where its first part in refdes order puts it, with the models
before the elements. The answer's element says `model: 'card'`, and `taken` quotes the source: "user model
OPAMP_IDEAL (subckt, https://…, CC0-1.0, set 2027-01-01), 2 instances, not checked against the datasheet", or
"no licence given", "no source given".

`remove_model` takes the model off the design's copy of the card only. `adoptParts` copies a model that is
there and does not notice one taken off, so the user's library part keeps it: telling "removed" apart from "a
design made before the model was set" needs a marker on the card, which is not built.

**Provenance and licence** are stored, not judged, in P2. The answer quotes them with every element ("vendor
model LM358, ti.com, TI evaluation model terms, set 2026-12-31") and says "not checked against the datasheet"
until P5's check gives it a verdict.

### The agent's surface

- **`design_query get_netlist { block? | refs?, board? }`** returns the answer above: `text`, `nodes`
  (node, net, net id), `ports` (net, the outside pins that make it one, with their boards), `sources` (net,
  volts, "declared"), `elements` (ref, part, model: `params` | `card` | `none`, what was taken), `unmodelled`
  (ref, part, why) and `notes`. `board` filters a block's parts to one board. A selection crossing a mate
  says which ports and sources crossed it. With `refs`, `board` is refused: the refs already name the parts.
  `opts.values` is not in the query; P4 uses it from the kernel. Its line in `QUERY_HINTS`: "a SPICE netlist of a block or parts,
  with its ports and what is not modelled".
- **A user with their own simulator** (an MCP server, ngspice on the desk) can run the text before P3. P2 is
  useful alone in that way.
- **Guide** (`DESIGN_GUIDE`): one sentence beside the Tolerances bullet. Set `esr`/`dcr`/`vf` from the datasheet
  when a block will be simulated. A vendor model goes in by `set_model` with its URL and licence, never one
  from memory (built with step 5). `unmodelled` is a list of things to do, not a reason to drop the part.
- **UI**: none in P2 is needed. The optional last step is a "SPICE netlist (.cir)" item per block where the
  KiCad project zip is downloaded (`LayoutView.svelte`), and the model's source and licence in the Parts view.
- **CLI**: not in P2 (`4k7pcb netlist` is question 5).

### Several boards

Nets are design-wide, so the writer does not split anything at a mate: the connector parts are not elements,
and their nets are the same nodes on both sides. A block is a set of parts whatever their boards
(`reviewScopes`). The answer gives each element's board (`boardOf`) and, for each port and source, whether its
outside pins or its source are on another board and through which mate (`Design.mates`, `matePairs`). Contact
and cable resistance are not modelled (question 6).

### Performance

One pass over the selection's components and their nets, O(parts + pins); the model text is copied, and read
again only for the names it defines (linear, for the check of two models by one name). It runs only on request: it is not a check, not in
`specFacts`, and so not in `test:derived`. A block of 50 parts writes in well under a millisecond. No worker,
no cache. `set_model`'s reader is linear in the text, and 256 kB at most.

### Not covered

Running anything (P3); benches, `SIM.*` findings and corners (P4); fetching, converting and checking vendor
models, and behavioural models for regulators and op-amps (P5). Also not covered: DC bias, saturation,
temperature coefficients (P1 §4 question 8), parasitics of the copper (P6), and zener, TVS, bridge, MOSFET or
crystal without a card model.

## 4. How "ngspice accepts" is tested before P3

Two gates, as with KiCad (§1).

1. **`npm test`, everywhere (Linux and Windows CI).** `spice.test.ts` checks the writer's output against
   golden files (`toMatchFileSnapshot`, as `packages/fab/test/kicad.test.ts` does):
   - the anti-alias filter;
   - the buck fixture's divider (`buck()` in `packages/kernel/test/fixtures.ts`);
   - the output filter with esr/dcr;
   - an LED;
   - the two-board LED.

   A structural lint in the same file reads each golden back and checks:
   - every element has the node count of its letter;
   - every value parses as SPICE (not 4k7) text;
   - every node but a port is on two terminals;
   - every model used is defined;
   - names are unique;
   - line 1 is a comment and the last is `.end`;
   - a trailing comment is one the writer means (a tolerance, an override's nominal), and the element before
     it is checked as above.

   This proves the writer is stable and that its grammar is the subset we meant. It does not prove ngspice
   agrees, because the lint is our own reading of SPICE.
2. **`npm run check:ngspice` (a new `check-ngspice.mjs` in `scripts`), and in CI's Linux `check` job.** The script
   writes the golden decks with a test's own `.control` block appended (`op`, `print all`, `quit`). It runs
   `ngspice -b` and fails on any `Error` line or on a node voltage off the expected one (FB 0.80526 V, ADC_IN
   1 V, the LED's current within 1 % of its fitted point). Like `check:kicad`, it says so and passes where
   `ngspice` is not installed, so `npm run verify` needs nothing new on a desk. In CI it runs after `sudo
   apt-get install -y --no-install-recommends ngspice` (Ubuntu's universe package, which the `ubuntu-latest`
   image can install). The Windows job does not run it. This is the done-when's gate: ngspice itself reads the
   deck and solves it, and the node map is right, because the numbers come back on the nets they were meant
   for.

What gate 2 does not prove: that P3's WebAssembly ngspice (a different build and perhaps version) agrees. The
deck is a plain SPICE3 subset with no dialect features, so it should. P3's first test is to run the same
goldens through its build. Using `eecircuit-engine` as a dev dependency in P2 would decide P3's engine and
its licence check (D3) early, so P2 does not.

## 5. Open questions

1. **Refuse the whole text when a part is unmodelled, or write it with the part commented out?** Proposed:
   refuse. The answer names every unmodelled part, and the user exports a smaller set with `refs`. A partial
   deck is what "never guesses" forbids, and P4's `SIM.UNMODELLED` reads the same list.
2. **`rshunt` in every deck?** Proposed: yes, 1 TΩ, stated. Without it every undriven port behind a capacitor
   fails the operating point. P3's benches drive the ports and may turn it off.
3. **Flat deck or `.subckt`?** Proposed: flat for P2 and P3, because node names stay the nets'. A
   `subckt: true` option (ports in `ports` order) comes when a user asks to use a block in their own simulator.
4. **Where do ESR, DCR and Vf come from?** Proposed: the agent reads them from the datasheet or the
   distributor's page and sets them, as P1's `set_regulation`. Extracting them, or a model, in the datasheet
   import (both passes, the cross-check) is a separate package and would make P2 an L.
5. **Embed the model text in the card, or store it by hash in `~/.4k7/models` like datasheets?** Proposed:
   embed, up to 256 kB. A design opens and simulates without the library, as it opens without it now ([data
   model](data-model.md) §3). The cost is file size in git for large vendor models. A CLI `4k7pcb netlist
   file.twd.json --block …` comes with P3 if wanted.
6. **Mates and cables in the netlist.** Proposed: no; a mated pin is a short. A cable's resistance from its
   length is P4's if a bench needs it.
7. **Diode slope.** Proposed: N by type (LED 2, standard 1.8, Schottky 1.05), named in every answer. The
   alternative is a second point (`vf2` at `current2`) for an exact fit: one more param pair, for later.
8. **Which ground is node 0 when a selection touches two?** Proposed: `GND`, else the ground with the most
   pins. The other is a port, and the isolation barrier's parts are unmodelled anyway.

## 6. Pull requests

Each with the docs it changes, its CHANGELOG entry where the user sees something, and `npm run verify`.

| Step | What | Files | Tests | Done when |
|---|---|---|---|---|
| 1 | The pure writer for generic R, C, L and the resistor array: selection by `refs` and by `block`, roles (ground, supply, port, internal), node naming, SPICE values, `rshunt`, the answer's lists, `unmodelled` for anything else | `kernel` `spice.ts`, `index.ts`; this doc | kernel (`spice.test.ts`): goldens of the anti-alias filter (built in the test from the op-amp brief's ops) and the buck fixture's divider; the lint; node names for `+3V3`, `D-`, `Vout`/`VOUT`, a net named `gnd`; "4k7" → `4.7k`, 1 MΩ → `1meg`; a DNP part left out; U1 in a block makes it unmodelled with no text | A block of generic parts gives a deck that passes the lint, with no browser and no ngspice |
| 2 | `esr`, `dcr`, `vf` (diodes) by category; ESR/DCR subnets; LED and diode models from `vf` at `current`; tolerance comments; `opts.values` | `schema` `part.ts` (`CATEGORY_PARAMS`); `kernel` `spice.ts`; data-model.md | `set_param esr` on a C of a design saved before; goldens of the buck output filter with esr/dcr and of an LED; IS from a point; a zener unmodelled; a value override | Generic parts are modelled from their params, and each says what was taken |
| 3 | `design_query get_netlist`; the guide's sentence | `schema` `ops.ts` (`QueryOp`), `tools.ts` (`QUERY_HINTS`), `guide.ts`; `kernel` `kernel.ts`; ops-api.md, ai-loop.md | kernel: the query by block and by refs, refused with both or neither, an unknown title or refdes with candidates; the two-board LED (story 4) with the mate named; `guide-ops.test.ts` | The agent and MCP get the netlist |
| 4 | `check:ngspice` and its CI step | `scripts` `check-ngspice.mjs`, `package.json`, `.github/workflows/ci.yml`; CLAUDE.md (commands) | the script: the goldens solved, FB 0.80526 V, ADC_IN 1 V; passes with a note where ngspice is missing | **A block of generic parts exports a netlist ngspice accepts** (P2's done-when) |
| 5 | `PartCard.model`, `set_model`/`remove_model`, the reader that checks a model, X lines per instance, `.model` for D/Q/M, provenance in the answer | `schema` `part.ts`, `ops.ts`; `kernel` `partops.ts`, `apply.ts`, `spice.ts`; `apps/web` `ingest.svelte.ts` (`adoptParts`); ops-api.md, data-model.md | kernel: a test subckt of our own (no vendor text in the repo) on a dual part, two instances; `.control`, `.include`, encryption and an unknown pin refused; undo; the card on two boards; a golden of story 2's shape; `check:ngspice` runs it | A part with a model exports with its source and licence |

Step 1 is useful alone: a user's own ngspice or MCP server can run the text, and it needs no browser. Step 4
meets the done-when. Step 5 is the "model slot" of the roadmap row and can follow P3's start without blocking
it, since P3's first goal ("what is the ripple?") on the golden briefs needs IC models that only P5 provides.
The UI item of §3 (a download per block, the model's source in the Parts view) is an optional step 6.
