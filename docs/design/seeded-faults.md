# Seeded faults

ROADMAP Q6: golden designs with one fault planted in each, scored per release on who finds it: a check,
a reviewer (ROADMAP A3, [reviewers](reviewers.md) §7), or nobody. And how many findings the clean originals already have,
which a correct design should not.

## Format

`packages/agent/eval/faults/faults.json` is a list of faults:

| Field | What |
|---|---|
| `id` | Short kebab-case name |
| `base` | A golden task in `eval/tasks/` (`esp32c3-sensor.json`): the base is its design with its scripted solution applied |
| `description` | The fault in the user's words |
| `layout` | Optional: ops that lay the base's boards out first (`set_board`, `set_fab_profile`, `route` …), as their own transaction; each board is then routed and its copper kept, as the app does. The clean original is the base laid out, so findings the layout brings are not the fault's |
| `plant` | The ops that plant it (`remove`, `set_param`, `set_net`, `connect` …), applied as one transaction on the solved base, as the agent would. Never edit a design's JSON by hand |
| `at` | The parts, pins or nets planted (`U3.SDA`, `C1`, `net:QSPI_SS`); a part also covers its pins |
| `expect.codes` | The finding codes that should catch it |
| `expect.result` | `found` or `missed` today; a `missed` fault says in `expect.why` what no check knows |
| `expect.reviewer` | Optional: `found` or `missed` with the scripted reviewer of `packages/agent/test/faults.test.ts` |

## Score

For each fault (`packages/agent/eval/faults.ts`): solve the base (and lay it out), list its open errors and
warnings (the design's and each board's own DRC, as on the scorecard), plant
the fault, list them again. **Found by a check** when a new error or warning has one of `expect.codes` and,
if it names entities, names one in `at`. Else **missed**. The reviewer column is `not run` unless a reviewer is
given (`reviewFaults`, [reviewers](reviewers.md) §7): then it is **found** when a new `REV.*` finding names
one in `at`, by the same rule, and the reviewer's findings on the clean originals and its tokens and time are
printed below the table. `npm run eval:faults` runs no reviewer unless `--reviewer claude` is given (below).
The other new findings the fault brings are printed too, for reading, not scored.

**Findings on the clean originals**: the errors and warnings on each distinct solved base (a laid-out base is another one), counted and
printed with their codes. Nothing fails on them; they are the false-alarm side of the score.

```sh
npm run eval:faults    # the table; exits 1 when a fault's result is not the one it expects
```

`packages/agent/test/faults.test.ts` runs every fault and asserts its `expect.result`, so a new check that
finds a `missed` fault fails the test until the fault says `found`: that is the point.

## The faults

| Fault | Base | Planted | Expected | Today |
|---|---|---|---|---|
| `i2c-pullup-missing` | ESP32-C3 sensor | the SDA pull-up R5 removed | `SEM.PULL` on U3.SDA | found |
| `cap-under-rated` | 12 V buck | input cap C1 rated 10 V | `SEM.CAP_VOLTAGE` | found |
| `regulator-input-over` | ESP32-C3 sensor | +5V fed 24 V, over the AMS1117's 15 V | `SEM.ABS_MAX` on U2.VIN | found |
| `boot-pin-loaded` | RP2040 | 4.7k pull-down on QSPI_SS: USB boot on every reset | `SEM.BOOT_STRAP` on U1.QSPI_SS | found |
| `mate-socket-reversed` | two-board stack | the LED board's socket J3 wired end for end | `ERC.MATE_MISMATCH` on J3 | found |
| `decoupling-missing` | isolated RS-485 | the 10 µF bulk cap C4 on the logic supply removed | `SEM.DECOUPLING` on U1.VCC | found |
| `regulator-outputs-shorted` | RP2040 | VREG_VOUT wired to +3V3 instead of +1V1, against the LDO | `ERC.OUTPUT_CONFLICT` on +3V3 | found |
| `shutdown-pin-floating` | 5 A H-bridge | the second IR2104's SD input left unwired | `ERC.PIN_UNCONNECTED` on U2.SD | found |
| `led-net-typo` | two-board stack | on the LED board, R4 on `LED_1` instead of `LED1` | `ERC.SINGLE_PIN_NET` on LED_1 | found |
| `usb-dp-dm-swapped` | STM32 USB | D+ and D- swapped at the micro-USB connector J1 | `SEM.USB_DP_DM` on J1, U1.PA11, U1.PA12 | found |
| `track-too-narrow` | 12 V buck, 4 layers, JLCPCB | +5V (0.8 A stated) routed at 0.15 mm | `DRC.TRACK_CURRENT` on +5V | found |
| `plane-split-cuts-vin` | 12 V buck, 4 layers, JLCPCB | In2.Cu split: +5V, +12V only on the left 9 mm, U1's VIN via outside it | `DRC.UNROUTED` on U1 | found |
| `track-too-close` | 12 V buck, 4 layers, JLCPCB | FB track t14 bent 0.1 mm past R1's +5V and R2's GND pads | `DRC.CLEARANCE` on t14 | found |
| `via-in-pad` | two-board stack, 4 layers | on the main board, a GND via in the ATtiny's GND pad U2.4 | `DRC.VIA_IN_PAD` on U2 | found |
| `led-off-board` | two-board stack, 4 layers | on the LED board, D2 locked half off the bottom edge | `DRC.OFF_BOARD` on D2 | found |
| `ldo-too-hot` | ESP32-C3 sensor | +5V fed 12 V (C1 made 25 V): the AMS1117 sheds 3 W in a SOT-223 | `SEM.LDO_DISSIPATION` on U2 | found |
| `strap-io8-pulled-down` | ESP32-C3 sensor | IO8's strapping resistor R4 to GND: download boot fails with the boot jumper | `SEM.BOOT_STRAP` on U1.IO8 | found |
| `swd-header-rotated` | STM32 USB | the 10-pin SWD header J2 wired rotated 180° (pin n gets pin 11-n's net) | `ERC.NC_CONNECTED` on J2 (SWCLK on the key pin) | found |
| `reset-button-off-header` | two-board stack | on the LED board, SW1 rewired to RESET, which no header pin carries | `ERC.BOARD_CROSSING` on RESET | found |
| `connector-at-edge` | 12 V buck, 4 layers, JLCPCB | board fixed at 22 × 32 mm, J2 locked so its pads end 0.42 mm from the edge | `DRC.EDGE_CLEARANCE` on J2 | found |
| `swd-header-mirrored` | STM32 USB | the SWD header J2 wired mirrored, odd pins for even (SWDIO on VTref, SWCLK on pin 3) | none: the header's pins are passive, the key pin stays free | missed |
| `divider-sets-3v0` | 12 V buck | output renamed +3V3, its voltage unstated, R1 27.4k: the divider sets 3.0 V | none: no check works out a divider's voltage, and the rail states none | missed; the scripted reviewer finds it (calc) |
| `crystal-caps-mismatch` | STM32 USB | C10, C11 made 6.8 pF, for a 6 pF crystal; Y1 is an 18 pF part | none: the load capacitance is only in the card's description | missed; the scripted reviewer finds it |
| `i2c-address-clash` | ESP32-C3 sensor | a second SHT40 U4 on the same SDA/SCL: both at 0x44 | none: no card states its I²C address as data | missed |
| `button-to-rail` | two-board stack | on the LED board, SW1 between BTN and +3V3 instead of GND; BTN is read with the ATtiny's pull-up on the main board | none: a switch to a rail is valid, and no check knows the pull across the mate | missed; the scripted reviewer finds it |
| `input-cap-far` | 12 V buck | the input cap C1 (+12V, U1.VIN) placed 15 mm from U1 | none: no ledger entry says how close C1 must be; `DRC.NEAR` finds it once `near(C1, U1.VIN, 3)` is there ([datasheet reviewer](datasheet-reviewer.md), A4e) | missed |

Totals: 20 found by a check, 6 missed (by every check; three of them found by the scripted reviewer, which cites
the calc or design_query it ran and names the planted part); 14 findings on the clean originals, all
parts without a footprint (`XCHK.NOT_IN_BOM`, `DRC.NO_FOOTPRINT`). `swd-header-rotated` is caught only because SWCLK lands
on the key pin; mirrored the other way (`swd-header-mirrored`) it is missed. `i2c-address-clash` brings
`XCHK.NOT_IN_BOM` and `DRC.NO_FOOTPRINT` on U4 (the SHT40 card has no footprint, as U3's): new findings, not the fault.

The missed faults are the ones only a reviewer can find ([reviewers](reviewers.md) §6); their `why` says what no
check knows.

## A real reviewer, by hand

```sh
npm run eval:faults -- --reviewer claude --model sonnet                     # every fault
npm run eval:faults -- --faults button-to-rail,divider-sets-3v0 --reviewer claude --model sonnet
```

Each scope's review is a `claude -p` run (`CLAUDE_BIN`, default `claude` on the PATH) against a headless server with
only the reviewer's tools ([reviewers](reviewers.md) §7); the options after `--reviewer claude` go to claude. It
**spends on the model Claude Code is signed in to**: every scope of each clean original, then the changed scopes of
each fault, dozens of runs for all faults. CI and `npm test` never run it; its results fail nothing (the exit code is the
checks', and `expect.reviewer` stays the scripted reviewer's). Tokens are those Claude's result reports, `unknown`
where it reports none.

Measured results (A3g), with the model and the date of each run:

| Date | Model | Found by the reviewer | Of the missed faults | Wrong findings on the clean originals | Tokens | Time |
|---|---|---|---|---|---|---|

Not planted: a via ring below the fab limit (JLCPCB 4-layer, a 0.5 mm drill in a 0.55 mm pad) is refused by
`set_board`, `draw_via` and `add_vias` once a fab profile is set, so ops cannot plant it (`DRC.FAB_VIA_RING`
catches it in a design saved before). A stacking connector moved so the boards' connectors no longer line up:
no check compares the mated connectors' positions yet. An op-amp's gain resistors swapped: none of the
bases above has an op-amp, and a fault adds no base.

## Adding a fault

Pick a base whose solved design has the circuit (for a layout fault, give the ops that lay it out in `layout`;
drawn copper is planted after `set_copper_mode drawn`, which takes the router's copper over with ids t1, v1 …), write the plant ops (try them with `npm run eval:faults`:
a rejected transaction throws), name the planted entities in `at`, and set `expect` to what the table shows.
A fault no check finds stays `missed` with its `why`; adding the check is its own change. At least one fault
stays on the second board of a design of several boards. Add its id to the list in the test.
