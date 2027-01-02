# Native ngspice output for simulate.test.ts

Made once with ngspice-44.2 (Ubuntu's, `ngspice -v`) by `sh make.sh` in this directory, from the bench goldens in
`../__snapshots__`. The tests read them with no ngspice; remake them when a golden changes (the test checks each raw
file's title against its golden's first line). See docs/design/simulator.md §4.1.

| File | Deck | How |
|---|---|---|
| `buck-divider-op.raw` | `buck-divider-op.cir` (story 3) | `SPICE_ASCIIRAWFILE=1 ngspice -b -r <raw> <deck>` |
| `two-board-led.raw` | `two-board-led.cir` (story 7, two boards) | as above |
| `anti-alias-ac.raw`, `.meas` | `anti-alias-ac.cir` (story 2) | as above; `.meas` from the deck with `.meas` lines before `.end`, run without `-r` |
| `anti-alias-step.raw`, `.meas` | `anti-alias-step.cir` (story 4) | as above, 2019 points |
| `buck-ripple-3ms.raw`, `.meas` | `buck-ripple.cir` (story 1), stop 3 ms | reduced: `.save v(p5v)`, `.tran 146.199n 3m 2.69m 35.1n` with `.options interp` (the last 0.31 ms, 12 points per period of SW, steps of at most 35.1 ns), written by a `.control` section's `write` |
| `buck-ripple-10ms.raw`, `.meas` | the same at stop 10 ms | as above, from 9.69 ms |
| `no-dc-path.log` | `anti-alias-step.cir` without its bench source, `.options` and `.save`, as `.op` | ngspice's stderr |
| `sources-shorted.log` | `buck-divider-op.cir` with a second source `VB_p3v3` on `+3V3` | ngspice's stderr |
| `no-model.log` | `two-board-led.cir` with D1's model renamed | ngspice's stderr |

`.meas` lines (ngspice refuses `.meas` with `-r` in batch mode): f₋₃dB `WHEN vdb(adc_in)=-3.0103`, gain `FIND vdb AT=1k`;
τ `WHEN v(adc_in)=0.63212 RISE=1` (with `FROM=1u`, which ngspice still reports as the absolute time); the buck's
`PP`, `AVG`, `RMS` of `v(p5v)` over the last period and `PP` over the one before.

Two quirks of ngspice-44.2 met here: `-r` with `.options interp` repeats the `Variables:`/`Values:` header (a file
`readRaw` refuses), so the buck raws come from `write`; and `write`'s ASCII raw puts a blank line after each point.
At 12 points per period the story 1 ripple is 2.544 mV at 10 ms, against 2.550 mV at the deck's own 35.1 ns step.
