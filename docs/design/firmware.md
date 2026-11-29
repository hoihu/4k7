# Firmware: a guide for the agent that keeps a firmware repository in step

> Part of [agent-workflows.md](agent-workflows.md) §8 (L1); the pin map is [ops-api.md](ops-api.md) §6a.
> Status: 2026-11-29. Written to the agent: this text is what it reads (`get_guide firmware`) when it
> drives 4k7 and can see the design's firmware too. What the user says about their firmware wins over it.

The pin map (`design_query get_pinmap`) says which MCU pin does what, from the schematic alone. When you
can also read and write the firmware, you keep the two in step: a pin swap in 4k7 changes the firmware's
pin file in the same turn.

## 1. When this applies

Only when you can see a firmware repository next to the design: a `pins.h` or similar header, a Zephyr
devicetree overlay, Arduino sketches, MicroPython scripts or Pico SDK sources that name the MCU's pins.
Otherwise skip this guide. Ask the user which repository belongs to the design if it is not clear.

## 2. Before you propose a pin swap

A swap (`swap_pins`, or one that `suggest_moves` lists under *swaps*) moves a net to another pin. The
kernel only knows what the firmware needs from the net's `needs`.

1. Find every place the firmware uses the pin: the define or devicetree property, and what the code does
   with it. Look for PWM and timer outputs, ADC reads, interrupts (pin change, external interrupt), PIO
   programs, a bus peripheral (I2C, SPI, UART), and boot or strap pins the MCU reads at reset.
2. Record it: `design_edit set_net { net, needs }`, the functions named as in the MCU card's swap group
   (`get_part` swapGroups functions): `"GPIO"` for plain in/out, a function such as `"SCL"` or `"OC0A"`,
   or a kind with `*` where any channel serves (`"ADC*"`, `"PCINT*"`). `swap_pins` then refuses a pin that
   lacks one of them, and `get_pinmap` shows them as *uses*.
3. A boot or strap pin has no function in the card to name. Do not propose moving a net onto or off such
   a pin; say why to the user.
4. In the proposal, say what the firmware does with each pin you move and which file will change.

## 3. When the user accepts a swap

In the same turn (`wait_for_review` came back accepted):

1. `design_query get_pinmap { format: "c" }` for the header; also `format: "dts"` when the firmware is
   Zephyr. Each MCU carries `header` (or `overlay`).
2. Write it into the firmware repository as the generated file, replacing it whole. Never hand-edit the
   generated file and never merge into it: what the firmware adds (aliases, pinctrl, board setup) lives in
   a file of its own that includes or extends the generated one. If the firmware has its pins in a
   hand-written file only, ask the user before you add a generated one and point that file at it.
3. Show the user the diff of the generated file, and any code that has to change with it (a PWM channel,
   an ADC channel number, a PIO pin base).
4. Do not commit to the firmware repository unless the user asks.

## 4. A bring-up sketch

Only when the user asks for one. Build it from `get_pinmap` (json), for the firmware's framework:

- toggle each output, one at a time, slowly enough to see or measure;
- read and print each input;
- scan each I2C bus and print the addresses found, next to the parts the pin map says the bus reaches.

A pin with a `flag` (a `WARNING` comment in the header and overlay: its trace is broken, two nets joined or
a mated pin on no net) is left out: do not drive it, list it in a comment at the top with the warning.
Pins whose `uses` is `"unknown"` are read, not driven, until the user says what they are.

## 5. What 4k7 does not do

Say so where it matters; do not work around it silently.

- No pinctrl is generated. The overlay lists bus pins under `zephyr,user` with a comment to move them to a
  pinctrl node; that node is the firmware author's.
- 4k7 does not compile the overlay or the header. Build the firmware (or ask the user to) after writing them.
- Every overlay pin is `GPIO_ACTIVE_HIGH`. An active-low LED or button has to be inverted in the firmware.
- A pin whose name gives no GPIO number (`RUN`, `P0.05`, `D5`) is commented out, with why: map it by hand
  in the firmware's own file.

## 6. Several boards

`get_pinmap` lists every MCU with its `board`; `ref` picks one. The pins it reaches on another board are in
`reaches` with their board, and the mated connector pins in `crosses`.

1. One header (and one overlay) per MCU, the file named after its board and MCU: `pins_main_u2.h`,
   `pins_display_u7.overlay`. A board with no MCU gets none.
2. A net that crosses to another board is still the MCU's pin: the define is in its MCU's header. A swap on
   either board's connector, or a changed mate, changes the trace: regenerate every MCU's file that the net
   reaches.
3. A crossing with a problem (the mated pin on another net, or on none) is a `WARNING` in the header: fix
   the mate or the connector in the design first, or tell the user; do not drive that pin in a sketch.
