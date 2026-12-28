# Datasheet reviewer

> Package A4 of the [roadmap](../ROADMAP.md). Status: design, 2026-12-08; A4a to A4d built (§3). It builds on
> [reviewers](reviewers.md) (A3: the run, the finding, the record, the Review button, the gate) and changes
> none of it except where §2 says so.

## 1. What exists

**Datasheets.** A card has `datasheet` (a link) and `provenance.document` (`sha256:<hash>` of the PDF it was
imported from), and `datasheetPages` (`DatasheetPages`: `pinout`, `package`, `application`, `design`,
`layout` page lists noted at import), all in `packages/schema/src/part.ts`. The PDFs are kept by hash in the
server's data directory (`datasheets/`, `tools/server/src/storage.ts`); the app loads one with
`loadDatasheet`, or has the server download the link (`fetchDatasheet`, `apps/web/src/lib/files.ts`;
`IngestState.datasheetFor`, `apps/web/src/lib/ingest.svelte.ts`). The `read_datasheet` tool (`DatasheetInput`
in `packages/schema/src/tools.ts`: `part`, `page`, `find`, `region`) is run by `App.readDatasheet`
(`apps/web/src/lib/app.svelte.ts`): without `page`, the page index (first line of each page), the pages
noted at import (`describeDatasheetPages`) and the design sections found by heading (`findDesignSections`,
`packages/parts/src/datasheet.ts`, which knows `application`, `design` and `layout` headings such as
"Layout Guidelines"); with `page`, that page's text and a picture; with `find`, the pages that contain a text.
It says when the PDF is a download and not the imported file, so the card's page numbers may be off.
It is one of the reviewer's tools (`reviewerTools`, `packages/schema/src/review.ts`).

**The ledger.** `Design.ledger: Record<string, Constraint>` (`packages/schema/src/model.ts`). A
`Constraint` has a `kind`, `a`/`b` (component ids), `key`, `value`, `maxMm`, room and position fields, a
`domain`, `strength` (`hard` | `soft`), a `source` (`type: 'user' | 'agent' | 'drag' | 'recipe'`, `quote?`)
and `text?`. There is no field for a datasheet page. The `constrain` op (`ConstrainOp`,
`packages/schema/src/ops.ts`; `constrain` in `packages/kernel/src/netops.ts`) writes `left_of`, `right_of`,
`above`, `below`, `near`, `param`, `layer`, `arrangement`, `room` and `note`, always with
`source.type: 'user'` (netops.ts), and replaces an older one on the same subject (a hard one is refused,
`CONSTRAINT_CONFLICT`). `attach` writes `belongs` (a part belongs with another, at one of its pins in `key`;
`packages/kernel/src/boardops.ts`). What is checked today:

| Kind | Checked by | Finding |
|---|---|---|
| `param` | `ledgerChecks`, `packages/kernel/src/checks.ts` | `LEDGER.PARAM` (exact value, error when hard) |
| `left_of` … `below`, `sch_position`, `sch_block` | `evaluateConstraints`, `packages/kernel/src/layout.ts` | `LEDGER.PLACEMENT` (schematic) |
| `room` | `roomChecks`, `packages/kernel/src/board.ts`, per board in `placeBoard` | `DRC.ROOM` (warning) |
| `near` | **nothing** before A4a: the placer pulls the two parts' centres together (`placer.ts`, `placerInputs` and the relax loop); `evaluateConstraints` marks it `not_applicable`. Since A4a: `nearChecks`, `board.ts` | none; since A4a `DRC.NEAR` |
| `layer`, `belongs`, `position` | carried out by the placer, not checked | none |

`near` is part to part, centre to centre, default 3 mm, and refused between parts on two boards
(`BOARD_INVALID`, netops.ts; test in `packages/kernel/test/multiboard.test.ts`). So "input capacitor within
3 mm of VIN" can be written today as `near(C1, U1, 3)`, but it names no pin, measures centres, and no check
says when the board breaks it.

**Reviews.** As [reviewers](reviewers.md) §2–§5 describe, built: `reviewScopes`, the fingerprint (circuit
only), `checkFinding`, `recordReview` and `reviewDiagnostics` in `packages/kernel/src/review.ts`;
`ReviewFinding`, `Evidence`, `ReviewRecord` (`kind: 'schematic'` only) and `reviewerTools` in
`packages/schema/src/review.ts`; `reviewScope`, `reviewStale`, `staleScopes`, `reviewAtGate` in
`packages/agent/src/review.ts`, whose finding code is the constant `REV.SCHEMATIC`. Every scope key starts
with `schematic:`. A `datasheet` evidence item names a component and a page this run read
(`resolve` in kernel `review.ts`). `Diagnostic.fixHints` exist (`packages/schema/src/results.ts`), but the
Issues tab only prints them as JSON (`apps/web/src/lib/components/Inspector.svelte`); a finding has none
(reviewers.md §9, question 7: "left out until A4").

## 2. The design

**Scope: one IC.** A4's unit is a datasheet, so a scope is one component whose card has a `datasheet` and
is an IC (`category: 'ic'`), key `datasheet:part:<component id>` (the id, so a refdes change keeps it). Its
parts are the IC and the parts that share a net with it, ground nets left out (`isGroundNet`,
`packages/kernel/src/doc.ts`), within the IC's block when the design has blocks. Its fingerprint is the
existing `fingerprint(d, parts, extra)` with `extra` the card's `provenance.document`, so a new datasheet
makes it stale. Placement stays out of the fingerprint: the reviewer reads advice, the kernel checks the
board against it (below), so moving a part never asks for a new review. `reviewScopes` lists these scopes
after the schematic ones; `ReviewRecord.kind` becomes `'schematic' | 'datasheet'`, scope `{ part: string }`.
Several boards: an IC is on one board; its scope may hold parts on another (a net through a mate) and lists
their boards as schematic scopes do; `assign_board` changes the fingerprint (the board is in it).

**Task text.** An agent guide, [review-datasheet](review-datasheet.md) (`get_guide review_datasheet`), written
to the reviewer like [review-schematic](review-schematic.md): read the page index, then the pin table, the
typical application, the design procedure and the layout guidelines of this one IC; hold the circuit as
built against them; report what departs. For layout advice that names a part of the circuit and a distance
or "as close as possible" to a pin, propose a constraint (below); for advice no constraint can hold (loop
area, a trace kept away from the switch node, thermal vias), report an `info` finding with the page, so it
is on the list for whoever places the board.

**What it reports.** `REV.DATASHEET` findings, the same `ReviewFinding` with the same boundary check, plus
one optional field:

```ts
// FindingInput (packages/schema/src/review.ts), optional, REV.DATASHEET only
constraint?: { kind: 'near'; a: string; b: string; pin: string; max_mm: number };
```

`checkFinding` also refuses, when `constraint` is given: a kind other than `near`; `b` not the scope's IC;
`pin` not a pin of `b`; `a` with no pin on that pin's net; `a` and `b` on two boards (`BOARD_INVALID`, as
`constrain` says it); `max_mm` outside (0, 50]; no `datasheet` evidence on `b`. "As close as possible" with
no number becomes the datasheet's figure where its layout example gives one, else 3 mm, and the message says
which.

**How it reaches the design: proposed, never written.** The record stores the finding with its
`constraint`; `reviewDiagnostics` turns it into the finding's `fixHints`: one `constrain` op
(`kind: near`, `a`, `b`, `pin`, `max_mm`, `strength: soft`, `from: { part, page }`, `quote`: the datasheet's
sentence). Anyone may apply it as a normal transaction, so it arrives as a pending changeset the user
accepts or rejects: the Issues tab gets an "Add constraint" button on such a finding, and the author agent
sees the hint in `get_diagnostics`. Why not commit it with `record_review` as findings are (reviewers.md §9,
question 3): a constraint changes the board (the placer moves parts for it, and a hard one refuses later
edits), and a model's reading of a datasheet can be wrong. A finding whose constraint is in the ledger (same
`a`, `b`, pin, `maxMm` no larger) is left out of the diagnostics: it has been acted on.

**What the kernel must gain** for "input capacitor within 3 mm of VIN":

1. `near` with a pin: `ConstrainOp` gets `pin` (of `b`), stored in `key` as `belongs` does; the placer pulls
   `a`'s pad on that net towards the pin's pad instead of the centres.
2. A source page: `ConstrainOp` gets `from: { part, page }`, stored as `source.datasheet: { card, page }`
   with `source.type: 'agent'`; `describeConstraint`, `get_ledger` and `explain` show "TPS54331 datasheet
   p. N".
3. A check: `DRC.NEAR` in `packages/kernel/src/board.ts` beside `roomChecks`, per board: with a pin, the
   distance between `a`'s nearest pad on the pin's net and the pin's pad, edge to edge; without one, centre
   to centre as the placer measures it. Warning when soft, error when hard (as `LEDGER.PARAM`), entities
   `a`, `b.pin`, the constraint id; the message gives the distance, the limit and the page.

Not in the first build: minimum values (`param` is an exact value; "at least 10 µF" is a `REV.*` finding),
keep-outs, loop area, trace length or width, thermal vias, copper under a part. Each is named in the task
text as an `info` finding instead.

**Stale and fresh** as for schematic scopes: fresh while the fingerprint matches; a stale record's findings
(and so its hints) are not listed; a constraint already in the ledger stays, whatever the review's state.

**Cost.** One run per IC; it reads more pages than a block review (the layout section and its pictures), so
it is likely the dearer per scope, but a design has fewer ICs than parts. The record keeps tokens, time and
engine as today; the Issues tab line and the gate card show them. Real numbers come from A4e.

**Starting it.** The Review button, the line's ↻, `review` over MCP (`cli` and `chat` engines) and
`reviewAtGate` pick their scopes from `reviewScopes` (`staleScopes` in `packages/agent/src/review.ts` and
`apps/web/src/lib/reviewlines.ts`; `get_review_scopes` in `tools/server/src/review.ts`), so they take the
datasheet scopes with no change of their own. What changes is the task text and the code, chosen by the
scope's kind (`reviewCode` in `packages/kernel/src/review.ts`): `REV.DATASHEET` and `review_datasheet` for a
`datasheet:` key, `REV.SCHEMATIC` and `review_schematic` for the others, in `packages/agent/src/review.ts` and
`tools/server/src/review.ts`. The `schematic` gate is the
right moment: the constraints are proposed before `placement`, where they steer the placer.

**Eval (Q6).** A new seeded fault on the 12 V buck (`buck-12v.json`, TPS54331, whose card has a datasheet
link, `packages/parts/src/library.ts`), with `layout`: C1 moved 15 mm from U1. Expected today: `missed`
(no check knows the datasheet's distance). With A4: the clean original's datasheet review proposes
`near(C1, U1.VIN, 3)`, the eval applies the proposed constraints of the clean original as accepted, and
the planted fault is found by `DRC.NEAR` on C1; it counts in the reviewer column because the constraint's
source is a datasheet (`reviewFaults`, `packages/agent/eval/faults.ts`).

## 3. Pull requests

Each with its tests, doc update and, where users see it, a CHANGELOG entry. All tests use a scripted
reviewer (`ScriptedProvider`) and a stubbed `read_datasheet`; no real model.

| Id | Size | What | Done when |
|---|---|---|---|
| A4a | S | **Built** (PR: ). `near` with `pin` and `from` (schema, `constrain`, placer pull by pad, `describeConstraint`, `get_ledger`, `explain`); `DRC.NEAR` in `board.ts`, in `CHECKS`; [ops-api](ops-api.md), [layout](layout.md), [data-model](data-model.md); CHANGELOG | Tests: within and beyond the limit, with and without pin, soft warning and hard error, the page in the message; refused across boards; on the second board of `two-board-stack` the finding is that board's only; a new fault `input-cap-far` stays `missed` until a ledger entry exists. As built: `kernel/test/near.test.ts`, `agent/test/near-board.test.ts`; the placer pulls `a`'s pad on the pin's net to the pin's pad (one force among the others, no guarantee: [layout](layout.md) §17); `constrain` also refuses a pin `a` shares no net with; the fault's `place` is in `plant`, so the clean buck is its clean original |
| A4b | S | **Built** (PR: ). Datasheet scopes: keys, parts, fingerprint with the document hash, `kind: 'datasheet'` records, `get_review_scopes`; [reviewers](reviewers.md) §4 | Tests: one scope per IC with a datasheet, none without; moving a part leaves it fresh; a value on the IC's net, a new datasheet, `assign_board` make it stale; scopes on both boards of `two-board-stack`. As built: `kernel/test/review-datasheet-scopes.test.ts`, `agent/test/datasheet-scopes.test.ts`; neighbours limited to the IC's block when it is in one (so a divider described in another block is not in it); `ReviewRecord.kind` takes `datasheet` but `record_review` refuses a `datasheet:` key until A4c; `staleScopes` and the Issues tab leave them out, `get_review_scopes` marks them `kind: 'datasheet'` |
| A4c | M | **Built** (part 1 the kernel side, part 2 the run). `REV.DATASHEET`: `constraint` on `FindingInput`, its refusals in `checkFinding`, its `fixHints`, left out once in the ledger; the task text `review-datasheet.md` and `get_guide review_datasheet`; the runner's code and task by kind | Tests: each refusal; a scripted reviewer of U1 on the buck proposes `near(C1, U1.VIN, 3)` with its page; applying the hint pends a changeset; accepted, the finding goes and `DRC.NEAR` checks it; a proposal across boards refused. Part 1 as built: `kernel/test/review-datasheet-findings.test.ts`; `record_review` records `datasheet:` scopes; the constraint may carry the datasheet's sentence as `quote` (the hint's `quote`); `b` and the pin's net are checked against the scope's IC (`ReviewScope.scope`); part 2 as built: [review-datasheet](review-datasheet.md) (`get_guide review_datasheet`); `reviewScope` and the server's `ReviewSession` pick the code (`reviewCode`, `packages/kernel/src/review.ts`) and the task text by the scope's kind (`ReviewOptions.task` holds both; the server's `review` hands out each kind's text once, labelled when both are open); the first message names the IC of a datasheet scope; `staleScopes`, the Issues tab lines (`U1 datasheet: …`) and the eval take datasheet scopes; `checkFinding` (so `record_review` too) refuses a code that does not fit the scope's kind (`INVALID_OP`). Tests: `agent/test/review.test.ts` (U1 on the buck: `near(C1, U1.VIN, 3)` from p. 31 with its quote, recorded `kind: 'datasheet'`, the `constrain` hint), `agent/test/datasheet-scopes.test.ts` (stale, missing, fresh; a run on each board of `two-board-stack`), `server/test/review.test.ts`, `review-run.test.ts`, `kernel/test/review-datasheet-findings.test.ts` (code/scope mismatch), `querycontext.test.ts` |
| A4d | S | **Built.** The Issues tab's "Add constraint" on a finding with a hint; the gate card counts proposals not yet accepted; `cli` and `chat` review by kind; [ui](ui.md), [ai-loop](ai-loop.md); CHANGELOG | A test per engine with a scripted reviewer: a datasheet scope recorded, its hint applied as a changeset. As built: `proposedConstraints` and `GateCard.proposals` (`packages/schema/src/gate.ts`, the count of findings not waived with a `constrain` hint, so 0 once the ledger holds them) with `proposalLine` on the card and in `reach_gate`'s text; `constraintChange` (`apps/web/src/lib/reviewlines.ts`) and `App.addConstraint`, a pending changeset not put on the board shown, the hint's JSON replaced by what it proposes; `cli` and `chat` needed no change (A4c picks task and code by kind). Tests: `apps/web/test/reviewlines.test.ts` (app engine: pending, rejected, accepted, the card's count), `gatecard.test.ts`, `server/test/review.test.ts` (cli: the author applies the hint with `design_edit`), `review-run.test.ts` (chat), `agent/test/datasheet-scopes.test.ts` (one proposal on each board of `two-board-stack`, the LED board's accepted, the main board's still proposed). "No datasheet" lines for ICs without one (§4, question 8) are not built |
| A4e | S | Q6: `input-cap-far` scored found through the proposed constraint; `expect.reviewer`; measured by hand with a real model into [seeded-faults](seeded-faults.md); ROADMAP A4 done | `faults.test.ts` asserts it with the scripted reviewer; the table shows the constraint found on the board |

A4a and A4b touch different files and can go in either order; A4c needs both.

## 4. Open questions for the owner

1. **May a reviewer write a constraint, or only propose one?** *Proposed:* only propose (§2). The ledger
   steers the placer and a hard entry refuses edits; a misread datasheet must not do that unseen. The user
   (or the author agent, as a changeset) accepts it.
2. **Scope per IC or per block?** *Proposed:* per IC: one datasheet per run keeps the context small and the
   finding's page unambiguous; the block reviewer stays for the circuit as a whole.
3. **Two reviewers that both read datasheets.** REV.SCHEMATIC already reads its ICs' datasheets.
   *Proposed:* keep both in the first build and let A4e's numbers say whether REV.DATASHEET finds what
   REV.SCHEMATIC misses; if not, fold the layout half into the block review.
4. **Only `near` in the first build?** *Proposed:* yes; it is the ROADMAP's done-when and the kernel already
   places for it. `param` minimums, keep-outs and thermal vias next, each with its check.
5. **Distance measured how?** *Proposed:* pad edge to pad edge when a pin is named (what a datasheet means
   by "close to the pin"), centre to centre otherwise, as the placer does today.
6. **Does `DRC.NEAR` apply to `near` constraints written before A4?** *Proposed:* yes, centre to centre; a
   design whose placer missed one gets a warning it did not have, said in the CHANGELOG.
7. **Constraint source.** *Proposed:* `type: 'agent'` with `datasheet: { card, page }`, not a new type, so
   the code that asks "the user's or the agent's" (`doc.ts`) is unchanged; accepted means the user agreed.
8. **ICs without a datasheet** (a builtin generic, a card with neither link nor PDF). *Proposed:* no scope;
   the Issues tab's review lines say "no datasheet" for them, so the user knows they were not read.
