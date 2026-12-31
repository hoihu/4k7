# UI concept

> Part of the [architecture](../ARCHITECTURE.md). Status: decided direction, 2026-09-25. The app itself is in `apps/web`.

## 1. Decisions

| Workspace | Based on | Why |
|---|---|---|
| **Schematic** | Proposal **A** (conversation-first) **+ C** (review cockpit) merged | Schematic work is conversation-heavy, and every AI change must be reviewable. The review happens inline, not in a separate screen |
| **Layout** | Proposal **B** (canvas-first + command bar) | Board work needs the whole screen. Hints are given where the user is looking |
| **Parts** | Ingest review | Library list, datasheet with source highlights, and extracted fields side by side |
| **Tools** | — | The Gerber viewer (2026-11-06): production files read back layer by layer, this board's or any program's, with the chat beside it, and the netlist check of their copper beside them (a finding picks its layer and rings the spot); the agent looks through the same viewer (`view_gerbers`) |
| **Settings** | — | Providers, model roles, MCP servers, relay, budget; KiCad libraries: the ones the 4k7 server found (version and settings dir, footprint and symbol libraries with counts and paths) and the ones it skipped with why, read only ([kicad-import](kicad-import.md) §3); Agent feedback: what the agent noted about 4k7 itself while it worked, to copy or to open a GitHub issue from ([ai-loop](ai-loop.md) §7) |

All workspaces share the same top bar, the same issues/ledger/history data, and the same changeset
model. Only the arrangement differs.

## 2. Density rules

Screen space belongs to the design. Chrome has to earn its pixels.

1. **One-line rows.** Issues, ledger entries, history and changeset items are single rows of ~28 px
   (`--row`). Details (codes, fix hints, actions) expand on click. Nothing shows a paragraph by default.
2. **No fixed review panel.** A pending changeset shows (a) as a compact card inside the chat
   message that produced it, and (b) as a slim floating bar on the canvas. When there's nothing to
   review, it takes zero space.
3. **One inspector, tabbed.** Issues · Ledger · Spec · History · Selection share one 280 px column in the
   schematic, and one closable drawer in layout. The Spec tab has the spec's counts on top and one row
   per item, violated first, with its status and the boards it names; a row opens to how each verifier came
   out ([spec](spec.md) §7). A verifier that reads a tolerance band (`net.voltage` where a divider or fixed
   regulator makes the net, `led.current`, `net.rc_time`) shows, under its line, the band in the kernel's words
   with the nominal value (and, on an RSS basis, that the item is held to RSS), then the inputs it comes from
   (`get_tolerances`: "reference 0.772–0.828 V from U1's card and R1/R2 at 5 % (stated)"), on a design of
   several boards the board of each part, and last the verdict and the fix from the kernel's message
   ([tolerances](tolerances.md) §5, step 6). The user adds an item (a field on top), changes its text (in the opened row)
   and removes it (its ✕), ticks a manual verifier (its checkbox) and confirms an assumed item (Confirm),
   each a user edit through `specify` / `remove_spec` like any other: undoable, in History.
   With one part selected, Selection ends with a read-only Why section from `explain` ([agent-workflows](agent-workflows.md) §6);
   for a part of a recognised circuit (`get_tolerances`) it also says the circuit: a feedback divider's resistor
   "Feedback divider R1/R2 at U1.VSNS sets +5V, whose band is 4.42–5.61 V worst case (RSS 4.64–5.33 V)" (rounded from `get_tolerances`, so its last digit can differ from the Spec tab's).
   Once the design has a review record, Issues ends with a Reviews section: one row per review scope
   (`KernelState.reviews`, the `get_review_scopes` scopes with each record's cost), such as
   `Power in: reviewed, 2 findings, 14.2k tokens, 38 s`, "tokens unknown" where the run did not report them,
   a stale or missing scope muted with its state as a tag, and its boards on a design of several
   (`reviewLines` in `apps/web/src/lib/reviewlines.ts`; [reviewers](reviewers.md) §5).
   With parts in the design, Issues has the Reviews heading with a Review button: it reviews the stale and missing
   scopes one after another on the chat's API and model (`App.review`, the loop `reviewStale` in `packages/agent`), or on its coding
   agent and model through the server, a fresh run per scope (`reviewEach`),
   each record committed at once, so each line updates as its review comes in; the running one is tagged "reviewing…".
   Stop takes its place while it runs: the rest are not started and the scope under review is dropped (not recorded).
   Each line's ↻ reviews that scope again. Without the chat's engine (an API without a key, or a coding agent the
   server cannot run or no server) the button is disabled with the reason under the heading (`reviewBlocked`).
   The gate card in the chat (`GateCard.svelte`, `gateView`) has, from the `schematic` gate on, a line for the reviews run
   at that gate (`Reviews since the last gate: 4 scopes, 1 finding, 6k tokens, 12 s`, or "none needed"), a line naming
   the scopes not reviewed when the run's budget ran out, and the open findings (review findings among them) folded
   under their count.
4. **Floating over docked.** Layout controls (layers, activity, DRC chip, hint popover, command bar,
   minimap) float on the canvas instead of taking columns.
5. **Collapsible chat.** The chat column collapses to a button, giving a full-width canvas.
6. **Counts, not cards.** The top bar shows `● 0 ● 2` (errors, warnings) instead of a diagnostics panel.
   Changesets show `−1 +1` deltas as numbers. Both, and the Issues list, hold what is wrong with the
   design; how the schematic is drawn is the agent's to look at ([schematic-rules.md](schematic-rules.md)).
7. **Tool calls are collapsed** into one summary line ("9 tool calls · 1 refused, fixed").
8. **Base font 13 px, UI chrome 11–12 px, monospace for design identifiers** (refdes, nets, constraints).
9. **Phones:** the schematic's three panes become bottom tabs (Agent · Canvas · Issues). Layout
   drops the minimap, layer list and popover and keeps the command bar.

## 3. Schematic workspace (A + C)

```
┌ top bar: project · Schematic | Layout | Parts | Settings ········· ●0 ●2 · Auto|Review|Step · model $ · ◐ ┐
├──────────── chat 300 ───────────┬──────────────── canvas ─────────────────┬── inspector 280 ──┤
│ user / agent messages           │ [Power|MCU|USB +]   [#7 pending ✓ ✕]    │ Issues|Ledger|…   │
│ plan (checklist)                │                                         │ W C2 ripple…    › │
│ ▸ 9 tool calls                  │          schematic + ghost diff         │ W EN floating   › │
│ ┌ #7 Complete 3V3 buck  −1 +1 ┐ │                                         │                   │
│ │ + C4 100nF BOOT–PH     ✓ ✕  │ │   hover a change row → highlighted here │                   │
│ │ ~ R2 10k→10.2k         ✓ ✕  │ │                                         │                   │
│ └ [Accept 5] [Reject]  {}ops  ┘ │                                         │                   │
│ @C2 · [ask or hint…]  ↵         │ status: click=ref · lasso · drag=hint   │                   │
└─────────────────────────────────┴─────────────────────────────────────────┴───────────────────┘
```

- **Referencing:** click/lasso on the canvas adds `@C2`-style chips to the composer.
- **Hints:** suggestions under the composer and in the Selection tab become ledger entries after
  confirmation (shown as dashed chips in the chat).
- **Review:** ✓/✕ per change, hovering gently highlights the change on the active canvas, and clicking a
  row (or its target icon) zooms and focuses the item on the schematic or 2D layout—switching view, sheet
  or board (and turning on its copper layer) when needed (`apps/web/src/lib/focus.ts`). Ledger rows in
  the Inspector's Ledger tab focus the same way. Accept/Reject in the card or in the canvas bar. The diff
  marks can be toggled (◧ in the canvas bar). Where the design after the changeset has a spec, the card has a spec line above
  its buttons: `Spec: 7 of 9 verified · 1 violated · 2 assumed`, each violated item by name, and the
  agent's `spec_open` text (`specLine` in `apps/web/src/lib/specdoc.ts`; [spec](spec.md) §5).
- **Questions** from the agent come as option buttons, not free text.
- **Diff marks** (2026-12-29, [diff-overlay](diff-overlay.md) §3): while a changeset is pending the
  sheet shows it before Accept. Added parts framed green (dashed, light fill), changed ones amber with
  the new value (`10k → 33k`) under the part's value, removed ones as a dashed red ghost with their
  refdes where they stood on that sheet; a net that gained or lost a pin glows amber (wires and labels,
  under the drawing), the pins that joined ringed green and those that left red. A part the changeset
  card lists that the word diff draws nothing for (a pin moved to another net, another board or sheet)
  is framed as before. A hunk switched off on the card hides its marks; the one under the pointer
  thickens them. `Kernel.compare('pending')` in the worker gives the items, asked again when the
  kernel's state changes, not on redraws; `schematicLayer` (`diffLayer.ts`) picks the shown sheet's.
  The frames are in the agent's schematic pictures (they were before); ghosts, labels, pins and the
  net glow are not (`data-nosnap`).
- **Compare** (2026-12-29, [diff-overlay](diff-overlay.md) §3): the design as it is now against an
  older version, drawn with the same marks (the schematic's above, the board's Changes layer). History
  has **Compare** on each commit (the design before it against now) and, on top, **Compare with…**: the
  design as opened, another project of the folder (read through the server; not listed without it) or a
  file picked in the tab (refused with the reason when it is not a design 4k7 reads). The History tab
  then lists the differences, one row per entry of the word diff (`diffRows`), by section; on the
  board the same list heads the drawer. Hover thickens a row's marks; a click zooms to it: a part by
  its refdes on the board it is on now (switching board), a net by id, a board by id, and a removed
  part, a mate or a constraint to the box round its marks (`rowFocus` in `apps/web/src/lib/compare.ts`;
  `FocusHint.sheetRect` for a box on a sheet). A slim bar on the canvas names what is compared and has
  **Close**. While a changeset is pending the canvases show it instead, and the bar and list say the
  comparison is paused; it is worked out again after Accept or Reject, and after every edit
  (`AppState.comparing`, `compared`).

- **Hand editing** (2026-10-29), kept small and agent-first: no tools, no buttons. Drag a symbol to
  move it (its wires are drawn again), drag a part's name or value to move that text (with Shift both),
  drag a net label round its pin, drag a supply symbol to another spot on its page (a wire joins it to
  what it stood on), `R` turns a selected symbol and `F` mirrors it, `Delete` / `Backspace` takes a
  clicked wire or label away
  (a selected part, after a confirmation). Each is the agent's op as the user's own undoable edit, and a
  symbol the user placed is kept when the agent redraws ([schematic-drawing.md](schematic-drawing.md) §2c).
  Click the canvas first: the keys act on the focused canvas only. The panel of a selected net has one
  row for it (2026-10-30): *label: automatic / label · no wires / no label · wires*, which holds
  through later edits ([schematic-drawing.md](schematic-drawing.md) §2f).

## 4. Layout workspace (B)

- Full-bleed board. Floating: layer list (top-left), agent activity (top-center), DRC chip (top-right,
  opens the inspector drawer), hint popover next to the selection, minimap, and the command bar (bottom).
- The **command bar is the chat** for layout. Above it, a slim strip shows the pending changeset.
  Below it, the parser preview shows the constraints the text will create before sending.
- **Drag = hint.** Dragging a part doesn't move it for good. It produces a `place(C2) ≈ Δ(x, y) · soft`
  constraint that shows up in the preview and goes into the ledger when sent.
- The full chat history for layout is still available (activity ≡ log), but hidden by default.
- **Overlays** sit in the layers list with the copper layers: ratsnest, placement (yours / the
  agent's / locked), dimensions, and **Current · heat map**: power copper coloured by its estimated
  heating at the net's `max_current` against the allowed rise, dashed where the current is not known
  to be carried, grey dashed where it is unknown, the rest faint, with a small legend on the canvas.
  It comes on by itself while a current finding is open; the user's switch holds for the session.
  The agent's board picture shows what the view shows (`get_board_image overlay` overrides it for
  one picture). See [layout](layout.md) §14.
- **Changes** (2026-12-29), in the same list while a changeset is pending: the changeset on the board
  before Accept ([diff-overlay](diff-overlay.md) §3). Added parts' courtyards outlined green, removed
  ones dashed red at their old place with their refdes, moved or turned ones amber where they are, a
  faint dashed ghost where they were and an arrow between; a changed value outlined amber; a changed
  or added net's tracks glowing in its colour under the copper; pins that joined or left ringed;
  added tracks and vias green over the copper, removed ones dashed red. Colours are the theme's
  `--ok`, `--warn`, `--err`, as on the changeset card. A hunk switched off on the card hides its
  marks; the hunk under the pointer thickens them and shows its label ("10k → 33k") above the frame.
  It comes on by itself and the user's switch holds for the session (`App.changesLayer`). The
  overlay comes from `Kernel.compare('pending')` in the worker, asked again when the kernel's state
  changes, not on redraws; `diffLayer.ts` picks the shown board's items. The agent's board picture
  leaves it out (`data-nosnap`). With no changeset pending, the layer shows the comparison open in the
  Compare panel (§3), as **Changes · compared**.
- **One selected net for both views** (2026-12-08). `App.selectedNet` (a net id; the schematic and
  the board carry the same ids) is the selection of the schematic and of the layout: a net picked in
  one is lit in the other. In the schematic a click on a wire, label or supply symbol selects it
  (§3). On the board a click on a track, a via or an open connection clear of the parts does, and a
  double click on any copper, a pad too: a single click on a part stays the part's (select, drag).
  The same click on the selected net, a click on the empty canvas or Esc lets it go; a part and a
  net are never selected together. The board shows the selected net in the highlight colour with a
  glow under its tracks and vias and a ring round its pads, so it stays apart from the net under the
  pointer; pours are never lit. The side panel has the net's name, its copper in one line (pads,
  parts, track length and layers, vias, plane, open connections; `boardNet` in
  `apps/web/src/lib/boardNet.ts`) and the pins it joins, each a link that selects its part (twelve
  parts in full; a bigger net as in the hover card, with "Show all N parts" for the whole list).
  Opening a view by hand (`App.openView`) with a net selected brings up a sheet that draws it (the
  one shown, if it does) or, on a design of several boards, a board that carries it. The agent's
  own view changes do not follow the selection: its pictures name their board.
- **Hover card.** The pointer resting 0.6 s on a pad, track, via or open connection shows a card by
  it: the net's name, the pins it joins with each part's value (the parts with most pads first; pin
  names from the schematic's symbols, as the board's pads only have numbers; three pins of a part by
  name, then "…" and its pad count), open connections, a plane of the net, the copper's own line (a
  drawn track's or via's id, to name it to the agent; width and layer; the heat map's line while
  that is on) and how to select the net. It stays while the pointer is on that net and goes on a
  press, a wheel turn or leaving. It replaces the browser tooltips the copper had; the copper under
  an open connection's line comes first, since those lines lie over everything. A net of up to eight parts is listed
  whole. A bigger one (a supply, a bus) lists only its ICs, connectors and transistors (by the
  card's category), seven at most, and counts the rest by kind ("and 28 more: 22 capacitors,
  4 resistors, 2 diodes"): thirty decoupling capacitors by name tell nothing (`listParts`).

## 4a. Parts workspace

- **Use KiCad footprint…** (the selected part's header; only for a part the open design uses, since the op changes
  the design's copy) opens a modal dialog (`KicadFootprintDialog.svelte`; its logic, testable without Svelte, in
  `kicadDialog.ts`; [kicad-import](kicad-import.md) §3). A search over the user's KiCad libraries through the 4k7
  server (`/api/kicad/search`, lib ids, at most 50, Enter takes the first) and a drop zone / file picker for a
  `.kicad_mod` file (read in the tab). Without the server the search is replaced by a line saying to start it; a
  file still works. The chosen footprint is drawn beside the current one (`FootprintView` on the card with the
  KiCad package) with the op's own check (`kicadFootprintVerdict`): errors and warnings, and a verdict line in
  green (taken), amber (needs a reason) or red (refused). **Use it** runs `use_kicad_footprint` (`part`, the lib id
  or the file's text) as one user edit, undoable; where pads disagree with the datasheet the button is **Use it
  anyway** and stays off until a reason of at least 3 characters is given (`accept`); a refused footprint (pin
  error, a shared generic part, not a footprint) cannot be used. Esc closes it.
- **+ Import → From KiCad…** (the import pane's header; [kicad-import](kicad-import.md) story 2) opens a modal dialog
  (`KicadPartDialog.svelte`; its logic in `kicadPartDialog.ts`). The symbol by lib id (`<Library>:<Symbol>`) in a
  text field that also searches: 200 ms after typing stops, the server's symbol search lists up to 20 symbols whose
  lib id holds every word typed (`suggestSymbols`; a line when none matches or more do), and clicking one fills the
  field and runs its preview; Enter takes the hit the text names, else the first hit, else the text as typed
  (`symbolOnEnter`). Without the server there are no suggestions (the no-server line stands). Or a `.kicad_sym` file
  dropped / picked (read in the tab), with a choice of its part symbols where it holds several. The footprint field
  is empty for the symbol's `Footprint` property (shown as its placeholder); a lib id or a dropped `.kicad_mod`
  overrides it. As the choice changes (300 ms after typing, at once on Enter) the dialog runs add_part's own check
  (`prepareKicadPart`, changing nothing) and shows the pins (number, name, type, unit) with those that have no
  pad in red, the verdict (green: every pin has its pad; red: the reason, the pins named), warnings and the readers'
  notes. **Add** runs `addKicadPart`, the path of `kicad_library add_part`, and selects the new part; it is off for
  a refused choice (symbol and footprint disagree, a part of that id already in the library, unknown names) and
  without the server, where a line says to start it. Esc closes it.

## 5. Open UI questions

- Keyboard model: ⌘K everywhere, plus `a`/`r` for accept/reject and `j`/`k` to walk change rows?
- Multi-sheet navigation for large designs (100+ parts): a block diagram above the sheets? (Pages are derived: the layout flows each sheet onto pages of the design's paper size (A4, A3 or A2), drawn in a grid on the canvas and printed with ⌘P, or downloaded as one PDF with PDF ⤓ in the schematic toolbar. Sheets remain the user's manual grouping on top of that.)
- 3D view: a third canvas mode in Layout, or a separate workspace?
- How to show a *running* agent turn on the canvas without flicker (preview the dry-run diff progressively vs. show it once).
