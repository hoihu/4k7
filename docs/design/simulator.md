# Simulator

> Package P3 of the [roadmap](../ROADMAP.md). Status: in progress, 2027-01-02. Step 1 is built (§6, row 1). 1a: the
> `Bench` type (`packages/schema/src/sim.ts`), `spiceNetlist`'s `opts.free` and `benchDeck`
> (`packages/kernel/src/simulate.ts`), with the goldens in `packages/kernel/test/simulate/__snapshots__/`. 1b: `readRaw`,
> `simMeasures` (the measures and the settling rule), `simTrace` and `engineError` in the same file, tested on native
> ngspice output in `packages/kernel/test/simulate/fixtures/`. Step 2a is built: the `simulate` tool (`SimulateInput`,
> `TOOL_NAMES.simulate` in `packages/schema/src/tools.ts`), `SpiceEngine`, `simAnswer`, `runBench` and `simText` in
> `simulate.ts`, `Kernel.simulateDeck`, the optional `KernelPort.simulate` and its case in `runKernelTool`
> (`packages/agent/src/tools.ts`), tested through a fake engine on the fixtures (`packages/agent/test/simulate.test.ts`).
> Step 2b is built: the headless eval's native engine (`findNgspice`, `ngspiceEngine` in `packages/agent/eval/ngspice.ts`)
> is its port's `simulate` where ngspice is on the PATH, tested with real ngspice against the fixtures
> (`packages/agent/test/ngspice-engine.test.ts`, skipped without it). The app has no engine yet, so there the tool
> answers "simulate is not available here yet". Step 3 or 4 is next. Nothing runs a deck in the app yet. It needs P2
> ([simulation-netlist](simulation-netlist.md)), which is built except step 4 (`check:ngspice`, PR #555) and step 5b (a
> card's model in the netlist, PR #557). It belongs to milestone 4 ("Proved before built"). P4 (benches as checks) and
> P5 (model work) build on it. D3 (ROADMAP §8) put simulation in the core: an ngspice WebAssembly build, loaded on first
> use, with the licences of what it bundles checked in P3.
>
> In short: P2 gives a flat SPICE deck of a block with its ports, supplies and unmodelled parts
> (`spiceNetlist`, `design_query get_netlist`). Nothing runs it. There is no engine and no worker for it, and no
> plot; the tool exists (step 2a) and answers that no engine is wired in. An engine exists as a package: `eecircuit-engine` (npm, MIT wrapper, ngspice-47 compiled with Emscripten). Its
> 2.2.0 runs 4k7's goldens in Node 24 and gives ngspice's own numbers (§1, "The engine"). It is heavy, though: 24 MB
> of JavaScript (6.8 MB gzipped) with the 7.5 MB WebAssembly and IC-process model cards inlined. Its licences go past
> ngspice's BSD: LGPLv2 parts, MPL-2.0, ECL-2.0, Apache-2.0 and PTM cards with their own terms. P3 is therefore:
> - a pure bench-to-deck builder and a reader of what ngspice returns, in the kernel;
> - an engine boundary that the tests fake;
> - the WASM engine in its own worker, loaded on first use;
> - a `simulate` tool with numbers for the agent and a plot in the chat for the user;
> - the licence check.
>
> That is six small PRs, the roadmap's **M**, if the owner accepts `eecircuit-engine` as the engine after the licence
> check (§5, question 1). If the check asks for a lean ngspice build of our own instead, that is one more step (S–M),
> and P3 ends at the upper edge of M. "What is the ripple?" on the 12 V buck gets a number before P5 in one way only:
> the bench drives the switch node with an ideal source and names it (§2, story 1). The regulator itself has no model
> until P5.

## 1. What exists

**The netlist (P2).** `spiceNetlist(d, sel, opts)` (`packages/kernel/src/spice.ts`) takes `block` (a title, with the parts
`reviewScopes` guesses into it), `refs`, and `board` with a block. It returns `{ text?, nodes, ports, sources, elements,
unmodelled, notes }`:
- `text`: the deck. It has no analysis and ends in `.options rshunt=1e12` and `.end`.
- `nodes`: node → net name and net id.
- `ports`: the nets that leave the selection, with their outside pins and, on several boards, the boards and mates
  they cross.
- `sources`: a power net with a declared voltage that no selected part drives (`pwr_out`). It becomes
  `V_<node> <node> 0 DC <v>`, an ideal source.
- `elements`: each part with its SPICE names and what was taken ("ideal capacitor 10 nF (no esr)").
- `unmodelled`: ref, part, why. Then there is no `text`.

`opts.values` replaces nominal R, C, L values per component id (for P4's corners), and a bad override is an error.
`design_query get_netlist` (`Kernel.query`, `packages/kernel/src/kernel.ts`; `QueryOp` in
`packages/schema/src/ops.ts`; hint in `QUERY_HINTS`, `tools.ts`) gives the agent the same answer. Node names are the
nets' names lowercased (`+3V3` → `p3v3`), so ngspice's `v(p3v3)` maps straight back to a net. The goldens are in
`packages/kernel/test/spice/__snapshots__/` (`anti-alias.cir`, `buck-divider.cir`, `buck-output-filter.cir`,
`led.cir`, `two-board.cir`). PR #555's `check-ngspice.mjs` (in `scripts`) appends `.control` / `op` / `print all` to each
golden and runs Ubuntu's `ngspice -b`. It skips with a note where ngspice is missing, except with `CI` set.

**The model slot.** `PartCard.model` (`packages/schema/src/part.ts`, set by `set_model` and removed by `remove_model`
in `partops.ts`) holds a model's text, `kind`, `ports`, `instances`, `dialect` (`spice3 | pspice | ltspice`, "P3
sets ngspice's compatibility mode from it") and `from` with its hash and licence. `readModel` (`spice.ts`) refuses
`.control`, `.include`, `.lib`, analyses, `.options` and encrypted text. On `main` the writer still reports a card
model as unmodelled ("set_model comes in a later step", `spice.ts`). Writing it into the deck is PR #557. So in P3
only generic R, C, L, LEDs and diodes from `vf` simulate until #557 lands.

**Where the engine could live.** The app runs six workers from `apps/web/src/lib`: `kernel.worker.ts`,
`board.worker.ts` (routing), `netcheck.worker.ts`, `trial.worker.ts`, `helper.worker.ts` and `enclosure.worker.ts`. The
enclosure is the precedent for P3 (`enclosureClient.ts`, [enclosure](enclosure.md) §5.1, §8):
- A WebAssembly engine (`manifold-3d`, whose `manifold.wasm` is 541 kB) is fetched only when the first render asks
  for it (`loadAssets`).
- The engine runs in a worker of its own.
- A render that runs past `RENDER_MS = 45_000` ends with a report, "well under the minute the server and the MCP
  clients wait for a tool". The server's default call timeout is 60 s (`callTimeoutMs`,
  `tools/server/src/server.ts`).

The page's Content-Security-Policy (`apps/web/index.html`) allows `script-src 'self' 'wasm-unsafe-eval'`, `worker-src
'self' blob:` and `connect-src 'self' …`. It does not allow `data:` in `connect-src`.

**How tools reach the kernel.** There is one tool list, `agentTools(engine)` in `packages/schema/src/tools.ts`. The
in-app agent, MCP (`tools/server/src/mcp.ts`, which relays to the open tab) and the headless eval
(`packages/agent/eval/headless.ts`) all use it. The kernel's own tools (`design_query`, `design_edit`, `calc`) run in
`runKernelTool` (`packages/agent/src/tools.ts`) against a `KernelPort` (`packages/agent/src/types.ts`: `transact`,
`query`, `snapshot`, `settle?`). The headless eval answers other tools with "not available in the headless eval
server". Tools that need the browser (`render_enclosure`, `get_board_image`) are cases in `App.runTool`
(`apps/web/src/lib/app.svelte.ts`). They return text and images, a label and a detail for the chat's tool line.
`Kernel.query` is synchronous (`query(input, ctx): unknown`), so a simulation taking seconds in another worker
cannot be a `design_query` op.

**What the user sees of a tool.** A chat message (`ChatMessage.svelte`) is a list of segments: `text`, `thinking`,
`tool` (one line: ✓, label, detail), `verify`, `question`, `gate` (`GateCard.svelte`), `error` and `note`. No chart
of any kind exists in `apps/web`. The chat is kept in the project file.

**The download.** `scripts/package.mjs` bundles the server and copies the built app (`apps/web/dist`) to `dist/app`.
`scripts/bundle.mjs` wraps that with Node for macOS, Linux and Windows, and refuses native `.node` modules. An
engine inside the web app's build needs nothing per platform. The build writes `THIRD-PARTY-NOTICES.txt` from every
bundled package's licence files (`apps/web/third-party-notices.ts`: files named `licen[cs]e*`, `notice*`,
`copying*`). `scripts/check-package.mjs` checks that the file ships.

**The engine: what exists, verified on 2027-01-01.** Numbers marked (verified) were measured here. The rest are
sources or assumptions, and are named as such.
- `eecircuit-engine` on npm (verified: `npm view`). It is the engine of [EEcircuit](https://github.com/eelab-dev/EEcircuit),
  which ROADMAP's sources already cite. It has 101 versions, and 2.0.0, 2.1.0 and 2.2.0 all came out on 2026-12-29.
  Its `license` field is MIT, and its `LICENSE` is MIT, © 2024 EElab.dev.
- 2.2.0's `dist/build-meta.json` says:
  - `ngspiceRef: ngspice-47`, Emscripten 7.0.5;
  - `configure: --enable-xspice --enable-osdi`;
  - profile `cmg`, with the XSPICE code models `spice2poly`, `pwl` and `pswitch`;
  - the OSDI models BSIM-CMG, BSIM-IMG and PKP3.
- Sizes (verified, from the tarball): `dist/eecircuit-engine.mjs` is 24.0 MB and 6.8 MB gzipped. The WebAssembly is
  inlined as base64 (`data:application/wasm;base64`): 7.47 MB raw, 2.37 MB gzipped. The rest of the JavaScript is
  mostly model cards: GlobalFoundries GF180 (Apache-2.0 header), SkyWater, PTM and ASAP7. The UMD build is a second
  full copy; the app would take only the ESM. 1.5.9, an older line, is 19.0 MB with a 6.2 MB WebAssembly and still
  carries PTM and SkyWater cards. Every published version seen bundles cards that PCB work does not use.
- API (verified, `dist/simulationCore.d.ts`, `readOutput.d.ts`): `new Simulation()`, `await start()`,
  `setNetList(text)` and `await runSim()`. `runSim` gives `{ variableNames, numPoints, dataType: 'real' | 'complex',
  data: [{ name, type, values }] }`. `getInfo()` is ngspice's stdout, `getError()` its errors. There is no
  cancellation call. It uses no `SharedArrayBuffer` and starts no `Worker` itself, so it runs inside ours without
  cross-origin isolation (verified by grep of the bundle). Whether it `fetch`es its own `data:` URL, which this page's
  `connect-src` would block, is not verified. Step 4 checks it in the browser.
- Run in Node 24 against 4k7's decks (verified; a script outside the repository, the package from its own directory):
  - `start()` took 681 ms.
  - The anti-alias filter's AC sweep (601 points) took 27 ms, with f₋₃dB = 15.9155 kHz (1/(2π·1 kΩ·10 nF) = 15.9155 kHz).
  - Its step response (10 019 points) took 63 ms, with the 63 % point 10.0 µs after the step.
  - The buck output filter (below) took 1.5 s for 3 ms of simulated time and 4.8 s for 10 ms. Native ngspice-44.2
    took 2.3 s for the 10 ms, so the WebAssembly is about 2× slower.
  - The `.meas` results appear only in `getInfo()`'s text, not in the returned vectors.
  - One `.meas` that finds no crossing makes `runSim()` reject the whole run ("Simulation produced no readable
    result"), losing every other number.
- ngspice's licence (verified: `COPYING` on ngspice's SourceForge master). It is the Modified BSD licence, except:
  - `src/maths/KLU` and `src/tclspice.c`: LGPLv2;
  - `src/frontend/numparam`: LGPLv2 or newer (always built: it reads `.param`);
  - `src/osdi`: MPL-2.0;
  - `src/xspice`: public domain, except `src/xspice/icm/table`, which is GPLv2 or newer;
  - `src/maths/sparse`: MIT-style.

  The 2.2.0 build lists no `table` code model, and its log says "Using SPARSE 1.3 as Direct Linear Solver" (verified).
  Whether KLU is linked in anyway is not verified. The package ships its own `LICENSE`, `CMG-NOTICES.txt`,
  `PKP3-NOTICE.txt` and `dist/licenses/*`, but not ngspice's `COPYING`. Two of those names (`CMG-NOTICES.txt`,
  `PKP3-NOTICE.txt`) do not match `third-party-notices.ts`'s pattern, so today's build would drop them.
- ngspice's shared-library mode (`--with-ngshared`, the `ngSpice_Init`/`ngSpice_Circ`/`ngSpice_Command` API, from
  ngspice's manual, not tried here) is what a build of our own would use. EEcircuit-engine drives the ngspice program
  itself through Asyncify and a stdin hook (`setGetInput`, `Asyncify` in `engine-types.d.ts`). Its build script
  (`build-ngspice.sh`, Docker) is MIT and public. It is the recipe for a lean build.

**ngspice quirks met here** (verified with ngspice-44.2, Ubuntu's):
- In `-b` mode an `.ac` with no `.save` fails with "no data saved for A.C. Small signal analysis".
- `.meas ac … WHEN vdb(x)=-3` prints `Warning: can't parse 'vd': ignored` and still answers right.
- A node with no DC path gives "Warning: singular matrix: check node a" and "Dynamic gmin stepping failed".
- Two ideal sources in parallel give "singular matrix: check node v1#branch".
- A missing model gives "can't find model 'nomodel'" and "Error on line 3".
- `.options ngbehavior=ps` in a deck gives no message either way, and ngspice still prints "Note: No compatibility
  mode selected!" before it reads the deck.
- `.meas` with `-r` in batch mode is refused ("No .measure possible in batch mode (-b) with -r rawfile set!").
- `-r` with `.options interp` writes the `Variables:`/`Values:` header several times; a `.control` section's `write`
  gives a clean file, with a blank line after each point.
- A node with no DC path gives the "singular matrix" warnings and then "Transient op finished successfully": the run
  answers, with a meaningless voltage on that node. `engineError` treats it as an error.
- The current of a resistor saved as `@r4[i]` is named `i(@r4[i])` in the raw file.
- `.meas tran … WHEN … FROM=1u` gives the absolute time of the crossing, not the time after `FROM`.

**What is missing**, in the order it matters:
1. A bench: stimuli on ports, loads, an analysis, probes and measures, stated as data and written into P2's deck.
2. A way for a bench to free a rail P2 holds with an ideal source. In `buck-output-filter.cir`, `+3V3` is a supply
   (declared 3.3 V, and L1 and C2 have no `pwr_out` pin), so its ripple is 0 by construction.
3. A reader of the vectors and the log, with measures, a compact trace and errors in the design's words.
4. An engine behind an interface, in a worker, loaded on first use, with limits and cancellation.
5. A tool, an answer, a plot.
6. The licence check and the notices.

## 2. User stories

1. **The done-when: "what is the ripple?"** on the 12 V buck golden brief (`packages/agent/eval/tasks/buck-12v.json`):
   TPS54331 at 570 kHz (`library.ts`), L1 10 µH, C7 and C8 22 µF each on `+5V`, 1 A. U1 has no model, so
   `get_netlist { block }` over U1's block is refused (P2 story 3). What P3 can answer is the output filter driven by
   an ideal switch node. The agent calls:

   ```json
   { "refs": ["L1", "C7", "C8"],
     "outputs": ["+5V"],
     "sources": [{ "net": "SW", "kind": "pulse", "low": 0, "high": 12, "freq": 570e3, "duty": 0.41667 }],
     "loads": [{ "net": "+5V", "r": 5 }],
     "analysis": { "kind": "tran", "stop": 3e-3 },
     "measures": [{ "name": "ripple", "of": "+5V", "kind": "pp" }, { "name": "i_ripple", "of": "I(L1)", "kind": "pp" }] }
   ```

   `outputs` frees `+5V` from P2's ideal 5 V source, because the bench makes it. The answer is
   `ripple = 2.55 mV pp` and `i_ripple = 0.511 A pp`, each over the last whole period. It also says the run settled,
   because the last two periods agree within 1 %. It says what was taken: "SW driven by an ideal 0–12 V source at
   570 kHz, duty 0.417 (the bench's); U1 and D1 are not simulated: no regulation loop, no dead time, no diode drop;
   C7, C8: ideal, no esr". The numbers are verified (§1, a 10 ns step). ngspice gives 2.549 mV over one period from 3 ms on, and
   ΔI/(8·f·C) = 0.511 A / (8 · 570 kHz · 44 µF) = 2.55 mV by hand. With `esr` set on C7/C8 from the datasheet the
   ESR term appears, which is the reason to set it (P2's guide sentence). The brief's own text says "about 0.4 A
   ripple". The bench gives 0.51 A, a finding the agent can report. Before P5 this is the only honest "ripple"
   answer for this brief: the filter's ripple for a stated switch node, not the regulator's.
2. **An RC's −3 dB point.** The op-amp front end's "Anti-alias filter" (R6 1 kΩ, C5 10 nF; P2 story 1):
   `{ "block": "Anti-alias filter", "sources": [{ "net": "AMP_OUT", "kind": "ac" }], "analysis": { "kind": "ac", "from":
   10, "to": 10e6 }, "measures": [{ "name": "f3db", "of": "ADC_IN", "kind": "f_3db" }] }` gives
   `f3db = 15.92 kHz` (verified: 15.9155 kHz in ngspice and in eecircuit-engine).
3. **A divider's operating point.** The buck fixture's feedback divider (`refs: ["R1", "R2"]`, analysis `op`) gives
   `FB = 0.80526 V` from the declared `+3V3` (P2's golden, the number #555 checks). No bench source is needed: P2's
   supply drives it.
4. **An RC transient.** The same filter with `{ "kind": "pulse", "low": 0, "high": 1, "delay": 1e-6 }` on `AMP_OUT`,
   `tran` to 100 µs, and `{ "name": "tau", "of": "ADC_IN", "kind": "when", "value": 0.63212, "edge": "rise" }` gives
   `tau = 11.0 µs` measured from t = 0. `"from_time": 1e-6` gives 10.0 µs after the step (verified: ngspice's `.meas` gives 1.10050e-05 s).
5. **A measure as a number.** Each measure comes back as `{ name, value, unit, of, over }`. A measure that finds
   nothing (a `when` that never crosses) is `{ name, value: null, why: "ADC_IN never reaches 5 V (max 1.00 V)" }`,
   and the other measures stand. That is the reason 4k7 measures from the vectors itself (§3, "Measures").
6. **The user sees the plot.** In the chat, under the tool's line, a card shows the probes against time or
   frequency, with each measure marked: the ripple's pp band on `+5V` over the last period, the −3 dB point on the
   AC curve. It has a line of what was taken. The card stays with the conversation in the project file. It has no
   controls beyond hovering a point, as the roadmap's "A simulator the user drives" is not planned (§7).
7. **Several boards.** In the two-board stack (`two-board-stack.json`), R4 (330 Ω) and D1 are on the LED board. D1
   needs `vf` set (P2 story 4). The bench `{ "refs": ["R4", "D1"], "sources": [{ "net": "LED1", "kind": "dc", "v": 3.3,
   "r": 25 }], "analysis": { "kind": "op" }, "measures": [{ "name": "i_led", "of": "I(R4)", "kind": "value" }] }` drives
   `LED1`, the port that `U2.PB0` on Main drives through J2–J3. `r` stands for the pin's output resistance, which the
   agent reads from the ATtiny85's datasheet. The answer repeats P2's crossing: "LED1: driven by the bench (in the
   design: U2.PB0 on Main, through J2–J3)", and "+3V3: 3.3 V declared, made on Main, through J2–J3". The mate's
   contact resistance is not counted (P2 question 6).

## 3. Design

### The bench

A bench is data, defined once in a new `sim.ts` in `packages/schema/src` (`Bench`, zod), so that P4 stores the same object
bound to a spec item. Numbers are SI (V, A, Ω, F, s, Hz), as `set_net voltage` takes them.

| Field | What | In the deck |
|---|---|---|
| `block` / `refs` / `board` | The selection, exactly as `get_netlist` (P2 §3); the same refusals | P2's deck |
| `outputs` | Nets P2 would hold with an ideal source that this bench leaves free, because the selection makes them | The `V_<node>` line is not written; the net is a port |
| `sources` | Per net (a port, or a supply it replaces): `dc {v}`, `pulse {low, high, freq?, duty?, rise?, delay?}` (without `freq` one step at `delay`; `duty` 0.5; `rise` and fall 10 ns, at most 1 % of a period), `sine {offset, amplitude, freq}`, `ac {magnitude = 1, dc?}`, each with an optional series `r` and `to` (default ground) | `VB_<node> <node> <to> …`, with `RB_<node>` and an inner node `x_b_<node>` when `r` is given |
| `loads` | Per net: `r`, `c` or a DC current `i`, to `to` (default ground) | `RL_<node>`, `CL_<node>`, `IL_<node>` |
| `analysis` | `op`; `tran {stop, step?, start?}`; `ac {from, to, per_decade = 50}` | `.op`; `.tran <step> <stop> <start>`; `.ac dec …` |
| `probes` | Nets (`"+5V"`) and currents (`"I(L1)"` of an inductor; `"I(R4)"` of a resistor or capacitor; `"I(SW)"` of the bench source on `SW`) | `.save v(node)`, `i(l1)`, `@r4[i]`, `i(vb_sw)` |
| `measures` | `{ name, of, kind, … }`, §3 "Measures" | none: measured from the vectors |

Rules the builder holds:
- **A net gets one driver.** A bench source on a net P2 made a supply replaces P2's source, and the answer says so.
  A source on an internal net (no port) is refused: it would short what the circuit does. So is a source on ground.
- **`outputs` names a held rail.** A net in `outputs` that P2 would not hold (a port, an internal net) is refused, and
  so is a bench source on a net in `outputs`.
- **The analysis fits.** An `ac` needs a source of kind `ac`, and a measure's kind must be one its analysis gives
  (§3, "Measures").
- **A held rail is not measured.** Probing or measuring a net that P2's ideal source holds, without `outputs`,
  gives a warning in the answer: "+5V is held at 5 V by an ideal source, so its ripple is 0 by construction; list
  it in outputs". This is story 1's trap.
- **Probes default** to every measured net and current, plus every bench-driven net. `.save` always lists them. An
  `.ac` in batch mode needs it (§1), and it keeps the vectors small.
- **The transient step.** The default `step` is the smaller of `stop/2000` and 1/(50 · the fastest source's
  frequency). The run starts from the operating point, as ngspice does without `uic`.
- **Periodic sources** (pulse, sine) set a period. A `tran` of less than ten periods is refused with the number
  needed.
- **Element names** are `VB_`, `RB_`, `RL_`, `CL_` and `IL_` plus the node. A bench whose names would collide with
  a part's element is refused, and P2's lint checks that names are unique.
- **The deck** is P2's text with the bench's lines inserted before `.options`, and a comment per line
  (`* bench: SW driven 0-12 V 570 kHz duty 0.41667`). It stays ASCII. `rshunt` stays in (P2 question 2).

`spiceNetlist` gains one option, `opts.free` (net ids to leave as ports instead of supplies), for `outputs`. The
deck builder is `benchDeck(d, bench)` in a new `simulate.ts` in `packages/kernel/src`. It is pure, calls `spiceNetlist`,
and returns `{ deck, nodes, ports, probes: [{ probe, vector, net?, unit }], measures, period?, taken, warnings, notes }`
(`ports` and `notes` are P2's) or a `QueryError`. Parts that are unmodelled make it return P2's `unmodelled` list with code `SIM_UNMODELLED` and no deck.
P2 never guesses a part, and neither does P3: there is no partial run.

### Measures

4k7 measures from the vectors in TypeScript, and the deck carries no `.meas`. There are three reasons, each
verified in §1:
- eecircuit-engine rejects a whole run when one `.meas` fails;
- `.meas` results exist only as stdout text;
- `.meas ac` on `vdb` prints a warning in batch mode.

Measuring from the vectors is also pure, which makes it unit-tested and the same on any engine. P4 binds its spec
items to it. The semantics follow ngspice's `.meas`, and §4 holds them against ngspice's own `.meas` on the same
decks.

| `kind` | Analysis | Fields | Value |
|---|---|---|---|
| `value` | op | | the probe's operating point |
| `pp`, `avg`, `rms`, `min`, `max` | tran | `from_time?`, `to_time?` | Over the window. The default window is the last whole period of the fastest periodic source, else the last 10 % of the run |
| `at` | tran, ac | `time` / `freq` | Interpolated linearly (ac: magnitude in dB and phase in degrees) |
| `when` | tran, ac | `value`, `edge: rise \| fall \| cross`, `n = 1`, `from_time?` | The first time/frequency of the n-th crossing, interpolated; with `from_time`, measured from it |
| `f_3db` | ac | `ref_freq?` (default `from`) | Where the magnitude first falls 3.0103 dB below its value at `ref_freq` |
| `gain` | ac | `freq` | Magnitude in dB at `freq` |

**Settling.** When a periodic source drives a `tran`, each windowed measure is also taken over the period before
the window. If the two differ by more than 1 % (of the value, or of the probe's range for `avg`), the measure
carries `settled: false` and the note "not settled: run longer (stop ≥ …)". In the measured buck (§1), one-period
pp was 2.18 mV at 1 ms, 2.572 mV at 2 ms and 2.549 mV from 3 ms on. An unguarded 1 ms run would have given a number
15 % low. A pp taken over many periods instead of one also catches the LC filter's slow ring: 2.70 mV over the
hundred microseconds ending at 3 ms. This is the reason the default window is one period.

The one-period rule does not see the filter's own ring, though. Step 1a's deck of story 1 starts from rest (the
operating point with `SW` low, so `+5V` at 0 V), and native ngspice-44.2 gives a one-period pp of 2.320 mV at 3 ms
(the period before: 2.327 mV, within 1 %), 2.545 mV at 5 ms and 2.550 mV at 10 ms. At 3 ms the LC's 7.6 kHz ring
(Q ≈ 10 with the 5 Ω load, decaying over 2RC ≈ 0.44 ms) is still 16 mV pp over the last 100 µs. So there is a
second test, built in step 1b: the mean over one period, slid across the last 10 % of the run (at least two
periods), may move by at most 1 % of the larger of the window's pp and 1 % of the window's mean. Sliding the mean,
rather than comparing two windows, keeps a ring from hiding by aliasing. On the fixture of story 1 at 3 ms the mean
moves by 20.5 mV across the last 300 µs (the tolerance is 0.5 mV), so the ripple is `settled: false`; at 10 ms both
tests pass and the ripple is 2.544 mV (at the fixture's 12 points per period; §4.1). The second test is in pending
Martin's OK on story 1's `stop` of 10 ms (about 4.8 s in the WASM engine, §1); story 1's bench above still says 3 ms.

The note names the test that failed and suggests twice the run: "not settled (2.32 mV over the period before): run
longer (stop ≥ 6 ms)", or "not settled (the mean of +5V over one period still moves by 20.5 mV across the last 300 µs:
a slow ring or drift): run longer (stop ≥ 6 ms)". For `pp` and `rms` the 1 % of the first test is of the value; for
`avg`, `min` and `max` it is of the window's pp. A window given by `from_time`/`to_time` is compared with the same
span before it. A `tran` without a periodic source gets no verdict (`settled` absent). In an `ac`, `when`'s `value`
is in dB, as `at` and `gain` answer.

### The engine boundary

```ts
// simulate.ts in packages/kernel/src
/** An ngspice that runs a deck (the WASM one in the app, the native one in scripts, a fake in tests). */
export interface SpiceEngine {
  readonly name: string;      // "ngspice-47 (eecircuit-engine 2.2.0)"
  run(deck: string, opts: { signal?: AbortSignal; timeoutMs: number }): Promise<EngineResult>;
}
export interface EngineResult {
  vectors: SimVector[]; // { name, unit: 'time' | 'frequency' | 'voltage' | 'current' | 'notype', re, im? }
  log: string;          // stdout and stderr, for errors and notes
  ms: number;
}
```

`simAnswer(built, result, engine)` turns a built bench and an engine result into the answer (below), also pure: it
gives `engineError`'s error first, so a run that answered with a meaningless voltage (no DC path) is still an error.
`runBench(built, engine, { signal?, timeoutMs = SIM_MS })` runs the deck and calls it. An engine reports what it
cannot do by rejecting: a `TimeoutError` (as `AbortSignal.timeout` names it) becomes `SIM_TIMEOUT`, with the limit
and the transient's points, and anything else `SIM_ENGINE` with its message. `simText(answer, deck)` is the tool's
text. `Kernel.simulateDeck(bench)` is `benchDeck` on the working copy, the half the kernel worker does (step 4).
`readRaw(text)` reads ngspice's ASCII raw file (`SPICE_ASCIIRAWFILE=1 ngspice -b -r out.raw`; header `Title`,
`Plotname`, `Flags: real | complex`, `No. Variables`, `No. Points`, `Variables:`, `Values:`, verified) into one
`RawPlot` (`title`, `plotname`, `complex`, `vectors`) per analysis. A file that is cut short, binary, or has a value
that is not a number is refused with `SIM_ENGINE` and the line. The native engine and the fixtures use it.
`simMeasures(built, vectors)` and `simTrace(built, vectors)` read a `BenchDeck` (which carries its `analysis` for
this) and the vectors; `simAnswer` (step 2) puts them together. `engineError(log, nodes)` maps ngspice's messages to
codes, or gives nothing when the log has no error:

| ngspice says | Code | The answer says |
|---|---|---|
| `singular matrix: check node <n>` | `SIM_NO_DC_PATH` | "Net SW has no DC path to ground in this bench: drive it, load it, or select the part that does" (node mapped back to its net) |
| `singular matrix: check node <v>#branch` | `SIM_SOURCES_SHORTED` | "Two sources hold the same net: …" |
| `Timestep too small`, `gmin stepping failed` without a node | `SIM_NO_CONVERGENCE` | the analysis and the time, with ngspice's line |
| `can't find model`, `Error on line` | `SIM_DECK` | ngspice's line. This is our bug or a card model's (#557), never the agent's |
| the timeout | `SIM_TIMEOUT` | the limit and the points it would have taken |
| the engine fails to load or rejects | `SIM_ENGINE` | why, e.g. the chunk could not be fetched |
| no engine is wired in (`KernelPort.simulate` absent) | none, plain text | "simulate is not available here yet: …", with `get_netlist` for an ngspice of the user's own |

The codes join `RejectionCode` (`packages/schema/src/results.ts`). Every answer with an error keeps ngspice's lines
(at most 20) under `log`, so nothing is lost in the mapping.

**Limits.** A `tran` whose `stop/step` exceeds 2·10⁶ points is refused before running, with the numbers. One run
has 45 s (`SIM_MS`, as `RENDER_MS`) inside the 60 s the server and MCP clients wait. The buck's 3 ms took 1.5 s in
Node (§1). One simulation runs at a time per tab, and a second waits for the first.

**Cancellation.** The engine has no stop call, so the client terminates the worker on timeout or abort (the agent
loop's stop), and the next run starts a new one. A new worker pays the start again (681 ms in Node), which is
cheaper than a stuck one.

### The engine in the app

- A new `spice.worker.ts` in `apps/web/src/lib` imports `eecircuit-engine` with a dynamic `import()`. Vite then puts it in its
  own chunk, fetched on the first `simulate` and never at page load, so D3's "loaded on first use" holds. The worker
  keeps one `Simulation` started between runs.
- `spiceClient.ts` beside it implements `SpiceEngine` like `boardClient.ts`: it starts the worker lazily,
  posts the deck, and returns `vectors` as transferable `Float64Array`s, with the timeout and abort above.
- The kernel worker builds the deck (`benchDeck` needs the design), so `kernel.worker.ts` gets a `simulateDeck(bench)`
  beside `query`. The app's `KernelPort` gets an optional `simulate(bench)`. It asks the kernel worker for the deck,
  runs the engine, and calls `simAnswer` there too, so the kernel worker holds the last answer for the chat card.
- `runKernelTool` handles `TOOL_NAMES.simulate` always (built in step 2a): through the port's `simulate` when it has
  one, and otherwise with "simulate is not available here yet: no ngspice engine is wired into this session"
  (`SIMULATE_UNAVAILABLE`), so every engine gets one clear answer rather than "unknown tool". So:
  - the in-app agent and MCP (through the tab) get it once step 4 gives the app's port a `simulate`;
  - the headless eval gets it through a native engine (`spawn ngspice -b -r`, in `packages/agent/eval`) where
    ngspice is on the PATH (step 2b, built). `findNgspice` runs `ngspice -v` once and names the engine by it
    (`ngspice-44.2 (native)`); without it the port has no `simulate`. A run writes the deck to a temp dir, reads the
    ASCII raw file with `readRaw` and removes the dir; past its limit the process is killed (`SIGKILL`) and the
    engine rejects with a `TimeoutError`. ngspice's own errors are left in the log for `engineError`. A bench's
    `.options rshunt=1e12` gives every node a DC path, so `SIM_NO_DC_PATH` does not come from a bench deck in real
    ngspice; the real-engine error test is a source shorted through an inductor at DC (`SIM_SOURCES_SHORTED`, whose
    text then names the inductor's branch, `l1`, not a net);
  - everywhere else, the unavailable answer.

**Size.** The chunk adds about 24 MB to `dist/app` (6.8 MB gzipped on the wire, which the local server sends as
it is; whether it compresses is not checked here). The downloads and `npx` grow by that much. Nothing changes at
page load. A lean build (question 1) would be about 2.4 MB gzipped.

### What comes back

The tool's text for the agent, compact and numbers first:

```
simulate tran 0–10ms · ngspice-47 (eecircuit-engine 2.2.0) · 4.8 s
ripple = 2.54437mV pp on +5V (9.9982–10ms, the last period; settled)
probes (the last period): +5V: 5V avg, 4.9987–5.0012V
taken: +5V left free (outputs): no ideal 5 V source holds it; SW driven by the bench, ideal 0V–12V 570kHz duty
  0.41667, rise and fall 10ns (in the design: C3.2, D1.K, U1.PH); +5V loaded with 5Ω; …; not simulated (not selected): C3, D1, J2, R1, U1
note: …
deck: not shown (deck: true shows it)
```

This is story 1 at 10 ms on the committed fixture (which keeps `+5V` only), through the fake engine of
`packages/agent/test/simulate.test.ts`; the engine name and time are the WASM engine's of §1. As built (step 2a,
`simText`): a measure has six significant digits and a probe's range five, in `formatQuantity`'s
style (`2.54437mV`, no space). A range of a tran with a periodic source is over its last period, otherwise over the
whole run; an ac probe's range is in dB. A measure that has not settled gives **no number**, only its note and
"no number until it settles" (`ripple: not settled (…): run longer (stop ≥ 6ms); no number until it settles`), so
the agent cannot report it. A measure that found nothing reads `name: none (why)`. Warnings, `taken` and P2's notes
follow, one line each. The chat's tool line shows the measure lines.

The structured answer (JSON, and what the chat card and P4 read) has:
- `measures`;
- `probes` with min, max, avg or the op value;
- `trace`: per probe at most 400 buckets of min/max over x, a few kB, enough to draw and never the raw
  10⁴–10⁶ points;
- `deck`, `taken`, `warnings`, `notes`, `engine`, `ms`;
- `analysis`, `period` and `asked` (the measures as the bench gave them), which the text needs for its windows
  (`SimAnswer` in `simulate.ts`).

An `ac` trace carries dB and degrees. The agent gets no picture by default (question 3), and `deck: true` puts the
whole deck in the text.

### The plot

There is a new chat segment, `{ type: 'sim', answer }`, drawn by `SimCard.svelte` as an SVG in the chat beside the
tool line. It has:
- x in the analysis's unit (log for ac);
- one trace per probe, voltages on the left axis and currents on the right;
- each measure marked (a band for pp/min/max, a point for `when`/`f_3db`/`at`, the window shaded);
- the `taken` line under it.

It follows the app's theme variables. The card is kept with the chat in the project file, about 10 kB with four
probes. An MCP client's call shows the same card in the tab's chat, under the external agent's message, as its
tool lines do now. P3 adds no view, tab or panel, as §7 of the roadmap rules out a waveform workbench.

### The agent's surface

- **Tool** `simulate` (in `agentTools`, for every engine). Its input is `SimulateInput`: the `Bench`, plus
  `deck?: boolean`. Its description: "Run a bench on a block or parts in ngspice: sources on ports, loads, op /
  tran / ac, and measures that come back as numbers. Parts without a model are refused as in get_netlist. A measure
  that has not settled gives no number: run longer as it says." Step 5 adds "with a plot in the chat" when there is one.
- **Guide** (`DESIGN_GUIDE`, `packages/schema/src/guide.ts`): one bullet beside P2's sentence:
  - simulate to answer a question about a waveform or a frequency with a number;
  - a regulator without a model is simulated as its switch node or output, driven by a bench source you name in
    your reply;
  - list a rail the selection makes in `outputs`;
  - never report a measure with `settled: false` as the answer.
- **ops-api.md** says beside `get_netlist` that running a deck is the `simulate` tool, not an op. **ai-loop.md**
  §6 adds it to the tab's tools.

### What P3 leaves for P4 and P5

- **P4 (benches as checks).** `Bench` is the stored shape. A `set_bench` op will keep it in the design with its
  spec item, so P3 keeps it free of anything only a tool call has (no `deck` flag inside `Bench`). Measures are
  named for the spec to bind (`bench.measure`). `simAnswer` is pure and the engine is an interface, so P4 can rerun
  a bench from a kernel check without the tool. `benchDeck` passes `values` through to `spiceNetlist` for corners
  (kernel-side only, as in P2). `SIM_UNMODELLED`'s list is `SIM.UNMODELLED`'s text. `reviewScopes`' fingerprint
  says when a block changed.
- **P5 (model work).** Card models come from #557. `dialect` must set ngspice's compatibility mode. Whether a deck
  can do that is open (§1: `.options ngbehavior=ps` shows no effect in the log), and it matters only for PSpice and
  LTspice models (question 5). The engine name in every answer says which ngspice judged a model.

### Performance

`benchDeck` is P2's writer plus a few lines: well under a millisecond. Reading the vectors and measuring are linear
in the points, about 10 ms for 10⁶ points in the kernel worker, with the vectors transferred, not copied. The
engine dominates: 27 ms for an AC sweep, 63 ms for 10⁴ transient points, 1.5 s for 3 ms of a 570 kHz switch node
(§1). Nothing runs unless asked. Simulation is not a check, not in `specFacts`, and not in `test:derived`. The
chunk costs nothing until the first call, and the start costs 0.7 s once per tab.

### The licence check (D3)

Step 4 records this in [distribution](../distribution.md) and in `THIRD-PARTY-NOTICES.txt`:
- **What ships:** the engine's chunk, with
  - eecircuit-engine's MIT licence;
  - ngspice's `COPYING` (Modified BSD, with the exceptions in §1), added as the text of a vendored file, since the
    package does not ship it;
  - `CMG-NOTICES.txt` and `PKP3-NOTICE.txt`, taken in by widening `LICENSE_FILE` in `third-party-notices.ts` to
    names containing `notice`;
  - `dist/licenses/*` (BSIM-IMG under ECL-2.0, PKP3 under BSD-3);
  - the GF180 cards' Apache-2.0.
- **What needs the owner's call:**
  - LGPLv2 (numparam, and KLU if it is linked) in a statically linked WebAssembly asks that users can relink. The
    public build script and the pinned versions in `build-meta.json` are the means. The notice says where they are.
  - The PTM cards "retain their original ownership and are not relicensed" (`CMG-NOTICES.txt`), and no terms for
    redistributing them are stated there.
  - Both are reasons for the lean build of question 1. `check-package.mjs` then asserts that ngspice's licence is in
    the notices.

## 4. How it is tested

1. **`npm test`, everywhere, no browser, no ngspice.** The tests are in a new `simulate.test.ts` in `packages/kernel/test`.
   - Goldens of `benchDeck` for the five stories (`toMatchFileSnapshot` in `test/simulate/__snapshots__/`), read by
     P2's lint, which is extended to bench lines.
   - `readRaw` on fixture raw files made once by native ngspice and committed: the RC step (10 019 points, 0.98 MB;
     trimmed with a `.tran` start to a few hundred points) and an AC sweep.
   - Measures on those vectors against the numbers ngspice's `.meas` printed for the same decks, also committed
     beside them: f₋₃dB 15.9155 kHz, t63 11.0050 µs, v at 51 µs 0.993259 (within 1e-4 relative), and story 1's ripple
     at 3 ms and 10 ms (within 0.5 %). Built in step 1b: `packages/kernel/test/simulate/fixtures/` with its `make.sh`
     and README. Story 1's raws keep `+5V` only, at 12 points per period over the last 0.31 ms, to stay near 100 kB.
   - The settled/unsettled rule on a synthetic decaying sine.
   - `engineError` on the logs quoted in §1.
   - A `simulate` through `runKernelTool` with a fake `SpiceEngine` that returns fixture vectors (built in step 2a,
     `packages/agent/test/simulate.test.ts`): story 1 at 10 ms and 3 ms, story 2, story 7 across the mate, the
     fixture logs as `SIM_*` errors, a timeout, a bench refusal, and no engine.
2. **`npm run check:ngspice` (PR #555's script, extended).** The benches' decks run through native ngspice with
   `.meas` lines appended by the script, and `simAnswer`'s measures must agree with ngspice's within 1e-4 relative.
   The buck's ripple must be 2.55 mV ± 1 %. It skips with a note without ngspice, except in CI, as #555 does.
3. **The WASM engine.** A new `spice-engine.test.ts` in `apps/web/test` runs `eecircuit-engine` in Node (verified possible, §1)
   on the same decks and compares vectors with the committed native fixtures (1e-6 relative). It needs no browser and
   no skip, as the package is a dependency. It costs about 1 s. The browser itself (CSP, chunk loading, the worker) is
   checked by hand with `npm run dev` in step 4 and by the eval task of step 6.

## 5. Open questions

1. **Which engine build?** Proposed: `eecircuit-engine`, pinned to an exact version (three releases landed on one
   day, §1), behind `SpiceEngine`, for steps 4–6. Then a lean build of our own (ngspice-47 with its shared-library
   API, or the program as EEcircuit drives it, without OSDI, XSPICE or model cards; about 2.4 MB gzipped) as a step
   7. It comes first only if the licence check (§3) or the 24 MB is not acceptable to the owner. Building it means a
   Docker/Emscripten job in CI and an artefact in a release, not in git.
2. **Measure in 4k7 or with `.meas`?** Proposed: in 4k7 from the vectors (§3), checked against `.meas` in
   `check:ngspice`. `.meas` stays available to a user's own ngspice through `deck: true`.
3. **Does the agent get a picture?** Proposed: no by default. The numbers, probe ranges and the compact trace are
   what it reasons with. `picture: true` renders the card to a PNG (as `get_schematic_image` does), for when the
   shape itself is the question (ringing, overshoot).
4. **Where does a regulator's switch node come from before P5?** Proposed: the agent states it as a bench source,
   and the answer names it in `taken` every time. P3 does not make an "ideal buck" model. That is P5's behavioural
   model, labelled as such.
5. **Compatibility mode for PSpice/LTspice card models.** Proposed: spice3 models only in P3. A card model with
   another `dialect` is refused with `SIM_DECK` ("a PSpice model needs ngspice's compatibility mode, which comes
   with P5"), until a test shows how the WASM engine takes `ngbehavior`.
6. **Does the tool run while the agent waits?** Proposed: yes. It is an ordinary tool call of up to 45 s. A longer
   run is refused, not backgrounded.
7. **Temperature.** Proposed: `.options tnom=25 temp=25` in every bench deck, as #555's check does, so a diode
   fitted at 25 °C (P2) is simulated there. A bench `temp` comes with P4's corners.
8. **Noise, DC sweeps, `.tf`, `.pz`.** Proposed: not in P3. A DC sweep is the first to add (an LDO's dropout), and
   it is a small step on the same reader.

## 6. Pull requests

Each with the docs it changes, its CHANGELOG entry where the user sees something, and `npm run verify`.

| Step | What | Files | Tests | Done when |
|---|---|---|---|---|
| 1 | Split in two. **1a (built):** `Bench`, `benchDeck`, `opts.free`, the rules and refusals, the goldens. **1b (built):** `readRaw`, the measures (`simMeasures`), the settling rule with its second test, the trace's buckets (`simTrace`), `engineError` and the codes it gives, with native-ngspice fixtures. The pure core: `benchDeck` (selection, `outputs` via `spiceNetlist` `opts.free`, sources, loads, analyses, `.save`, the rules of §3), `readRaw` (ngspice ASCII raw), measures and the settling rule, the trace's buckets, `engineError` | `kernel` `simulate.ts`, `spice.ts` (`opts.free`), `index.ts`; `schema` `sim.ts` (`Bench`); this doc | `simulate.test.ts` (§4.1): goldens of the five benches; raw and `.meas` fixtures made by native ngspice and committed; the held-rail warning; refusals (a source on an internal net or ground, too many points, fewer than ten periods, unmodelled) | A bench gives a deck that passes the lint, and fixture output gives the ripple, f₋₃dB and τ as ngspice's `.meas` does, with no browser and no ngspice |
| 2 | Split in two. **2a (built):** the tool path from any engine, tested with a fake one; with no engine the answer says simulation is not available here yet. **2b (built):** the headless eval's native engine (`eval/ngspice.ts`, `ngspice-engine.test.ts`). The tool: `SimulateInput`, `simulate` in `agentTools`, `SpiceEngine`, `simAnswer`, `KernelPort.simulate`, `runKernelTool`, the answer's text, the `SIM_*` codes, the guide's bullet; the headless eval's native engine | `schema` `tools.ts`, `results.ts`, `guide.ts`; `kernel` `simulate.ts`; `agent` `tools.ts`, `types.ts`, `eval/headless.ts`; ops-api.md, ai-loop.md | a fake engine through `runKernelTool`; the errors mapped; `guide-ops.test.ts`; the headless engine when ngspice is on the PATH, skipped with a note otherwise | The agent and MCP get `simulate`, answered from any engine |
| 3 | `check:ngspice` runs the benches and compares measures with ngspice's `.meas` | `scripts` `check-ngspice.mjs` (after #555) | the script; skip without ngspice except in CI | The ripple is 2.55 mV ± 1 % in real ngspice, and 4k7's measures agree with `.meas` |
| 4 | The engine in the app: `spice.worker.ts`, `spiceClient.ts`, the dynamic import, limits, abort by terminate, the port's `simulate`, `kernel.worker.ts` `simulateDeck`; the licence work of §3 | `apps/web` `package.json` (exact version), `spice.worker.ts`, `spiceClient.ts`, `kernel.worker.ts`, `app.svelte.ts`, `third-party-notices.ts`; `scripts` `check-package.mjs`; distribution.md | `spice-engine.test.ts` (eecircuit-engine in Node vs the native fixtures); `check-package` asserts ngspice's licence in the notices; by hand: the first call loads the chunk under the page's CSP | **The agent answers "what is the ripple?" with a number** in the app (P3's done-when) |
| 5 | The plot: the `sim` chat segment, `SimCard.svelte`, kept in the project file; `picture: true` if question 3 says so | `apps/web` `ChatMessage.svelte`, `SimCard.svelte`, `app.svelte.ts`; ui.md | a unit test of the SVG's scales and marks from a fixture answer; the project file round-trips a sim segment | The user sees the ripple on a plot beside the agent's number |
| 6 | An eval task: "What is the output ripple of the 12 V buck at 1 A?" on the buck brief's design, scored on a number within 2.3–2.8 mV with the switch node named; CHANGELOG entry for P3 | `agent` `eval/tasks/buck-ripple.json` | runs headless with native ngspice; skipped without it | The done-when is measured, not only shown |

Step 1 is useful alone: anyone with an ngspice gets the bench's deck, and the measures are tested without an
engine. Step 4 meets the done-when. Step 5 is what the user sees, and step 6 keeps it honest. A lean engine
(question 1) would be a step 7, or would replace step 4's dependency if the owner decides so first. Card models
(#557) and `check:ngspice` (#555) are not needed before step 3. Step 3 waits for #555, and story 2 of P2 (a vendor
model) simulates once #557 is in.
