# A part by its LCSC number

> Package X4 of the [roadmap](../ROADMAP.md). Status: design, 2026-12-28; nothing of it is built. "Add C2040"
> should give a placed part without a PDF: its pins and footprint taken from the EasyEDA component record the
> stock check already reads, marked as JLCPCB's own land, and checked against the datasheet where 4k7 has one.
> **Blocked on a licensing decision (§1, last part; open question 1):** the record has a copyright clause aimed at
> "any AI tool". Steps 1 to 3 (§6) can be built before that decision; steps 4 and 6 put EasyEDA's content into the
> user's library and should not ship without one.

## 1. What exists

**The stock check reads the record already.** `jlcpcbSource(...).footprint(sku)` (`packages/parts/src/jlc.ts`) GETs
`easyedaComponentUrl(sku)` = `https://easyeda.com/api/products/<C…>/components?version=6.4.19.5` and passes the JSON
to `easyedaFootprint`, which reduces it to a `HouseFootprint` (`packages/schema/src/sourcing.ts`): `{ name, pads:
{ number, name?, x, y, w, h, drill? }[] }`, in mm from the footprint's origin, top view, y down, at the house's 0°.
`checkStock` (`packages/parts/src/sourcing.ts`) asks for it on each line whose components lie on the board, and
`fitLand` (`packages/parts/src/land.ts`) holds the board's land against it; the fit's rotation and origin give the
pick-and-place in the house's frame ([assembly](assembly.md) §3, §6). `JLCPCB_ASSEMBLY.footprints: true` says the
house has such footprints; Eurocircuits and PCBWay have none.

**Where it runs.** In the server: `sourcing()` (`tools/server/src/sourcing.ts`) at
`/api/sourcing/<house>/footprint/<sku>` (`tools/server/src/storage.ts`), with the access key, a browser-like user
agent, at most three requests at a time and footprints asked for one at a time at least `FOOTPRINT_GAP_MS` = 150 ms
apart ("EasyEDA's front stops answering an address that asks too fast"). It keeps each footprint a day in memory
(`FOOTPRINT_KEEP_MS`) and a month on disk (`FOOTPRINT_DISK_MS`, `<configDir>/footprints/jlcpcb-<C…>.json`, which is
`~/.4k7-dev/footprints` for a checkout). **Only the reduced `HouseFootprint` is kept, not the record**, so X4 needs
its own cache of the record (§5). In the tab, `houseCatalogue` (`apps/web/src/lib/sourcing.ts`) calls the server
through `disk.sourcingFootprint`, and falls back to `tscircuitSource` in the browser:
`jlcsearch.tscircuit.com/api/easyeda_components/<C…>` returns the same record under
`easyeda_component_details.easyeda_json` (the host is in the CSP's `connect-src`, `apps/web/index.html`). Whether
easyeda.com sends CORS headers was not checked; the design does not depend on it, as the server reads it.
`tscircuitSource.lookup` already reads the record's maker, MPN, package, class and datasheet link (`fromEasyEda`).

**What the record holds.** The repo's fixtures (`packages/parts/test/fixtures/easyeda.ts`, read 2026-10-26) are cut down
to what `easyedaFootprint` reads. For this doc one whole record was fetched once, C2040 (RP2040), on 2026-12-28
(56 kB; not committed, step 1 records it). It holds:

| Where | What | C2040 |
|---|---|---|
| `result.title`, `tags[0]`, `lcsc.number`, `updateTime`, `owner.username`, `verify` | name, catalogue category, number, last edit, who drew it | "RP2040", "Other Processors and Microcontrollers (MCUs)", "C2040", 2025-12-26, "LCSC", true |
| `result.dataStr.head.c_para` | `pre` (reference prefix), `name`, `package`, `Manufacturer`, `Manufacturer Part`, `Supplier Part`, `JLCPCB Part Class` | "U?", "LQFN-56_L7.0-W7.0-P0.4-EP", "Raspberry Pi(树莓派)", "RP2040", "Extended Part" |
| `result.dataStr.shape` | the symbol: `P~…` pins, `R~` body, `T~` texts | 57 pins, one unit; no `subparts` |
| `result.packageDetail.title`, `.dataStr.head` | the footprint's name; `x`, `y` (its origin), `c_para.link` (datasheet PDF, atta.szlcsc.com), `c_para.3DModel`, `uuid_3d` | origin (3984.252, 3012.9925) = the exposed pad's centre |
| `result.packageDetail.dataStr.shape` | `PAD~` pads, `TRACK~`/`CIRCLE~` silkscreen (layer 3) and document (12, 101), `SOLIDREGION~` on layer 100 (each lead's shape) and 99 (the body outline), `SVGNODE~` on layer 19 (the 3D model's outline: `uuid`, `c_width`, `c_height`, `c_origin`, `z`, `c_rotation`), `HOLE~`, `VIA~`, `ARC~` where a part has them | 57 pads, 116 lead regions, 7.00 mm body, one 3D outline 7.02 mm square |
| `result.dataStr.head.license` (same in the footprint's head) | a copyright and attribution clause, below | |

Not in the record: the 3D model itself (another request by `uuid_3d`, not looked at here), the body's height, stock
(the record's LCSC stock is another warehouse's, `fromEasyEda` leaves it out).

A pin is `P~<display>~<electric>~<number>~<x>~<y>~<rotation>~<id>~<locked>` followed by `^^` segments: the pin's end
point, its line (`M 525 230 h -10`), its name (`<visible>~x~y~rot~<name>~<anchor>~…`, the fourth segment, as
`easyedaFootprint` reads it), its number text, a dot and a clock mark. The line runs from the end into the body, so
rotation 0 is a pin on the right side, 90 the top, 180 the left, 270 the bottom (C2040: 32, 12, 11, 2; the fixtures
agree). The electric field is 1 input, 2 output, 3 bidirectional, 4 power, 0 or empty unspecified (the code numbers
as easyeda2kicad reads them; 1–3 and empty seen here). It is careless: C2040 marks IOVDD, DVDD and GND (57) as 3,
TESTEN and XOUT empty.

A pad has 20 `~` fields on C2040: `PAD`, shape (`RECT`, also `ELLIPSE`, `OVAL`, `POLYGON`), x, y, width, height, layer
(1 top, 2 bottom, 11 every layer), net, number, hole radius, outline points (the pad's corners as turned), rotation, id,
hole length (a slot), hole points, plated (`Y`/`N`), locked, then three not identified (0, 0.1969 and the centre
again). Units are EasyEDA's canvas unit, 10 mil = 0.254 mm (`EASYEDA_UNIT`), y down, in the symbol too. A pad's number
may name several contacts: C165948 (USB-C) numbers one pad and one symbol pin `A1B12`; `land.ts` `contacts()` splits
it for the land check.

**The licence text** (whole, as the record has it): "The copyright and related rights of the JLCEDA/EasyEDA Official
Library, including but not limited to device parameters, schematic symbols, PCB footprints, 3D models, modules and
related data, belong to JLCEDA/EasyEDA. [Scope] Any AI tool. [Trigger] When citing, calling, training, fine-tuning,
retrieving, generating, reproducing, outputting or distributing all or part of the JLCEDA/EasyEDA Official Library.
[Requirement] Must prominently declare the source as 'JLCEDA/EasyEDA Official Library'. [Link] And provide the official
JLCEDA homepage link: https://lceda.cn/ and the official EasyEDA homepage link: https://easyeda.com. [Prohibited] Do not
delete, alter, hide or obscure the above copyright and source information. [Commercial Use Statement] The
JLCEDA/EasyEDA official library or modules may be used in any commercial circuit design when used in JLCEDA/EasyEDA."
Two things follow. The attribution is a requirement 4k7 can meet (the card, the Parts view, the agent's answer, §3).
The commercial grant covers use *in* JLCEDA/EasyEDA only; the text grants nothing for a design made in another tool,
and does not forbid it either. EasyEDA's site terms were not read for this doc. That is the owner's call (open
question 1), not an engineering one. It touches what is built too: the stock check already "retrieves" footprints
and prints pad comparisons without the attribution, and the repo's fixtures reproduce cut-down records without it.

**What X3 gives that X4 reuses.** The whole path from a foreign library to a card exists for KiCad
([kicad-import](kicad-import.md)): `kicadPartCard` (`packages/parts/src/kicad-part.ts`) makes a card from pins and a
footprint, refusing the pair where `crossCheckKicadMod` (`packages/parts/src/kicad-mod.ts`) finds a pin without its pad
or pads for pins the part lacks with the counts differing, and keeping warnings in `kicad.footprint.issues`; it arranges
a box symbol from the pins' sides (`arrangement`, `layoutOf`), checks the land with `footprintFor`, and names the
category from the reference prefix (`categoryOf`). `crossCheckKicadMod(mod, { pins, package })` also holds pads
against a datasheet's `PackageInfo` (`KICAD_TOLERANCE`: 0.25 mm position, 0.25 mm size as a warning, 0.15 mm drill), and
`crossCheckKicadSym` pins against a card's pins (missing an error, extra or renamed warnings). The card is saved like a
clean import, never as a design op (`prepareKicadPart` / `addKicadPart` in `apps/web/src/lib/kicadLibrary.ts`, through
`IngestState.update`); placing it is `design_edit add_part`. `provenance.source` gained `'kicad'`, `PartCard.kicad`
records where the files came from, and `LIB.KICAD_FOOTPRINT` (`kicadChecks`, `packages/kernel/src/checks.ts`) keeps an
accepted disagreement visible. The UI has Parts → **+ Import** → **From KiCad…** (`KicadPartDialog.svelte`,
`kicadPartDialog.ts`). Each of these has a twin in X4; the readers differ, the rest is shared or copied.

## 2. User stories

1. **"Add C2040."** The agent (in the app, or over MCP from a coding agent) gets the number, makes the part from its
   EasyEDA record, says where it came from (with the attribution), and places it. The component carries `lcsc: C2040`,
   so the stock check and the BOM use it, and its land is JLCPCB's by construction.
2. **The UI.** Parts → **+ Import** → **From LCSC…**: a field for the number; the preview shows the part's name, maker,
   package, pins (by side, those without a pad marked), the footprint drawn (`FootprintView.svelte`) and the
   cross-check; **Add** saves it to the library, off where the check refuses.
3. **A datasheet 4k7 already has.** A card of the same MPN imported from its datasheet is in the library: nothing new is
   made. The record is held against that card (pins by number and name, pads against its package) and the agent or
   dialog says what differs; the existing card is used, with `lcsc` set. Where the record's land disagrees with the
   datasheet's beyond tolerance, that is said; using the house's land instead is open question 5.
4. **No datasheet in 4k7.** The card is made from the record alone. It carries the record's datasheet link
   (`packageDetail…c_para.link`) as `datasheet`, so `read_datasheet` works, and a note that pins and types are EasyEDA's,
   not checked against it. For an IC the guide tells the agent to read the pinout page before relying on a pin's type, and
   to offer `import_part` from that link where the part matters (open question 3).
5. **Already in the library.** `lcsc:C2040` exists: it is used as it is, with a line saying so (no second read). To read it
   again, remove it in Parts first, as with a KiCad part.
6. **Several boards.** A card is design-wide; the placed component goes on the board of its sheet as for any `add_part`
   ([multi-board](multi-board.md)). A second component on another board shares the card. Nothing in the check depends on
   the board.
7. **Done-when of X4:** "Add C2040" gives a placed part without a PDF (story 1, step 4).

## 3. Design

### Reading the record

`parseEasyeda(raw)` (new: `easyeda.ts` in `packages/parts/src`; pure, never throws) gives:

```ts
type EasyedaResult = { ok: true; rec: ParsedEasyeda } | { ok: false; reason: string; unknown?: true };
interface ParsedEasyeda {
  number: string;            // "C2040", from lcsc.number, else c_para["Supplier Part"]
  title: string; mpn?: string; manufacturer?: string; category?: string;   // as fromEasyEda reads them
  prefix: string;            // c_para.pre without "?": "U"
  packageName: string;       // c_para.package
  datasheet?: string;        // packageDetail c_para.link, an http(s) link only
  pins: EasyedaPin[];        // number, name, electric code, side (by rotation), x, y
  footprint: { name: string; pads: LandPad[]; holes: { x: number; y: number; drill: number }[];
               body?: { w: number; h: number }; originOffset: { x: number; y: number } };
  model3d?: { uuid: string; w: number; h: number; z: number; rotation: [number, number, number] };
  updated: number;           // the record's updateTime
  owner?: string;            // "LCSC"
  licence?: string;          // head.license, as it is
  notes: string[];           // what was read differently or left out
}
```

`{ success: false }` or no `result` gives `unknown: true` (the number is not EasyEDA's); a record without pins, without
a footprint, or with a pad whose fields are not numbers gives the reason ("an answer this version does not read"),
never a part with holes in it. `easyedaFootprint` is then rewritten on it (same `HouseFootprint` out; `land.test.ts` and
`spiral2.test.ts` unchanged), so the stock check and the import read the record one way.

### Mapping it to a card

| Record | Card |
|---|---|
| 10 mil units, y down | mm (× 0.254, `r3`), y down: both are top view as drawn, nothing is mirrored |
| footprint origin `head.x/y` | 4k7's origin is the body centre: the centre of the layer-99 outline, else of the pads; `originOffset` keeps the difference (C2040: 0, the origin is the exposed pad) |
| `PAD` RECT / POLYGON | `shape: 'rect'`; a polygon as its bounding box, with a note |
| `PAD` ELLIPSE / OVAL | `shape: 'round'` with its w × h |
| pad rotation | 90 and 270 swap w and h (the outline points give the turned extent, as now); another angle: taken unturned, with a note, as `parseKicadMod` does |
| hole radius > 0 | `drill` = 2 × radius; a hole length > 0 a `slot`; plated `N` or `HOLE~` without a number: a hole without a pin, kept out of the pads and listed in the notes (like `mountingHoles`, KiCad open question 3) |
| pad layer 2 (bottom) | refused: a part with pads under the board is not a footprint 4k7 takes as given |
| pad number | `LandPad.number`; the pin of the same number in the symbol |
| `P~` pins | `PartPin`: number, name (EasyEDA's, kept as written: "GPIO26_ADC0"), type from electric (1 `in`, 2 `out`, 3 `bidir`, 4 `pwr_in`, 0 or empty `passive`), side from rotation |
| several pins of one name (IOVDD ×6 on C2040) | several pins, as the datasheet import gives them |
| `c_para.pre` | `refPrefix`; category from it as `categoryOf` reads a KiCad prefix (shared), the record's tag where that says "LED" |
| `c_para.package` | `package` ("LQFN-56_L7.0-W7.0-P0.4-EP", the house's name, so the stock check's name match holds) |
| footprint | `packageInfo`: `family: 'other'`, explicit pads (`pads_view: 'top'`), body from layer 99; no `height_mm` (the record has none), so the 3D body is drawn as for a KiCad-made card |
| `Manufacturer Part`, `Manufacturer` (stripped of "(…)") | `mpn`, `manufacturer`, `title` = the MPN |
| `packageDetail…c_para.link` | `datasheet` |
| symbol sides | `symbolLayout` by `layoutOf` (exported from `kicad-part.ts`); a two-pin part drawn by its category (`isTwoPin`) |
| 3D outline, silkscreen, lead regions | not used now; `model3d` kept in the parse for a later STEP body (open question 6) |

**Which numbering is authoritative.** The pads' numbers: JLCPCB places by them, and they are what the land check and
pick-and-place compare. The symbol's numbers have to match them (the cross-check, below). Where a datasheet card exists,
its pin names and types win over EasyEDA's. EasyEDA's own `A1B12` numbers are kept on an EasyEDA-only card, one pin and
one pad, as the record has them; against a datasheet card they are split with `contacts()` into `number` and `also`
(open question 4).

**Orientation.** The footprint is taken at the house's 0° as drawn. JLCPCB draws some packages with pin 1 at the
bottom (SOIC-8, SOT-23, DFN; [assembly](assembly.md) §6), where 4k7's generator puts it at the top left; a card from
the record keeps the house's drawing, so `fitLand` finds rotation 0 and the pick-and-place needs no turn. The
placer and DRC read pads, not a convention, so nothing else depends on it (open question 7).

### Data model

```ts
Provenance.source: 'builtin' | 'datasheet' | 'user' | 'kicad' | 'easyeda';
interface EasyedaSource {
  /** The LCSC number the record was read for. */
  number: string;            // "C2040"
  /** The house whose land this is: JLCPCB places from this library. */
  house: 'jlcpcb';
  /** The record's names and ids: the symbol's and footprint's uuid, the footprint's title, its updateTime. */
  symbol: string; footprint: string; footprintName: string; updated: number;
  /** When it was read (ISO date), and a hash of the record ("fnv1a:<hex>"), so a changed record is noticed. */
  read: string; hash: string;
  /** What the checks found when it was taken, and the reason given for taking a disagreement anyway. */
  issues: IngestIssue[]; accepted?: string;
  /** The datasheet card it was held against, when there was one ("raspberrypi:RP2040"). */
  checkedAgainst?: string;
}
PartCard.easyeda?: EasyedaSource;
```

The card id is `lcsc:<number>` ("lcsc:C2040"), since the number is what the user names and it is unique in the house's
library. `provenance = { source: 'easyeda', note: 'JLCEDA/EasyEDA Official Library (https://easyeda.com,
https://lceda.cn), C2040' }`, the attribution in the words the licence asks for. `notes` gain: pins and pin types are
EasyEDA's, not checked against a datasheet (unless `checkedAgainst`); EasyEDA marks supply pins as bidirectional
often, so ERC is looser on this part. `IngestState.adoptParts` copies `easyeda` back with the pads, as it does `kicad`.
`LIBRARY_FORMAT_VERSION` stays 1 (optional fields). [data-model](data-model.md) gains both fields.

**"Marked as the house's"** means three things. (a) The card says so: `easyeda.house`, and the Parts view's source line
reads "Pins and footprint: JLCEDA/EasyEDA Official Library, C2040 — JLCPCB's own land" with both links. (b) `add_part`
of a card with `easyeda` sets the component's `lcsc` param to `easyeda.number` when it is not given (`addPart`,
`packages/kernel/src/netops.ts`, a few lines), so the stock check reads that very part. (c) At another house the line
says the land is JLCPCB's, which that house does not know; nothing else changes.

### Checks

1. **Symbol against footprint (always).** Every symbol pin has a pad of its number and every pad a pin. This is
   `crossCheckKicadMod`'s pin half, made source-neutral: `crossCheckLand({ label, name, pads }, against)` in
   `kicad-mod.ts` (the messages say "EasyEDA footprint …" or "KiCad footprint …"), `crossCheckKicadMod` a thin call of
   it, its tests unchanged. Errors (a pin without its pad, pads for pins the symbol lacks with the counts differing)
   **refuse** the part with the pins named, as `kicadPartCard` does; `accept` does not override them, since there is
   no other source to choose from. Warnings (extra pads of one pin, a pad turned by an odd angle, holes left out) are
   kept in `easyeda.issues`. Then `footprintFor` on the pads, as for KiCad.
2. **Against the datasheet, where 4k7 has it.** A library card of the same MPN (normalised as the stock check's
   `normMpn` does) whose `provenance.source` is `datasheet`: pins with `crossCheckKicadSym`'s logic made neutral
   (`crossCheckPins`: a pin missing an error, renamed or extra a warning) and pads with `crossCheckLand` against its
   `packageInfo` (`KICAD_TOLERANCE`). With such a card nothing new is made (story 3): the findings are reported and the
   datasheet card is placed with `lcsc` set. A pad off the datasheet does not refuse there, as the card used is the
   datasheet's; it is listed, and the stock check's land check (which holds the same two lands together) stops the
   order if JLCPCB cannot place it.
3. **Against the datasheet, where only a link exists.** Not run: reading a PDF is the datasheet import's job, minutes
   long and with a model. The card says it is unchecked. Running `import_part` on the link later gives a datasheet card,
   and from then on story 3 applies.
4. **The finding.** `LIB.EASYEDA_PART` (`info`, beside `kicadChecks` in `checks.ts`), one per card with `easyeda` that
   components use: the source with the attribution, "not checked against a datasheet" or the datasheet card it was
   held against, and the issues kept. It makes the unchecked state visible in a review, the way `LIB.KICAD_FOOTPRINT`
   keeps an accepted mismatch visible. A changed record (hash) is not looked for in X4.

### Network and failure

- **Where.** The server reads the record: `/api/sourcing/jlcpcb/record/<C…>` (new, `storage.ts`), from
  `sourcing().record`, which shares the pacing and the slots of `footprint` and caches the record a day in memory and a
  month on disk (`<configDir>/easyeda/<C…>.json`). `footprint` is then derived from the cached record, so the stock check
  and the import cost one request per part between them. The tab falls back to the mirror's copy as now. Saving the part
  needs the server anyway (the library is the server's), so without it the action says to start it.
- **Unknown number.** `normalizeLcsc` refuses what is not a C number; a record with `success: false` says "EasyEDA has no
  part C…", with the `sourcing search` to try. (The fixtures' `{ success: false, code: 404 }` is not a recorded answer;
  step 1 records a real one.)
- **Offline, easyeda.com down, HTTP 403 or 429** (the front's answer to asking too fast): the mirror, then an error naming
  both and saying to try later or to import the datasheet. Failures are not cached (`keep` drops them).
- **A record in another form** (EasyEDA changes its editor format; `version=6.4.19.5` pins the Std editor's): the reader
  refuses with what it did not read, never a half part. Recorded fixtures pin the format in tests; `npm run
  check:easyeda` (not in CI, like `check:kicad`) reads a few numbers live before a release (open question 8).
- **Tests use no network**: whole records recorded once in a new `easyeda` folder under `packages/parts/test/fixtures` (C2040 QFN-56 with
  exposed pad; a through-hole part with plated and unplated holes; C165948 USB-C with `A1B12` and slots; a two-pin LED;
  a record with an unknown number), each with the date read and the licence text kept in it; the server and tool tests
  use fake `fetch` and fake catalogues as `land.test.ts` and `kicadLibrary.test.ts` do.

### Tools and guide

- `sourcing` gains `add_part { part: "C2040", house? }` (`SourcingInput`, `packages/schema/src/tools.ts`; run in the tab
  by the sourcing tool, read through the server). It refuses a house without footprints. It answers with the card (or
  the datasheet card it chose, story 3), the checks, the attribution line, and "place it with design_edit add_part part:
  "lcsc:C2040"". A second action `show { part }` gives the same preview and changes nothing. They sit on `sourcing`, not
  `import_part`, because the number is the house's and the tool already speaks it; `import_part` stays the datasheet
  path.
- Guide (`packages/schema/src/guide.ts`): a part the user names by LCSC number, or one found with `sourcing search` that
  the library lacks: `sourcing add_part`, then `add_part`. For an IC whose pins matter, read the datasheet's pinout page
  (`read_datasheet` on the card's link) before wiring, and say the part is EasyEDA's when you report.
  Say the source as the card gives it.

### UI

Parts → **+ Import** gets **From LCSC…** beside **From KiCad…** (new: `LcscPartDialog.svelte`, and `lcscPartDialog.ts` in `apps/web/src/lib`;
[ui](ui.md) §4a): the number field (Enter reads it), the preview (title, maker, package, the datasheet link, the pins by
side with any without a pad marked, the footprint, the issues, errors first, the datasheet card when one is used), the
attribution with both links, and **Add** (off on a refusal or without the server). It shares `prepareLcscPart` /
`addLcscPart` with the tool, as the KiCad dialog shares add_part's. The Layout → Sourcing line of a part the library lacks
could offer it too (later).

## 4. Size

M, as the roadmap says, if the licensing question is settled. The record already comes through the server; the reader is
a wider `easyedaFootprint`; the card, the checks, the save, the tool and the dialog each have a KiCad twin to copy or
share. Two things could grow it: multi-unit symbols (not seen in a record yet; refused until a fixture shows their form)
and a STEP body from the 3D model (left out). The licence could block it: see open question 1.

## 5. Open questions for the owner

1. **The licence.** The record's own text asks any AI tool to name "JLCEDA/EasyEDA Official Library" with links to
   lceda.cn and easyeda.com whenever it retrieves or outputs the library's content, and grants commercial use when used
   in JLCEDA/EasyEDA, saying nothing of other tools. Proposed: read EasyEDA's terms (not done for this doc), and if they
   do not forbid it, build with the attribution everywhere the content shows (card, Parts view, agent answers,
   `LIB.EASYEDA_PART`) and a line in the dialog that commercial use outside EasyEDA is not granted by that text; add the
   same attribution to the stock check's footprint lines and the repo's existing fixtures (both are already built).
   Ask JLCEDA if in doubt. Steps 1–3 can go ahead meanwhile.
2. **Provenance name**: `'easyeda'` or `'lcsc'`? Proposed `'easyeda'`: the licence asks for that source by name, and the
   number lives in `easyeda.number`.
3. **No datasheet: make the card, or start a datasheet import?** Proposed: make it, unchecked and flagged; offer
   `import_part` on the link, never run it by itself (minutes and model cost).
4. **`A1B12` pins.** Proposed: keep EasyEDA's joined number on an EasyEDA-only card; split only to compare with a datasheet card.
5. **A datasheet card whose land differs from the house's**: replace its footprint with the house's (a `use_house_footprint`,
   like `use_kicad_footprint`)? Proposed: not in X4; the stock check already flags it.
6. **3D model** (`uuid_3d`, the outline on layer 19). Proposed: not read in X4; the body drawn as for a KiCad card.
7. **Orientation**: keep the house's 0° or turn the footprint to pin 1 top left? Proposed: keep the house's; the
   pick-and-place is then exact without a fit.
8. **A live check before releases** (`check:easyeda`). Proposed: yes, like `check:kicad`, a handful of numbers, not in CI.
9. **Pin types**: infer `pwr_in` from names like VDD/GND where EasyEDA says bidirectional? Proposed: no, nothing guessed;
   the note and the guide say to read the datasheet.

## 6. Pull requests

Each with its CHANGELOG entry where the user sees it, the docs it changes, and `npm run verify`.

| Step | What | Files | Tests | Done when |
|---|---|---|---|---|
| 1 | Pure reader `parseEasyeda`; `easyedaFootprint` on it | `parts` `easyeda.ts`, `jlc.ts`; fixtures `test/fixtures/easyeda/*.json` (whole records, recorded once, dated, licence kept) | `easyeda.test.ts`: C2040 57 pins and pads (exposed pad 57 at the origin, pad 1 at (−3.425, −2.6) mm, 0.85 × 0.2 mm), sides, electric codes, body 7.0 mm; THT drills, slot, unplated hole; USB-C `A1B12`; turned pads; unknown number; a broken record refused with the reason; `land.test.ts`, `spiral2.test.ts` unchanged | A record is read whole, in a test, without network |
| 2 | `easyedaPartCard`; `crossCheckLand` / `crossCheckPins` made neutral from the KiCad ones; `PartCard.easyeda`, provenance `'easyeda'` | `parts` `easyeda-part.ts`, `kicad-mod.ts`, `kicad-sym.ts`, `kicad-part.ts` (export `layoutOf`, `categoryOf`); `schema` `part.ts`; data-model.md | the C2040 card (id, mpn, package, layout, datasheet link, attribution); a symbol and footprint that disagree refused naming the pins; against a datasheet card: a moved pad and a renamed pin reported; `fitLand` of the card against its own `easyedaFootprint` fits at 0°; KiCad tests unchanged | A card can be made and checked from a record |
| 3 | Server: the record route and its cache; `footprint` derived from it | `tools/server/src/sourcing.ts`, `storage.ts`; `apps/web` `disk.svelte.ts`, `sourcing.ts` (mirror fallback for the record) | server: the route with and without the key, cache in memory and on disk, one request for record and footprint, pacing kept, a failure not cached; tab: the mirror's record when the server fails | The tab gets a whole record for a number |
| 4 | Agent: `sourcing add_part` / `show`; `add_part` sets `lcsc`; guide. Needs open question 1 settled | `schema` `tools.ts`, `guide.ts`; `kernel` `netops.ts`; `apps/web` sourcing tool, `ingest.svelte.ts`; ai-loop.md, sourcing.md | tool (fake catalogue): add C2040 and place it on two boards, `lcsc` set; already in the library; a datasheet card of the MPN used instead; unknown number; no server; a house without footprints | **"Add C2040" gives a placed part without a PDF** (X4's done-when) |
| 5 | `LIB.EASYEDA_PART`; the Parts view and `get_part` show the source with the attribution | `kernel` `checks.ts`; `Parts.svelte` | kernel: the finding on an unchecked card and on a checked one with issues, none for an unused card | The unchecked state stays visible |
| 6 | Parts → Import → From LCSC… | `LcscPartDialog.svelte`, `lcscPartDialog.ts`, `Parts.svelte`; ui.md | `lcscPartDialog.test.ts` (fake catalogue): number → preview, refusal with the pin marked, datasheet card chosen, already in the library, no server; Add gives the card the tool gives | Story 2 works in the UI |

Step 4 meets the roadmap's done-when; 5 and 6 make it a user feature.
