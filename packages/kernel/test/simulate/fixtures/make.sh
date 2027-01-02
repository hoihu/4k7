#!/bin/sh
# Remakes the raw and .meas fixtures of simulate.test.ts from the bench goldens in ../__snapshots__ (README.md).
# Needs ngspice on the PATH (made with ngspice-44.2, Ubuntu's). Run from this directory: sh make.sh
set -e
G=../__snapshots__
# A deck's raw file, as the native engine runs it: ASCII, batch, -r.
raw() { SPICE_ASCIIRAWFILE=1 ngspice -b -r "$2.raw" "$1" > /dev/null 2>&1; }
# A deck with .meas lines before .end, run without -r (ngspice refuses .meas with -r in batch): the lines it prints.
meas() { f=$1; o=$2; shift 2; tmp=$(mktemp); sed '$d' "$f" > "$tmp"; printf '%s\n' "$@" .end >> "$tmp"; ngspice -b "$tmp" 2>&1 | grep -E '^[a-z_0-9]+ += ' > "$o.meas"; rm -f "$tmp"; }

raw $G/buck-divider-op.cir buck-divider-op
raw $G/two-board-led.cir two-board-led
raw $G/anti-alias-ac.cir anti-alias-ac
meas $G/anti-alias-ac.cir anti-alias-ac '.meas ac f3db WHEN vdb(adc_in)=-3.0103' '.meas ac g1k FIND vdb(adc_in) AT=1k'
raw $G/anti-alias-step.cir anti-alias-step
meas $G/anti-alias-step.cir anti-alias-step '.meas tran tau WHEN v(adc_in)=0.63212 RISE=1' \
  '.meas tran tau1 WHEN v(adc_in)=0.63212 RISE=1 FROM=1u' '.meas tran v51 FIND v(adc_in) AT=51u'

# Story 1 (the buck's output filter) at 3 ms and 10 ms. To stay small the raw keeps +5V only, over the last 0.31 ms
# (tstart), written every 1/12 of SW's period (.options interp) while ngspice still steps at most 35.1 ns (tmax).
# T = 1.75439 us; the last whole period is [stop - T, stop]. With interp, ngspice-44.2's -r repeats the Variables
# block in the header (a file readRaw rightly refuses), so this raw is written by a .control section's write instead.
ctlraw() { c=$(mktemp); sed '$d' "$1" > "$c"; printf '.control\nset filetype=ascii\nrun\nwrite %s v(p5v)\n.endc\n.end\n' "$2.raw" >> "$c"; ngspice -b "$c" > /dev/null 2>&1; rm -f "$c"; }
buck() { stop=$1; start=$2; name=$3; d=$(mktemp)
  sed -e "s/^\.save .*/.save v(p5v)/" -e "s/^\.tran .*/.tran 146.199n ${stop}m ${start}m 35.1n/" \
      -e 's/^\.options rshunt=1e12$/.options rshunt=1e12 interp/' $G/buck-ripple.cir > "$d"
  ctlraw "$d" "$name"
  last=$(awk "BEGIN{printf \"%.9f\", $stop - 0.00175439}"); before=$(awk "BEGIN{printf \"%.9f\", $stop - 0.00350878}")
  meas "$d" "$name" ".meas tran ripple PP v(p5v) FROM=${last}m TO=${stop}m" ".meas tran ripple0 PP v(p5v) FROM=${before}m TO=${last}m" \
    ".meas tran mean AVG v(p5v) FROM=${last}m TO=${stop}m" ".meas tran vrms RMS v(p5v) FROM=${last}m TO=${stop}m"
  rm -f "$d"; }
buck 3 2.69 buck-ripple-3ms
buck 10 9.69 buck-ripple-10ms

# ngspice's messages (stderr) on three broken decks, for engineError: the RC with its bench source and rshunt taken
# out (no DC path), the divider with a second source on +3V3 (two sources), a diode whose model is missing.
log() { d=$(mktemp); cat > "$d"; ngspice -b "$d" 2>&1 >/dev/null | grep -v '^$' > "$1.log" || true; rm -f "$d"; }
grep -v -e '^VB_' -e '^\.options' -e '^\.save' $G/anti-alias-step.cir | sed 's/^\.tran .*/.op/' | log no-dc-path
sed 's/^V_p3v3 .*/&\nVB_p3v3 p3v3 0 DC 3.4/' $G/buck-divider-op.cir | log sources-shorted
sed 's/^D1 led1_a 0 dm_d1$/D1 led1_a 0 dm_nope/' $G/two-board-led.cir | log no-model
