# Operation API (ops catalogue)

> Part of the [architecture](../ARCHITECTURE.md). Status: draft; §2 matches the shipped ops as of 2026-11-20.

The ops catalogue is the **only** way to read or change a design. The in-app agent, external
agents (through MCP), scripts, tests and the UI all use it.

## 1. Design rules for the catalogue

1. **Semantic, not geometric.** `connect(pins, net)`, not `add_wire(x1,y1,x2,y2)`.
2. **Reference by name or ID.** `"U1.VIN"`, `"U1.4"`, a net by its name (`"+3V3"`), a sheet or board by name or id. The kernel resolves names and returns the IDs it used.
3. **Batchable.** A `transaction` holds many ops and applies all or nothing.
4. **Dry-run first.** `dry_run: true` returns diff + diagnostics without committing.
5. **Explain refusals.** Every rejection has a `code`, a human `message`, the `entities` involved, and machine-readable `fix_hints` (ops that would resolve it).
6. **Small, queryable context.** Query ops let the agent ask for exactly what it needs, instead of receiving the whole design in the prompt.

## 2. Op groups

Every op the kernel accepts, as defined in `packages/schema/src/ops.ts` (edit ops in the EditOp union, applied in a
transaction; query ops in the QueryOp union, read-only). The field-level docs live in the schema; a test
(`packages/schema/test/ops-doc.test.ts`) fails when this list and the schema drift apart.

### Query

- `get_summary`: overview of the design.
- `get_scorecard`: the design in a few numbers, the same text for the same design: open findings by family and severity, the waived, what could not be judged (by code), the ledger, parts, power rails, and per board its size, layers, sides and routing, with open connections, track length, vias and copper against current only where it is routed for its placement. It routes nothing. The eval scores runs by it and the design document prints it ([scorecard](scorecard.md)).
- `find`: parts and nets by a substring of refdes, part id, value or net name, or by category.
- `get_component`: one component: part, parameters, package, pins with their nets, constraints, and its pads (centre in mm and net). With any of x_mm, y_mm, rot, side: where the pads would land at that pose (the placer's transform: mirrored on the bottom, then turned clockwise; x/y default 0, giving offsets), without placing; without them: where a placed part's pads are on its board now, or a parked part's offsets from its centre at rot 0 (pads_frame says which). A placed part also has orientation: whether a two-pin part's signal pads face their nearest pin, and the board direction of a polarised part's pin 1, cathode or plus (layout.md §18).
- `explain`: why a part is here and why its value, from what the design records ([agent-workflows](agent-workflows.md) §6): the changesets accepted since the project was opened that added and changed it (summary, who, when, and what changed: "resistance 31.6k → 33k"), then the pending change; the spec items whose text names it or whose part or check verifiers count or name it, with status and those verifiers' results; its ledger entries, waivers, block, sheet, its board on a design of several, and its part card's provenance. With *net* instead of *ref* (exactly one of *ref*, *value*, *net*, *constraint*) it explains a net: the changesets that created it, renamed it or changed its attributes ("voltage 3.3 → 3.4"), each attribute now (by the names `set_net` takes, and its impedance rules) with the accepted changeset that last set it, the spec items whose text names it or whose measure or check verifiers name it, ledger entries and waivers that name it, and on a design of several boards its boards and the mates with a pin pair on it. With *constraint* (a ledger entry's id, as `get_ledger` shows it; an unknown id is refused with `REF_UNKNOWN` and the nearest ids, as `remove_constraint` does) it explains a constraint: its kind, text, strength, domain, value and distance, its source as the ledger records it (who, their words, and the datasheet page), the changesets that added or changed it, an earlier entry on the same subject that the adding changeset replaced (with its own history first, the replacing changeset as "changed": "replaces k_3: R1.resistance = 31.6k → R1.resistance = 33k"), the parts it is on (with their boards on a design of several), the pin, block and sheet it names, the nets its text or quote names (the same match as for a net), and the spec items (by text or check verifier), waivers and findings (`LEDGER.*`) that name its id. With *value* (a part's refdes, refused as for *ref*) it explains the part's values: its display value and each param now (by the names `set_param` takes) with the accepted changeset that last set it, the changesets that set them (`add_part`: "resistance 31.6k") and changed them ("resistance 31.6k → 33k"), oldest first, then the pending change, the ledger entries of kind *param* on the part, the spec items whose text names it, and its board on a design of several. A part with no params of its own is answered, with a not-recorded line saying its value is its card's. A param set with a calculator call (*calc* on `set_param` or `add_part`) lists it (fn, args, result) as that op gave it, with *matches* false when no value of its result is the value set (the calc said 31.6k, the value is 33k); the kernel does not run it again. A param without one has a not-recorded line. *not_recorded* says per kind where nothing records anything; nothing is inferred. Read-only.
- `get_net`: one net: its pins, track width (the width its current needs, per layer), how its copper carries its current, vias for its current, impedance rule.
- `get_diagnostics`: the design's current diagnostics (check results: the schematic's, `XCHK.*`, and the copper shorts of every board), errors first, then warnings and infos, the waived ones (marked with *waivedBy*) last. The answer is `{ diagnostics, found? }`. It lists at most 20 (*limit*, up to 200, from *offset*), narrowed to one *code* (exact, no prefix) or *severity* if those are given. When not all are listed, *found* counts them the way get_board's *drc_found* does (total, open, waived, matching, by code with the nets and parts each names most). It also says the call for the next page, e.g. `get_diagnostics { offset: 20, code: "ERC.PIN_UNCONNECTED" }`. Diagnostics carry no board, so there is no board filter. Code that needs the whole list (the app, which adds the production files' `FAB.*` findings before paging, and the eval) takes it from the kernel's `diagnostics()`. get_board and get_diagnostics share one paging helper (`packages/schema/src/board.ts`).
- `get_ledger`: the constraint ledger: every constraint with its strength and the user's words (and the datasheet page it comes from, in its text).
- `get_description`: the design description: overview, functional blocks with their parts, parts no block covers yet.
- `get_review_scopes`: what a reviewer reviews ([reviewers](reviewers.md) §4): one scope per functional block (the parts the layout guesses into it included), one for the parts in no block, one per mate, or the whole design when it has no blocks; each with its key (`schematic:block:<title>`, `schematic:loose`, `schematic:mate:<id>`, `schematic:design`), its parts by refdes, its boards on a design of several, its fingerprint (§3 there): 8 hex digits that change with the scope's circuit and not with where its symbols or footprints stand, and *review*: *fresh* (its record's fingerprint is the scope's now; with the count of its *findings*), *stale* (the scope changed since) or *missing*, and the record's *cost* (tokens when known, ms, engine) when it has one. Read-only.
- `get_fab_profiles`: the built-in manufacturer profiles and the one this board uses. On several boards it takes *board*: the named board's profile and layers, or, with none named, every board's (*boards*), the presets once.
- `get_schematic`: the schematic drawing: pages, blocks, where each symbol and net label stands.
- `get_copper`: drawn tracks and vias with their ids, optionally by net or area; on the router's copper the same list read-only (capped at 100 of each), by the ids taking it over (`set_copper_mode drawn keep: true`) would give.
- `get_neighbourhood`: what is next to a pad (*ref* + *pad*, or *ref* "U1.3"), a track or via (*id*) or a point (*x_mm*, *y_mm*): every pad, track, via, pour (one item per net and layer), courtyard, keep-out and unplated hole within *r_mm* (default 3, at most 10) on the centre's board, nearest first, at most 40 and then "and N more". Each with its kind, id or ref.pad, net, layer ("through" for vias and through-hole pads), *dir* (8 board directions from the centre, y down: N is towards y−, E towards x+; "here" where it covers the centre; a track ending on the pad: the way it leaves) and *dist_mm*, edge to edge (0 where it touches or overlaps), to the copper as DRC and the Gerbers have it: a square track end (a draw_rect's), a taper as they are, a round end round. *layer* keeps to one copper layer (F.Cu/B.Cu: the courtyards of that side's parts). The centre itself and, for a pad, its own part's courtyard are left out. Drawn copper by its ids, the router's by the ids `get_copper` gives it. The text answer to "what crowds this spot" instead of a board image.
- `get_region_ascii`: an occupancy raster of a small region on one copper layer (*layer*, default F.Cu), as text: the region is *rect* (at most 10 × 10 mm) or the square *r_mm* (default 1.5, at most 5) each way round a part or pad (*ref* "C3" or "C3.1", which also settles the board). One character per *cell_mm* cell (default 0.1, at least 0.05; coarser by itself, with a *note*, where the region would need more than 120 × 60 cells): a capital letter per net's copper (pads, tracks; the letters in *legend*, in order of first appearance, O and X left out), its lower case for that net's pour, "o" a via or unplated hole (the vias listed with their ids), "X" copper of two nets overlapping (or on an unplated hole), "#" a keep-out, "+" a courtyard of a part on that side, "." free, a space off the board. A cell shows what comes within half a cell of its centre (tracks as get_neighbourhood measures them, square ends square). The first lines give the left-edge x of every 10th column and a ruler, each row starts with its top-edge y (mm, y down). Drawn and router copper alike.
- `get_region_svg`: the same region (*rect*, or *ref* with *r_mm*; at most 10 × 10 mm) as a vector SVG text in board mm (viewBox = the region, y down, clipped to it), on *layer* or, without it, every copper layer of the board (the top drawn last). Written by the kernel (`regionsvg.ts`, the pad and track shapes of get_neighbourhood), not the web app's renderer. Tracks are polylines as wide as the track (stroke-linecap round, or butt for a square end, with a disc at a round end of a mixed track; *data-caps*), vias circles, pads rect, circle or rounded rect, each with *data-id* or *data-ref*, *data-net*, *data-layer*; pours (fill 25 %), courtyards and keep-outs dashed, the board outline where it runs through. One colour per net from a small palette, named in a comment. At most 400 elements (pours left out first, then courtyards and keep-outs, then tracks), then a *note*. Drawn and router copper alike.
- `get_net_quality`: per net of a board, how its copper came out, read after a copper edit: *length_mm*, *detour* (the length over its pads' shortest tree, the measure route's effect uses), *vias*, *bends*, *short_pieces* (pieces shorter than the track's width, as `DRAW.JOG` counts them), *staircases* (diagonal, straight, diagonal, which `edit_copper` straighten takes out) and *findings*, the net's open board findings by code (a finding counts for the nets of the copper it names by id, or the net it names). Default every signal net with copper (supplies and plane nets left out); *nets* names the ones to report, supplies too. Worst first (findings, short pieces and staircases, then vias, then detour), at most 40 and then "and N more". Board-aware as `get_copper`; drawn and router copper alike.
- `get_changes`: what changed on a board since the agent last looked, as numbers: parts moved, turned, flipped, (un)parked, added or removed (*ref*, *from* and *to* pose, *moved_mm*); tracks and vias added, removed or changed (get_copper's ids, net, layer, *length_mm*; matched by geometry, a changed one by its id); planes set or taken away; board findings *introduced* and *resolved* by code (waived left out). Empty lists are left out, at most 30 per list. *since*: *last* (default; the board's working copy at the previous get_changes on it, the first time the design as opened, kept per board in the kernel session), *opened*, or *committed* (only the pending change). The router's copper is compared only where it is routed for the placement on both sides. Without *board* on a design of several boards, every board's.
- `get_diff`: what differs between the design now (the working copy) and an earlier version, in words: `formatDesignDiff`'s text, the same as `4k7pcb diff` (one line per board, mate, part, net, constraint and spec item, `[board]` on a design of several, the board copper as counts), or "No differences: the design is the same as then."; with *json* the `DesignDiff` itself. *against*: *opened* (the design as opened), *committed* (the last accepted design: only the pending change), `{ history: id, step? }` (the design before that history step; *step*: only what that step did) or `{ project: id }` (a stored project, read like `list_blocks`'s; an unknown one is refused with the candidates and *projects*). An unknown history step is refused with the session's steps (`id: summary`) as candidates. The same comparison as the app's (`Kernel.compare`), without the overlay; for a board change's geometry, `get_changes`. Reviewers may not use it ([diff-overlay](diff-overlay.md) §3).
- `get_block`: one functional block on the board, for placing and routing it: its text, its parts with every pad (net and position), its nets (inside, leaving and to where, on a plane), each net's copper against the straight distance, what is open, other blocks' parts in its area, the findings at its parts; without *block*, every block with its box and what is open ([layout-blocks](layout-blocks.md), a spike).
- `get_board`: board outline, part positions, routing stats and DRC results; on a design of several boards, every board's, or the one named with its board argument (as `get_copper`, `get_current_map`, `try_placements` and `suggest_moves` take it). With *project* it reads another stored project's board as stored instead (§7). The open DRC findings come first in the answer, errors first, at most 20 of them; when there are more, *drc_found* counts them all by code (with the nets, or net pairs, and the parts each code names most) and says how many are not listed. The *drc* parameter pages them (*offset*, *limit* up to 200) and narrows them to one *code*, *net* or *ref* (a part, track or via), so every finding can be read however many there are; with several boards and none named, it applies to each board's list. *brief: true* leaves out the parts, planes, stack-up and the rest: the findings, the routing and the placement measures only, for the check after an edit.
- `get_current_map`: the routed copper against each net's current: per net ok, unverified or unknown (and, with loads stated, the drop to the furthest load against 3 % of the rail), and the tracks and vias that do not carry it, worst first, with their fixes (see [layout](layout.md) §14).
- `get_power_tree`: what feeds what: per power rail its source, the series parts it is fed through, the rails it feeds, its loads, current budget and a linear regulator's dissipation (shape in §6).
- `get_tolerances`: every band in the design ([tolerances](tolerances.md) §3): each recognised feedback divider, fixed regulator, LED with its series resistor and RC node with its typical result, worst-case and RSS band and its inputs, each with its min/max and where its tolerance came from (*stated*, *card*, *series*, *default*, *exact*), and what was seen but not analysed, with why. *board* keeps the circuits with a part on that board; a band follows a net across mates. Read-only, schematic alone (tolerancesAnswer in packages/kernel/src/tolerance.ts).
- `get_netlist`: a SPICE netlist of a block (*block*, a title, with the parts the schematic guesses into it) or of parts (*refs*), not both ([simulation-netlist](simulation-netlist.md) §3): the flat deck (*text*), *nodes* (node, net, net id), *ports* (nets leaving the selection, their outside pins, and the boards and mate they cross to), *sources* (a supply with a declared voltage no selected part drives), *elements* (each part's SPICE lines, *model* *params* or *card*, and what was taken: a card's model with its source, licence, date set and "not checked against the datasheet"), *unmodelled* (ref, part, why; then there is no *text*) and *notes*. *board* keeps a block's parts on that board; with *refs* it is refused, since the refs name the parts. An unknown title, refdes or board is refused with the candidates, and two parts whose models define one subckt or .model name with different text with `PARAM_INVALID`, naming both. Nominal values: the writer's value overrides (P4's corners) are not in the query. Read-only, schematic alone (spiceNetlist in packages/kernel/src/spice.ts). Running a deck is not an op: it is the simulate tool (a bench: sources, loads, an analysis, measures), since an engine takes seconds in another worker and Kernel.query is synchronous ([simulator](simulator.md) §3).
- `get_pinmap`: the firmware pin map: per MCU signal pin its net, the function in use, what the pin offers and the parts' pins the net reaches, through mates on several boards (shape in §6a).
- `try_placements`: compare arrangements of the main parts without changing the design.
- `suggest_moves`: small-part moves (turn, swap, shift) that close open connections, without applying them; and, under *swaps*, the pin and gate swaps the part cards declare that make the ratsnest shorter or cross less, each with its `swap_pins` op, the crossings and ratsnest mm before and after, and `schematic_change: true` (`layout.md` §10).
- `list_blocks`: the functional blocks of another stored project, to reuse one: parts, internal and boundary nets (shape in §7).
- `get_enclosure`: the enclosure brief, script, board API and last render report; on a large design an overview, with each part read on its own (part) and a long one in line ranges (lines) (`enclosure.md` §3).
- `get_guide`: an agent guide (schematic, cost, mechanics, high_speed, boards, firmware, layout_blocks: a board laid out block by block, [layout-blocks](layout-blocks.md), review_schematic and review_datasheet: the reviewers' tasks, [review-schematic](review-schematic.md), [review-datasheet](review-datasheet.md)).

### Library

- `search_parts`: search the library by function, MPN or category.
- `get_part`: one part card, by the part id in id (as `search_parts` returns it); ref or text are taken as the id too (not part, which is get_enclosure's), and without any of them the error says get_part needs id.
- `set_symbol`: how a part's symbol is drawn (one symbol or units, and which pin goes where).
- `set_footprint`: a part's footprint from its datasheet (pads, body, height); applies to every component of that part.
- `edit_pads`: change some pads of a part's explicit footprint (by number, every pad with it, or by index), only the fields given (x, y, w, h, shape, drill or slot as the pad has it); every other pad, the body, height and mating stay, and the result is checked as `set_footprint` checks it. Applies to every component of that part, on every board.
- `use_kicad_footprint`: a KiCad footprint for a part (*ref* or *part*; *footprint*: a lib id `<Library>:<Name>` of the user's KiCad libraries, or *text*: the `.kicad_mod` file, one of them), held against its pins and its datasheet package ([kicad-import](kicad-import.md) §3). Pin errors are refused (`KICAD_MISMATCH`, even with *accept*); a pad more than 0.25 mm off the datasheet or with another hole is refused and named unless *accept* gives a reason; warnings apply and are listed in the effect with what does not carry over (holes without a pin, KiCad's courtyard). A file that is not a footprint: `KICAD_INVALID`. The card keeps where it came from (`PartCard.kicad.footprint`), and one taken with *accept* is flagged by `LIB.KICAD_FOOTPRINT` (info) on its components; applies to every component of that part, on every board; a generic part shared by components is refused. A lib id is read by the app through the 4k7 server before the transaction (`App.readSources`, into `sources.kicad`, as `import_block`'s project) and recorded as where it came from; an unknown one, or no server to read it, is `KICAD_UNKNOWN` with the closest names as *candidates*.
- `set_pin_descriptions`: what a part's pins do, from the datasheet's pin table; goes back to the library part.
- `set_regulation`: the voltage a part's pin holds, with its min/max from the datasheet's electrical characteristics (a feedback pin's reference, a fixed regulator's output; `PartPin.regulates`); a pin by number or name; refuses an unknown pin (`PIN_UNKNOWN`), min above max and a typical value outside them (`PARAM_INVALID`), and a generic part. Applies to every component of that part, on every board; goes back to the library part ([tolerances](tolerances.md)).
- `set_model`: a SPICE model for a part (`PartCard.model`): *text* (one `.subckt` … `.ends` with the `.model` lines it uses, or one `.model` line of a D, NPN, PNP, NMOS or PMOS), *name* where the text defines several, *instances* (per gate or channel, the card pin on each port in the order of the `.subckt` line, or a `.model`'s terminals A K, C B E, D G S B; a pin by number or a name one pin has; null leaves a port open), *dialect* (spice3, pspice, ltspice; default spice3) and *from* (kind vendor/user/kicad, url, file, licence, note); the op adds `sha256:` of the text and the date. The text is read by `readModel` (`spice.ts`) and refused with its line number (`PARAM_INVALID`) for `.control`/`.endc`, `.include`, `.lib`, analyses, `.options`, `.temp`, `.end`, an encrypted model (`$CDNENCSTART`), an element or `.param` outside a subckt, and over 256 kB. Also refused: a row whose length differs from the ports, a pin the card does not have (`PIN_UNKNOWN`), a pin on two ports unless it is a supply or ground pin (type pwr_in or pwr_out), a *name* the text does not define, and a generic part shared by components. Replaces a model the part had. Applies to every component of that part, on every board; goes back to the user's library part (`adoptParts`), a built-in card keeps it in the design ([simulation-netlist](simulation-netlist.md)).
- `remove_model`: takes a part's SPICE model off it; every component of that part.
- `set_polarity`: which way round a part goes, marked on the silkscreen.
- `set_mating`: the face a connector, card slot or switch is used from and the plug's size.
- `rename_part`: a part's MPN shown on the symbol and in the BOM, and its human name.
- `set_package_defaults`: default packages for generic resistors, capacitors, inductors, diodes and LEDs.
- `set_value_series`: the E-series ranges of generic resistors, capacitors and inductors.

### Schematic (netlist)

- `add_part`: add a component from a part card, with parameters and sheet. Optional *calc* (`{ fn, args, result, param? }`, the call to the *calc* tool a value came from, as the tool took and returned it): kept on the component by param (*param*, else every param the op sets) and saved with the design, for `explain { value }`.
- `remove`: remove a component.
- `set_param`: set or remove a component's parameters. Optional *calc* as for `add_part`; a param set without one drops the call it had, so a stale calculation never explains a new value. *calc.param* must be a param the op sets. When a value changes the part's package (a generic part sized up for its capacitance, voltage, power or current), the effect says so, and on a routed board the copper its new land meets is among the introduced findings (layout.md).
- `set_dnp`: mark components do-not-populate, or fit them again (out of the BOM, the pick-and-place and the cost; still on the board).
- `rename`: change a component's reference designator.
- `connect`: put pins on a net.
- `disconnect`: take pins off their net.
- `swap_pins`: swap two pins, or two gates, of one component (`a: "U1.INA+", b: "U1.INB+"`): their nets, no-connect marks and net loads change places. Only inside a swap group the part card declares (`swapGroups`, `data-model.md` §2); a gate swap moves every pin of the gate (an op-amp channel's IN+, IN− and OUT), and the two pins named must sit at the same place in their gates. Refused (`SWAP_INVALID`) for pins of two components, a pin in no group, pins in different groups, two pins of one gate, a name on several pins, and gates of different lengths. In a group of MCU GPIOs (with *functions*), also when a net would move to a pin lacking a function its `set_net needs` names ("SCL needs SCL, which U1.PB0 does not offer (MOSI, DI, SDA, …)"), or, for a net without *needs*, to a pin offering other functions than its own (the message asks for `set_net needs` first). It changes the netlist, so the schematic, the board and drawn copper follow as for `connect`; Optimize refuses it.
- `no_connect`: mark pins as deliberately unconnected.
- `set_net`: rename a net and set its voltage, external/power flags, max current, the loads its pins draw (`loads: [{ pin: "U3.VDD", amps: 0.35 }]`, null clears; each pin must be on the net and draw more than 0 A; the current check splits the net's current over its copper from them, `layout.md` §14), track width (with *board*: its width on that board only, over the net's there; null with *board* clears it; an unknown board is refused with `BOARD_UNKNOWN`, *board* without *track_mm* with `INVALID_OP`; `multi-board.md` §4), how it is drawn, and on the board whether the router routes it first and the layer its tracks keep to (a cost, not a ban). *needs* (null clears): the MCU pin functions the net uses, named as in the card's swap group (`"GPIO"`, `"SCL"`, `"ADC*"` for any channel), which `swap_pins` checks.
- `merge_nets`: make two nets one (*from* `"+4V5_LED"`, *into* `"VBUS"`), the step after a regulator, 0 Ω link or jumper between them is taken out. Every pin of *from* goes onto *into*, and so does everything that names it: the stored schematic drawing's wires, labels and supply symbols; on every board its drawn tracks and vias, laid connections, locked copper (one entry per net, both together), via groups (a fence of *into* along *from*'s tracks is dropped: it would run along its own net), mounting holes, planes and impedance rules; the spec's measure and check verifiers, the waivers (`net:<name>`) and the layout rules. A net keeps one plane per layer: where both had one, the full plane is kept over an area plane (the area lies inside its own plane now), else *into*'s. An impedance pair of the two nets is dropped, and so is *from*'s single-ended rule where *into* has its own. *into*'s attributes win; *from*'s loads join *into*'s (they name pins that are *into*'s now); the effect lists every attribute that differed with what *from* had (set_net them where the joined net needs another: it carries both nets' current). The router's copper of a board *from* was routed on no longer matches: route again. On a design of several boards the effect says when the net now spans boards (it needs a mate, `ERC.BOARD_CROSSING`). Refused with `NET_UNKNOWN` (nearest names as candidates) and `INVALID_OP` for the same net twice. `connect` of a pin on another named net (`PIN_ALREADY_CONNECTED`) and `set_net` *rename* to a name that is taken (`NET_NAME_TAKEN`) point at it in their message and fix hints. An automatic `N$` net that `connect` or *rename* joins into a named net goes the same way, its attributes filling what the named net has not set. Undo takes it back as one step, like any transaction.
- `describe`: the functional blocks (which group and order the schematic) and the design document text.
- `import_block`: copy one functional block of another stored project into this design, with every boundary net mapped to a net here (§7). Optional sheet and board fields put its parts straight onto that sheet and board. Refused (`NET_UNMAPPED`, `BLOCK_UNKNOWN`, `PROJECT_UNKNOWN`, `PART_UNKNOWN`, `SHEET_UNKNOWN`, `BOARD_UNKNOWN`) with nothing changed; the effect lists the renames and the values to recheck.

- `import_board`: copy a whole board of another stored project in as a board of this design (as: a new board, or an existing one with no parts), nets joined by name (§7). Refused (`PROJECT_UNKNOWN`, `BOARD_UNKNOWN`, `BOARD_INVALID`, `NET_UNKNOWN`, `PART_UNKNOWN`) with nothing changed; the effect lists joined, new and merged nets, renames, joined nets whose attributes differ, and the track widths kept for the new board.

### Sheets and drawing

- `add_sheet`: add a schematic sheet.
- `move_to_sheet`: move components to another sheet.
- `remove_sheet`: remove a sheet.
- `clear_sheet`: take all parts off a sheet, with their connections and constraints.
- `set_paper`: paper size of the schematic pages (A4, A3, A2).
- `place_symbol`: move a symbol on the schematic (the sheet's drawing becomes hand-arranged).
- `place_block`: put a functional block roughly where it belongs on its page.
- `auto_draw`: let the auto-layout redraw a sheet, or just some parts.
- `snap_to_grid`: put every part of an arranged sheet (or of each) whose pin ends are off the 100-mil grid on it, the wires at its pins drawn again; the fix of `SCH.OFF_GRID`.
- `wire`: draw a wire between two pins already on one net; its corners land on the 100-mil grid (the result says where one moved), except on a pin or wire of the net or in line with an end pin.
- `label`: show a pin's net by a net label or supply symbol.
- `erase`: take wires and labels out of the drawing (the netlist does not change).
- `move_supply`: move one supply symbol to another spot on its page.
- `place_text`: put a part's name and value where they read best.

### Constraints

- `constrain`: add a placement, parameter, layer, arrangement, room (a functional block keeps its parts inside a rectangle of the board) or note constraint (soft or hard). *near* keeps *a* within *max_mm* (default 3) of *b*, centre to centre, or with *pin* (a pin of *b*, near only) the pad of *a* on that pin's net within *max_mm* of the pin's pad, edge to edge; the board checks it (DRC.NEAR, [layout](layout.md) §17). *from* (part, page) records the datasheet page it comes from (the entry is then the agent's, shown as "TPS54331DR datasheet p. 31").
- `remove_constraint`: remove a constraint (also takes back an `attach`).

### Spec

What the product must do, each item with how the kernel can tell ([spec](spec.md)). The items' status
shows as findings (`SPEC.VIOLATED`, `SPEC.UNVERIFIED`, `SPEC.ASSUMED`) in the one list of diagnostics.

- `specify`: add a spec item (its text, and the verifiers: a part that must be fitted, a measured value in a range, a check that finds nothing, the user's own tick), or change one by its *id*. A measure of `net.voltage` also holds the band of the divider or fixed regulator that makes the net, `led.current` (with *part*, the LED) the band of an LED's current through its resistor and `net.rc_time` an RC node's time constant ([tolerances](tolerances.md) §3); the worst case gates unless *basis* is rss, and a band left names the finer grade that would hold. The effect gives the item's status as it stands. An item of the user's (their op, or the agent's with their words in *quote*) is theirs: without *quote* the agent may only add verifiers to it, and only the user ticks a manual verifier (*done*). An item the agent writes without *quote* is an assumption until the user confirms it. *asked* is set by ask_user with a default: the question the assumption answers, open until the user confirms or changes the item.
- `remove_spec`: remove a spec item and the waivers that name it; from the agent, an item of the user's only with their words in *quote*.
- `record_review`: store a reviewer run's findings for one scope (*scope*: its key; *fingerprint*: the scope's when the run started; *findings*, empty for "nothing found"; *cost* and *model* when known, *cost.tokens* absent when unknown), replacing the scope's record and dropping those of scopes that are gone. Each finding goes through the boundary check (`checkFinding`, [reviewers](reviewers.md) §2) with its own evidence as what the run saw; a refused one rejects the op with the reason. A fresh record's findings are in `get_diagnostics` as `REV.*`, each with its *evidence*; `add_waiver` waives one, and they count in the scorecard's REV family. Changes no circuit; one *review* hunk per scope.
- `get_spec`: every item with who said it, whether it is assumed, its status (verified, violated, unverified, waived) and each verifier's result (holds, fails, unknown) with why, and the counts by status. `get_summary` carries the counts as *spec* when the design has one.

### Board

- `add_board`: another board in the design (a product of several boards), with the sheets whose parts go on it ([multi-board](multi-board.md)).
- `remove_board`: take a board away; its sheets and parts go back to the first board.
- `assign_board`: put whole sheets, or single parts, on a board.
- `mate`: join two boards through a connector on each (stack, cable, edge, wire, or an explicit pin map); the checks then hold the nets to which pin meets which.
- `remove_mate`: take a mate away (by its id or a connector).
- `set_board`: board size, layers and design rules (clearance, track and power-track width, via drill and pad, edge clearance, vias in pads, corner radius, and current_rise_c: how much copper may heat with its net's current, 10, 20 or 30 °C, default 10, which sets what the current check asks of tracks and vias, not the copper), and the board's name. On a design of several boards every board op takes a board argument (name or id); without it the op works on the board of the parts it names, else on the board of the nets it names if they are on one board, and is refused (`BOARD_AMBIGUOUS`) when it says neither.
- `set_outline`: a free-form board outline.
- `add_cutout`: a rectangular, round or slot cutout.
- `remove_cutout`: remove a cutout.
- `add_hole`: a mounting hole, at a corner or a position, plated or not.
- `remove_hole`: remove a hole.
- `add_keepout`: an area where tracks, vias, pours or parts are not allowed on some layers.
- `edit_keepout`: change a keep-out.
- `remove_keepout`: remove a keep-out.
- `add_graphic`: silkscreen graphic or text.
- `edit_graphic`: move, scale or restyle a graphic.
- `remove_graphic`: remove a graphic.
- `set_panel`: make the board in a fabrication panel (see [panel](panel.md)).

### Rules

- `set_fab_profile`: the manufacturer and its limits (see [fab-rules](fab-rules.md)); on several boards, every board or one named board (a tier of the same house).
- `set_stackup`: the layer build-up (see [impedance](impedance.md)).
- `set_impedance`: route a net or differential pair at a set impedance (see [impedance](impedance.md)).
- `remove_impedance`: remove an impedance rule.
- `set_rule`: a layout rule of the user's (at least so many vias per pad, tracks into pads along the long axis) on a filter of parts, held with the DRC on every board as RULE.* warnings (see [layout](layout.md) §19).
- `remove_rule`: remove a layout rule of the user's.

### Placement

- `place`: put a component at a position, rotation and side on the board, optionally locked. On drawn copper the copper by the part follows it, and what the route helper laid and the move broke is laid again (*reroute: false* leaves it; layout.md §9).
- `place_at`: place a part by a pad instead of by coordinates: one of its pads facing the pad named, a gap away in a direction, the two in line, turned so the rest of it points away (layout-blocks.md).
- `park`: drawn copper only. Takes parts off the board into rows below the outline (a block's parts together). Without *refs* a new layout: every part that is not locked, and all drawn copper is erased. With *refs* those parts, with their placement choices, the drawn tracks on their pads and the vias at them. A parked part is not placed (`DRC.NOT_PLACED`, an error, lists them) and comes onto the board when it is placed. The start of a layout by blocks (layout-blocks.md, layout.md §18).
- `arrange`: place parts on a ring, grid or line in one op, each as `place` places it (a ring's turns rounded to quarter turns).
- `attach`: say which part a small part belongs with on the board.
- `add_test_points`: a test point pad on each named net (or every supply rail), at the part that drives it, labelled TP_<net>.
- `propose_placement`: place the board afresh, with the main parts where given.
- `refine_placement`: move and turn the placer's small parts to untangle the ratsnest.

### Copper

- `route`: router copper for the board as placed; *fresh* drops the router's copper kept from before and routes the whole board (or the *nets* given) again, laid and locked copper staying (layout.md §5.5). On drawn copper it is the route helper: the open connections of the nets given (or one connection, or every open one), laid as drawn copper; *fresh* takes the helper's own copper of those nets up first, with *rect* or *parts* only its copper in that area or at those parts (layout.md §9).
  With *block* (drawn copper) it routes one functional block on its own: the open connections between its parts and its pads' drops onto their planes, nothing that leaves it (layout-blocks.md).
- `set_copper_mode`: who lays the copper: the router, or you (drawn mode).
- `draw_track`: draw one track of one net on one layer; with router copper, lay one connection pad to pad through given points, laid first on every route, at its width all along (necked only into a smaller end pad), straight between points on one line, meeting another connection of its net at a shared point in a T; `exact: true` lays it exactly as given (layout.md §5.8.1).
- `draw_polygon`: a filled polygon of copper on one net and layer (its corners in order; edges that cross are refused), kept as a drawn track marked filled (layout.md, the ops).
- `draw_rect`: a filled rectangle of copper on one net and layer (two corners, or two pads: the box of both), laid as a track as wide as its short side, square at both ends (layout.md, the ops).
- `draw_pair`: draw a differential pair along a centre line.
- `draw_via`: a through via of one net at a spot.
- `edit_copper`: change drawn tracks and vias in place, keeping their ids.
- `tune_length`: add a meander to a drawn track to reach a length or match other nets.
- `erase_copper`: take tracks and vias away, or the connections you laid for the router.
- `lock_copper`: keep a net's routed copper exactly as it lies; route lays it first and never rips it up.
- `unlock_copper`: let go of locked copper; the router routes those nets its own way again.
- `set_plane`: a net's copper plane on a layer, whole or in an area.
- `set_plane_style`: a plane's gaps, clearance, edge pull-back and thermal reliefs.
- `add_vias`: thermal, stitching, fence or placed vias of one net.
- `remove_vias`: remove a via group.

### Verify

- `add_waiver`: waive a check result for given entities, with a reason; on a design of several boards, a board check's result on one board with its board argument.
- `remove_waiver`: remove a waiver.

### Enclosure

- `set_enclosure_brief`: what the box must do, decisions and questions for the user (see [enclosure](enclosure.md)).
- `set_enclosure_script`: the enclosure as a script.
- `set_enclosure_graphic`: a logo or icon the enclosure script can emboss, engrave or inlay.

### Names from earlier drafts that did not ship

- *rename_net*: `set_net` with rename. *create_sheet*: `add_sheet`. *add_mounting_hole*: `add_hole`.
- *get_part_card*: `get_part`. *generate_symbol*, *generate_footprint*: `set_symbol`, `set_footprint` from the datasheet.
- *layout_schematic*: `auto_draw`. *pour*: `set_plane`.
- *set_rule*: `set_board`. *set_net_class*, *add_net_class*: per net with `set_net`. *define_length_group*: `tune_length` with match.
- *update_constraint*, *disable_constraint*: `remove_constraint`, then `constrain`.
- *run_checks*: checks run with every transaction; read them with `get_diagnostics`.
- *explain*, *render_snapshot*, *ingest_datasheet*, *add_port*, *annotate*, the *export_…* ops and the history ops
  (*begin_changeset*, *commit_changeset*, *revert*, *branch*, *compare*) are not ops. Images, part import and
  production files are agent tools or app features (see [ai-loop](ai-loop.md)); undo and redo are the app's.

## 3. Transactions and results

A `Transaction` (`packages/schema/src/ops.ts`) is a one-line `summary`, a list of edit `ops`, and
`dry_run`; it applies all or nothing. An optional `stage` says what the agent is working on, for the
user watching the Layout view (layout-blocks.md); the kernel ignores it:

```jsonc
{
  "summary": "Add input capacitor to the buck",
  "ops": [
    { "op": "add_part", "part": "generic:C", "refdes": "C1", "params": { "value": "22uF", "voltage": "25V", "package": "0805" } },
    { "op": "connect", "pins": ["U1.VIN", "C1.1"], "net": "+12V" },
    { "op": "connect", "pins": ["C1.2", "U1.GND"], "net": "GND" },
    { "op": "constrain", "kind": "left_of", "a": "C1", "b": "U1" }
  ]
}
```

The kernel answers with a `TransactionResult` (`packages/schema/src/results.ts`): `status` (`ok` or
`rejected`), `dryRun`, per op an `effect` in words and the ids it touched, the `diff` (ids added,
removed, changed), the diagnostic `counts`, and the diagnostics the transaction `introduced` and
`resolved`. The three are worked out from what `get_diagnostics` lists: the design's findings, the
copper shorts of every board (`DRC.SHORT`, `DRC.CLEARANCE`) and the assembly's checks, so a move
that shorts two nets on drawn copper is an error of its transaction (layout.md §9). A refused transaction changes nothing and carries one `rejection`: the index of the op,
a `code` (`RejectionCode`: `REF_UNKNOWN`, `PIN_UNKNOWN`, `SWAP_INVALID`, `CONSTRAINT_CONFLICT`,
`BOARD_AMBIGUOUS`, …), the `message`, the closest `candidates` for an unknown name, and `fixHints`
(ops) where the kernel can tell. Every op that names a sheet finds it by name (any case) or id, and
refuses one that is neither with `SHEET_UNKNOWN`, every sheet name as candidates. On a design of several boards, a board op names its `board` or a
part on one; one that says neither is refused with `BOARD_AMBIGUOUS` ([multi-board](multi-board.md)).

A query that cannot answer returns a `QueryError` (`packages/schema/src/results.ts`): `{ error, code?,
candidates? }`, with the codes of a rejection where one applies: `BOARD_UNKNOWN` (a `board` the design does
not have), `BOARD_AMBIGUOUS` (a board query on a design of several that names no board and no part or net that
settles one, as for an op; the boards as candidates), `NET_UNKNOWN`, `REF_UNKNOWN` (also `suggest_moves` on parts not on the board), `PART_UNKNOWN`,
`PROJECT_UNKNOWN` (`list_blocks`). The keys these errors had before (`boards`, `nets`, `projects`) are kept
beside `candidates` for one release and then dropped. A successful answer's `boards` or `nets` (`get_board`
of every board, `get_net` of a net that crosses boards) is no error and stays.

The in-app agent and external agents (MCP, through the server's relay to the open tab) reach the
catalogue through the same tools: `design_edit` (a transaction) and `design_query` (one query op),
next to `get_context`, `propose` and the rest ([ai-loop](ai-loop.md)). The UI's own edits are
transactions of the same ops.

## 6. The power tree (`get_power_tree`)

`design_query get_power_tree` answers "what feeds what, and will it run hot?" from the schematic alone
(`packages/kernel/src/powertree.ts`). It reads the same power walk as the power and current checks
(`packages/kernel/src/power.ts`) and the dissipation SEM.LDO_DISSIPATION computes (`linearRegulators` in
`packages/kernel/src/checks.ts`), so its numbers are the check's. Unknown is said, never 0 or fine.

```jsonc
{ "rails": [                                      // every power net but ground, by name; [] with a note when there are none
  { "net": "+3V3A", "voltage": 3.3,                // or "unknown"
    "band": { "typ": 3.3, "min": 3.234, "max": 3.366 }, // a rail a recognised divider or fixed regulator makes: worst case, as get_tolerances
    "source": { "kind": "regulator",               // regulator | connector | battery | unknown: the nearest upstream
                "ref": "U1", "regulator": "linear", // linear | switching, left out when neither is clear
                "from": "+5V" },                   // the regulator's input rail
    "through": [{ "ref": "R1", "category": "resistor", "from": "+3V3" }], // series parts from the source down to this rail
    "also_through": [{ "ref": "Q1", "category": "transistor", "from": "+5V" }], // a MOSFET from another rail (bypass, load switch); not in the budget
    "feeds": ["+1V8"],                             // the rails fed from this one (through a regulator or series parts)
    "supplies": ["U2"],                            // parts with a power input on it
    "loads": [{ "pin": "U2.3", "a": 0.1 }],        // set_net loads
    "current": { "max_a": 0.5,                     // max_current, else the loads' sum, else "unknown"
                 "basis": "max_current",           // max_current | loads | unknown
                 "loads_a": 0.1, "feeds_a": 0.05,  // feeds_a: the fed rails' current where it passes unchanged; "unknown" behind a switcher
                 "budget": "ok" },                 // ok | over | unknown: max_current against loads_a + feeds_a
    "dissipation": { "ref": "U1", "package": "SOT-23", "watts": 0.85, "limit_w": 0.29,
                     "status": "error",            // ok | warning | error | unknown, as SEM.LDO_DISSIPATION
                     "missing": "current" } } ] }  // with unknown: voltage | current | package
```

On a design of several boards ([multi-board](multi-board.md)) each rail also says where it is; one board
gives none of these fields:

```jsonc
{ "net": "+3V3",
  "source": { "kind": "regulator", "ref": "U1", "board": "Main" },          // the source part's board
  "loads": [{ "pin": "R4.1", "a": 0.01, "board": "LED board" }],          // each stated load's board
  "boards": ["Main", "LED board"],                                        // the boards with a pin on the net, board order
  "crosses": [{ "mate": "m_2k", "a": "J2", "a_board": "Main",            // the mates carrying it: both connectors,
                "b": "J3", "b_board": "LED board", "pins": 1 }] }        // and how many mated pin pairs are on the net
```

A rail on two boards without `crosses` has no mated pin carrying it (`ERC.BOARD_CROSSING`).

A source is a part's power output pin (a regulator; `from` is its power input's rail), a switching
regulator's switch node (an IC's SW, LX or PH pin, whatever type its card gives it, as `switchNodes` in
`power.ts`: the rail behind its inductor shows the regulator, switching, with the inductor in `through`),
a connector's pin on an external net, or a battery's pins (a part whose card says battery or cell, or
refdes BT). Current
then flows through series parts (inductors, ferrite beads, fuses, diodes, a choke's windings; a resistor
only between two power nets, as elsewhere it is a pull-up or a divider), away from the sources, never into
ground and out of a switch node only through its inductor; a rail with neither is `unknown`. A MOSFET
between two rails (a bypass, a load switch) is listed in `also_through` of the rail on its drain
(P-channel) or source (N-channel), as a second path beside the source. `dissipation` is on the rail a linear regulator drives directly; a switcher's rail
has none. The budget is `unknown` without max_current, and where a switcher is fed (its input current
depends on its efficiency).

## 6a. The firmware pin map (`get_pinmap`)

`design_query get_pinmap` answers "which MCU pin does what" from the schematic alone
(`packages/kernel/src/pinmap.ts`), for the firmware. Read-only.

- **An MCU** is a part whose card has a swap group with `functions` (the GPIO table, `SwapGroup.functions`).
  `ref` names one; absent, every MCU in refdes order. A `ref` that is no part is an error
  (`REF_UNKNOWN`); a part that is no MCU, or a design without one, gives `mcus: []` and a `note`.
- **Its pins**: every pin on a net, in card order, except those on a power or ground net (VCC, GND,
  a net with a voltage). A reset pin on a signal net is listed, with `offers: []`. The GPIOs (swap
  group members) on no net are in `unused`.
- **The function in use** (`uses`) is the net's `needs` (`set_net needs`); without them `"unknown"`,
  never guessed from the pin or net name.
- **Reaches**: the other parts' pins on the net ("R5.1", by pin name where the card names it: "D2.A");
  the mated connector pins are in `crosses` instead.

```jsonc
{ "mcus": [
  { "ref": "U2", "part": "microchip:ATTINY85-20SU",
    "board": "Main",                                     // several boards only
    "pins": [
      { "pin": "7", "name": "PB2", "net": "SCK",
        "uses": ["SCK"],                                 // or "unknown"
        "offers": ["SCK", "USCK", "SCL", "ADC1", "T0", "INT0", "PCINT2"],
        "reaches": [{ "pin": "R5.1", "board": "LED board" }],   // board: several boards only
        "crosses": [{ "mate": "m_4", "pins": "J4.1 ⇄ J5.1",     // several boards only: the mated pairs the net meets,
                      "boards": ["Main", "LED board"],           // the MCU's board's side first
                      "problem": "J4.1 (SCK) meets J5.1 (SCK_LED): two nets joined" }], // or "J5.1 is on no net: SCK ends at J4.1"
        "flag": "…",                                     // the problems joined: the trace is broken there
        "text": "PB2 (pin 7) → SCK (uses SCK) → J4.1 ⇄ J5.1 → R5.1 on \"LED board\"" } ],
    "unused": ["PB3 (pin 2)", "PB4 (pin 3)"] } ] }
```

The `text` line: the pin, the net with its function ("function unknown" without needs), the reaches on
the MCU's own board, then the mated pairs (a problem after ⚠) and the reaches on the other boards. A
pair's state is the rule of `ERC.MATE_MISMATCH` and `ERC.MATE_OPEN` (`pairState` in `mates.ts`).

**`format: "c"`** adds `header` to each MCU: a C header built from the same entries (`cHeader`). An
include guard `PINMAP_<DESIGN>_<REF>_H`, a comment naming the MCU, its part, its board (several boards)
and the design, then per pin `#define PIN_<NET> <n>`. `<NET>` is the net name upper-cased, every run of
other characters one `_` (the `PIN_` prefix keeps a leading digit valid); a name taken already gets
`_2`, `_3`. `<n>` comes from the pin name's base (up to the first `/`, `-`, `_`, `(`), never guessed:
`GPIO<n>`, `GP<n>`, `IO<n>` (RP2040, ESP32) give `n`; `P<letter><n>` (AVR, STM32) gives bit `n` and a
second define `PIN_<NET>_PORT <letter>`, for `PORTB`/`GPIOB` by token pasting. Any other name (`RUN`,
`P0.05`, `D5`) gives the define commented out, with why. A pin with a `flag` has a `WARNING` comment
above it; the unused GPIOs are one comment at the end.

```c
/* WARNING: J4.1 (SCK) meets J5.1 (SCK_LED): two nets joined */
#define PIN_SCK 2  /* PB2, pin 7, uses SCK */
#define PIN_SCK_PORT B
/* #define PIN_NRESET  -- RUN, pin 3, function unknown: the pin name gives no GPIO number */
/* Unused GPIOs: PB3 (pin 2), PB4 (pin 3), PB0 (pin 5), PB1 (pin 6) */
```

**`format: "dts"`** adds `overlay` to each MCU: a Zephyr devicetree overlay built from the same entries
(`dtsOverlay`). The same comment naming the MCU, its part, its board (several boards) and the design, and a
line saying no pinctrl is generated, then in `/ { zephyr,user { … }; };` one `<net>-gpios = <&<ctrl> <n>
GPIO_ACTIVE_HIGH>;` per pin. `<net>` is the net name lower-cased, every run of other characters one `-`, a
leading digit prefixed `pin-`; a name taken already gets `-2`, `-3`. `<ctrl>` and `<n>` come from the pin
name by the header's rule (`gpioOf`): `GPIO<n>`, `GP<n>` give `&gpio0 n` (RP2040); `IO<n>` gives `&gpio0 n`
below 32, else `&gpio1 n-32` (ESP32); `P<letter><n>` gives `&gpio<letter> n` (the STM32 labels, `&gpiob 2`).
Any other name gives the property commented out, with why. A pin whose function in use is a bus's (SDA,
SCL, SCK, MOSI, MISO, TX, RX, or an I2C/SPI/UART function such as `SPI0_CSn`) is still listed, its comment
saying to move it to a pinctrl node: pinctrl is vendor-specific and left to the firmware author. The
`WARNING` comments and the unused GPIOs are as in the header.

```dts
/ {
	zephyr,user {
		/* WARNING: J4.1 (SCK) meets J5.1 (SCK_LED): two nets joined */
		sck-gpios = <&gpiob 2 GPIO_ACTIVE_HIGH>;  /* PB2, pin 7, uses SCK: a bus function, move it to a pinctrl node */
		/* nreset-gpios  -- RUN, pin 3, function unknown: the pin name gives no GPIO number */
	};
};

/* Unused GPIOs: PB3 (pin 2), PB4 (pin 3), PB0 (pin 5), PB1 (pin 6) */
```

## 7. Blocks of another project (`list_blocks`, `import_block`)

`design_query list_blocks { project }` reads another project in the projects folder, by its id (the file
name without `.twd.json`), and lists its functional blocks (its `describe` blocks), so the agent can reuse a
proven one. The app reads the file through the server only when the server lists that id (the server
refuses ids with path characters) and hands it to the kernel with the query (`Kernel.query`'s `sources`,
as for `transact`); the kernel answers with `blocksOfProject` (`packages/kernel/src/reuse.ts`), and says
there is no projects folder when it got none. Neither project changes. `get_guide` works the same way:
the app hands the guides (the design docs) to the kernel with the query, and the kernel answers.

```jsonc
{ "project": "usb-lamp",
  "blocks": [
    { "block": 1, "title": "5 V in and 3.3 V LDO", "text": "…",   // describe order, from 1; text may be ""
      "parts": [{ "ref": "C1", "part": "generic:C", "params": { "capacitance": "10uF" } }], // dnp: true where set
      "internal_nets": ["FB"],                                     // only this block's parts are on them
      "boundary_nets": [
        { "net": "+3V3", "why": "parts outside", "pins": ["C2.1", "U1.VOUT"], "outside": ["R1"] },
        { "net": "+5V", "why": "supply", "pins": ["C1.1", "J1.1", "U1.VIN"] } ] } ], // why: parts outside | off-board | supply
  "not_in_a_block": ["R9"],                                        // left out when every part is in a block
  "note": "…" }
```

A boundary net leaves the block: a part outside the block is on it, it is marked external (off the board),
or it is a supply or ground, which the importing design has its own of even where only this block uses it.
A project without blocks answers `blocks: []` with a note; an unknown or unreadable project answers
`{ "error", "projects" }` (the ids the folder has).

`design_query get_board { project, board? }` reads a board of another stored project the same way, to see a
laid-out board before bringing it over: `board` names one of that project's boards (name or id; default its
first), placed from its stored placement, nothing routed (`boardOfProject`, `reuse.ts`). The answer is
get_board's, with `project`, `board` and, for a project of several boards, `boards`. Copper is reported only
where the stored copper is current for that placement (drawn, or kept for it); otherwise `routing` says "not
routed as stored". A board the project does not have answers `BOARD_UNKNOWN` with its board names; without
a projects folder the kernel refuses it, never answering about the open design. The open design is unchanged.

`design_edit import_block { project, block, nets, prefix?, sheet?, board?, refdes? }` copies one block in. `block` is its number or
title, `nets` maps every boundary net to a net of this design (`{ "+5V": "VBUS", "GND": "GND" }`; a name that
does not exist here is made, with the source net's attributes). `nets` may also map an internal net
(`{ "NTC": "NTC" }`): it is not made anew, and its pins join that net the same way, for a block whose internal net
this design already has (a sensor line both boards carry). It is refused, and nothing changes, when a
boundary net is not mapped (`NET_UNMAPPED`, the missing ones as candidates), a mapped name is no net of the block
(`NET_UNKNOWN`, its boundary and internal nets as candidates), the block or project is unknown, a part cannot be resolved (`PART_UNKNOWN`), or `sheet` or `board` names none
of this design (`SHEET_UNKNOWN`, `BOARD_UNKNOWN`, as for `move_to_sheet` and `assign_board`).

- `sheet` (name or id) is the sheet the parts are drawn on, else the first sheet. `board` (name or id) is the
  board they go on, as `assign_board { board, refs }` would put them, else their sheet's board. On a design of
  several boards this brings another board's circuit in where it belongs, with no `move_to_sheet` or
  `assign_board` per part afterwards. The effect says where they went (`on sheet LED, board "LED"`).

- Parts are resolved by id in this design and the library first; a part neither has comes with the card the
  source project stores (a project embeds the cards it uses). A card here that lacks a pin the block connects
  is refused. Params, no-connect marks and DNP are copied.
- A generic part (`generic:*`) keeps the footprint it had in the source (D30.6): its package there
  (`packageOf` with the source's card, params and `packageDefaults`) is compared with what it would resolve
  to here. The same: nothing changes. Different only through the package defaults: the source's package is
  pinned on the part (`package` param). Different through a land pattern (`set_footprint`/`set_mating` on
  either side's card): the part gets a card of its own, a copy of the source's under the first free id
  `<id>~2`, `~3` … (still generic; the parts that shared the card there share the one new card). The cards
  and footprints of the parts already here never change. Other cards: as above (a missing pin is refused).
- Refdes (D30.2, `boardRefdes`): board N (its position in the board list, the first is 1) owns the block N01…N99
  of each letter. A refdes taken here goes into the block of the board the parts land on (`board`, else their
  sheet's): `<letters><N·100 + n>` with n the source's number where that is free and n < 100 (R1 → R201 on
  board 2), else the lowest free number of the block, else (block full) the next free number. On the first
  board, and so on any design of one board, a taken refdes gets the next free number of its letters (R1 → R2
  when R1 is used here). A free refdes stays as it is; `refdes: "board"` renumbers every part into the block
  (on the first board the same as the default `"keep"`). Block numbers follow the board order: removing a
  board shifts the later boards' blocks for the next import, not the parts already here.
- Internal nets that `nets` does not map are made anew,
  `prefix` put before their names, `_2`, `_3` … where the name is taken. Net loads on the block's pins come along.
- The block's `describe` entry (title, text; ` (2)` after a title that is taken) is appended, with the
  constraints between its parts that say how it is drawn (`left_of`, `right_of`, `above`, `below`,
  `arrangement`) and its notes. Positions, rooms and param constraints stay behind.
- The result's `imported` (and the effect) gives the refdes and net renames, which cards came from the
  source file, the generic parts that kept their footprint (`footprints`: `{ ref, package }` or `{ ref, card }`;
  effect `J4 keeps its footprint from lamp (card generic:CONN_1x2~2)`), and the values to recheck: each part with params, marked `sets U1.FB` where it is on a net
  with an IC pin such as FB, ILIM, RT, SS or EN, else chosen for the other project.

`design_edit import_board { project, board?, as, sheet?, nets?, prefix?, refdes? }` copies a whole board of another
project in as a board of this design (D29; `importBoard`, `importops.ts`). It shares the part, card and net copy
with `import_block` (`copyParts`).

- `board` is the source's board (name or id; default its first). On a source of several boards only that board's
  parts, the nets on them and the constraints between them are read (its focus, `multi-board.md`).
- `as` is the board here: made when the design has none of that name, else an existing board that has no parts
  yet (one made with `add_board`). A board with parts is refused (`BOARD_INVALID`): `import_board` never
  replaces parts; remove them first. `sheet` (name or id) is where the parts are drawn, made when there is none
  of that name; default a sheet named as the board. A sheet with no parts yet is put on the board.
- Every part is copied with its params, no-connects, DNP and card, as for `import_block`, a generic part on the
  footprint it had there (its package pinned, or a card of its own; `importedBoard.footprints`), so the placement
  and copper land on the source's pads. A refdes taken here
  goes into the new board's block as for `import_block` (R1 → R301 on board 3; `refdes: "board"`: every part,
  R1, R2, C1 → R301, R302, C301); the effect lists the renames and says to export that board's files again.
- Nets by name: a named source net joins the net of the same name here, or is made with the source's
  attributes where there is none; an automatic `N$` net is always made anew. `nets` overrides one net: another
  name (`{ "VLED": "+5V_LED" }`, made if missing) or `"fresh"` (kept apart, `LED_2` where `LED` is taken: an
  accidental clash). `prefix` goes before the names of nets made anew (`RING_LED`, `RING_N$3`). A `nets` key the
  source board does not have is refused (`NET_UNKNOWN`). Two source nets onto one net here is done but reported
  as a merge. Joined nets whose voltage, max current, external or power differ are listed to
  recheck. A width the source set for its own board (`boardTrackWidths`) becomes this board's on a net made anew.
- Track widths on a joined net: the source's width on its board (its `boardTrackWidths` for that board, else
  its `trackWidth`; `ownTrackWidth`) applies to the new board only. Where it differs from the net's width on the
  new board here, it is written to `boardTrackWidths[new board]`; the net's own `trackWidth` and the other
  boards' entries are never touched (LED_A 0.4 mm on the main board stays, 0.8 mm on the LED board, so routing
  the LED board leaves the main board's copper key alone). Equal or unset: nothing is written. Several source
  nets merged onto one net: the widest. A width kept so is not a recheck; it is listed in `nets.widths`
  (`net`, `mm`, `here`: the net's own, `from`: the source nets) and the effect ("track widths kept for board").
- The source's describe blocks (their parts on this board, titles ` (2)` where taken), the drawing constraints
  and notes between copied parts (as `import_block`), and the board's outline (`width`, `height`, corner radius,
  `shape`, cutouts), layers, rules, stack-up and mounting holes (net remapped) come along. The fab profile
  comes along when it is of this design's house (or the design has none); otherwise the board keeps this
  design's house and the effect says so (one house per design, `multi-board.md` §5).
- The layout comes along as the source stores it: the stored placement (`placement.parts`, rekeyed to the new
  ids; the source's board frame is this board's), the placement constraints between copied parts (`position`
  soft and hard with `a` and `rel` remapped, `layer` for the bottom side, `near`, `belongs`, and `room` under its
  block's title here, ` (2)` where taken), keep-outs (`part` remapped, ids `KO1`… kept: they are per board),
  graphics and panel. Only the parts the source pinned are pinned; with the same parts, outline and rules the
  placer puts every part where the source has it (x, y, rot, side). The effect counts the placed and locked parts.
- The copper comes along with every net and part id remapped (`carryCopper`, `boardimport.ts`): planes and pours
  (`netId`, `area.under`; an empty list stays "no planes"), via groups (`netId`, `pad`, `area`, `along`),
  impedance rules (`nets`), the connections laid with `draw_track` (`laid`, pad anchors remapped) and locked
  copper (`locked`). Drawn copper (`drawn`) comes as it is, ids and numbering kept, anchors on the new parts:
  the board is routed at once (`routing: done`) and checked when the transaction is applied.
- The router's copper (`copper`, `routed`) is a cache whose key hashes the source's part and net ids, so it is
  never copied, nor is its key rewritten. Where it is current for the source (its key is the source board's
  `copperKey` and it was not stopped: the test `lock_copper` makes), its tracks and vias become locked copper,
  per net here, as `lock_copper` takes them (not laid connections, nor via-group vias and stubs, which come
  with their own settings). The first `route` lays it as it lies before anything else and reports what holds
  (`LockedStatus`); it stays locked afterwards (`unlock_copper` lets it go). Stale or stopped copper is not
  brought over: `importedBoard.left_behind` is `["copper"]` and the effect says why and to route the board.
  A source with no copper leaves nothing behind; the effect says to route the board.
- Two source nets put on one net here (a merge) give one net's copper: their locked copper is one entry.
  Copper on a net no part of the board is on has no net here and is dropped.
- Joined nets now have pins on two boards: `ERC.BOARD_CROSSING` flags each until a mated connector pair carries
  it. Add the `mate` in the same transaction (the effect gives the new refdes; a `dry_run` shows them first).
- The result's `importedBoard` gives the source and target board (`made`), the sheet, the new refdes, renames,
  cards, `nets` (`joined`, `made`, `merged`, `recheck`), blocks, constraints, what the board took over and what
  stayed behind.

The app reads the source file the same way as for `list_blocks` (only an id the server lists) before the
transaction and hands it to `Kernel.transact` beside the ops (`sources`, `packages/kernel/src/importops.ts`),
so the op is an ordinary edit: dry run, review, accept and undo work as for any other.
