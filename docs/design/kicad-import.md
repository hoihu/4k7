# KiCad import

> Package X3 (step 3) of the [roadmap](../ROADMAP.md). Status: steps 3a to 3h built, 2026-12-28. Steps 1 and 2 are built:
> the readers `parseKicadMod`/`crossCheckKicadMod` (`packages/parts/src/kicad-mod.ts`) and
> `parseKicadSym`/`kicadSymbol`/`kicadSymPins`/`crossCheckKicadSym` (`packages/parts/src/kicad-sym.ts`). This
> doc is about what is left: finding the user's KiCad libraries or taking a file, and getting a KiCad
> footprint or symbol into a part card from the CLI/MCP, the in-app agent and the UI, with the cross-check
> findings shown. Step 3a is built: `use_kicad_footprint` with `text` (`useKicadFootprint`,
> `packages/kernel/src/partops.ts`) and `PartCard.kicad.footprint`. Step 3b is built: `LIB.KICAD_FOOTPRINT`
> (`kicadChecks`, `packages/kernel/src/checks.ts`) and the source line in the Parts view. So is
> 3c: finding and reading the libraries in the server (`discoverKicad`, `resolveFootprint`,
> `readKicadFile`, `readFootprint` in `tools/server/src/kicad.ts`), the routes `/api/kicad/libraries` and
> `/api/kicad/file` (`tools/server/src/storage.ts`), and `footprint: "<Lib>:<Name>"` read through
> `App.readSources` into `sources.kicad`. So is 3d: the `kicad_library` tool (`libraries`, `search`, `show`;
`apps/web/src/lib/kicadLibrary.ts`), `/api/kicad/search` (`searchFootprints`) and `kicadFootprintVerdict`
(`partops.ts`), the op's check without the op. So is 3e: the Parts view's **Use KiCad footprint…** dialog
(`KicadFootprintDialog.svelte`, `apps/web/src/lib/kicadDialog.ts`, [ui](ui.md) §4a). So is 3f-1, the agent's half of
story 2: `kicadPartCard` and `cutKicadSymbol` (`packages/parts/src/kicad-part.ts`), `readSymbol` and
`/api/kicad/symbol`, and `kicad_library add_part`. So is 3f-2, its UI half: Parts → **+ Import** → **From
KiCad…** (`KicadPartDialog.svelte`, `apps/web/src/lib/kicadPartDialog.ts`, [ui](ui.md) §4a), which checks and adds
through add_part's own `prepareKicadPart` / `addKicadPart` (`kicadLibrary.ts`). So is 3g: `searchSymbols` (symbol
names scanned from each `.kicad_sym`, cached per file), `/api/kicad/search?kind=symbol` and `kicad_library search
kind: "symbol"`. So is 3g-2: the From KiCad dialog suggests symbols through that search as the lib id is typed
(`suggestSymbols` in `kicadPartDialog.ts`). So is 3h: Settings → **KiCad libraries** (`KicadSection.svelte`, its
logic in `apps/web/src/lib/kicadSettings.ts`) lists the libraries found and skipped.

## 1. What exists

**Part cards.** `PartCard` (`packages/schema/src/part.ts`) has `pins`, `package`, `packageInfo`
(`PackageInfo`, `packages/schema/src/ingest.ts`: family and dimensions, or explicit `pads` with
`pads_view`), `symbolLayout`/`customSymbol`, `units`, `datasheet` and `provenance` (`source: 'builtin' |
'datasheet' | 'user'`, `document` = `sha256:<hash>` of the imported PDF). There is no field that says a
footprint came from anywhere but the datasheet. A design keeps its own copy of every card it uses in
`Design.parts` (copied on `add_part`, `packages/kernel/src/netops.ts`; `cardOf` in `doc.ts` falls back to
the built-in library). There is one card per part id for the whole design, whatever board its components
are on.

**Making a card.** Only the datasheet import makes one: Parts → **+ Import** (`Parts.svelte`) or the
agent's `import_part` (`ImportPartInput`, `packages/schema/src/tools.ts`; `apps/web/src/lib/importPart.ts`).
The server extracts the PDF and runs two Claude Code passes (`tools/server/src/chat.ts`,
[part-ingest](part-ingest.md) §0); the tab checks each draft with `draftToCard`
(`packages/parts/src/ingest.ts`), and disagreements wait for review (`pending_import`). The card is saved
to `~/.4k7/library` through the server (`saveLibraryPart`, `apps/web/src/lib/files.ts`;
`tools/server/src/storage.ts`) and registered with the kernel (`IngestState.#store`,
`apps/web/src/lib/ingest.svelte.ts`). This is outside the kernel: no transaction, no undo.

**Changing a card.** The library ops in `packages/kernel/src/partops.ts` ([ops-api](ops-api.md) §2,
Library) change the design's copy through a component (`ref`): `set_footprint` (explicit pads, mirrored
once from a bottom view by `toTopView`, checked by `footprintFor`), `edit_pads`, `set_symbol`,
`set_pin_descriptions`, `set_polarity`, `set_mating`, `rename_part`. Each applies to every component of
the part, on every board; `set_footprint` and `edit_pads` refuse a `generic:` card shared by several
components (`FOOTPRINT_INVALID`). They are ordinary edit ops: the agent's sit in the working copy until
the user accepts the proposal, the user's are committed at once, and undo restores the whole design
(`Kernel.undoStack`, `packages/kernel/src/kernel.ts`). When the design is written (`App.persist`) or
opened, `IngestState.adoptParts` copies explicit pads, a custom symbol layout and given pin text from the
design's card back to the user's library part (a built-in part keeps them in the design only).

**Reading files for an op.** The kernel touches no disk. `import_block`/`import_board`
(`packages/kernel/src/importops.ts`) name a stored project; the app reads it before the transaction
(`App.readSources`, `apps/web/src/lib/app.svelte.ts`, only ids the projects folder lists) and hands it to
`Kernel.transact` as `sources`. The app has no file system of its own: everything on disk goes through the
local server over HTTP with the access key (`apps/web/src/lib/disk.svelte.ts`). MCP tools are listed by
the server (`tools/server/src/mcp.ts`) and relayed to the open tab, which runs them.

**The KiCad readers.** `parseKicadMod` gives a `PackageInfo` with explicit top-view pads (origin moved to
the body centre), the `Footprint`, a courtyard, `mountingHoles` (holes without a pin) and `notes`;
`crossCheckKicadMod(mod, { pins, package })` reports a missing pad for a pin and extra pads (errors when
the counts differ), and against the datasheet's package a pad more than 0.25 mm off (error), of another
size (warning) or another hole (error), `KICAD_TOLERANCE`. `parseKicadSym` reads a library;
`kicadSymPins` gives a card's `PartPin[]`; `crossCheckKicadSym` reports pins missing (error), extra or
renamed (warnings). Both return `IngestIssue`s and never throw. Nothing calls them yet.

## 2. User stories

1. **"Use KiCad's footprint for this part."** U3 was imported from its datasheet; the user trusts KiCad's
   `Package_DFN_QFN:QFN-24-1EP_4x4mm_P0.5mm_EP2.6x2.6mm`. They (or the agent) pick it; 4k7 holds it against
   U3's pins and the datasheet's package and either takes it, saying what differs, or refuses with the
   pads that disagree.
2. **"Add this part from my KiCad library."** A connector or a part the user has drawn in KiCad before: its
   symbol gives the pins, its `Footprint` property the footprint; both checked against each other.
3. **A file dropped in.** A `.kicad_mod` or `.kicad_sym` from a maker's website or a colleague, not in
   any library: the same as 1 or 2, from the file.
4. **Done-when of X3** ([roadmap](../ROADMAP.md) §5): "Use KiCad's footprint for this part" works and a
   pad that disagrees with the datasheet is flagged.

## 3. Design

### Where the libraries are

Read by the server (`tools/server/src/kicad.ts`), never by the kernel or the tab: `discoverKicad` is a
pure function of (platform, env, home, files), the file system passed in as a view. For each KiCad
version 10, 9, 8, 7, 6 (newest first; the first config dir found wins, the others are listed):

| | User config dir (`<ver>` = `10.0` …) | Stock libraries (`<stock>`) | Documents (`3rdparty`) |
|---|---|---|---|
| Linux | `$XDG_CONFIG_HOME/kicad/<ver>` or `~/.config/kicad/<ver>`; Flatpak `~/.var/app/org.kicad.KiCad/config/kicad/<ver>` | `/usr/share/kicad/{footprints,symbols}`, `/usr/local/share/kicad/…`, Flatpak `/var/lib/flatpak/app/org.kicad.KiCad/current/active/files/share/kicad/…` or the same under `~/.local/share/flatpak` | `$XDG_DATA_HOME/kicad/<ver>` or `~/.local/share/kicad/<ver>`; Flatpak `~/.var/app/org.kicad.KiCad/data/kicad/<ver>` |
| macOS | `~/Library/Preferences/kicad/<ver>` | `/Applications/KiCad/KiCad.app/Contents/SharedSupport/{footprints,symbols}` | `~/Documents/KiCad/<ver>` |
| Windows | `%APPDATA%\kicad\<ver>` | `C:\Program Files\KiCad\<ver>\share\kicad\{footprints,symbols}` | `~\Documents\KiCad\<ver>` |

Checked against KiCad's source at tag `10.0.0` (`common/paths.cpp`, `libs/kiplatform/os/*/environment.*`,
`common/env_vars.cpp`, `common/common.cpp`, `common/libraries/library_table_parser.cpp`,
`library_manager.cpp`), which corrected this table: on Linux KiCad's "documents" dir, and so the default
`KICAD<n>_3RD_PARTY`, is the XDG data dir, not `~/Documents`; `KICAD_CONFIG_HOME` replaces the config dir
(`<ver>` still appended) and `KICAD_DOCUMENTS_HOME` the documents dir. The Linux stock dir is the build's
`KICAD_LIBRARY_DATA`; the paths listed are the distributions' and the Flatpak's, not from KiCad's source.

The config dir holds `fp-lib-table` and `sym-lib-table` (the user's global tables: `(fp_lib_table
(version 7) (lib (name …) (type "KiCad") (uri …) (options …) (descr …) (disabled) (hidden)) …)`) and
`kicad_common.json`, whose `environment.vars` holds the user's overrides of `KICAD<n>_FOOTPRINT_DIR`,
`KICAD<n>_SYMBOL_DIR`, `KICAD<n>_3RD_PARTY` and their own variables. A `${VAR}` or `$(VAR)` in a `uri` is
taken from the process environment, then `kicad_common.json`, then the version's default
(`<stock>/footprints`, `<stock>/symbols`, `<stock>/template`, `<documents>/3rdparty`); an older version's
`KICAD<m>_FOOTPRINT_DIR`, `_SYMBOL_DIR` or `_3RD_PARTY` left in a table stands for the current one's, as in
KiCad. A row of `type "Table"` names another table (KiCad 10 writes a new global table as one such row
pointing at `<stock>/template/fp-lib-table`); it is followed, a relative `uri` relative to the table
naming it, each table read once. Entries of another `type` (KiCad 5's `Legacy` `.lib`, other plugins),
`disabled` ones, `${KIPRJMOD}` ones, an unset variable, a relative or missing path and a second library of
one name are listed as skipped with the reason; `(hidden)` is ignored. Without a table of a kind (KiCad
installed, never started) its stock dir is read as it is, one library per `.pretty` dir or `.kicad_sym`
file; a table that does not parse is reported, and nothing is guessed in its place. Not read: libraries
KiCad's plugin manager adds by itself from `3rdparty` without a table row (`m_PcmLibAutoAdd`).

A library is named as KiCad names it, and a footprint or symbol as `<Library>:<Name>` (KiCad's lib id,
the form a symbol's `Footprint` property uses); `resolveFootprint` gives `<lib>.pretty/<Name>.kicad_mod`, or
an error with the closest library or footprint names. `readKicadFile` reads only a `.kicad_mod` directly in
a found `.pretty` dir or a found `.kicad_sym` file: a relative path, one with `..`, another extension or a
file anywhere else is refused before anything is read (the path is normalised as a string; Windows paths
compare without case), as `readSources` reads only listed projects. On the disk (`diskFiles`) symlinks are
then resolved (`realpath`) and the file they lead to must be in a found library too, compared with the
libraries' resolved paths: a `.kicad_mod` link in a `.pretty` dir to a file elsewhere is refused, a library
dir that is itself a link is read. A symbol is read by `<Library>:<Symbol>` (`readSymbol`): the `.kicad_sym`
library of that name, read by `readKicadFile` as above, with only that symbol (its name exact, else ignoring
case) and the ones it derives from (`extends`) cut out of it as a library file of their own (`cutKicadSymbol`,
the text as it is), as a stock library holds hundreds; an unknown library or symbol gives the closest names.

**Browser and CLI.** The tab cannot read the disk; it asks the server (`/api/kicad/libraries`: what
`discoverKicad` found; `/api/kicad/file?id=<Lib>:<Name>`: `{ text, path }` or `{ error, candidates }`;
`/api/kicad/symbol?id=<Lib>:<Symbol>`: `{ text, path, name }`, the cut symbol, or `{ error, candidates }`;
`/api/kicad/search?q=<words>&limit=<n>`: the footprints whose lib id holds every word, case ignored, the name
equal to the query first, then starting with it, then by lib id, at most `limit` (default 50, at most 200)
with the total, from the file names only; with `&kind=symbol` the symbols the same way, in `symbols` (`searchSymbols`:
each `.kicad_sym` read by `readKicadFile` and scanned for its top-level `(symbol "Name"` entries, not parsed, leaving
out units `Name_1_1` and power symbols; the names kept in the server's memory per file by path, mtime and size, so
a second search reads only the libraries changed since); all with the access key, in `tools/server/src/storage.ts`). The libraries are
looked for again on each request, so a library added in KiCad is found without restarting the server. Where the server is not connected, only a
file picked or dropped in works (its text read in the tab). An external agent over MCP runs on the same
computer: it names a `<Library>:<Name>` (read by the server) or, for a file elsewhere, passes the text it
read itself.

### Data model

A card gains where its footprint and symbol came from (`packages/schema/src/part.ts`, and
[data-model](data-model.md)):

```ts
interface KicadSource {
  /** "<Library>:<Name>" where it came from a found library; the file name where it was a file. */
  from: string;
  /** Hash of the file's text ("fnv1a:<hex>", the kernel's FNV-1a): a library file changed since is noticed. */
  hash: string;
  /** What the cross-check found when it was taken, and the reason given for taking it anyway. */
  issues: IngestIssue[];
  accepted?: string;
  /** use_kicad_footprint only: the package it replaced (the datasheet's), so the check can run again. */
  was?: PackageInfo;
}
PartCard.kicad?: { footprint?: KicadSource; symbol?: KicadSource };
```

(Built in 3a: `footprint`; `symbol` in 3f-1, set by `add_part` only, its `issues` the symbol reader's notes. A file given as `text` is recorded as
`<footprint name>.kicad_mod`, as the op has no file name.)

`packageInfo` becomes the KiCad one (`parseKicadMod`'s, `family: 'other'` with explicit pads, keeping
the card's `height_mm` and `mating`, which a `.kicad_mod` does not give), so the
board, DRC, BOM, pick-and-place, STEP and the KiCad export use it unchanged. A card made from a KiCad
symbol (story 2) has `provenance.source: 'kicad'` (new value) and `datasheet` from the symbol's
`Datasheet` property. The Parts view and `get_part` show "Footprint from KiCad:
`<from>`" with the issues and the reason. `adoptParts` copies `kicad` back to the library part with the
pads. `LIBRARY_FORMAT_VERSION` stays 1: both fields are optional.

### The op

`use_kicad_footprint` (Library group, `packages/schema/src/ops.ts`, `packages/kernel/src/partops.ts`):

```jsonc
{ "op": "use_kicad_footprint", "ref": "U3",                     // or "part": "ti:TPS54331DR"
  "footprint": "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",          // or "text": "(footprint …)"
  "accept": "datasheet p. 31 land pattern is KiCad's; the drawing on p. 30 is the package, not the land" }
```

- `ref` or `part` (a part id the design carries; the UI acts on a card, not a component). `footprint` is
  read by the app into `sources.kicad[<lib id>]` before the transaction, like `import_block`'s project;
  `text` is the file itself; exactly one of the two. Unknown names are refused with `KICAD_UNKNOWN` and the
  closest names of that library as `candidates`; so is a lib id where no server read it (the app alone in
  a browser), saying to pass the text or connect the server. The card records the lib id as `from`.
- It parses (`KICAD_INVALID` with the reader's reason), then runs `crossCheckKicadMod` against the card's
  pins and the datasheet's package: `kicad.footprint.was` if the card has one, else `packageInfo` (the
  import's, or what `set_footprint` gave), else the standard package of `package` if there is one.
- **Errors refuse** (`KICAD_MISMATCH`, every issue in the message, the pads as `candidates`). A pad that
  disagrees with the datasheet (position, drill) is refused unless `accept` gives a reason: KiCad may be
  right and the extraction wrong, and someone has to have looked. Pin errors (no pad for a pin, pads for
  pins the part lacks) are refused even with `accept`: that footprint is for another variant, or the pin
  numbers are wrong; the message says to fix the pins or pick another footprint.
- **Warnings apply** and are listed in the effect and kept in `issues` (pad size, extra pads of one pin).
  So are the reader's `notes` and what does not carry over: mounting holes without a pin and a courtyard
  that is not centred (`PackageInfo` has no field for either; open question 3).
- A `generic:` card shared by components is refused as `set_footprint` refuses it.
- It is a normal edit op: dry run, the agent's working copy, propose, undo. Rejecting the proposal leaves
  card and library as they were; once committed and saved, `adoptParts` puts it in the library part.

**The finding.** `LIB.KICAD_FOOTPRINT` (`info`, `packages/kernel/src/checks.ts`), one per card whose
`kicad.footprint` was taken with `accept`, on the components using it (with their boards on a design of
several): the KiCad footprint, the disagreements and the reason, so the flag stays visible after the op
and in a review. A card no component uses has none; a clean footprint has none. `get_part` returns the
card with its `kicad` source. (Not built: a changed library file (hash) adding a line to it, which needs
the libraries read, 3c; nothing re-reads it by itself.)

A symbol needs no op of its own for story 1: 4k7 draws its symbols, and pins come from the datasheet.
Story 2 makes a new card, which is a library action and not a design op (below).

### Tools and guide

- `design_edit` carries `use_kicad_footprint`: enough for story 1 from the CLI, the in-app agent and MCP.
- `kicad_library` (new tool, `packages/schema/src/tools.ts`, run in the tab by `kicadLibraryTool`, read by
  the server; built in 3d for footprints): `libraries` (found, skipped, version), `search { text, limit }`
  (lib ids, default 25, at most 100; names only, as reading every file of the stock libraries for its
  description and pad count is too slow), `show { footprint, against?: <ref or part> }` (the pads, body and
  courtyard and, with `against`, `kicadFootprintVerdict`: the same `checkKicadFootprint` the op runs, with
  what the op would do, on the working copy and changing nothing). Without the server each action says to
  connect it or to pass the file to `use_kicad_footprint` as text (a file's text is checked there with
  `dry_run`). `libraries` lists the symbol libraries too. `search { kind: "symbol" }` (built in 3g) finds symbols
by words of their lib id, for `add_part`. Symbols in `show` are not built.
- `add_part { symbol | text (+ name), footprint | footprint_text }` (built in 3f-1, `kicadPartCard` in
  `packages/parts/src/kicad-part.ts`) makes a card from `kicadSymPins` (id `kicad:<Symbol>`, `refPrefix`
  from the symbol's reference, category from it, `mpn` the value for an IC, transistor, diode or crystal,
  `datasheet` from its property where it is a link, `provenance.source: 'kicad'` and a note that pin types
  are KiCad's). A box symbol keeps KiCad's arrangement: one `symbolLayout` (each side in KiCad's order, pins
  on one spot stacked, gaps up to three rows kept, left and right on one grid), or for a symbol of several
  units one `SymbolUnit` per KiCad unit, the pins common to every unit (unit 0) in one more unit ("Power"
  where they are all supply inputs); a two-pin part is drawn by its category. The footprint is the given one,
  else the symbol's `Footprint` property, read by the server; none refuses, naming the footprint filters.
  It is checked with `crossCheckKicadMod` against those pins (no datasheet package): errors (a pin without
  its pad, pads for pins the symbol lacks with the counts differing) refuse with the pins named, warnings
  are kept in `kicad.footprint.issues`. A part of that id already in the library is refused (remove it in
  Parts to add it again). It is saved like a clean import (`IngestState.update`, which `#store`s it), never
  a design op: placing it is `design_edit add_part`. It needs the server even for files given as text, as
  the part library is kept by it; without it, a clear error.
- Guide (`packages/schema/src/guide.ts`, the paragraph on `set_footprint`): when the user asks for KiCad's
  footprint, `kicad_library search` then `show against` the component, then `use_kicad_footprint`; on
  `KICAD_MISMATCH` read the datasheet's land pattern (`read_datasheet`) before giving `accept`, and say
  which page; never `accept` a pin error. A part not in the library and in the user's KiCad library: offer
  `add_part` from KiCad beside `import_part`, and prefer the datasheet import for an IC (pin types).

### UI

Parts view, a part's Footprint pane: **KiCad footprint…** opens a dialog with a search over the found
libraries and a drop zone / file picker; the chosen footprint is drawn beside the current one
(`FootprintView.svelte`) with the cross-check listed (errors first). **Use it** runs `use_kicad_footprint`
(by `user`) when the design uses the part (built in 3e: the button is in the part's header and is off for a
part the design does not use; changing a library part alone is not built);
on errors about the datasheet the button becomes **Use it anyway…**, which asks for the reason. Parts →
**+ Import** gets **From KiCad…** for story 2 (built in 3f-2, a button in the import pane's header opening a
dialog rather than a second tab: the symbol by lib id, suggested from words of its name as it is typed (3g-2), or a
dropped `.kicad_sym`, its footprint the symbol's
`Footprint` property unless a lib id or a `.kicad_mod` is given, the pins listed with those without a pad marked,
and **Add** off where add_part's check refuses). Settings → **KiCad libraries** shows the libraries found and the
ones skipped (built in 3h, `KicadSection.svelte`, `kicadSettings.ts`): the version and settings dir read (or the
stock dirs read without settings, or that KiCad was not found), other versions' settings not used, the footprint and
symbol libraries with their counts (name, description, path; a list of more than 8 folded, each scrolling), the
skipped ones with their reason, and the tables that could not be read. It asks `/api/kicad/libraries` when the
server connects and on **Read again**; without the server one line says to start it. It reads no design.

### Several boards

A card is design-wide, so the footprint changes for every component of that part on every board; the
effect names the boards and the components (`boardOf`). Each board's DRC, fab files and the per-board
KiCad export (`focusBoard`) follow. Two footprints for one part on two boards need two cards (open
question 4). The cross-check does not depend on the board.

## 4. Pull requests

Each with its CHANGELOG entry where the user sees it, the docs it changes, and `npm run verify`.

| Step | What | Files | Tests | Done when |
|---|---|---|---|---|
| 3a | `use_kicad_footprint` with `text` and `ref`/`part`, `accept`, `PartCard.kicad.footprint`, `adoptParts` copies it, guide line | `schema` `ops.ts`, `part.ts`, `guide.ts`; `kernel` `partops.ts`, `apply.ts`; `apps/web` `ingest.svelte.ts`; ops-api.md, data-model.md | kernel: a SOIC-8 that matches is taken; one pad moved 0.5 mm is refused, then taken with `accept`; a pin error is refused with `accept`; undo restores the card; a part on two boards changes on both; generic refused | The agent, given a `.kicad_mod` text over MCP, puts it on a part, and a pad off the datasheet is refused and named (X3's done-when, without discovery or UI) |
| 3b | `LIB.KICAD_FOOTPRINT`; Parts view and `get_part` show the source and issues | `kernel` `checks.ts` and the `get_part` query; `Parts.svelte` | kernel: the finding after an accepted mismatch, none after a clean one | The flag stays visible after the op |
| 3c-1 (built) | Library discovery and reading in the server, as pure functions | `tools/server/src/kicad.ts` | server (`kicad.test.ts`): discovery for each OS layout and KiCad 6–10; lib-table parse with `${VAR}`, nested tables, skipped entries; stock dirs without tables; `<Lib>:<Name>` resolved; a path outside the libraries, with `..` or of another extension refused | The server can list the libraries and read a footprint by lib id |
| 3c-2 (built) | `footprint: "<Lib>:<Name>"` read into `sources.kicad`; `/api/kicad/libraries` and `/api/kicad/file`; symlinks resolved | `tools/server/src/storage.ts` (the `/api/` routes), `kicad.ts`; `App.readSources`; `kernel` `partops.ts` | server (`kicad-routes.test.ts`, a fake KiCad in a temp dir): the routes with the access key, a footprint by lib id, unknown ids and names leaving the library, a link out of a `.pretty` dir refused; kernel: a lib id gives what the same text gives, with `from` the lib id, on two boards; both or neither refused; no server refused | `use_kicad_footprint` with a lib id works on a machine with KiCad installed |
| 3d (built) | `kicad_library` tool: `libraries`, `search`, `show`; `/api/kicad/search` | `schema` `tools.ts`; `apps/web` `kicadLibrary.ts`, `app.svelte.ts`; server `kicad.ts`, `storage.ts`; `kernel` `partops.ts`; ai-loop.md | server: search with the key, a fixture footprint found, empty query and no match, the cap; tool (`kicadLibrary.test.ts`): search finds the fixture library's footprint, `show` its pads, `show against` a part on two boards clean for a matching SOIC-8 and naming a moved pad, the design unchanged | The agent finds and checks a footprint without being given a file |
| 3e (built) | Parts view dialog: search, drop, preview, cross-check, use | `Parts.svelte`, `KicadFootprintDialog.svelte`, `kicadDialog.ts`, `App.kicadPort`; `kernel` `kicadFootprintVerdict` gains `take`; ui.md | `kicadDialog.test.ts` (fake KiCad, the op-amp on two boards): search query → lib ids, no server, a dropped file; selection → verdict: taken, needs a reason, refused; Use by lib id gives the card the op with text gives, undo restores it; a moved pad with a reason changes both boards' components | "Use KiCad's footprint for this part" in the UI |
| 3f-1 (built) | A part from a KiCad symbol for the agent: `kicad_library add_part`, `/api/kicad/symbol` | `parts` `kicad-part.ts`; server `kicad.ts`, `storage.ts`; `schema` `tools.ts`, `guide.ts`; `apps/web` `kicadLibrary.ts`, `disk.svelte.ts`, `app.svelte.ts`; part-ingest.md, ai-loop.md | parts (`kicad-part.test.ts`): a card from a fixture symbol with its footprint (pins, units, pads), a symbol and footprint that disagree refused naming the pins, the cut of one symbol; server: a symbol by lib id, unknown ids with candidates, the key, nothing outside the libraries; tool: `add_part` on the fake KiCad, the part placed on two boards | Story 2 works from the agent |
| 3f-2 (built) | Parts → Import → From KiCad | `Parts.svelte`, `KicadPartDialog.svelte`, `kicadPartDialog.ts`; `kicadLibrary.ts` (`prepareKicadPart`, `addKicadPart` shared with the tool); ui.md | `kicadPartDialog.test.ts` (fake KiCad): lib id and file input, a file's symbols; preview: pins with units, a mismatch refused with the pin without a pad marked, a footprint by lib id or file, unknown names, a part already in the library, no server; Add gives the card `add_part` gives, placed on two boards; a mismatch and no server add nothing. Symbol search came in 3g-2 | Story 2 works from the UI |
| 3g (built) | Symbol search: `searchSymbols`, `/api/kicad/search?kind=symbol`, `kicad_library search kind` | server `kicad.ts`, `storage.ts`; `schema` `tools.ts`; `apps/web` `kicadLibrary.ts`, `disk.svelte.ts`, `app.svelte.ts`; ai-loop.md | server: a fixture symbol found by part of its name, units and power symbols not listed, empty query and no match, the cap, the name cache (an unchanged file not read again, a changed one read), the route with and without the key; tool: `search kind: "symbol"` finds the fixture symbol and its lib id works in `add_part` | The agent finds a KiCad symbol without being told its exact name |
| 3g-2 (built) | Symbol suggestions in Parts → Import → From KiCad | `KicadPartDialog.svelte`, `kicadPartDialog.ts` (`suggestSymbols`, `symbolOnEnter`); ui.md | `kicadPartDialog.test.ts` (fake KiCad): part of a symbol's name gives its lib id, the cap and no match say so; a chosen hit gives the same preview and card as the lib id typed; Enter takes the hit named or the first; an empty field and no server give no hits and no request; an older server is named | The user finds a KiCad symbol without knowing its exact name |
| 3h (built) | Settings → KiCad libraries: found and skipped | `Settings.svelte`, `settings/KicadSection.svelte`, `kicadSettings.ts`; ui.md | `kicadSettings.test.ts`: a fake answer's footprint and symbol libraries counted and listed, skipped ones with their reason, the server's answer for the fake KiCad dir, stock dirs without settings, KiCad found with no library, KiCad not found, no server (no request), an older server and a failed request | The user sees which KiCad libraries 4k7 reads and why one is missing |

3a alone meets the done-when through the agent; 3c–3e make it a user feature. The roadmap row is done
after 3f; 3g to 3h, all built, round it off.

## 5. Open questions for the owner

1. **Datasheet disagreements: refuse unless accepted, or apply and flag?** Proposed: refuse; `accept`
   with a reason applies it, and `LIB.KICAD_FOOTPRINT` (info) keeps it visible. Pin errors refused always.
2. **A part's own symbol from KiCad** ("draw it like KiCad"): take the KiCad pin sides as a
   `symbolLayout` for an existing part? Proposed: not in X3; `set_symbol layout` does it today.
3. **Mounting holes without a pin and the courtyard**: `PackageInfo` has no field for them. Proposed: drop
   and say so in the effect for now; a `holes` field on `PackageInfo` is a separate small change.
4. **Different footprints per board for one part** (a THT and an SMD variant). Proposed: no; a copy of the
   card under another id is a separate op if users ask.
5. **Project-local tables** (`fp-lib-table` next to a `.kicad_pro`, `${KIPRJMOD}`). Proposed: skipped; a
   file dropped in covers them, and X5 reads projects.
6. **KiCad-only cards** (story 2, no datasheet): allowed, with `provenance.source: 'kicad'` and a note
   that pin types come from KiCad. Proposed: yes; the agent is told to prefer the datasheet import for an IC.
7. **3D models** (`(model …)` in a `.kicad_mod`, `KICAD<n>_3DMODEL_DIR`). Proposed: not read; 4k7's own
   body from the footprint's outline as now (X4 if wanted).
