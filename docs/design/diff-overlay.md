# Diff overlay

> Package X7 (step 2) of the [roadmap](../ROADMAP.md). Status: design, 2026-12-28; steps 2a to 2f built (the overlay items, `Kernel.compare`, the board's Changes layer and the schematic's marks for a pending changeset, the Compare panel, and the agent's `get_diff`). Step 1
> is built: `diffDesigns` and `formatDesignDiff` (`packages/schema/src/diff.ts`) and `4k7pcb diff a b [--json]`
> (`tools/server/src/diff.ts`, `cli.ts`). This doc covers what is left of X7: the same comparison in the app,
> drawn over the schematic and the board, with a list of the changes linked to the canvas, and the same words
> for the agent.
>
> In short: about half of the story the user meets most often ("what did the agent just change?") is already
> built for the schematic. The new parts are the board layer, removed parts, net changes, and versions other
> than the pending changeset. Much of the data is there already: board positions are in the design, the
> geometric board diff exists (`boardChanges`, behind `get_changes`), and the focus machinery exists
> (`focus.ts`). Six small PRs, at the top end of the roadmap's **M**.

## 1. What exists

**The word diff.** `diffDesigns(a, b)` gives a `DesignDiff`: per section (`boards`, `mates`, `parts`, `nets`,
`constraints`, `spec`, `copper`) a sorted list of `DiffEntry { change: 'added' | 'removed' | 'changed', name,
board?, fields: DiffField[], pinsAdded?, pinsRemoved? }`, plus `name` and `multiBoard`. Parts match by refdes,
nets by name (a renamed net is paired through its id), boards, mates, constraints and spec items by id. Every
value is text: a part's position is the field `position` with `"(12.5, 30) mm"`, its rotation `"90°"`, taken
from a hard `position` constraint or else `BoardSettings.placement.parts` (`placementOf`). The `copper` section
holds only counts per board (drawn and locked tracks and vias, laid connections, via groups, planes, keep-outs,
graphics, holes, cutouts) and "drawn copper edited" when the counts are the same. It never reads the router's
copper (`BoardSettings.copper`, a cache). So `DesignDiff` tells **what** changed. It does not give geometry an
overlay can draw: there are no rectangles, no coordinates as numbers, no schematic positions and no tracks.
Entries carry no machine key either. `name` is the refdes for a part, but for a constraint it is a phrase
(`near C3 – U1`) whose id the sort key held and the entry dropped.

**A second diff, the changeset's.** `computeHunks(base, draft)` (`packages/kernel/src/diff.ts`) builds
the pending proposal (`Kernel.proposal()`, `Proposal.hunks`). Hunks are keyed by entity id, not refdes
(`component:<id>`), cover more (part cards, package defaults, value series, paper, drawing, enclosure, waivers,
reviews), and each carries a `FocusHint` (`refs`, `net`, `sheet`, `board`, `boardRect`, `boardAt`, …) that says
where it sits. `mergeHunks` accepts a subset of them. The two engines overlap in what they list. They differ in
purpose: a hunk is a unit to accept, a `DiffEntry` is a line to read between two files that share no ids.

**A geometric board diff for the agent.** `boardChanges(before, after, name)` (`packages/kernel/src/changes.ts`,
the `get_changes` query, `since: 'last' | 'opened' | 'committed'`) compares two `Look`s of one board, each a
`BoardView` with its copper (`copperWithIds`) and whether that copper is known (`routed`). It lists parts added,
removed, moved, turned or flipped with their poses; tracks and vias added, removed or changed (matched by a
geometric key, then by id); planes; and board findings by code. Each list is capped at 30 (`CHANGES_CAP`). Its
`match` is what a board overlay needs. `Kernel.lookAt(d, id)` gets a `Look` without routing: `routedFor` uses
drawn copper, or the stored router copper when its key matches the placement, and otherwise gives the placement
alone with the copper unknown.

**Versions the app can reach:**

| Version | Where it is | Reachable today |
|---|---|---|
| Pending changeset | `Kernel.committed` against `Kernel.draft` | Yes, in the worker. The proposal's hunks are in `KernelState` |
| Undo history | `Kernel.undoStack`: `{ design, entry }` per commit, in memory only. The History tab lists the entries (`Inspector.svelte`). The file does not keep them ([data-model](data-model.md) §3) | Yes, in the worker, for this session |
| As opened | `Kernel.opened` (what `get_changes since: opened` compares with) | Yes, in the worker |
| Another saved project | `<name>.twd.json` in the projects folder, `disk.loadProject(id)` (`apps/web/src/lib/disk.svelte.ts`), as `App.readSources` reads one for `import_block` and `get_board { project }` | Yes, by id through the server |
| A file elsewhere | Picked or dropped in the tab. Only the projects folder is served | No path yet. `readDesignFile` (`tools/server/src/diff.ts`) checks a design for the CLI only; the tab would use `migrate` (`packages/kernel/src/canonical.ts`) |
| A git revision | The server runs no git (it spawns only the coding agent and the browser: `chat.ts`, `launch.ts`, `claude-bin.ts`) | No. `4k7pcb diff` covers git from the terminal |
| Rev A, errata (L3) | Not built: nothing in the code marks a design as ordered | No |
| An exploration (A6) | Not built | No |

A saved project usually carries its board: placements are stored in the design (`StoredPlacement`), and so is
the router's copper for that placement, on one line per board ([data-model](data-model.md) §3). For an old file
`lookAt` therefore mostly gives the copper too. When it does not, the copper is unknown, and nothing is routed
to fill it in.

**How the canvases draw, and the highlights there are.**

- *Schematic.* `SchematicCanvas.svelte` draws one `SheetView` (`packages/schema/src/results.ts`: `symbols` with
  `componentId`, `refdes`, `bbox`, `pins`, value; wires and labels by net) in mils. It already has a diff
  layer. `App.svelte` turns the proposal's component hunks into `overlays: Record<componentId, 'add' |
  'change'>` (leaving out hunks switched off in `app.hunkOff`). The canvas draws a dashed frame round each such
  symbol (`.ov.add` in `--ok`, `.ov.change` in `--warn`, the frame `box(s)` gives), and a thicker one for the
  hunk under the pointer (`hot`, `app.hoverHunk`). The ◧ button in the pending bar toggles it (`app.showDiff`).
  Removed parts, nets and constraints get no mark. Above that layer sit the selection, the focus frame
  (`focusRefs`, `focusBlock`, `focusPin`) and the picked wire or label.
- *Board.* `BoardCanvas.svelte` draws a `BoardView` in mm: parts with courtyards and poses, tracks, vias,
  zones. Overlays are layers in the layer list (ratsnest, placement, dimensions, current heat map;
  [ui](ui.md) §4). There is **no changeset layer on the board**: the pending bar in `LayoutView.svelte` has
  Accept and Reject and nothing else. Highlights come from a `BoardFocus` (`refs`, `netId`, `trackIds`,
  `viaIds`, `spot`, `area`) that `resolveBoardFocus` (`apps/web/src/lib/focus.ts`) makes from a `FocusHint`.
  The hover and click on a changeset row go through it (`app.hoverFocus`, `app.focusRequest`).
- *The list linked to the canvas* exists for the changeset: `ChangesetCard.svelte` rows hover (`hoverFocus`)
  and click (zoom, switching view, sheet or board and turning its layer on; [ui](ui.md) §3). There is no such
  list for a comparison.

## 2. User stories

1. **"What did the agent just change?"** A changeset is waiting. The card lists it, and the schematic outlines
   added and changed parts. The board shows nothing. A removed decoupling cap is a row with no mark anywhere,
   and the parts the placement moved are invisible until Accept. The user wants to see on the board what moved,
   what is new and what is gone, and on the schematic which nets gained or lost a pin.
2. **"What did that step do?"** A commit in History ("Complete 3V3 buck"), compared with the commit before it
   or with now. Same picture as 1, for something already accepted.
3. **"Compare to rev A."** The user ordered boards from a version they kept: a copy in the projects folder
   (`board-revA.twd.json`) or a file written out of git. They want the current design against it, as a list and
   on the canvas. Until L3 exists, "rev A" means such a file. Once L3 marks a version as ordered, that is one
   more source in the same picker.
4. **"Compare with a file."** A colleague's version, or the same project from another machine. It may not share
   ids with the open design, so parts match by refdes, as the CLI matches them.
5. **Several boards.** Each board shows its own changes. A part moved from *Main* to *Sensor* is a ghost on
   *Main* ("moved to Sensor") and an added mark on *Sensor* ("moved from Main"). Its row says `board Main →
   Sensor`. A changed mate marks its two connectors on their boards. An added board is one row, and its parts
   show as added when that board is open. A removed board is a row only.
6. **The agent.** After a run, or before proposing, the agent wants the same list in words. It already has
   most of this: the transaction result's `diff` and each proposal's hunks, `get_changes` for board geometry
   since it last looked, since opening, or since the commit, and `4k7pcb diff` in a terminal. It lacks the
   word diff of the netlist, the constraints and the spec since opening, or against another project. That is
   text, and one query gives it (§3, Agent). It does not need the overlay as a picture: `get_changes` gives the
   same facts as numbers, which it reads better.

## 3. Design

### Which pairs, and which side is drawn

The canvas always draws the **newer** design, `b`: the working copy, or the current design. The older one,
`a`, adds marks: ghosts where something was. Editing goes on while a comparison is open. `b` changes and the
overlay is worked out again.

First, the pairs that need no I/O, then files:

1. **Pending changeset:** `a = committed`, `b = draft`. This replaces the `overlays` record in `App.svelte`.
2. **History step:** `a` = the design before commit *n*, `b` = now (or the design after *n*: "what did this
   step do"). The designs come from `undoStack`.
3. **As opened:** `a = opened`, `b` = now ("everything this session").
4. **Another project or a file:** `a` = the file, `b` = now. A project in the folder is read through the
   server. A file is picked or dropped and read in the tab. Both go through `migrate`, so a format the app
   cannot read is refused with its message.

Not now: git revisions (open question 5), L3 revisions (not built), explorations (not built).

While a changeset is pending, only it is shown. A comparison that is open pauses, says so on its bar, and comes
back after Accept or Reject (open question 9).

### What `diffDesigns` gains

One field: `DiffEntry.key`, the key the entry was matched on (a part's refdes, a net's name or id, a board's,
mate's, constraint's or spec item's id). It is unique within its section, so a list row and its marks on the
canvas can find each other. A constraint row, whose `name` is not unique, needs it most. Nothing else changes.
Positions stay text in `fields`, and `--json` only gains a field. The overlay does **not** parse `fields`. It
reads coordinates from the two designs' own views, which have them as numbers.

### The overlay items

A pure function in the kernel, `diffoverlay.ts` (new, beside `packages/kernel/src/changes.ts`):

```ts
type Mark = 'added' | 'removed' | 'changed' | 'moved';
interface OverlayItem {
  /** The list row it belongs to: "<section>:<key>" (DiffEntry.key). */
  row: string;
  mark: Mark;
  view: 'schematic' | 'board';
  /** Board id (board items) or sheet id (schematic items) of the design drawn, b. */
  board?: string;
  sheet?: string;
  shape:
    | { t: 'frame'; rect: Rect; rot?: number }          // a symbol's frame (mils), a part's courtyard (mm), in b
    | { t: 'ghost'; rect: Rect; rot?: number }          // where it stood in a: removed, or the old place of a move
    | { t: 'arrow'; from: Point; to: Point }            // a move, old centre to new
    | { t: 'pin'; at: Point; joined: boolean }          // a pin that joined (true) or left a changed net
    | { t: 'net'; netId: string }                       // a net of b: the canvas lights its own wires/copper
    | { t: 'track'; pts: number[]; width: number; layer: CopperLayer }
    | { t: 'via'; x: number; y: number; d: number };
  /** Short text by the mark: "10k → 4k7", "moved to Sensor". */
  label?: string;
}
interface Side { design: Design; sheets: SheetView[]; boards: Map<string, Look> }
interface DiffOverlay { items: OverlayItem[]; copperUnknown: string[]; collapsed: { board: string; tracks: number; vias: number }[] }
export function diffOverlay(diff: DesignDiff, a: Side, b: Side): DiffOverlay;
```

From the entries:

- **Part added:** a frame on its symbol(s) and on its courtyard. **Removed:** a ghost of its frame from `a`'s
  sheet and of its courtyard from `a`'s board, where `a` has that sheet or board. **Changed value or part:**
  a frame with the label `from → to`. **Moved, turned, flipped** (on the board only): a frame where it is
  now, a ghost where it was, and an arrow between them. Poses come from the `BoardPart`s of both `Look`s, and
  matching is by refdes, as `boardChanges` does it. **Board changed** (field `board`): a ghost on the old
  board, a frame on the new one, each labelled with the other board's name.
- **Net changed:** the net lit in the changed colour on both canvases (`net`), plus a `pin` mark on each pin
  that joined or left. A pin that left belongs to a part that is still there, so its pin position is known in
  `b`. A pin of a removed part gets no mark: the ghost of its part says enough. **Net added:** lit as added.
  **Net removed:** a row only.
- **Mate changed:** a frame on both connectors, each on its own board. **Constraint** (`position`, `near`,
  `room`, `layer`): a frame on the parts it names, or the room's rectangle on the board. The rest (spec, the
  design's name, copper counts) appear in the list only.
- **Copper**, per board, only where both `Look`s have it (`routed`): tracks and vias matched by `boardChanges`'
  `match` (exported from `changes.ts`, not copied), each added one drawn as added, each removed one as a ghost,
  each changed one as changed. A board whose copper is unknown on either side goes into `copperUnknown`, and its
  list row says "copper not known for <version>: route it there to compare". Nothing is routed for an overlay.

Rules on the schematic: symbol moves are not marked. The drawing is the kernel's and reflows with every edit,
so a moved symbol tells the user nothing (open question 3). A ghost is drawn on the sheet of the same id at the
position `a`'s `SheetView` gave it, even if its neighbours have moved since.

### Visual language

The colours the changeset already uses: added `--ok`, changed `--warn`, removed `--err` (`.gl.add`, `.gl.change`,
`.gl.remove` in `app.css`; `.ov.add`, `.ov.change` in `SchematicCanvas.svelte`):

| Mark | Schematic | Board |
|---|---|---|
| Added | Dashed frame, green, light fill (as now) | Courtyard outlined green, light fill; added tracks and vias green, over the copper |
| Removed | Ghost: the old frame dashed red, no fill, refdes in it | Ghost courtyard dashed red at its old place; removed tracks thin dashed red |
| Changed | Dashed frame, amber (as now), label `10k → 4k7` beside the value | Courtyard outlined amber, the label in the hover card |
| Moved | (not marked) | Amber frame at the new place, faint dashed ghost at the old, thin arrow between |
| Net | Wires and labels in amber; joined pins ringed green, left pins ringed red | Tracks of the net in amber (the selected net's glow shape, `trackShape.ts`, in amber); pads that joined or left ringed |

The row under the pointer thickens its marks (`hot`, as now). The overlay sits under the selection and the
focus frame, so a click still shows what is selected. On the board it is a layer in the layer list,
**Changes**. It comes on by itself when a changeset arrives or a comparison opens, and the user's switch holds
for the session, as the heat map's does ([ui](ui.md) §4). On the schematic the ◧ button keeps toggling it.

### The list, linked to the canvas

For a changeset the list stays the changeset card. Its hunks are what Accept works on. Its hover and click now
also reach the board marks, because the overlay's rows map to hunks: a component hunk's `entityId` gives the
refdes in the draft, and from it the row `parts:<refdes>`. A hunk switched off hides its items. As built
(2c): `compare('pending')` also returns `hunks`, row → hunk id, from `rowHunks` in `diffoverlay.ts`, which
pairs them through both designs (a removed part's id is only in the committed one): a part's row goes with
its `component:` hunk, else its board's settings hunk (a stored pose); a net's with its `net:` hunk (a net
whose pins alone changed has none: its parts' hunks carry that); copper with its board's settings hunk
(drawn copper); boards, mates, constraints by id. A row with no hunk (a part the placer moved, routed
copper) stays whatever is switched off. On the board, a changed part's label shows beside its frame while
its row is hovered, not in the hover card, which is the net's.

As built (2d): the schematic's `overlays` record is gone; `schematicLayer` (`apps/web/src/lib/diffLayer.ts`)
draws the shown sheet's items, and also frames a part whose `component:` hunk the word diff draws nothing
for on the schematic (a pin moved to another net, another board or sheet, a calc behind an unchanged
value), so the card's part rows keep their marks. The card's hover names the hunk by its id
(`component:<id>`; it was the entity id), so both canvases thicken a hovered hunk's marks. A changed
value's label stands under the part's value at all times, not only on hover. The frames stay in the
agent's schematic pictures, as the old frames were; ghosts, labels, pins and the net glow are left out.

For a comparison, a **Compare** panel: one section per `DesignDiff` section, and one row per entry, split as
`formatDesignDiff` writes it (mark, name, `[board]`, details). A new `diffRows(diff)` in `diff.ts` gives the
rows, and `formatDesignDiff` joins them, so the CLI text and the panel cannot drift apart. Hover lights the
row's items. A click zooms to them: through a `FocusHint` (refs, net, board, sheet) via `focus.ts` where the
entity is in `b`, and otherwise to the bounding box of its ghost items. A row with no item (spec, name, copper
counts) does nothing on the canvas. Where it opens: the History tab gets **Compare** on each row ("with now")
and, at the top, **Compare with…** (the projects in the folder, or a file). The panel takes the Inspector
column on the schematic and the drawer on the board. A slim bar on the canvas, like the pending bar, says what
is compared with what and has **Close**.

As built (2e): the panel (`ComparePanel.svelte`) sits at the top of the History tab and of the Layout
drawer; its pure parts are in `apps/web/src/lib/compare.ts`. **Compare with…** also offers the design
as opened. The open comparison and its result live in `AppState` (`comparing`, `compared`), worked out
again on each refresh of the kernel's state while no changeset is pending; the canvases take the
changeset's comparison while one is pending and this one otherwise, through the same `diffLayer` and
`schematicLayer`. A removed part's click zooms through a new `FocusHint.sheetRect` on the schematic (the
hint had no schematic rectangle) and `boardRect` on the board. The row under the pointer goes through
`hoverHunk`, as a hunk does. A file is picked with the file picker; dropping one is not built.

### Where it runs, and big boards

All of it runs in the kernel worker: `Kernel.compare(against)` builds both `Side`s, runs `diffDesigns` and
`diffOverlay`, and posts back `{ diff, rows, overlay }`. That is a few kilobytes of rectangles and points, not
two views. `against` is `'pending'`, `'opened'`, `{ history: id, step? }` (a `HistoryEntry` id; `step`: the
design after that commit instead of now) or `{ file: text }` (a saved project's text, read as `list_blocks`
reads a project and migrated). A file it cannot read gives `{ error }` with the reason, `migrate`'s own for a
format it does not read; the last file read is kept, so asking again lays nothing out. The cost is in the views
of `a`:

- `a` = the committed design: its sheet views and placement are usually still in the memos (`viewOf`,
  `placedOf`, `Memo` in `derive.ts`), as it was on screen before the agent started.
- A history step or a file: one schematic layout and one placement per board, as opening that project costs,
  plus `routedFor`'s layout of the stored copper. It runs once per comparison and is kept. On the largest golden
  design (mixed-board, 29 parts) a comparison with a saved copy takes about 27 ms (`compare.test.ts`).
- The overlay is computed only while it is shown (Changes layer on, or ◧). For a changeset it is recomputed
  when the proposal changes, not on every refresh of the canvas.
- `diffDesigns` is linear in the design and `match` works through maps. The segment's boards (about 300 parts)
  stay small. A board where more than 500 tracks and vias changed (re-routed from scratch) is not drawn track by
  track: its changed nets are lit instead, and `collapsed` gives the counts for its row ("copper: 1 240 tracks
  and 310 vias laid again"). The canvas draws one item per part, and the parts of a full re-placement (300
  frames, ghosts and arrows) are drawn as they are.

### Agent

`design_query get_diff { against: 'opened' | 'committed' | { history: n, step? } | { project: id }, json?: boolean }`
returns `formatDesignDiff`'s text (or the `DesignDiff`), with the board copper as `get_changes` reports it
where the agent wants geometry. It is a kernel query, so MCP and the in-app agent get it alike (the tab runs
`design_query`). The guide gets one line: before `propose`, `get_diff` checks that the
change is what was asked. No picture: `get_board_image` gets no diff overlay in X7 (open question 6).

As built (2f): the kernel's `diffAnswer` takes the pair of designs from `comparePair`, as `compare` does
(`committed` is `compare`'s `'pending'`, `{ project }` is read from the query's `sources` and compared like
`{ file }`), and runs only `diffDesigns`: no overlay is laid out for words. With nothing different it answers
"No differences: the design is the same as then." (not `formatDesignDiff`'s "No changes."). An unknown history
step is refused with the session's steps as `id: summary`, since the agent has no list of them otherwise.
The guide line names `opened` (what the agent changed since the design was opened) rather than `committed`.
`get_diff` is kept from reviewers (`REVIEW_QUERY_EXCLUDED`): its answer depends on the session, so it cannot be
evidence another run replays.

## 4. Open questions for the owner

1. **One diff engine or two?** `computeHunks` and `diffDesigns` both list parts, nets, constraints, spec,
   mates and boards. Proposed: keep both. Hunks are the unit of Accept, keyed by id, and cover what files do not
   carry (drawing, waivers, reviews). `DesignDiff` is words between versions that may share no ids. The overlay
   is built on `DesignDiff` and the two designs, and the card stays on hunks. Reconsider with L3.
2. **Match by refdes or by id?** Proposed: by refdes, as `diffDesigns` matches. A part renumbered in a changeset
   then shows as removed and added on the canvas while the card says `R5 → R7`. That is rare and still true.
3. **Mark symbol moves on the schematic?** Proposed: no. The kernel draws the schematic, and a move there is not
   a change to the circuit. Board moves are marked.
4. **Copper that is not known on one side:** route it for the overlay? Proposed: no. The row says the copper is
   unknown, and routing an old version in the background costs minutes for a picture.
5. **Git in the app** (pick a commit of the project file)? Proposed: no. The server runs no git. The user writes
   the old version out (`git show v1:board.twd.json > board-revA.twd.json`) or uses `4k7pcb diff`, which can
   also serve as git's `diff.<driver>.textconv`. L3's revisions replace this.
6. **A diff picture for the agent** (`get_board_image overlay: "changes"`)? Proposed: not in X7. `get_changes`
   and `get_diff` give the facts as text. A picture can follow if the eval shows the agent misreading moves.
7. **Draw the old version with ghosts of the new** (a toggle that swaps the sides)? Proposed: no. The current
   design is the one to edit and click.
8. **Parts' 3D positions and the assembly view** (mates as stacked boards)? Proposed: not in X7. Marks on the 2D
   boards only.
9. **A comparison and a changeset at once?** Proposed: the changeset wins. The comparison pauses, says so, and
   comes back after Accept or Reject.

## 5. Pull requests

Each with its CHANGELOG entry where the user sees it, the docs it changes ([ui](ui.md), [ops-api](ops-api.md),
[ai-loop](ai-loop.md)), and `npm run verify`.

| Step | What | Files | Tests | Done when |
|---|---|---|---|---|
| 2a | `DiffEntry.key`; `diffOverlay(diff, a, b)` as a pure function; `match` exported from `changes.ts` | `schema` `diff.ts`; `kernel` `diffoverlay.ts`, `changes.ts`, `index.ts` | schema: every entry has a key, unique in its section; the CLI text unchanged. kernel (`diffoverlay.test.ts`, designs built in the test, views from `viewOf`/`placedOf`/`lookAt`): a part added, removed (ghost from `a`), moved, turned and flipped (frame, ghost, arrow), value changed (label); a net that gained and lost a pin (pin marks at `b`'s pin positions); drawn tracks and vias added and removed; copper unknown on one side lands in `copperUnknown`; two boards with a part moved between them (ghost on one, frame on the other, labels); a changed mate frames both connectors; an empty diff gives no items; a board with every track changed collapses | Given two designs, the items the canvas will draw come out of a unit test, without a browser |
| 2b | `Kernel.compare(against)` for pending, a history step, as opened, a design as text; the worker posts `{ diff, rows, overlay }`; `diffRows` | `kernel` `kernel.ts`; `schema` `diff.ts`; `apps/web` `kernel.worker.ts`, `app.svelte.ts` | kernel: `compare('pending')` equals `diffOverlay(diffDesigns(committed, draft), …)`; a history step; a file of format 2 against a design of format 3; text that is not a design, or an old format, refused with `migrate`'s message; the time for the largest golden design noted in the test. schema: `formatDesignDiff` is `diffRows` joined | The app can ask the worker for a comparison against each source |
| 2c | Board: the **Changes** layer, fed by the pending changeset (respecting switched-off hunks) | `BoardCanvas.svelte`, `LayoutView.svelte`, `diffLayer.ts` (new, `apps/web/src/lib`); ui.md §4 | `diffLayer.test.ts` (`apps/web/test`): items to the shown board's shapes, a switched-off hunk hides its items, the hover row thickens, other boards' items left out | A changeset's moved, added and removed parts and its copper show on the board before Accept |
| 2d | Schematic: removed ghosts, net and pin marks and value labels, replacing `overlays` in `App.svelte` | `SchematicCanvas.svelte`, `App.svelte`, `diffLayer.ts`; ui.md §3 | `diffLayer.test.ts`: items to the shown sheet's shapes, ghosts only on their sheet, hunk off and hover as on the board | A removed part and a net that lost a pin are visible on the schematic in a changeset |
| 2e | The Compare panel: History → **Compare**, **Compare with…** a project or a file; rows linked to the canvas; the bar with Close; paused while a changeset is pending | `Inspector.svelte`, `ComparePanel.svelte`, `compare.ts` (new, `apps/web/src/lib`), `app.svelte.ts`, `disk.svelte.ts`; ui.md | `compare.test.ts`: rows to focus hints (an entity in `b` gives refs or net or board, a removed one gives its ghosts' box, a spec row gives none); a project read through a fake server; a file refused with its reason; no server leaves only history and file; the pause and resume around a changeset | "Compare to rev A" works with a saved copy: list, marks, click to zoom, on both boards of a two-board design |
| 2f | The agent: `design_query get_diff`; a guide line | `schema` `ops.ts`, `guide.ts`; `kernel` `kernel.ts`; ops-api.md, ai-loop.md | kernel: `get_diff` against committed, opened, a history step and a project in `sources` gives `formatDesignDiff`'s text, and `json` the `DesignDiff`; an unknown project refused with candidates | The agent states in words what it changed since the design was opened |

2a and 2b are useful without UI and are tested without a browser. 2c alone closes the board gap of story 1, and
2c and 2d together finish story 1 on both canvases. 2e brings stories 2 to 5, and the X7 row is done after it.
2f is small and can come at any time after 2b.

**Size.** Six PRs, each of the usual size: **M**, at its top. Nothing here makes it bigger than M. The positions
are in the designs, the board diff exists (`boardChanges`), and so do the highlight and focus machinery
(`focus.ts`, the changeset card, the schematic's `.ov` layer). Two facts keep it small, and the doc depends on
them: no routing for the old version (open question 4), and no git (open question 5). Either one would add a
package of its own.

**Overlap with what is built.** The changeset's schematic marks and its linked list already exist. 2c and 2d
extend them and do not build them a second time. 2d removes the `overlays` record rather than adding a second
schematic diff layer. `get_changes` already gives the agent the board half of `get_diff`. 2f adds only the
words.
