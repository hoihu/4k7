# Part ingest: from datasheet PDF to a verified part

> Part of the [architecture](../ARCHITECTURE.md). Status: draft.

The most dangerous failure in an AI-driven EDA tool is a **silently wrong part**: a swapped pin or a
footprint off by 0.2 mm ruins a board. So the pipeline follows one rule: **the LLM extracts
parameters, deterministic code makes geometry, and every value can be traced back to the PDF.**

## 0. What is implemented

Parts → **Import from datasheet…**: part number plus a PDF (dropped) or a link. The import runs on
the user's local Claude Code through the server, like the app chat.

1. **Server** (`tools/server/src/chat.ts`, `pdf.ts`): downloads or receives the PDF and makes a
   fresh folder `~/.4k7/ingest/<job>/` with `datasheet.pdf`, `pages/page-NNN.txt` (text,
   table cells separated by ` | `) and `index.txt` (page → first heading; a PDF without any text,
   a scan, gets a first line saying so, as does the job's status; no OCR). A download is a PDF by its
   first bytes, whatever the content type; an HTML page instead is refused with its title and the
   first `.pdf` link on it, a failed one with the HTTP status and link (`download.ts`). Then it starts
   `claude -p` in that folder with `--tools Read,Grep,Glob`, `--permission-mode dontAsk` and an MCP
   token whose server exposes two tools: `submit_part`, and `app_feedback` for a note on what in the import
   itself got in its way ([ai-loop](ai-loop.md) §7; it changes nothing in the part). Reads outside the folder are denied
   (verified), and there is no shell, no web access and no design tools. The folder is deleted
   when the job ends. A downloaded PDF is also sent to the tab (`datasheet` event).
2. **Claude Code** decodes the ordering code (e.g. `STM32F777VIT6` → LQFP100), finds the pin table
   column for that package and the package drawing, and submits a `PartDraft`
   (`packages/schema/src/ingest.ts`): pins with number, name, type, alternate functions and the
   **page of each pin's table row**, plus package family, nominal dimensions and drawing page,
   decoupling notes and absolute-maximum supply (given to the supply pins), and a pin's own
   absolute maximum (`max_v`) where the ratings table rates it lower than the supply (an EN or logic
   input of a regulator); the card's `maxVoltage` is what `SEM.ABS_MAX` checks. An output or I/O pin's own current limit (`max_ma`, a GPIO's 12 mA) becomes `maxCurrent` (A), which `SEM.PIN_CURRENT` checks. A connector's rating per contact (`contact_a`, "3 A per contact"; derated by pin count or temperature: this pin count at room temperature, else the lowest stated) becomes `maxCurrent` of every pin without its own `max_ma`, which `ERC.MATE_CURRENT` checks; a connector without it is warned about, since the mate current check cannot run on it. It also notes where the datasheet's design
   sections are (`pages`: pinout, package, typical application, design procedure, layout
   guidelines), pages only; the card keeps them as `datasheetPages`. Both passes' pages are kept.
3. **The tab checks every submission** with `draftToCard` (`packages/parts/src/ingest.ts`):
   schema, duplicate numbers, pin count against the package (exposed pad excluded), numbering 1…N
   for leaded packages, valid JEDEC ball names for BGA, supply/ground presence, pages present, and
   whether a footprint can be generated with a pad for every pin. Explicit pads carry the view of
   the drawing they were read off (`pads_view`, `set_footprint` `view`): a bottom view ("viewed from
   below", "pad side") is mirrored left to right once, on the way in (`toTopView` in `footprint.ts`),
   so stored pads are always top view; pads without a view are kept as drawn and warned about, and
   the two passes are compared on it. Errors go back to Claude as the
   tool result ("Missing pin numbers: 37–38"), and it resubmits.
4. **Second pass (optional, on by default)**: the server starts a second, fresh Claude Code session
   (no memory of the first) with an extra instruction to work in a different order (count groups
   first, read the table backwards, re-derive dimensions). `compareDrafts` compares both accepted
   drafts pin by pin (name, type), on every footprint-relevant package dimension and on a connector's
   contact rating (`part:contact_a`); the review
   lists each disagreement with both values and the user picks (`mergeDrafts`).
5. **Generators** (`symbolgen.ts`, `footprint.ts`, `body3d.ts`):
   - symbols for big ICs (`planSymbolLayout`): supplies at the top of the left side (stacked by
     name) so the body is only as wide as the pin names, then system pins; grounds stacked along
     the bottom; GPIO ports grouped and balanced between left and right;
   - symbols for regulators of any size (`regulatorLayout`, hoihu/4k7#457), as the typical
     application reads: supply inputs (stacked by name) and then the enables (EN, SHDN) and other
     pins on the left; on the right the switch node (SW, LX), bootstrap, output (VOS, VOUT, OUT),
     feedback (FB), power good (PG) and soft-start (SS, TR) in that order, then other power
     outputs; grounds along the bottom. The typical-application drawing is not read: the roles come
     from the pin names (and `pwr_out`). A part counts as a regulator when a pin is named SW, LX, VOS,
     VOUT or FB and it has no GPIO ports; others keep the arrangement above (or by pin type under 12
     pins). `set_symbol layout` overrides it, `layout: null` brings it back;
   - optional **split into units** (`planUnits`): unit A power + system pins, then two ports per
     unit. Each unit is its own symbol in the schematic (U1A, U1B …); satellites attach to the unit
     that has the pin, decoupling goes under the power unit. Default for parts with > 100 pins,
     switchable in review and for saved parts;
   - symbols of their own kind where the part is not a box: the category says it (crystal,
     transistor, inductor, diode, led), else the description (a switch, a relay, a fuse, a
     thermistor, a varistor, a gas discharge tube, a ferrite bead, a common-mode choke) or the pins
     (a shunt reference: cathode, anode, ref; an optocoupler: A, K and C, E or MT1, MT2). A crystal
     lies between its terminals with its case pins stacked under it (an oscillator stays a box); a
     tactile switch is a push button whose pins joined inside are found from shared names or their
     descriptions ("internally connected to B"); a relay's contacts are found by name (COM, NO, NC,
     numbered per pole, or IEC 11, 12, 14); a choke's windings by the number in its pins' names; a
     MOSFET or transistor in a power package stacks its repeated pins on its three terminals. The
     importer's category description tells the AI how to name such pins;
   - footprints for QFP/QFN, SOIC/SSOP/TSSOP/MSOP/DFN, BGA/CSP and DIP (IPC-7351-style nominal);
   - two-terminal SMD parts (`CHIP`: chip R/C, power inductors) from the body, or from the
     datasheet's recommended land as `land_mm` (gap between the pads, one pad along and across the
     line through both; the importer takes each by what its dimension line measures, since makers
     letter them differently). `draftToCard` warns when a two-pad land given this way or pad by pad
     does not fit the body (end to end below 0.7× or over 2.5 mm beyond its length, across below
     half or well over its width), and `compareDrafts` compares `land_mm` and explicit `pads` too
     (hoihu/4k7#449);
   - a **standard package where the datasheet gives no dimensions** (hoihu/4k7#491: the XC6206's
     package section only links to Torex's website for the SOT-23 outline): when the draft's own
     dimensions are not enough for a footprint, `draftToCard` takes the land of the standard
     package (`standardPackage` in `packages.ts`) named in `package.standard`, else the one the
     package's own name is, if the library knows it with the same pin count and family and the
     dimensions the draft does give (pitch, body) do not contradict it. The card's `packageInfo` is
     then the standard package, marked `standard` with its name (the draft's name stays the card's
     `package`), and the import warns that the land is the library's, not read from the datasheet,
     so the part goes to review rather than straight into the library; Parts shows "standard
     SOT-23" over the footprint. A `standard` that is unknown, has another pin count, or is given
     with enough dimensions for the part's own footprint is an error; a name that would match but
     does not fit (a 5-pin part called SOT-23) leaves the footprint ungenerated, the warning naming
     the standard packages with that pin count to put in `package.standard`. The two passes are
     compared on `standard`;
   - **3D bodies** (boxes and balls: body, gull-wing leads, no-lead terminals, BGA balls, DIP pins,
     pin-1 mark), shown with three.js (`apps/web/src/lib/three-body.ts`, loaded on demand), the same
     renderer and data the board's 3D view will use. Export (STEP/GLB) comes with the board work.
6. **Review**: symbol (single or units), footprint/3D and the pin table, next to the check results
   and the cross-check. With the datasheet open, clicking a pin shows its page with the row
   highlighted, "drawing p. N" shows the package drawing, and the typical application, design
   procedure and layout guidelines open from their links. **Add to library** stores the card in
   `~/.4k7/library` and the whole PDF by SHA-256 in `~/.4k7/datasheets` (referenced from
   `provenance.document`), and registers the card with the kernel so the agent can place it.
   Designs embed the cards they use, not the PDFs.
7. **Designing with the datasheet**: the agent's `read_datasheet` reads the whole PDF (page index,
   text search, a page's text with its picture). The index lists the sections noted at import and
   the design sections found by their headings (`findDesignSections` in
   `packages/parts/src/datasheet.ts`: "Typical Application", "Detailed Design Procedure",
   "Inductor Selection", "Layout Guidelines" …), so parts imported before the importer noted them
   are covered too. The design guide has the agent start from the typical application, size the
   parts round an IC with the datasheet's design procedure, place to its layout guidelines, and
   say which page each choice comes from. A part with only a datasheet link (a built-in part, a
   project from another computer) has its PDF downloaded by the server on first read
   (`POST /api/datasheets/fetch`, once per link) and kept like an imported one; when that file is
   not the one the part was imported from, the agent is told its page numbers may be off.
8. **One review at a time, the agent's imports queued**: Parts shows one import and one review. An
   `import_part` for another part while one runs or waits for review is queued, not refused
   (`apps/web/src/lib/importPart.ts`): the answer says what it waits behind (a review is settled with
   `pending_import`, or by the user in Parts). The server runs one extraction at a time, but a review
   does not hold the queue: while the shown import waits for review, the queued ones are extracted one
   after the other in spare slots not shown in Parts. A clean result (both passes agree, no warnings)
   goes into the library at once; one that needs review is shown once the reviews ahead are saved or
   discarded, without being extracted again. A queued import that fails is reported to the agent's next
   `import_part` for it. Calling `import_part` again with the same part number waits for it. The
   queue and the spare slots live in the tab: a reload keeps only the shown review.
   A datasheet link that does not give a PDF (judged by its first bytes, not the content type) fails
   with the link, where it was redirected to and what came back (an HTML page and its title, the HTTP
   status), so the agent can look for the direct PDF link.
9. **Changing a saved part**: `import_part` refuses a part already in the library. `design_edit` ops
   on a component using it change the design's copy of its card, and once committed `adoptParts`
   takes a footprint (`set_footprint`), a pin arrangement (`set_symbol layout`) and pin descriptions
   (`set_pin_descriptions`) back to the library part. Pin descriptions are marked `customPinText` on
   the copy and only such a copy takes over (`withGivenPinText`, pin by pin), so opening an older
   design does not undo them, and the library part stays unmarked, so a design that merely uses it
   does not write it back later. An import's alternate functions (`alt: …`) stay behind the new
   words. Generic cards take no pin text: one card serves components that differ. A tactile switch
   is drawn from what its pins' texts say is joined inside, so the op compares the symbol before and
   after, redraws it where it stands if it changed, and says so.

10. **A part from a KiCad symbol** (no datasheet): the agent's `kicad_library add_part` makes a card from a
   KiCad symbol (pins, KiCad's pin types, units, its arrangement) and its footprint (the symbol's `Footprint`
   property or one given), checked against each other: a pin without its pad, or pads for pins the symbol lacks,
   refuse it with the pins named (`kicadPartCard`, `packages/parts/src/kicad-part.ts`). The card is
   `kicad:<Symbol>`, `provenance.source: 'kicad'`, with where both came from in `kicad`, and is saved as a clean
   import is; there are no two passes and no datasheet check, so the agent prefers the datasheet import for an
   IC. See [kicad-import](kicad-import.md) §3.

Not yet: per-field bounding boxes (the row is found again by searching the page text), the
footprint overlay on the datasheet's land-pattern drawing, and STEP/GLB export.

## 1. Pipeline

```mermaid
flowchart TB
  A["PDF (drop / URL / MCP distributor)"] --> B["pdf.js: text layer + page images"]
  B --> C["Page classifier: pinout, pin table, package drawing, land pattern, abs-max, app circuit"]
  C --> D1["Extraction pass 1 (vision_extractor)"]
  C --> D2["Extraction pass 2 (other model or other prompt)"]
  D1 --> E["Reconcile + cross-checks"]
  D2 --> E
  E --> F["partgen (WASM): symbol, footprint, 3D"]
  F --> G["Review screen: provenance, confidence, overlays"]
  G -->|accept| H["Part Card → library"]
  G -->|fix field| E
```

1. **Acquire.** Drag-drop, URL, or an MCP distributor tool (`digikey.datasheet(MPN)`).
2. **Pre-process.** pdf.js renders pages and extracts the text layer with positions. Table
   detection runs on the text layer first, and the image is used only when needed (scanned PDFs).
3. **Classify pages** so only relevant pages go to the model (saves tokens, reduces confusion).
4. **Extract parameters** as strict JSON (schema below), **twice**: two models, or one model
   with two prompts (table-first vs. drawing-first). Each value comes with page + bbox.
5. **Reconcile.** Values that agree get high confidence. Disagreements are flagged for the user.
6. **Generate** symbol, footprint and 3D body with `crates/partgen`.
7. **Review.** Human confirms (required for any field with confidence below the threshold, and always for pin mapping on first use).
8. **Store** as a content-addressed Part Card.

## 2. Extraction schema (excerpt)

```jsonc
{
  "mpn": "TPS54331DR",
  "manufacturer": "Texas Instruments",
  "variants": [{ "mpn": "TPS54331DR", "package": "SOIC-8", "ordering_suffix": "DR" }],
  "pins": [
    { "number": "1", "name": "BOOT", "type": "passive", "function": "bootstrap",
      "src": { "page": 3, "bbox": [72, 410, 540, 424] } },
    { "number": "2", "name": "VIN",  "type": "pwr_in", "src": { "page": 3, "bbox": [72, 426, 540, 440] } }
  ],
  "package": {
    "family": "SOIC", "pins": 8, "pitch_mm": 1.27,
    "body": { "L": [4.8, 4.9, 5.0], "W": [3.8, 3.9, 4.0] },        // [min, nom, max]
    "lead_span": [5.8, 6.0, 6.2], "lead_width": [0.31, 0.41, 0.51], "lead_length": [0.4, 0.635, 1.27],
    "exposed_pad": null,
    "src": { "page": 27, "bbox": [60, 90, 560, 520] }
  },
  "ratings": { "vin_max_v": 28, "iout_max_a": 3.0 },
  "requirements": [
    { "kind": "cap_between", "pins": ["BOOT", "PH"], "value": "100nF", "src": { "page": 13 } },
    { "kind": "decouple", "pin": "VIN", "value": ">=10uF", "src": { "page": 14 } }
  ]
}
```

The `requirements` list is what makes **semantic ERC** possible (a missing BOOT capacitor becomes a
diagnostic that points to the datasheet page).

## 3. Cross-checks

| Check | Example failure caught |
|---|---|
| Pin count = package pin count (+ EP) | a table row got dropped |
| Pin numbers unique and contiguous | two pins read as "5" |
| Pin names vs. pinout diagram | table and drawing disagree |
| Package code ↔ dimensions ↔ family template | "SOIC-8" with 0.65 mm pitch |
| Dimension sanity: min ≤ nom ≤ max, body < lead span | mm/inch confusion |
| Two-pass agreement | one pass hallucinated a pin function |
| Distributor data via MCP (optional) | package or pin count mismatch with DigiKey/LCSC |
| Known-good library match | same MPN already verified by the user or community |

## 4. Generators (`crates/partgen`)

- **Footprints**: IPC-7351B calculator (toe/heel/side fillets, density level A/B/C, courtyard,
  rounding) for chip, MELF, SOD, SOT, SOIC, SSOP/TSSOP, QFN/DFN (with EP and thermal vias), QFP,
  BGA (pitch, balls, depopulation map), through-hole (DIP, headers, radial/axial), and connector
  templates driven by a dimensioned-drawing description.
- Parts that don't fit a family (odd connectors, modules) use a **constrained drawing DSL**: pads
  described relative to datums taken from the PDF drawing. The LLM fills in the DSL values, the
  generator checks the DSL, and the review overlay is required.
- **Symbols**: pins grouped by function (power top, ground bottom, inputs left, outputs right,
  buses grouped), sized to a grid, with hidden-pin rules forbidden by default. Multi-unit symbols for
  big ICs are split by function block.
- **3D**: extruded body + leads from the same parameters (GLB for display, STEP for export).

## 5. Review screen

- Left: the datasheet page with extracted regions highlighted. Clicking a field scrolls to its source.
- Right: generated symbol and footprint. The footprint can be **overlaid on the datasheet land-pattern
  drawing** at scale to check it visually.
- Per-field confidence with low-confidence fields first. Fields where the passes disagree show both values to pick from.
- "Accept", "Fix and regenerate", "Ask AI about this field".

## 6. Part Card

```
part-card/
  card.json        mpn, manufacturer, parameters, pins, requirements, variants
  symbol.json      generated (+ generator version and inputs)
  footprint.json   generated (+ IPC density level, generator version and inputs)
  body.glb / body.step
  provenance.json  field → (pdf hash, page, bbox, pass agreement, reviewer, timestamp)
  source.pdf       optional (license permitting)
```

The card's hash covers the generator inputs **and** the generator version, so regenerating with a
fixed generator creates a new, traceable version. Projects embed the cards they use.
