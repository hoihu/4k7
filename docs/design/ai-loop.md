# AI loop, hints, BYO AI and MCP

> Part of the [architecture](../ARCHITECTURE.md). Status: draft.

## 1. Agent loop

```mermaid
stateDiagram-v2
  [*] --> Understand
  Understand --> Plan: request + references + ledger + design summary
  Plan --> AwaitPlanApproval: Step mode
  AwaitPlanApproval --> Act
  Plan --> Act: Review / Autopilot
  Act --> Verify: transaction (dry-run)
  Verify --> Act: errors → fix (budget left)
  Verify --> Escalate: errors and budget used up / conflicting constraints
  Verify --> Propose: clean (or waivers drafted)
  Propose --> Commit: accepted / Autopilot
  Propose --> Act: rejected with feedback
  Escalate --> [*]: ask user a specific question
  Commit --> [*]
```

- **Understand**: resolve references ("this", lasso selection, "the buck"), parse hints into
  draft ledger entries, and pick a recipe if one matches.
- **Plan**: a short, numbered plan the user can see (and in Step mode must approve), e.g.
  "1. Add U1 + input caps 2. Feedback divider for 3.3 V 3. Inductor per datasheet eq. 12 …".
- **Act**: tool calls against the ops catalogue, always in a transaction with `dry_run: true` first.
- **Verify**: kernel diagnostics go back to the model. There's a **fix budget** (default 5 rounds) so a
  weak model doesn't loop forever. Once no errors are open, drawing warnings (`SCH.*`, not the
  rules the layout follows itself) that the turn brought get one **review round**: the model is
  asked to look at the page, fix what reads badly (with the checks' suggested ops, e.g. `constrain
  arrangement up` for a pull-up drawn hanging) or say why it stays. Warnings that were there
  before the turn are not raised again.
- **Escalate**: instead of guessing, the agent asks one concrete question with options
  ("Inductor saturation current: 3 A part is 6×6 mm; 2.5 A part is 4×4 mm. Which?").
- **Propose → Commit**: a changeset with summary, ghost diff and diagnostics delta.

### Context strategy
The model never gets the whole design by default. It gets:
- a **design summary** (sheets, blocks, part counts, open diagnostics, ledger); its diagnostics and their counts are
  those of `get_diagnostics` (the kernel's `diagnostics()`: the schematic's, the board's copper shorts and the
  assembly's checks, in the app also the production files' findings), which the kernel port's `snapshot()` gives,
  not `state()`'s schematic-only list the app's Issues count,
- the **references** the user made (selection → entity IDs + short descriptions),
- query tools to pull detail on demand,
- optionally a **rendered snapshot** of a region for vision-capable models (layout judgement,
  "does this look clean?").

Stable prefix content (system prompt, op schemas, recipe) is ordered so provider prompt caching works.

The spec ([spec](spec.md) §7, §8): when the design has one, `formatDesignContext` (`packages/agent/src/prompt.ts`)
adds after the diagnostics a line `spec: 9 items, 7 verified, 1 violated, 1 unverified, 2 assumed` and one line
per item that is not verified (`  q_1a violated "A USB-C input": no fitted connector has pins CC1 and CC2`),
from the kernel's `state().spec`, which the kernel port's `snapshot()` passes on; the `SPEC.*` findings are then
not listed among the diagnostics. A design without a spec gets the same text as before. The guide
(`DESIGN_GUIDE`, "The spec:") tells the agent to write the items from the brief in its first transaction, mark
what it assumed, and read `get_spec` before `propose`. `propose` (in the app and in the eval's headless server,
through `specRefusal`) refuses while an item is violated and not waived, unless the agent names it and why in
`spec_open` (spec.md §5); the app keeps that text with the proposal in the conversation.

What the agent changed, in words ([diff-overlay](diff-overlay.md) §3): `design_query get_diff against: opened`
gives the text `4k7pcb diff` writes, from the design as opened to the working copy (*committed*: only the
pending change; a history step; a project in the projects folder, which the app reads for the query as for
`list_blocks`). The guide's line has the agent read it before `propose`, to check the change against the request
and to summarize it for the user. It is a kernel query, so the in-app agent and MCP get it alike.

## 2. Guardrails that make errors unlikely

| Guardrail | Effect |
|---|---|
| Typed ops + kernel validation | Malformed or impossible edits are refused with reasons |
| Hard constraints | Ledger `hard` entries can't be violated. Conflicts are reported, never silently resolved |
| Semantic ERC from Part Cards | Datasheet requirements (decoupling, BOOT caps, pull-ups, abs-max) become checks |
| Engineering calculators as tools | `calc.divider`, `calc.buck_inductor`, `calc.impedance`, `calc.track_current`. The model calls them instead of doing maths in its head. Results are logged in the changeset. `divider`, `led_resistor` and `rc` take the parts' tolerances and add the worst-case and RSS band of their output ([tolerances](tolerances.md)) |
| Checker role | Optional second model reviews a changeset against the request + ledger ("did it do what was asked?") |
| Fix budget + escalation | No endless loops. Uncertainty becomes a question |
| Autonomy modes | Review by default. Autopilot is opt-in per project |
| Deterministic solvers | Geometry is reproducible. The model can't produce a "slightly off" pad |

## 3. Hints → constraints

1. The user writes a hint or does a gesture (drag, lasso + text).
2. The agent (or a cheap *summarizer* model for simple hints) maps it to one or more constraint ops.
   Ambiguous refs are resolved against the selection first, then by name.
3. A **confirmation chip** appears: `left_of(V1, U1) · placement · soft ✓ ✎ ✕`. It's accepted implicitly
   when the changeset is accepted.
4. The entry goes into the ledger with its source message. Later solves respect it. If it becomes
   unsatisfiable, it shows as `violated` with the reason.

Parameter hints ("make C1 100 µF") become `set_param` + a `param` constraint, so a later
"optimise BOM" pass can't quietly change it back.

## 4. Bring your own AI

| Provider | Browser-direct? | Notes |
|---|---|---|
| Anthropic (and Anthropic-compatible gateways) | yes (`anthropic-dangerous-direct-browser-access` header) | Tool use, vision, prompt caching. `AnthropicProvider` |
| OpenAI / Azure OpenAI v1 | yes | `OpenAICompatProvider` (Chat Completions + SSE, plain fetch) |
| Google Gemini | yes | Through its OpenAI-compatible endpoint |
| OpenRouter | yes | Access to many models with one key |
| Ollama / LM Studio / vLLM | yes if CORS is enabled on the local server | Local/offline |
| Anything else OpenAI-compatible | yes if it allows browser requests (CORS) | Company gateways (LiteLLM…). Not yet: through the relay |
| A coding agent's plan (Claude, Copilot, Codex, OpenCode's providers) | through the local server | See §6: the server runs the agent's CLI |

The services and their defaults are in `packages/agent/src/providers/services.ts`.

**Model roles** (configured per project, with defaults per provider):
`planner` · `vision_extractor` · `checker` · `summarizer`. The UI shows expected token cost per
changeset and a monthly budget cap.

Capability detection: on setup, a short self-test (tool call round-trip, JSON-schema adherence,
vision on a sample datasheet page) grades the model and warns if it's unlikely to be reliable
for a role.

## 5. MCP extensibility

- **Remote MCP servers** (Streamable HTTP + OAuth) are added in settings: URL, auth, **trust level**
  (`read-only` / `ask per call` / `trusted`), and a tool allow-list.
- Their tools reach the agent namespaced (`lcsc.search`, `acme.pdm_lookup`, `spice.simulate`).
- Tool results are **untrusted data** in the prompt: wrapped, labelled with their source, and never
  treated as instructions.
- Typical community servers we expect: distributor search/stock/pricing (DigiKey, Mouser, LCSC),
  PLM/PDM lookups, SPICE simulation, thermal estimates, fab quoting.

### Recipes
A recipe is a small package: `recipe.json` (name, match hints, tool allow-list, default
constraints) + `prompt.md` + optional reference sub-circuit (`.twd` fragment). Examples:
"USB-C sink with ESD", "STM32 minimum system", "Buck, TPS5433x family", "RS-485 with isolation".

### Blocks from other projects, implemented
The proven blocks of the user's own earlier projects are the first reference sub-circuits.
`design_query list_blocks { project }` lists the functional blocks of another project in the
projects folder (parts, params, internal and boundary nets; [ops-api](ops-api.md) §7), read-only.
`design_edit import_block { project, block, nets }` copies one in once every boundary net has a target
here; the agent then rechecks the values its result lists against this design's requirements (a
feedback divider set for 5 V, a current limit) with set_param. Shipped recipes come later.

## 6. Local relay (`tools/server`), implemented

```
Claude Code ──MCP stdio──▶ 4k7-server (Node, 127.0.0.1:7777–7781) ──WebSocket──▶ browser tab (kernel + UI)
```

The server also serves the built app on its port, so `npx github:hoihu/4k7` is the whole app: the page comes from
`http://localhost:7777` and talks to the server on its own origin (no website reaching into the computer, which Chrome
gates behind a permission and Safari blocks).

```sh
claude mcp add --scope user 4k7 -- node <repo>/tools/server/src/main.ts
```

- **Access key**: a random UUID (`accessKey`) is created once and kept in `~/.4k7/server.json`. The app's address
  carries it (`http://localhost:7777/<access-key>`, plus `?port=<port>` when another server serves the app); the page is
  served only at that path, and the tab sends the key when it connects. `npx 4k7pcb` opens that link; if the tab is
  not connected, every tool answers with it. The tab remembers the key and reconnects by itself when Claude Code restarts.
- **Security**: loopback only; WebSocket connections from pages other than the app's (localhost on the server ports,
  the configured app address, the dev server in a checkout) are closed before the key is checked, so neither websites
  nor other local pages reach the server; no call is forwarded before the key matches; one connected tab at a time.
- **Tools**: one set for every engine (`agentTools(engine)` in `packages/schema/src/tools.ts`), run by one executor
  in the tab (`App.runTool`): `design_query`, `design_edit`, `calc`, `sourcing`, `kicad_library` (the user's KiCad
  libraries through the server: libraries, search (footprints, or symbols), show with the cross-check, all read-only; add_part, a part for the
  user's library from a KiCad symbol and its footprint checked against each other, [kicad-import](kicad-import.md) §3), `import_part`, `pending_import`,
  `artwork`, `read_datasheet`, `get_schematic_image`, `export_schematic_pdf`, `app_feedback` (§7), `simulate` (a bench run in ngspice, answered
  as numbers, [simulator](simulator.md) §3; `runKernelTool` runs it through the port's optional `simulate`, and where no engine is wired in,
  today everywhere, it answers that simulation is not available here yet). Only how a turn starts and ends differs: Claude Code gets
  `get_context` (design state + canvas selection + pending changeset), `propose` (hands the working copy to the user;
  **refused while errors are open**, or while a spec item is violated without `spec_open`, commits directly in Auto mode) and, from a terminal, `wait_for_review` (blocks until
  the user accepts or rejects); the in-app agent gets the state with each message and asks with `ask_user`. A question with a `default` (one of its options) does not
  end the turn: the agent goes on with it, it is recorded as an assumed spec item carrying the question (`asked`), and the state lists it
  under open questions until the user confirms or changes it ([agent workflows](agent-workflows.md) §5).
- **Schematic PDF** (`export_schematic_pdf`, no input): the tab writes the whole schematic as one vector PDF
  ([schematic drawing](schematic-drawing.md) §9) and the server stores it in the projects folder (`PUT /api/exports/<name>`
  in `tools/server/src/storage.ts`: a `.pdf` name with a project id's characters, no path, no `..`, written atomically; a
  project file can never be its target) as `<project>-schematic.pdf`. The answer gives the absolute path, the page count
  and each page's number and name. Without a server (or an older one) the browser downloads the file and the answer says so.
- **Plan step** (opt-in per project, Settings → General → Plan step; `"planStep": true` in the project file beside the
  conversation, off when absent): from a terminal the agent also gets `propose_plan { steps: string[], summary? }`. The
  app shows the steps, numbered, as a card in the chat, read-only, with Accept / Reject and a comment box. `wait_for_review`
  returns the decision with the comment (`plan accepted. The user's comment: …`), and the plan comes before a pending changeset.
  A decision made before the agent waits is kept for its next `wait_for_review`. A newer plan supersedes a pending one;
  clearing the chat or opening another project leaves it undecided. Auto mode does not accept a plan by itself.
  `get_context` reports `plan_step: on|off`, and the server `instructions` tell the agent to send a plan first when it is on,
  for any task that adds more than about 10 parts. The tool is listed whenever the server runs for a terminal agent, and the
  tab refuses it when the project has the step off ("the plan step is off for this project …"). The tool list is fixed when
  the client connects, and only the tab knows which project is open. Not yet for a terminal agent: tracking the steps, editing them, or
  linking a later `propose` to a step. The in-app agent has `propose_plan` too, without a review, and tracks its
  steps with `update_plan` ([agent workflows](agent-workflows.md) §5). Logic in `apps/web/src/lib/plan.ts`.
- **Gates**: every engine has `reach_gate { gate }`, which answers with the gate card; the in-app agent's run ends
  there and the card is posted in the chat ([agent workflows](agent-workflows.md) §5). From the `schematic` gate on,
  the in-app agent first reviews the scopes stale or missing (`reviewAtGate` in `packages/agent/src/review.ts`, given
  by the app as `AgentOptions.review`), each record committed at once; the card lists their findings with the open ones
  and their cost (`GateCard.review`). The reviews' tokens count towards the run budget: when it runs out the rest are
  not reviewed and the card names them ([reviewers](reviewers.md) §5). A chat on a coding agent does not review at its gates yet.
- **Review loop** (the Issues tab's Review button; [reviewers](reviewers.md) §5): `reviewStale`
  (`packages/agent/src/review.ts`) reviews the stale and missing scopes, or the ones given, one after another, each a
  fresh `reviewScope` run on the chat's `Provider` with the tab's executor (`App.runTool`) and the reviewer's tools, and
  hands each `record_review` to the tab, which commits it at once. On abort the rest are not started and the scope
  under way is dropped. Its tokens are kept in each record's cost and not counted in the chat's run budget (a review at
  a gate is, see Gates). With the chat on a coding agent (`provider: 'agent'`) each scope is instead a `review` message to
  the server: `ChatRunner.review` runs the chat's harness headlessly with a token in `McpMode` `review` and records the
  scope when the run ends, with the tokens it counted (`reviewEach` in `apps/web/src/lib/reviewlines.ts`).
- **Prompt**: the design guidance is one text (`DESIGN_GUIDE`, `packages/schema/src/guide.ts`); the in-app system prompt
  and the server `instructions` (the external agent's equivalent of the system prompt) only add their engine's framing.
- The in-app agent and an external agent never edit at the same time: server calls are refused while the in-app agent runs.
- **App chat via a coding agent** (`npm run server`): the tab sends chat messages over the WebSocket with the agent it
  chose (`harness`: `claude-code`, `copilot`, `codex`, `opencode`; `tools/server/src/harness/`); the server runs that CLI headlessly
  with the 4k7 `/mcp` endpoint as its only tool source. Claude Code:
  `claude -p --output-format stream-json --include-partial-messages --tools "" --strict-mcp-config --mcp-config <http>
  --allowedTools mcp__4k7 --permission-mode dontAsk --append-system-prompt <chat rules> [--resume <session>]` in a
  neutral working directory and streams text back. The headless Claude reaches the 4k7 tools through the server's
  `/mcp` (Streamable HTTP) endpoint, which only accepts the bearer token issued to that run and refuses browser origins.
  No `wait_for_review` in chat mode: the user reviews after the turn.
  - **GitHub Copilot CLI**: `copilot -p --output-format json --additional-mcp-config <http> --disable-builtin-mcps
    --available-tools 4k7 --allow-tool 4k7 --no-custom-instructions --session-id=<id>`. It has no system-prompt option, so
    the chat rules open the first message of a conversation. Token totals are per session; a run's are the difference.
  - **Codex CLI**: `codex exec --json --skip-git-repo-check -c … -`, or `codex exec resume … <id> -`, the message on stdin.
    Codex has no list of allowed tools, so `-c` switches off each thing it would add (`FEATURES_OFF` in `harness/codex.ts`, web search,
    sub-agents) and, by name from `codex mcp list --json`, the user's own MCP servers; the rules replace its prompt through
    `model_instructions_file`. The user's login, provider and model stay, and so does `~/.codex/AGENTS.md`, which no setting
    leaves out. Three settings on the 4k7 server make it work at all: `default_tools_approval_mode = "approve"` (headless, Codex
    cancels a call it would ask about), `tool_input_schema_max_bytes` (above 5,000 bytes it strips a schema to nothing, and
    `design_edit`'s is 90,000) and `features.code_mode.direct_only_tool_namespaces` (current models otherwise reach MCP tools only
    from a script). `apply_patch` stays on offer, because only the model catalog decides that, and the read-only sandbox refuses it;
    `exec`/`wait`, on current models, are JavaScript with no files or network; `send_message_to_user_async`, which the catalog gives
    some models (Codex 0.171), only adds a message to the reply. Output comes a message at a time, and its token totals
    are per session like Copilot's. `npm run check:codex` runs the real CLI through the harness against a stand-in for the API and
    fails on any other tool, because a new Codex can add one the harness does not know of. Needs Codex 0.158 or newer: older ones
    strip the schema whatever the setting.
  - **OpenCode**: `opencode run --format json --agent 4k7-chat`, the agent (prompt, `tools: {"*": false, "4k7_*": true}`,
    permissions) and the remote MCP server given in `OPENCODE_CONFIG_CONTENT`, the message on stdin. `opencode run` can
    exit before printing its last step, so the session is read back with `opencode export` afterwards.
  - The welcome message lists every agent and whether it is installed (`harnesses`); OpenCode's model list follows later.
- Not yet: proxying the user's stdio MCP servers and CORS-blocked providers through the relay.

## 7. The agent's notes on 4k7 (`app_feedback`), implemented

The agent is the one who works with the router, the placer, the checks and the op catalogue, so it sees best where
they get in the way. It writes that down while it works, and the user picks the notes up later.

- **The tool**: every engine that designs has `app_feedback { title, kind, area, detail }` (`FEEDBACK_TOOL`,
  `packages/schema/src/feedback.ts`; the datasheet importer has it too, see below; a reviewer does not). `kind` is `bug`, `missing`,
  `unclear`, `slow` or `idea`; `area` is `schematic`, `placement`, `routing`, `checks`, `parts`, `sourcing`, `fab`,
  `enclosure`, `tools` or `other`. It is about 4k7 itself, never about the user's design. It changes nothing in the
  design, does not end the turn and asks the user nothing; the answer is "Noted. Go on with the task".
- **When**: the guide every engine gets (`DESIGN_GUIDE`, "Notes on 4k7 itself") tells the agent to note a thing at the
  moment it costs effort. An agent busy with its task does not think of it by itself, so a run is reminded once: the
  third tool call of a run that failed or was refused ends with one line saying so (`Friction`,
  `packages/agent/src/friction.ts`: the in-app loop for its own runs, `App.handleServerCall` for a coding agent, where
  `get_context` or a chat message starts a run). A run without failed calls is never reminded, a note made before the
  third failure settles it, and a reviewer's run gets none. No model call is added for it.
- **What is kept**: the tab adds who noted it (the coding agent or the API and model), the app's version and the last
  eight tool calls before the note as the chat's activity list shows them (`ok · query · get_board: 12/14 nets routed`).
  A note that repeats an earlier one (the same area, and titles sharing six in ten of their words that carry meaning:
  `sameFeedback`) becomes one more report on it, counted, with the newest five reports kept. The agent is not shown
  earlier notes: how often a thing is noted is the measure of how much it hurts.
- **The datasheet importer** (`ingestTools`, [part ingest](part-ingest.md)) has the same tool beside `submit_part`,
  worded for an import (page text that lost a table's columns, a section `index.txt` did not lead to, a refusal of
  `submit_part` that the datasheet contradicts, a fact the draft has no field for), and its prompt says when to use it.
  The server adds the kind of run to every note it forwards (`from`, its `McpMode`); for `ingest` the tab keeps the
  note with "datasheet import" as who noted it and the import's own log in place of the tool calls (the part number
  and pass first), adds a line to that log, and does not make it wait for the in-app agent. The second pass of an
  import that finds what the first noted adds no second report.
- **Where**: one JSON file per note in `~/.4k7/feedback` (the server's record store beside `library` and `artwork`),
  for every project. Nothing is sent anywhere.
- **The user's side**: Settings → Agent feedback lists the notes, newest first, each with its kind, area, count, the
  detail, the calls before it and the earlier reports. *Open GitHub issue* opens GitHub's new-issue form for the 4k7
  repository with the note as title and text (`feedbackIssueUrl`; cut to an address of 7,000 characters; the label
  `agent-feedback` when the repository has it), where the user reads and submits it; the note is then marked.
  *Copy* puts one note on the clipboard as Markdown, *Copy all* every note as one text, the ones noted most often
  first (the notes file a developer hands to a coding agent). A toast says when a note was made; the call is in the
  chat's activity list as `feedback · <kind>`.
- **Eval**: a run of the eval (the loop's `runTask`, and the headless server) keeps the notes in the score's
  `feedback`, so a batch of tasks also says what got in the agent's way.
- Not yet: notes by the reviewers, and a note taking a picture along.
