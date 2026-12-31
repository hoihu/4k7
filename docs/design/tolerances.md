# Tolerances

> Package P1 of the [roadmap](../ROADMAP.md). Status: built, 2026-12-31. Built: step 1 (`band` and the
> circuit functions in `packages/kernel/src/tolerance.ts`, `calc` with tolerances), step 2 (`tolerance` on
> capacitors, inductors and LEDs, `PartPin.regulates`, `set_regulation`, the three built-in regulators filled in) and step 3 (`recognise` in
> `tolerance.ts`, `design_query get_tolerances`, `band` on `get_power_tree` rails) and step 4 (the spec's band verifiers: `net.voltage` with the band,
> `led.current`, `net.rc_time`, `basis`, in `packages/kernel/src/spec.ts`) and step 5 (the guide's "Tolerances"
> bullet, the eval task `tolerance-divider`) and step 6 (the band in the Spec tab, the circuit in the Inspector's Why,
> `apps/web/src/lib/specdoc.ts`, `whydoc.ts`) and step 7 (`SEM.SETPOINT`, `setpointChecks` in
> `packages/kernel/src/checks.ts`): all seven. It depends on A1
> ([spec](spec.md)), whose kernel part is built, and starts milestone 4 ("Proved before built").
>
> In short: 4k7 already does the nominal arithmetic (`calc divider`, `led_resistor`, `rc`), keeps a free-text
> `tolerance` on a generic resistor, and holds a rail's declared voltage against a spec item. It has no
> tolerance on a generic capacitor, no regulator reference voltage as a number on any card, and nothing
> that finds a feedback divider in a netlist: the brief's "calc's divider detection" does not exist (`calc`
> only computes). P1 is therefore three new pieces (a pure worst-case/RSS function, a small recogniser of
> four circuits, a pin fact for a regulator's reference) wired into the spec's existing `measure`
> verifier, so a band that is left is `SPEC.VIOLATED` with the numbers and the fix. Seven small PRs, the
> roadmap's **M**, as long as the reference voltages are entered from the datasheet by an op and not yet
> extracted by the datasheet import (that would make it L; §4, question 3).

## 1. What exists

**A part's tolerance.** Only the generic resistors have one: `generic:R` and `generic:R_ARRAY_4` declare a
param `tolerance` ("e.g. 1%", `packages/parts/src/library.ts`), free text like every param
(`Component.params`, `packages/schema/src/model.ts`). `generic:C`, `generic:CP`, `generic:L` and `generic:LED`
have none, and `set_param` refuses a param the card does not declare (`PARAM_UNKNOWN`, `validateParams` in
`packages/kernel/src/netops.ts`). `paramsOf` (`packages/kernel/src/doc.ts`) already adds params by category
to every card, including a generic card a design copied before they existed (`SYMBOL_PARAMS`), which is the
way to give capacitors, inductors and LEDs a tolerance without a migration. An imported IC's card has no
electrical facts beyond pins' `maxVoltage`/`maxCurrent` and `requirements` (`PartCard`, `PartPin`,
`packages/schema/src/part.ts`): no reference voltage, no output accuracy, no temperature coefficient.

The one place a tolerance is read today is sourcing: `noWorse` (`packages/parts/src/sourcing.ts`) keeps a
replacement resistor at the component's `tolerance` or better, and the house query includes it
(`sourcing.ts`, the search text built from value, tolerance, voltage, dielectric, power, package). So a
`tolerance: 1%` on a component is what makes the order buy 1 % parts; without it a cheaper 5 % part may
be substituted.

**Value series.** `set_value_series` stores `Design.valueSeries` (E3 … E192 per kind); calc's defaults
follow it and `SEM.VALUE_SERIES` (`seriesChecks`, `packages/kernel/src/checks.ts`) flags values outside it,
except those the user fixed in the ledger. A series says nothing about tolerance in the code. The ledger
(`constrain … param`) can pin any param, `tolerance` included, through `LEDGER.PARAM`; it holds no tolerance
of its own.

**calc.** `runCalc` (`packages/agent/src/calc.ts`, schema `CalcCall` in `packages/schema/src/tools.ts`):

| fn | In | Out | Tolerance |
|---|---|---|---|
| `divider` | `vout`, `vref`, `r_bottom?`, `series?` | `r_top`, `r_bottom`, `vout_actual`, `error_pct` (nominal error from snapping) | none |
| `led_resistor` | `vsupply`, `vf`, `i`, `series?` | `r`, `i_actual`, `power` | none |
| `rc` | two of `r`, `c`, `f` | the third, f = 1/(2πRC) | none; no time constant (τ = RC) |
| `buck` | `vin`, `vout`, `iout`, `fsw`, `ripple_ratio?` | inductance, ripple, peak | none |

A call can be recorded on the value it set (`calc` on `set_param`/`add_part`, kept in
`Component.calc[param]`, shown by `explain { value }`, `packages/kernel/src/explain.ts`). So a resistor
set from `calc divider` carries the `vref` it was computed for; nothing reads it back.

**Regulators.** Recognised three ways, none of them a divider: `linearRegulators` and `isSwitcher`
(`checks.ts`: an IC with one power input, one power output and a ground pin, for `SEM.LDO_DISSIPATION`);
`powerTreeAnswer` (`packages/kernel/src/powertree.ts`: the source of each rail, which deliberately does not
walk through a resistor from a rail to a signal, "a pull-up or a divider"); and `flow.ts`'s drawing plan
(`REGULATOR_PIN = /^(SW\d*|LX\d*|VOS|VOUT\d*|V?FB\d*)$/`, which claims "a feedback divider [as] a shunt on the
output rail" to draw it, not to compute it). `importops.ts` has a list of pins whose part values set how an
IC works (`SETS`: FB, VFB, ADJ …). Neither pattern matches the library's own TPS54331, whose feedback pin is
`VSNS`. Its reference is only prose: the description "Vref 0.8 V", the pin text "Feedback, Vref = 0.8 V" and
the note "use calc divider with vref 0.8" (`library.ts`). The AMS1117-3.3 and MCP1700-3302 have no output
accuracy anywhere.

**LEDs.** `generic:LED` has `vf` and `current` params (typical values, no spread). Nothing pairs an LED with
its resistor; `SEM.PIN_CURRENT` reads the loads stated on a net (`statedLoads`, `current.ts`), not a current
worked out from the parts.

**RC.** `capToGround` and `capsBetween` (`checks.ts`) sum the capacitors from a net to ground or between two
nets, for `SEM.DECOUPLING` and `SEM.REQUIREMENT_VALUE`. Nothing pairs them with a resistor.

**Spec items with a band.** `SpecVerifier` (`model.ts`) `{ kind: 'measure', of, net?, board?, min?, max? }`
with `of` in `SPEC_MEASURES`. `net.voltage` reads the declared `NetAttrs.voltage` only ("read what was
declared, not what flows", [spec](spec.md) §2): `measureResult` in `packages/kernel/src/spec.ts` compares
that one number with `min`/`max`. A "±2 %" item is a `min`/`max` pair; there is no percentage form. The
facts it reads come from `specFacts` (`spec.ts`) and are remembered through `specInputs`
(`packages/kernel/src/derive.ts`); `npm run test:derived` covers it. [spec](spec.md) §10 already names
"`calc` verifiers: a divider's output with its tolerances" as P1's.

**Findings nearby.** `SEM.VALUE_SERIES`, `SEM.REQUIREMENT_VALUE` (a capacitor off the datasheet's value by
2×), `SEM.ABS_MAX`, `SEM.RATING_MISSING`, `SEM.CAP_VOLTAGE`, `SEM.CAP_DERATING` (ceramics under DC bias),
`SEM.LDO_DISSIPATION`, `SEM.PIN_CURRENT`; `SPEC.VIOLATED`/`UNVERIFIED`/`ASSUMED`. Every code is listed in
`CHECKS` (`packages/schema/src/checks.ts`); none is about tolerance.

**What is missing**, in the order it matters:

1. A recogniser for a feedback divider, an LED with its resistor and an RC node. Nothing exists to reuse
   beyond `capToGround`, `twoPinNets` and `regulatorNets` (`checks.ts`).
2. A regulator's reference (or fixed output) as a number with its min/max: not on any card, not extracted
   by the datasheet import ([part-ingest](part-ingest.md)), not in any op.
3. A tolerance on capacitors, inductors and LEDs (the param), and a parser for "1%", "±0.5 %", "5 %".
4. A rule for parts without one: about every generic resistor in the golden briefs has none (the 12 V buck,
   `packages/agent/eval/tasks/buck-12v.json`, sets R1 = 52.3 k and R2 = 10 k with no tolerance).
5. Temperature coefficients, ageing, DC bias, a feedback pin's bias current: nowhere, and not in P1 (§3,
   "Not covered").

## 2. User stories

1. **The done-when.** The 12 V buck: TPS54331, R1 = 52.3 kΩ, R2 = 10 kΩ, nominal 4.984 V. The user's item "5 V
   rail ±2 %" is `measure net.voltage +5V 4.9–5.1`. With 5 % resistors the rail can be 4.59–5.42 V worst case
   (RSS 4.69–5.28 V), so the item is violated: `"5 V rail ±2 %": +5V is 4.59–5.42 V worst case from U1's
   reference 0.8 V and R1/R2 at 5 %, wanted 4.90–5.10 V; use 1 % resistors for R1 and R2`. Today it is
   verified, because the declared 5 V is inside. The brief's script sets no tolerance at all: by the
   series rule (§3) R1 is then taken at 1 % and R2 at 5 %, 4.74–5.25 V, still out.
2. **The agent tightens the grade.** Given that finding, the agent sets `tolerance: 1%` on R1 and R2 (one
   `set_param` each) and reads `get_tolerances`. With U1's reference taken as exact the resistors alone give
   4.90–5.07 V: inside, but the item stays unverified ("holds for R1/R2; U1's reference has no tolerance"), so
   the agent reads the reference's min/max from the datasheet and sets it (`set_regulation`). With a reference
   of ±1 % (an illustration, not the TPS54331's figure) 1 % resistors give 4.85–5.12 V and 0.5 % give
   4.89–5.08 V, both out: the message then names 0.1 % (4.93–5.04 V), and says the snapped pair is 0.3 % low,
   so a closer pair from `calc divider` helps more than a finer grade. The order buys the grade set, because
   sourcing holds a replacement to the component's tolerance.
3. **An LED's current.** "The status LED at 15–25 mA": `measure led.current` on D1. A 5 V rail from a
   regulator whose band is ±5 %, Vf 2.0 V ±10 %, 150 Ω: 20 mA nominal; with a 5 % resistor it is 16.2–24.2 mA,
   inside, verified. On a rail with no band of its own (a USB input) and a 1 % resistor it is 18.5–21.5 mA,
   inside but unverified, as the rail was taken as exact.
4. **An RC time constant.** A reset delay of R = 100 kΩ 1 % and C = 1 µF X7R ±20 % at the EN pin: τ = 100 ms
   nominal, 79.2–121 ms worst case. "EN rises after at least 80 ms" as `measure net.rc_time EN min 0.08` is
   violated; the fix names a 10 % capacitor (89–111 ms).
5. **A fixed regulator.** The MCP1700-3302 makes +3V3. With its output accuracy on the card (`regulates` on
   VOUT, from the datasheet, §3), "3.3 V ±3 %" is held against that band, and the LEDs on +3V3 take it as
   their supply's spread.
6. **Several boards.** The two-board stack (`two-board-stack.json`): the MCP1700 (U1) makes +3V3 on the main
   board, the ATtiny85 (U2, on +3V3) drives net `LED1` from PB0 through the mate to R4 (330 Ω) and D1 on the LED
   board. D1's circuit is recognised across the mate, because the net is one net (§3, "Several boards"): its
   supply is U2's rail, +3V3, with the MCP1700's band. The brief sets no `vf` on D1, so `get_tolerances {
   board: "LED board" }` lists D1 as not analysed ("D1 has no vf: set it from the LED's datasheet") and R4's
   circuit only; +3V3's band is listed with the main board.

## 3. Design

### The circuits, and how they are found

One new module, `tolerance.ts` in `packages/kernel/src`, holds the math (pure) and the recogniser (reads a
`Design`). It recognises four circuits and nothing else; anything it does not recognise is not
analysed, and the answer says so rather than guessing.

| Circuit | Found as | Result | Inputs |
|---|---|---|---|
| Feedback divider | An IC pin with `regulates` (below) on net N; on N exactly two fitted resistors besides capacitors and that pin: Rt from N to a non-ground net O, Rb from N to ground | O's voltage, V = Vref × (1 + Rt/Rb) | Vref (pin), Rt, Rb |
| Fixed regulator | A `pwr_out` pin with `regulates` on net O, no divider | O's voltage | the pin's band |
| LED with resistor | A fitted LED and one resistor in series (they share a net that only they are on) between a net S and ground, where S has a voltage or is driven by an IC's output pin (then S is the IC's supply rail, the pin's own drop not counted and said so) | the LED's current, I = (Vs − Vf)/R | Vs (the rail's band, else its declared voltage), Vf, R |
| RC node | A net N with exactly one fitted resistor and one or more capacitors to ground (`capToGround`), the resistor's other end not ground | τ = R × ΣC | R, each C |

The divider is found from the pin fact, not from pin names, so `VSNS`, `FB`, `ADJ` and a vendor's own name
all work once the card says what the pin holds. As a fallback for a card without it, a resistor of the
divider whose `Component.calc.resistance` records `calc divider` gives Vref's nominal value (and no spread).
Two resistors in series for Rt or Rb, a divider with a third resistor (a trim, a margining DAC) and an LED
string of several LEDs are not recognised in P1 (question 6). A feed-forward capacitor across Rt is allowed:
it does not change the DC point.

As built (step 3, `recognise` in `tolerance.ts`): an RC node is a signal net only (not a power net, no
`pwr_out` pin on it), so a rail with a pull-up and its decoupling is not one; a compensation network
(COMP with R3 and C6) is, by the rule above. A divider with no reference is listed as not analysed only
where its IC is a regulator (a non-ground `pwr_out` pin) and its top is a power net, so an ADC's sense
divider is not named. A resistor whose value is in no E series is taken at 5 % (`default`). Past three
capacitors on an RC node their sum is one input, so a band stays at 16 corners. A supply rail's band
carries `exact` on to the LED it feeds when an input of that band was taken as exact.

`regulates` is a new optional field on `PartPin`:

```ts
// packages/schema/src/part.ts
/** The voltage this pin holds: a feedback pin's reference, a fixed regulator's output. From the datasheet's electrical characteristics. */
regulates?: { v: number; min?: number; max?: number; page?: number };
```

It is set by a new library op `set_regulation { ref, pin, v, min?, max?, page? }` in `partops.ts`, which
applies to every component of the part, goes back to the library part through `adoptParts` like
`set_pin_descriptions`, and is listed in [ops-api](ops-api.md) §2, Library. The guide tells the agent to read
it off the datasheet's electrical characteristics table (`read_datasheet`) before it designs a divider. The
built-in TPS54331, AMS1117-3.3 and MCP1700-3302 have it in `library.ts`, read from their datasheets'
tables: TPS54331 VSNS 0.772/0.8/0.828 V (SLVS839H §6.5, p. 5; the table's only limits are over TJ −40 to
150 °C, wider than the ±2 % initial accuracy its §7.3.2 states in prose), AMS1117-3.3 VOUT 3.251/3.3/3.349 V
(p. 2, TJ = 25 °C), MCP1700 VOUT 3.3 V ± 2 % = 3.234–3.366 V (p. 3, TA = 25 °C). The op refuses an unknown
pin, min above max, a v outside its own min/max and a generic part. The tolerance params by category are
`CATEGORY_PARAMS` (`packages/schema/src/part.ts`), which `paramsOf` adds under a card's own params. The
datasheet import extracting it is later (question 3).

### Worst case and RSS

`band(f, inputs)` takes a function of n inputs, each `{ typ, lo, hi }`:

- **Worst case**: f at every corner (2ⁿ evaluations, n ≤ 4 here: at most 16), min and max. Exact for any
  monotonic f, which all four circuits are; no linearisation.
- **RSS**: typ × (1 ± √Σ(Sᵢ·tᵢ)²), with Sᵢ the sensitivity ∂ln f/∂ln xᵢ at typ (numerically, from the same
  f) and tᵢ the input's relative half-width. For the divider S = 1 for Vref and ±Rt/(Rt+Rb) for each
  resistor; 5 % resistors at 5 V from 0.8 V spread the rail by −8 %/+9 % worst case, ±6 % RSS.
  As built, the RSS band is held inside the worst-case band: where the linear estimate reaches past a
  corner (a wide, strongly non-linear input), its end is the worst-case end.

It returns `{ typ, worst: [lo, hi], rss: [lo, hi], inputs }`, each input with where its tolerance came from
(below). Asymmetric inputs (a Vref of 0.788/0.8/0.812) are taken as given. Pure, no `Design`, unit-tested
alone: this is step 1.

**Worst case gates.** A spec item holds only when the worst-case band is inside it. RSS is reported beside
it in every answer and message, and a verifier can choose it with `basis: 'rss'` (question 1). The reason is
the domain: a few parts, no knowledge of their distributions, and a done-when ("flagged") that RSS would
only just catch with tighter bands.

### Where a tolerance comes from

In this order, and each input says which it was (`stated`, `card`, `series`, `default`, `exact`):

1. The component's `tolerance` param ("1%", "±0.5 %", "5 %": one parser beside `noWorse`'s, shared). The
   param is added by category through `paramsOf` for capacitors, inductors and LEDs (for an LED it is Vf's
   spread). Resistors have it already.
2. The pin's `regulates` min/max (Vref, a fixed output).
3. **The value's series**, for a resistor without one: a value that is in E24 is taken at 5 %; one that is
   only in E48 at 2 %, only in E96 at 1 %, only in E192 at 0.5 % (IEC 60063 pairs the series with these grades,
   and such a value is not sold coarser). R1 = 52.3 kΩ is taken at 1 %, R2 = 10 kΩ at 5 %.
4. **Defaults**: capacitor C0G/NP0 5 %, any other 20 %; inductor 20 %; LED Vf 10 %.
5. **Exact**: a Vref from a recorded `calc` only, or a supply rail with neither a band of its own (a
   recognised regulator) nor anything else: its declared voltage, taken as exact.

Defaults (3, 4) are chosen wide, so a band that holds with them holds with the part bought. "Exact" is the
opposite: it narrows the band. So the verdict is: the band leaves the item → **fails** (taking anything as
exact only made it narrower); inside and nothing taken as exact → **holds**; inside but something was taken
as exact → **unknown**, "holds for R1/R2; U1's reference has no tolerance on its card (set_regulation)". A
default never makes a hold unknown, but every message names it: "R2 taken at 5 % (no tolerance set)", so the
agent sets the param and the order buys that grade.

### The spec and the finding

No new finding code for the spec: a band that is left is `SPEC.VIOLATED` (error, outside `mustFix`, gating
`propose` through `spec_open` as now, [spec](spec.md) §3, §5). What changes is the verifier:

- **`net.voltage`** holds when the declared voltage is in range, as now, **and**, where the net is the output
  of a recognised divider or fixed regulator, the band is in range too. Without a recognised circuit it reads
  the declared voltage alone, as today. So every existing item on a rail gets the tolerance check without
  being rewritten, and the done-when needs no new item kind (question 2).
- **`led.current`** (new measure, with a new `part` field naming the LED, stored by id as the ledger stores
  components): the LED's current band. Unknown when the LED is not recognised in a circuit.
- **`net.rc_time`** (new measure, with `net`): τ at an RC node, in seconds. Unknown when the node is not one.
- `basis?: 'worst_case' | 'rss'` on these three (default worst case).

The message is the item's text, then the band, where it comes from, what was wanted, and the fix:

```text
"5 V rail ±2 %": +5V is 4.59–5.42 V worst case (RSS 4.69–5.28 V) from U1.VSNS 0.8 V (exact: no tolerance on
its card) and R1 52.3 kΩ ±5 %, R2 10 kΩ ±5 % (both stated), wanted 4.90–5.10 V; with R1 and R2 at 1 % it is
4.90–5.07 V, then still to be confirmed with U1's reference (set_regulation)
```

The fix is found by running the band again with the resistors (or capacitors) at the next grades
(5 → 2 → 1 → 0.5 → 0.1 %, capacitors 20 → 10 → 5 %) and naming the first whose band is inside. If none is, the message
says what dominates ("U1's reference alone spreads it ±1.5 %: use a regulator with a tighter reference")
or, when the nominal value is off by more than a third of the band, to choose a closer pair (`calc
divider`). The fix hints are the `set_param tolerance` ops.

As built (step 4): the bands are worked out in `specFacts` (`bands`, by `rail:`/`rc:<net id>` and
`led:<part id>`) with the finer grades already run (`gradeFixes` in `tolerance.ts`), so `evaluateSpec`
reads facts only and `specInputs` remembers them. A `net.voltage` whose declared voltage is outside fails on
that, as before; with no declared voltage the band can still fail it. When no finer grade holds, the message
names the nominal value as off the middle (more than a sixth of the range from its centre, or outside it:
"choose closer values (calc divider)") or else the widest input that is not a resistor or capacitor
("U1.VSNS alone spreads it ±3.5 %"). The SPEC.VIOLATED finding names the net, then the circuit's parts.
`basis` is refused on a measure without a band. The 12 V buck brief's script sets R1 and R2 to **0.5 %**,
not 1 % (§4, question 2): with the TPS54331's card reference (0.772–0.828 V, over temperature) 1 %
resistors give 4.73–5.25 V, out of the brief's 4.75–5.25 V item, and 0.5 % give 4.77–5.20 V. Story 1's
numbers (5 % naming 1 %) hold with the reference taken as exact, as the story's message says.

**A rail that disagrees with its parts.** One new warning, `SEM.SETPOINT`, independent of any spec item: a
net whose declared voltage is outside the worst-case band its divider or fixed regulator gives ("+5V is
declared 5 V, but R1/R2 with U1's 0.8 V reference make 3.30 V (3.12–3.49 V)"). It catches a wrong divider
that every check today takes on trust, because every rating check reads the declared voltage. It is the last
step and can be dropped (question 4).

### The agent's surface

- **`calc`**: `divider`, `led_resistor` and `rc` take optional tolerances (`tol` for the resistors in %,
  `tol_c` for the capacitor, `vref_min`/`vref_max`, `vf_min`/`vf_max`, `vsupply_min`/`vsupply_max`) and then
  add `min`, `max`, `rss_min`, `rss_max` of their output (`vout_*`, `i_*`, `f_*`; `rc` also gives `tau` and its
  band). Without them the result is as today. One `band` call each.
- **`design_query get_tolerances { board? }`**: every recognised circuit with its result (`typ`, `worst`,
  `rss`, unit), its inputs (ref, value, tolerance, from), the spec items that read it and whether they hold,
  and a list of what was not analysed and why (a feedback pin with no `regulates` and no recorded calc; a
  divider of three resistors). The same function the verifier uses, so the answer is what the check says.
  As built in step 3 it has no spec items yet (they come with the verifiers, step 4); each circuit is
  `{ kind, at, parts, boards?, voltage|current|tau: { typ, worst, rss, unit }, inputs: [{ name, ref, value,
  min, max, unit, from, why }], exact?, notes? }`, beside `not_analysed: [{ kind, at, parts, boards?, why }]`.
- **`get_power_tree`**: each rail with a recognised source gains `band: { typ, min, max }`. As built: the rail
  the divider or fixed regulator makes directly (its output net), the worst case; not the rails behind it.
- **Guide** (`DESIGN_GUIDE`, `packages/schema/src/guide.ts`): when you design a divider, read the reference's
  min/max from the datasheet and `set_regulation`; write a rail's spec item with the user's band; set
  `tolerance` on the resistors of a divider and an LED; on a tolerance `SPEC.VIOLATED`, set the grade the
  message names, or choose closer values, rather than widening the item.
  As built (step 5): one bullet, "Tolerances:", in "How to work" after the calc bullets, also naming
  `get_tolerances`, the three measures, `basis rss` only with the user's words, and that a band follows its net
  across mates; `guide-ops.test.ts` holds its names to the schema. It is described here, not in
  [schematic](schematic.md) as §5 had it: that guide is about drawing the sheet. The eval task
  `packages/agent/eval/tasks/tolerance-divider.json` starts from the 12 V buck (`tolerance-divider.twd.json`,
  the buck brief's circuit) with R1 and R2 at 5 % and the user's item "5 V rail within ±5 %" (4.75–5.25 V, not
  ±2 %: with the TPS54331's ±3.5 % card reference no resistor grade holds ±2 %, and 1 % does not hold ±5 %,
  4.73–5.25 V). It is violated at 5 % (4.43–5.61 V, the message naming 0.5 %) and at 1 %, and verified after
  `set_param tolerance 0.5%` on R1 and R2 (4.77–5.20 V); `eval.test.ts` runs the three, and the headless
  server refuses `propose` at 5 % without `spec_open` and takes it at 0.5 % (the refusal itself was built
  with A2 and is tested in `eval-mcp.test.ts`).

### Several boards

Nets are logical and cards design-wide ([multi-board](multi-board.md) §3.1), so a circuit is found once
whatever boards its parts are on, and a band follows the net across mates: an LED on the LED board reads the
main board's regulator band. Each circuit carries the boards of its parts (`boardOf`); `get_tolerances {
board }` lists the circuits with a part on that board, and the rails made on it. `regulates` on a card
applies to its components on every board, as every library op does. A `measure` of a net takes no `board`,
as now. The mate's contact resistance is not counted (question 7).

### Performance

The recogniser is one pass over the components and their nets, O(parts + pins). It runs only for
`get_tolerances`, `get_power_tree`, `SEM.SETPOINT` and inside `specFacts` when an item has one of the three
measures; `specFacts` hands the evaluator the bands of the measured nets and parts, so `specInputs` remembers
them and `test:derived` covers them. A band is at most 16 evaluations. No worker, no cache of its own.

### Not covered

Temperature coefficients (a 100 ppm/°C resistor moves 0.6 % over 60 °C), ageing, a ceramic's loss under DC bias
(`SEM.CAP_DERATING` warns about the margin; an RC band on an X5R/X7R capacitor says "DC bias not counted"),
a feedback pin's bias current, load and line regulation, ripple. These are initial tolerances at 25 °C, and
every answer says so. Anything with a dynamic or a non-linear part is P2–P4's (benches); P1 is closed-form only.

## 4. Open questions

1. **Gate on worst case or RSS?** Proposed: worst case; `basis: 'rss'` on a verifier, which on a user's item
   the agent can set only with the user's words, as any change to it ([spec](spec.md) §4).
2. **Extend `net.voltage`, or a new measure `net.voltage_band`?** Proposed: extend. An item on a rail means the
   rail, not what was typed into `set_net`; the golden briefs' rail items then check their dividers with no
   rewrite. The cost: an item that held may turn violated on an unchanged design after the update, which the
   CHANGELOG entry says. The 12 V buck brief's script has to set `tolerance: 1%` on R1 and R2.
3. **Where do references come from?** Proposed: `set_regulation` from the agent with `read_datasheet`, and the
   three built-in regulators filled in. Extracting it in the datasheet import (both passes, the cross-check,
   `draftToCard`) is a separate package after P1: it is what would make P1 an L.
4. **`SEM.SETPOINT`?** Proposed: yes, warning, last step; it needs nothing but the recogniser.
5. **Defaults for parts without a tolerance**: from the value's series (E24 5 %, E96 1 %), capacitors 20 % (C0G
   5 %), LED Vf 10 %. Alternatives: always 5 % (simpler, flags every E96 divider without a param) or unknown
   (honest, but leaves most designs unverified). Proposed: as above, named in every message.
6. **Bigger circuits** (series resistors, three-resistor dividers, LED strings, op-amp gain). Proposed: not in
   P1; listed as not analysed. Op-amp gain is the natural fifth circuit once these four hold.
7. **Mate and copper resistance in a band.** Proposed: no; the copper's voltage drop is the current check's
   (`get_current_map`).
8. **Temperature range.** Proposed: not in P1; a `tempco` param and a design temperature range would come
   with P2's models, which also need them.

## 5. Pull requests

Each with its CHANGELOG entry where the user sees it, the docs it changes, and `npm run verify`.

| Step | What | Files | Tests | Done when |
|---|---|---|---|---|
| 1 | `band` (worst case by corners, RSS by sensitivities), the three circuit functions, the tolerance parser; `calc divider`, `led_resistor`, `rc` take tolerances and give min/max/RSS (and `rc`'s τ) | `kernel` `tolerance.ts`, `index.ts`; `agent` `calc.ts`; `schema` `tools.ts` (`CalcCall` text); ai-loop.md | kernel (`tolerance.test.ts`): the buck divider at 5 %, 1 %, mixed (4.59–5.42, 4.90–5.07, 4.74–5.25 V), an asymmetric Vref, RSS inside worst case, n = 1 equals its input; "1%", "±0.5 %", "5 %", junk; agent (`calc.test.ts`): `divider` with `tol: 5` gives the band, without it the old answer | The agent can ask what a 5 % divider makes, with no design and no browser |
| 2 | `tolerance` param for capacitors, inductors, LEDs (`paramsOf`); `PartPin.regulates`; `set_regulation`; the three built-in regulators filled from their datasheets | `schema` `part.ts`, `ops.ts`; `kernel` `doc.ts`, `partops.ts`, `apply.ts`; `parts` `library.ts`; `apps/web` `ingest.svelte.ts` (`adoptParts`); ops-api.md, data-model.md | kernel: `set_param tolerance` on a C of a design saved before; `set_regulation` on a part on two boards, undo, unknown pin refused, min above max refused | A card can say its reference with its spread |
| 3 | The recogniser and `get_tolerances { board? }`; `band` on `get_power_tree` rails | `kernel` `tolerance.ts`, `powertree.ts`, the query; `schema` `ops.ts`; ops-api.md | kernel: the buck brief's divider found from `VSNS`, from a recorded calc without `regulates`; an LED and resistor; an RC node; a three-resistor divider listed as not analysed; the two-board stack's D1 not analysed without `vf`, and with it driven from U2.PB0 at +3V3's band from the main board, filtered by board | The agent sees every band in a design |
| 4 | The verifiers: `net.voltage` with the band, `led.current` (`part`), `net.rc_time`, `basis`; messages with the fix | `schema` `model.ts` (`SPEC_MEASURES`, `part`, `basis`), `ops.ts`; `kernel` `spec.ts`, `specops.ts`, `derive.ts`; spec.md (§2, §10), ops-api.md | kernel: the done-when (5 % against 4.90–5.10 violated, naming 1 %); holds at 1 % with Vref given, unknown with Vref exact; a default named; RSS basis; a renamed LED keeps its verifier; `test:derived`; the buck golden brief updated to `tolerance: 1%` and still passing | **A feedback divider of 5 % resistors against a ±2 % spec item is flagged** (P1's done-when) |
| 5 | Guide text and context; an eval task that starts at 5 % and must end inside the band | `schema` `guide.ts`; `agent` eval `tasks/tolerance-divider.json`; schematic.md | eval: the scripted run fails at 5 % and passes after `set_param tolerance`; `headless` refuses propose without `spec_open` | The agent fixes a band it left by choosing the grade |
| 6 | App: the band in the Spec tab's verifier line and the Inspector's Why for a divider resistor; `get_tolerances` behind nothing new | `apps/web` `specdoc.ts`, Inspector; ui.md | `specdoc` tests: the band and the inputs in words | The user sees why the item is red |
| 7 | `SEM.SETPOINT` | `kernel` `checks.ts`; `schema` `checks.ts` (`CHECKS`) | kernel: a 3.3 V divider on a net declared 5 V; none inside the band; none without a recognised circuit | A wrong divider is found without a spec item |

As built (step 6): the app reads `get_tolerances` (no new query; the Inspector asks for it while the Spec tab
shows an item with a band measure, and with the Why of a selected part). A band verifier's line in the Spec tab
gets the band, its inputs in words and, on several boards, each part's board (from the design summary's
components, as `get_tolerances` gives a circuit's boards but not each input's); the kernel's message is cut to
its verdict and fix. The band's numbers are taken from the kernel's message, not from `get_tolerances`, whose
values are rounded to four digits, so that the two never differ in the last digit; the Why's band, which has no
message, is rounded from `get_tolerances`. The Why lists every circuit the part is in (a divider, a fixed
regulator, an LED, an RC node), not the divider only. The design document's spec section keeps the kernel's
message whole.

As built (step 7): `setpointChecks` in `packages/kernel/src/checks.ts` reads `recognise`'s `rails` (the nets a
divider or fixed regulator makes) and warns where the net's declared voltage is outside the worst-case band; a net
with no voltage, or one no recognised circuit makes, is not judged. The message has the declared voltage, the parts,
the nominal value and the band, then every input in the words of the band verifiers (`inputText` in `spec.ts`, so an
exact reference says "taken as exact"), then the fix: "Change the divider for 5 V (calc divider vout 5 vref 0.8)" or,
for a fixed regulator, "Use a regulator that makes 5 V", or correct the declared voltage. It carries no fix hint, as
which of the two is wrong is the designer's call. The entities are the net and the circuit's parts. Nets are
design-wide, so a rail across a mate is one warning; on several boards the message names the parts' boards ("U1 (on
Main) makes 3.3 V"). `unknownWhen: ['SEM.VOLTAGE_UNKNOWN']` in `CHECKS`, as `SEM.ABS_MAX`. The guide's "Tolerances:" bullet tells the agent to
recompute the divider, and to correct the declared voltage only where the parts are right. No golden brief, task design
or seeded fault raises it: every declared rail is inside its own band.

Step 1 is useful alone (the agent's arithmetic) and needs no design. Step 4 meets the done-when; steps 5–7
make it a feature the agent and the user use. Steps 6 and 7 can be dropped without losing the done-when.
