# Seeded faults

ROADMAP Q6: golden designs with one fault planted in each, scored per release on who finds it: a check,
a reviewer (ROADMAP A3, not built yet), or nobody. And how many findings the clean originals already have,
which a correct design should not.

## Format

`packages/agent/eval/faults/faults.json` is a list of faults:

| Field | What |
|---|---|
| `id` | Short kebab-case name |
| `base` | A golden task in `eval/tasks/` (`esp32c3-sensor.json`): the base is its design with its scripted solution applied |
| `description` | The fault in the user's words |
| `plant` | The ops that plant it (`remove`, `set_param`, `set_net`, `connect` …), applied as one transaction on the solved base, as the agent would. Never edit a design's JSON by hand |
| `at` | The parts, pins or nets planted (`U3.SDA`, `C1`, `net:QSPI_SS`); a part also covers its pins |
| `expect.codes` | The finding codes that should catch it |
| `expect.result` | `found` or `missed` today; a `missed` fault says in `expect.why` what no check knows |

## Score

For each fault (`packages/agent/eval/faults.ts`): solve the base and list its open errors and warnings, plant
the fault, list them again. **Found by a check** when a new error or warning has one of `expect.codes` and,
if it names entities, names one in `at`. Else **missed**. The reviewer column is `not run` until reviewers exist.
The other new findings the fault brings are printed too, for reading, not scored.

**Findings on the clean originals**: the errors and warnings on each distinct solved base, counted and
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
| `boot-pin-loaded` | RP2040 | 4.7k pull-down on QSPI_SS: USB boot on every reset | none | missed |
| `mate-socket-reversed` | two-board stack | the LED board's socket J3 wired end for end | `ERC.MATE_MISMATCH` on J3 | found |
| `decoupling-missing` | isolated RS-485 | the 10 µF bulk cap C4 on the logic supply removed | `SEM.DECOUPLING` on U1.VCC | found |
| `regulator-outputs-shorted` | RP2040 | VREG_VOUT wired to +3V3 instead of +1V1, against the LDO | `ERC.OUTPUT_CONFLICT` on +3V3 | found |
| `shutdown-pin-floating` | 5 A H-bridge | the second IR2104's SD input left unwired | `ERC.PIN_UNCONNECTED` on U2.SD | found |
| `led-net-typo` | two-board stack | on the LED board, R4 on `LED_1` instead of `LED1` | `ERC.SINGLE_PIN_NET` on LED_1 | found |
| `usb-dp-dm-swapped` | STM32 USB | D+ and D- swapped at the micro-USB connector J1 | none | missed |

## Adding a fault

Pick a base whose solved design has the circuit, write the plant ops (try them with `npm run eval:faults`:
a rejected transaction throws), name the planted entities in `at`, and set `expect` to what the table shows.
A fault no check finds stays `missed` with its `why`; adding the check is its own change. At least one fault
stays on the second board of a design of several boards. Add its id to the list in the test.
