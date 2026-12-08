# Reviewer runs

> Package A3 of the [roadmap](../ROADMAP.md). Status: design, 2026-12-06; A3a, A3b, A3c and A3d (§8) are built: the run (part 1), the reviewer column with a scripted reviewer (part 2a), the faults only a reviewer finds (part 2b) and `--reviewer claude` by hand (part 2c). A3e is built: part 1 (the server side: `McpMode` `review`, the `review` tool over MCP), part 2a (a record committed at once, the per-scope line with its cost), part 2b (the Issues tab's Review button and the loop) and part 2c (ChatRunner's review run). A3f is built: reviews at the in-app agent's gates from `schematic` on; left: the gate of a chat on a coding agent.
> The idea is in [agent-workflows](agent-workflows.md) §3; this is what to build first. Where the two differ,
> this doc holds.

## 1. Why

The author checks its own work. The model that misread a datasheet reads it the same way when it looks
again, and the kernel's checks only know what the design's data says. A reviewer is a second run with a fresh
context and a narrow task. It cannot edit; it can only report findings, and every finding must point at
something the user can open and check.

A3 is done when Q6 shows faults found that no check finds, at a known cost in tokens. Today every seeded
fault is found by a check ([seeded-faults](seeded-faults.md): 20 of 20), so A3 also brings faults that no
check finds (§6).

## 2. A reviewer run

A run is one model conversation with:

- **A fresh context.** No conversation of the author's. The prompt is the reviewer's task text (an agent guide,
  like [schematic](schematic.md); for REV.SCHEMATIC [review-schematic](review-schematic.md)), the scope (§4) and the open findings in the scope, so it does not repeat
  what a check already says.
- **Read-only tools**, all of which exist:
  - `design_query`, without `try_placements`, `suggest_moves` and `list_blocks` (they compute a lot or read
    other projects). The ops are in `QueryOp` (`packages/schema/src/ops.ts`); the tool already says
    "Read-only" (`QUERY_DESCRIPTION` in `packages/schema/src/tools.ts`).
  - `calc` (`CalcCall`), `read_datasheet` (`DatasheetInput`), `get_schematic_image`, `get_board_image`.
  - Not: `design_edit`, `propose`, `ask_user`, `import_part`, `pending_import`, `artwork`, `sourcing`,
    the plan and gate tools. The list is one function beside `agentTools(engine)`, so every engine gets the
    same set.
- **One tool to report with**, `report_finding`, and nothing to end with: the run ends when the model stops.

### The finding

```ts
// packages/schema/src/review.ts (zod, as FindingInput and ReviewFinding)
export interface ReviewFinding {
  /** REV.<KIND>: the reviewer's kind, REV.SCHEMATIC first (§6). Set by the run, not by the model. */
  code: string;
  /** A reviewer reports warning or info, never error (§9, question 2). */
  severity: 'warning' | 'info';
  /** One to three sentences: what is wrong and what follows from it. At most 400 characters. */
  message: string;
  /** What it is about, as a Diagnostic names it: "U1", "U1.GPIO9", "net:LED". At least one. */
  entities: string[];
  /** Why it is so. At least one. */
  evidence: Evidence[];
  /** REV.DATASHEET only: a near constraint the finding proposes ([datasheet-reviewer](datasheet-reviewer.md) §2). */
  constraint?: { kind: 'near'; a: string; b: string; pin: string; max_mm: number; quote?: string };
}

export type Evidence =
  | { kind: 'datasheet'; part: string; page: number }       // a page of a fitted part's datasheet
  | { kind: 'query'; query: QueryOp }                       // a design_query the app can run again
  | { kind: 'calc'; call: CalcCall; result?: object }        // a calculator call, run again on report
  | { kind: 'picture'; tool: 'get_schematic_image' | 'get_board_image'; input: object };
```

The model calls `report_finding` with `message`, `entities`, `evidence` and `severity`. The tool answers
`recorded` or a refusal that says what to fix, as `design_edit` does.

### Checked at the boundary

A finding is refused when:

- an entity is not in the design: an unknown part, pin or net (a waiver's entities are not checked today;
  these are);
- none of its entities is in the run's scope (§4): a reviewer of the supply block reports on the supply, but
  may name the MCU pin the supply feeds;
- it has no evidence, or one item does not resolve:
  - `datasheet`: the part is not a component of the design or its card has no `datasheet`, or the run did
    not read that page with `read_datasheet` (the run keeps the pages it read);
  - `query`: it does not parse as a `QueryOp`, is one the reviewer may not use, or the run did not run it
    (the run keeps the queries that answered without an error);
  - `calc`: it does not parse, or the run did not make that call (the run keeps the calls that did not
    fail, with their results); the result stored is the one the run got;
  - `picture`: the run was not shown that picture (same tool and input).
- the message is empty or too long, or the same entities and message were reported already in this run;
- its code does not fit the scope's kind: anything but `REV.DATASHEET` on a datasheet scope, `REV.DATASHEET`
  on a schematic one (`INVALID_OP`);
- it proposes a `constraint` and is not `REV.DATASHEET`, or the constraint cannot hold: a kind other than
  `near`, `b` not the scope's IC, `pin` not a pin of `b`, `a` with no pin on its net, `a` and `b` on two
  boards (`BOARD_INVALID`), `max_mm` outside (0, 50], no `datasheet` evidence on `b`.

The check is one pure function in the kernel, `checkFinding` (`packages/kernel/src/review.ts`), given the
design, the scope (an entry of `reviewScopes`, §4, or any list of part ids), what the run saw and the findings it reported. A net
is in the scope when a part of the scope has a pin on it. Queries and calcs are matched against what the run
ran rather than run again: the calculator lives in `packages/agent`, which the kernel does not depend on. The
refusals are `INVALID_OP` (does not parse: severity, message, no entity or evidence), `REF_UNKNOWN`,
`PIN_UNKNOWN`, `NET_UNKNOWN` (with the closest names), `OUT_OF_SCOPE`, `EVIDENCE_UNRESOLVED` and
`FINDING_REPEATED`. It does not judge whether the finding is right: that is the user's job, and the eval's (§7).

`fix_hints` from the sketch in agent-workflows §3 are left out of the first build (§9, question 7).

## 3. Where findings live

**In the design file**, so a finding travels with the project and an unchanged block is not paid for again
after the project is reopened. One new optional field, beside `spec`, `ledger` and `waivers`
(`Design` in `packages/schema/src/model.ts`):

```ts
/** Reviewer runs, by scope key ("schematic:block:Power in", "schematic:mate:m_1a"). Absent: none. */
reviews?: Record<string, ReviewRecord>;

export interface ReviewRecord {
  kind: 'schematic';
  /** What was reviewed: a block by title, a mate by id, the loose parts, or the whole design (§4). */
  scope: { block: string } | { mate: string } | { loose: true } | { design: true };
  /** The scope's fingerprint when the run started. */
  fingerprint: string;
  findings: ReviewFinding[];
  /** What the run cost, when known (§9, question 6). */
  cost?: { tokens: TokenCount; ms: number; engine: 'app' | 'chat' | 'cli' | 'eval' };
  /** Same model as the author's run, when known. */
  model?: string;
}
```

As with `spec` ([spec](spec.md) §2): no new format number, never stored empty, and an older build keeps the
field when it saves (the server writes the design as it gets it, `tools/server/src/storage.ts`).
[data-model](data-model.md) gets the field in the same pull request.

**Recorded by an op.** The run never edits. When it ends, whoever started it applies one op,
`record_review { scope, fingerprint, findings, cost?, model? }`, as its own transaction; `scope` is the key
`get_review_scopes` lists. Each finding goes through `checkFinding` again, against the design and the scope, with
its own evidence as what the run saw (the run checked the evidence when the finding was reported); a refused one
rejects the op with the reason. It replaces the record of the same scope key and drops records whose scope no
longer exists. It is undoable and in the history like
any transaction, but it changes no circuit, so it is committed without a changeset to accept (§9, question 3); a transaction of
`record_review` ops only is committed at once by the kernel (`commitsAtOnce`), whichever engine sent it; while
another change is pending, the record joins that change (A3e part 2a).
A run with no findings is recorded too: "reviewed, nothing found" is worth keeping.

**Shown in the one list.** A record whose fingerprint matches the scope's fingerprint now is *fresh*; its
findings are added to `Kernel.diagnostics()` (`packages/kernel/src/kernel.ts`) as `Diagnostic`s. So they appear where every finding does: `get_diagnostics`, the Issues tab, the scorecard
(a `REV` family), the gate card's open findings, a transaction's `introduced` and `resolved`. Waivers work
unchanged (`add_waiver` with the code and entities; marked as in `packages/kernel/src/doc.ts`). `mustFix`
(`packages/schema/src/rules.ts`) leaves `REV.*` out as it leaves out `SPEC.*`: a wrong finding must not stop
the author's turn. The evidence goes with the finding (a new optional `evidence` on `Diagnostic`), so the
Issues tab can open the datasheet page, run the query again or show the picture. A finding with a
`constraint` gets it as its `fixHints`: one soft `constrain` near op with `from: { part: b, page }` (the page of
its datasheet evidence on `b`) and the sentence as `quote` when the finding gave one. Applied, it is a
changeset the user accepts like any other; a finding whose constraint is in the ledger (same `a`, `b`, pin and a
`maxMm` no larger) is left out: it has been acted on.

**Stale.** A record whose fingerprint does not match is stale: its findings are not listed, and the scope is
listed as "not reviewed since it changed". It stays in the file until its scope is reviewed again, so undo
brings back a block and its findings together. Freshness is worked out through `derive.ts`
(`packages/kernel/src/derive.ts`), so `npm run test:derived` covers it.

### The fingerprint

The schematic reviewer reads the circuit, so a scope's fingerprint is made of the circuit only, in canonical
form (sorted), hashed with FNV-1a to 8 hex digits as `boardFingerprint` does (`packages/fab/src/gerber.ts`):

- each part of the block: its id, its card's id and a hash of the card, its params, `dnp`, its no-connect marks, its board;
- each pin of those parts: the net it is on;
- each of those nets: its name and attributes (`NetAttrs`), and, for a net that leaves the
  block, the other parts' pins on it by ref and pin name, not their values;
- the spec items whose verifiers name the block's parts or nets;
- for a mate: its kind, `cable` and `map`.

Moving a symbol or a footprint, redrawing a sheet or changing another block's values does not change it.
Renaming a block changes its key (the title), so it counts as not reviewed. A layout reviewer (later) needs a fingerprint that takes in placement and copper;
the record's `kind` keeps the two apart.

## 4. Scope

| Scope | What it is | Key |
|---|---|---|
| Block | A functional block: the parts `blockAssignment` (`packages/kernel/src/layout.ts`) puts in it, the guessed ones included, from `Design.description.blocks` | `schematic:block:<title>` |
| Mate | On a design of several boards, each mate: its two connectors and the nets that cross | `schematic:mate:<id>` |
| Loose parts | The parts in no block and not guessed into one, on a design with blocks | `schematic:loose` |
| Design | Everything, for a design with no blocks, and for later reviewers that read the whole (the brief) | `schematic:design` |
| Datasheet | One IC (`category: 'ic'`) whose card has a `datasheet`: the IC and the parts that share a non-ground net with it, within its block when it is in one (else all of them). Its fingerprint also holds the card's `provenance.document`. See [datasheet-reviewer](datasheet-reviewer.md) §2 | `datasheet:part:<component id>` |

A design with blocks is reviewed block by block; parts in no block and not guessed into one form one more
scope, "Loose parts". A block that spans sheets is one scope (by title). A design without `description.blocks` is reviewed as one design scope until the agent
describes blocks (the schematic guide already asks it to).

Datasheet scopes come after the schematic ones, and are reviewed as they are: `staleScopes` (so the Review
button, a line's ↻, the gate and the coding agent's `review`), the Issues tab's lines and the eval take them.
The runner picks the code and the task text by the scope's kind: `REV.DATASHEET` and
[review-datasheet](review-datasheet.md) (`get_guide review_datasheet`) for a `datasheet:` key, `REV.SCHEMATIC`
and [review-schematic](review-schematic.md) for the others (`reviewCode`, `packages/kernel/src/review.ts`).

A new query, `get_review_scopes`, lists each scope with its key, its `kind` (`schematic` or `datasheet`), its parts, its boards on a design of several, and its
fingerprint, and whether its record is fresh (with its count of findings), stale or missing (`review`), with the record's `cost` when it has one. It is `reviewScopes`
(`packages/kernel/src/review.ts`), and `checkFinding` takes its entries as the scope. The app and the runners use it to decide what to review; it is also how a
reviewer is told its scope.

**Several boards** ([multi-board](multi-board.md)). One design, one netlist, so a block is reviewed once,
whatever boards its parts are on; its scope lists each part's board (`boardOf` in
`packages/kernel/src/boards.ts`), and the reviewer is told when a block spans boards. Each mate is a scope of
its own, because what goes wrong between boards (a socket wired end for end, a signal that no header pin
carries) is in neither board's blocks. A finding is reported on the design, not on a board, as the design's
other findings are; the Issues tab shows it under each board its parts are on, a mate's finding under both.
The record key does not name a board, so assigning a block to another board changes its fingerprint (the
board is in it) and the block is reviewed again.

## 5. Who starts it, when, and what it costs

Three engines, one task text, one tool set, one `report_finding`:

- **A coding agent behind the local server.** `ChatRunner` (`tools/server/src/chat.ts`) starts a fresh
  headless run (`session: null`) with the harness the chat uses (`tools/server/src/harness/`). A new
  `McpMode`, `review` (`tools/server/src/mcp.ts`), gives that run's token only the reviewer's tools. Token
  counts come back through `RunSink.count` as they do for the chat.
- **The in-app agent on an API key.** A second, small loop in `packages/agent` beside `Agent`
  (`packages/agent/src/loop.ts`), with the same `Provider` and `ToolExecutor` and the reviewer's tools. It
  counts tokens as the run budget does (`packages/agent/src/budget.ts`).
- **An external agent over MCP** (`cli` mode). A `review` tool returns the task text and the scopes to
  review; the agent runs them, as a subagent if it has them, and reports with `report_finding`, which the cli
  mode then lists too. The server keeps what each scope's run read, for the boundary check: every read of the
  MCP session after `review` opened the scope, since parallel subagents share the session. Tokens are unknown
  (§9, question 6); the time is from `review` to the last finding or `review` with `done`.

**When** (ROADMAP D5): on request, and at gates. Not after every change.

- *On request:* a "Review" button in the Issues tab reviews the scopes that are stale or missing; one scope
  can be reviewed again from its line. The agent can be asked in the chat ("review the supply"); it calls
  `review` with the scope.
- *At a gate:* when the agent reaches the `schematic` gate (`reach_gate`, `packages/agent/src/gate.ts`), the
  scopes that are stale or missing are reviewed before the gate card is made, and the card lists their
  findings with the open ones. Later gates review again only what changed.
- Scopes are reviewed one after another, so the user sees each come in and can stop the rest.

**Cost.** Each record keeps its tokens (in, cache, out), time and engine. The Issues tab shows it on each
scope ("Power in: reviewed, 2 findings, 14.2k tokens, 38 s"); the gate card shows the reviews' total since the
last gate. A review started by an in-app run at a gate counts towards that run's budget.

## 6. The first reviewer: schematic

`REV.SCHEMATIC`: one block's circuit read against the datasheets of its ICs and the nets it shares with the
rest. It asks what an engineer asks in a schematic review: is every pin used as its datasheet allows, does
the circuit follow the typical application and where not, why; are values, ratings and polarities right; what
happens at reset and power-up; does the interface match what sits on the other end of the net.

Why this one first, and not the brief reviewer that ROADMAP A3 names (§9, question 1):

- Q6's faults are circuit faults in one block; the brief reviewer reads the conversation, which the seeded
  faults do not have and the design file does not store.
- A1 already holds much of the brief against the design: spec items with `part` and `measure` verifiers.
- It is the general case of the datasheet reviewer (A4): A4 then narrows the task to one IC and adds
  layout advice as constraints, on the same run, finding and record.

**Faults for it to find.** A3 adds seeded faults that no check finds, each `missed` with its `why`, for
example: the SWD header mirrored odd for even (seeded-faults.md says it would be missed), a feedback divider
that sets 3.0 V on a 3.3 V rail whose voltage is not stated, a crystal's load capacitors sized for another
crystal, two sensors on one I²C bus at the same address, an op-amp's gain resistors swapped. Each is planted
by ops on an existing golden base, as now.

## 7. Scoring against Q6

`FaultScore.reviewer` (`packages/agent/eval/faults.ts`) becomes `'found' | 'missed' | 'not run'`:

1. Solve the base, as now. Review every scope of the clean original and record it. Its findings are the
   **wrong findings on the clean original**, counted per base beside the check findings already printed.
2. Plant the fault. Review only the scopes whose fingerprint changed, as the app would.
3. **Found by a reviewer** when a new `REV.*` finding names an entity in `at` (or a pin of a part in `at`),
   the same rule as for checks. Else **missed**. The other new findings are printed, not scored.
4. Print tokens and time per fault and in total.

**In `npm test`, deterministic.** A scripted reviewer: a `ScriptedProvider`
(`packages/agent/src/providers/scripted.ts`) per fault replays the `report_finding` calls a reviewer would
make, with their tool calls for evidence. It tests the plumbing, not a model: the boundary refusals, the
fingerprints (only changed scopes reviewed again), the record, the score, the count of wrong findings.
`packages/agent/test/faults.test.ts` keeps asserting each fault's check result; a new `expect.reviewer`
(`found` or `missed` with the scripted reviewer) is asserted beside it.

**Real models by hand only.** `npm run eval:faults -- --reviewer claude [claude options]` runs each review
through the headless eval server (`startHeadlessReview`, `packages/agent/eval/headless.ts`, which lists only the
reviewer's tools: the eval's stand-in for `McpMode` `review`, A3e), as `npm run eval:mcp` does
(`packages/agent/eval/mcp-cli.ts`). The `claude -p` run is the `Provider` of `reviewScope`
(`packages/agent/eval/review-claude.ts`): each tool call it makes comes back from `step` as a tool use and the
loop's result answers it, so `report_finding` goes through `checkFinding` and the record as the scripted
reviewer's does, and the score is the same code. Tokens are those of Claude's result (`unknown` when it has none);
time is the run's. It spends on the user's model, so CI never runs it, and its results fail nothing.
Its table, with the model and date, goes into seeded-faults.md; that table is A3's done-when.

## 8. Pull requests

Each with its tests and doc update; a CHANGELOG entry only where users can see it.

| Id | Size | What | Done when |
|---|---|---|---|
| A3a | S | `ReviewFinding` and `Evidence` in the schema; the boundary check as a pure kernel function, given design, scope and what was seen | Tests: each refusal of §2 with its message; a finding that passes; entities on a second board |
| A3b | S | Scopes and fingerprints; `get_review_scopes` in `QueryOp`, [ops-api](ops-api.md) | Tests: the fingerprint is the same after moving a symbol, a part, redrawing; changes with a value, a net, a card, a board; mates are scopes; loose parts; a design without blocks; ops-doc test |
| A3c | M | `Design.reviews`, `record_review`, fresh findings in `diagnostics()`, stale ones out, waivers, `mustFix`, scorecard family; [data-model](data-model.md). Built: the records, `record_review`, fresh and stale, `review` in `get_review_scopes`, waivers, `mustFix`, the scorecard family (counted by `checkFamily`, absent without fresh open findings), `evidence` on `Diagnostic` (REV.* only) | Tests: record, change the block, gone, undo, back; another block's change leaves it; save and load; a design without reviews unchanged; waived, `mustFix`, scorecard, evidence, on two boards; `test:derived` |
| A3d | M | The run in `packages/agent`: task text, tool set, `report_finding`, cost; the scripted reviewer; the reviewer column in `eval:faults`; the new `missed` faults. Built (part 1): `reviewerTools(engine)` with `report_finding` (`packages/schema/src/review.ts`, beside `FindingInput`: `tools.ts` cannot import it), the task text [review-schematic](review-schematic.md) (passed in by the caller, as the app and the eval load the guides), `reviewScope` (`packages/agent/src/review.ts`) returning the `record_review` op with its cost; tested with a scripted model, on two boards too. Built (part 2a): `reviewFaults` (`packages/agent/eval/faults.ts`) scores the reviewer column as above (each clean original reviewed once per run, its records replayed for each fault on it; `REV.*` kept out of the check column), `faultTable` prints the wrong findings per base and tokens and time per fault and in total; `expect.reviewer` in `faults.json`, asserted with a scripted reviewer in `faults.test.ts` (found on two boards, missed, a wrong finding, only changed scopes reviewed again). Built (part 2b): five `missed` faults no check finds ([seeded-faults](seeded-faults.md)): the SWD header mirrored, a divider setting 3.0 V on an unstated +3V3, crystal load caps for another crystal, two SHT40s at one I²C address, and on the LED board of the two-board stack a button to the rail that BTN's pull-up (on the main board) makes useless; the scripted reviewer finds three of them, with calc and design_query evidence. Not planted: an op-amp's gain resistors swapped (no base has an op-amp). Built (part 2c): `npm run eval:faults -- --reviewer claude [claude options]` (§7), `--faults` to run some; tested with a fake claude, on two boards too. A3d is done | `npm run eval:faults` prints the column and the wrong findings; `faults.test.ts` asserts the scripted results |
| A3e | M | Starting it: the Issues tab button and per-scope line with cost, the tab loop, `McpMode` `review`, the `review` tool for external agents; [ai-loop](ai-loop.md), [ui](ui.md); CHANGELOG. Built (part 1, the server side, `tools/server/src/review.ts`): `McpMode` `review` lists `reviewerTools` only; in `cli` mode `review` answers the task text (`get_guide` `review_schematic`, from the tab as the guides are) and the stale or missing scopes (or one given) with their open findings on their parts, and opens a run per scope that keeps every read of the session made after it; `report_finding` (with `scope` when several are open) is refused unless its evidence is one of those reads (matched as `checkFinding` does; a datasheet page by the refdes read), then the scope's findings so far go to the tab as one `record_review`, whose `checkFinding` gives the other refusals; `review` with `done: true` records the scope, also with nothing found. Cost: engine `cli`, time from `review` to the last finding or `done`, tokens absent (unknown; `cost.tokens` is optional). Built (part 2a): a transaction of `record_review` ops only is committed at once as one history step, undoable, with no changeset to accept, whichever engine sent it (`commitsAtOnce` in `packages/kernel/src/kernel.ts`, used by `transact`; `TransactionResult.committed` tells the app to save); while another change is pending the record joins it, as its fingerprint is of that working copy; a transaction that mixes it with other ops stays pending. The Issues tab ends with a line per scope with its cost (`KernelState.reviews`, `get_review_scopes` with each record's `cost`; [ui](ui.md) §2). Built (part 2b): the Issues tab's Review button reviews the stale and missing scopes one after another on the chat's API provider and model (`reviewStale` in `packages/agent/src/review.ts`, `App.review`), each record committed at once so its line updates; Stop starts no more and drops the scope under way (not recorded); a line's ↻ reviews that scope again; without an API provider the button is disabled with the reason. Its tokens are in each record's cost, not in the chat's run budget (that is the gate's, A3f). Built (part 2c): with the chat on a coding agent, the Review button and ↻ send the server one `review` message per scope (`App.reviewByAgent`, the loop `reviewEach` in `apps/web/src/lib/reviewlines.ts`), the stale and missing scopes picked from the design as on an API (`staleScopes`), also before the first review; `ChatRunner.review` (`tools/server/src/chat.ts`) starts a fresh headless run (`session: null`) of the chat's harness and model with a new token whose mode is `review`, tied to a `ReviewSession` of its own (`reviewFor`): `review` on that scope gives the run its rules (the task text) and message (the scope and its open findings, as in `cli` mode); `report_finding` is checked as in `cli` mode, its `record_review` as a dry run; when the run ends well the scope is recorded once (`ReviewSession.close`) with cost engine `chat`, the tokens `RunSink.count` counted (absent when the harness reports none) and the time, and the model. The token dies with the run. A run stopped or failed records nothing, and the tab starts no more. A review run is refused while a chat run or another review runs (`#busy`); the chat is not held up by a review, as on an API. | A test per engine with a scripted model: a review recorded and shown with its cost |
| A3f | S | At the `schematic` gate: stale scopes reviewed before the card; findings and cost on the card; budget. Built: when the in-app agent (API provider) reaches a gate from `schematic` on, `reviewAtGate` (`packages/agent/src/review.ts`, called by the loop before `Gates.reach`) reviews the scopes `staleScopes` gives (so a later gate only what changed since) with `reviewStale` on the agent's provider and executor, each record committed at once as from the Review button (`AgentOptions.review`, `App.recordReview`). The card gets `review` (`GateReview` in `packages/schema/src/gate.ts`): each scope reviewed with its count of findings, the scopes not reviewed and why, the summed tokens (absent, "tokens unknown", when a record has none) and time; `gateText` and the chat's card show it as "Reviews since the last gate: …", and the card's open findings take in `REV.*` findings of severity info too. Each reviewer model call's tokens are added to the run's budget; when it is over, the rest are not started and the scope under way is dropped (not recorded), and the card lists them as "Not reviewed (the run's budget ran out)"; a failed review run stops the rest the same way with its error. Left: a chat on a coding agent through the server reviews nothing at its gates (the server refuses a review run while the chat's run is under way; `ChatRunner` `#busy`), so its gate card has no review: use the Review button. | `golden-gates.test.ts` shows findings on the card from a scripted reviewer (Built: two-board-stack, a block on the second board and a mate, later gates reviewing nothing; `gate-review.test.ts`: only changed scopes, the budget) |
| A3g | S | Measured by hand with a real model; the table in seeded-faults.md; ROADMAP A3 done | Q6's table shows faults found by a reviewer that no check finds, with tokens per fault |

A3a and A3b touch no file format and no UI, and can go in either order.

## 9. Open questions for the owner

1. **First reviewer.** ROADMAP A3 says "First reviewer: the brief against the design". *Proposed:* the
   schematic reviewer first (§6); the brief reviewer after A3g, as A3h, once the conversation can be given to
   it. The ROADMAP line is changed in a pull request of its own if agreed.
2. **May a reviewer report an error?** *Proposed:* no, warning or info only. Errors are the kernel's; a
   model's opinion should not count as an error on the scorecard or in the eval's `erc_errors`.
3. **Is `record_review` a changeset to accept?** *Proposed:* no; it changes no circuit, so it is committed
   directly, undoable, and visible in the history. The findings are what the user reviews.
4. **Stale records.** *Proposed:* kept until the scope is reviewed again, one per scope key, so undo brings
   them back; dropped when their scope is gone.
5. **Which model reviews.** agent-workflows §3: "the reviewer should not be the author's". *Proposed:* the
   author's model with a fresh context in the first build; a separate reviewer model in settings later.
6. **External agents.** Is a subagent in the user's own agent independent enough, and what of its cost?
   *Proposed:* accepted; the record says the engine was `cli` and the cost is unknown unless reported.
7. **Fix hints.** *Proposed:* left out until A4; a reviewer says what is wrong, the author decides the fix.
8. **Re-review on request of a fresh scope.** *Proposed:* allowed from the scope's line (the user may want a
   second opinion), never automatic.
