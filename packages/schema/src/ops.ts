/**
 * The operation catalogue: the only way to read or change a design.
 * Defined once with zod; JSON Schemas for agent tools / MCP are generated from it.
 * See docs/design/ops-api.md.
 */
import { z } from 'zod';
import { LandPad, Mating, PadsView } from './ingest.ts';
import { ENCLOSURE_PARTS, EnclosureBrief } from './enclosure.ts';
import { PAPER_IDS, type PaperId } from './results.ts';
import { E_SERIES } from './units.ts';
import { SPEC_BASES, SPEC_MEASURES, USER_RULE_KINDS } from './model.ts';
import type { PartCategory } from './part.ts';

/* ---------------------------------- refs ---------------------------------- */

const componentRef = z
  .string()
  .min(1)
  .describe('Component reference: refdes ("U1") or component id');
const pinRef = z
  .string()
  .min(3)
  .describe('Pin reference "<refdes>.<pin name or number>", e.g. "U1.VIN" or "U1.2". A name shared by several pins (e.g. GND) addresses all of them.');
const netName = z.string().min(1).describe('Net name, e.g. "+3V3", "GND", "SW"');
export const boardRef = z
  .string()
  .min(1)
  .optional()
  .describe('Which board, by name or id, when the design has several (add_board); absent: the only board, or the board of the part the op names. See docs/design/multi-board.md');
/**
 * The same shape as boardRef for the ops where no board means every board (add_waiver, set_fab_profile, set_net):
 * each site says so in its own text. Kept apart from boardRef, whose text says absence means the only board.
 */
export const designWideBoardRef = z.string().min(1).optional();
/** A sheet, by name or id. */
export const sheetRef = z.string().min(1);

/* -------------------------------- fragments -------------------------------- */

/** A copper layer of the board. */
export const copperLayer = z.enum(['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu']);
/** A rectangle in mm: top-left corner and size. Not constrain's room rect, which has its own shape. */
export const rectMm = z.object({ x_mm: z.number(), y_mm: z.number(), width_mm: z.number().positive(), height_mm: z.number().positive() });
/** A rotation in 90° steps, degrees clockwise. */
export const rot90 = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);

/* ------------------------------- edit ops --------------------------------- */

/** The calc tool call a value came from, as the tool took and returned it: kept with the param (explain { value }); the kernel does not run it. */
const calcValue = z.union([z.number(), z.string()]);
export const CalcGiven = z.object({
  fn: z.string().min(1).describe('The calc fn, e.g. "divider"'),
  args: z.record(z.string(), calcValue).describe('Its args as given to calc'),
  result: z.record(z.string(), calcValue).describe('What calc returned (its note may be left out)'),
  param: z.string().min(1).optional().describe('The param it chose; absent: every param this op sets'),
}).describe('When a value came from the calc tool: that call, kept with the value so explain { value } shows it. Setting the param later without calc drops it.');

export type CalcGiven = z.infer<typeof CalcGiven>;

export const AddPartOp = z.object({
  op: z.literal('add_part'),
  part: z.string().describe('Part Card id from search_parts, e.g. "generic:C" or "ti:TPS54331DR"'),
  refdes: z.string().regex(/^[A-Z]+[0-9]+$/).optional().describe('Reference designator; auto-assigned if omitted. Give one when later ops in the same transaction refer to the part.'),
  params: z.record(z.string(), z.string()).optional().describe('Engineering parameters, e.g. {"capacitance":"100nF","voltage":"25V","package":"0402"}'),
  sheet: sheetRef.optional().describe('Sheet name; defaults to the first sheet'),
  calc: CalcGiven.optional(),
});

export const RemoveOp = z.object({
  op: z.literal('remove'),
  ref: componentRef,
});

export const SetParamOp = z.object({
  op: z.literal('set_param'),
  ref: componentRef,
  params: z.record(z.string(), z.string().nullable()).describe('Parameters to set; null removes a parameter'),
  calc: CalcGiven.optional(),
});

export const SetDnpOp = z.object({
  op: z.literal('set_dnp'),
  refs: z.array(componentRef).min(1),
  dnp: z.boolean().describe('true: do not populate (the part stays in the schematic and on the board, with its pads and copper, but is left out of the BOM, the pick-and-place file, the stock and cost checks, and does not count for a datasheet requirement; the current check still counts it, as a source and as a load, as it does a hand-soldered input connector); false: fit it again'),
}).describe('Mark components as do-not-populate (DNP), or fit them again: an optional part such as a 0 Ω strap, a spare pull-up or a matching network left open. The schematic shows DNP by the value.');

export const RenameOp = z.object({
  op: z.literal('rename'),
  ref: componentRef,
  refdes: z.string().regex(/^[A-Z]+[0-9]+$/).describe('New reference designator, e.g. "U2". Connections, constraints, description blocks and waivers follow the part.'),
}).describe('Change a component\'s reference designator. Ops apply in order, so swap two names through a free one: U1→U99, U2→U1, U99→U2.');

export const ConnectOp = z.object({
  op: z.literal('connect'),
  pins: z.array(pinRef).min(1),
  net: netName.optional().describe('Target net. If omitted, the pins join the net one of them is already on, or a new unnamed net.'),
});

export const DisconnectOp = z.object({
  op: z.literal('disconnect'),
  pins: z.array(pinRef).min(1),
});

export const SwapPinsOp = z.object({
  op: z.literal('swap_pins'),
  a: pinRef.describe('A pin of the component, e.g. "RN1.2", or a pin of one gate, e.g. "U1.INA+"'),
  b: pinRef.describe('The pin (or the pin at the same place in the other gate, e.g. "U1.INB+") of the same component to swap with'),
}).describe('Swap two pins, or two gates (an op-amp channel: all its pins move together), of one component, where its part card declares them interchangeable (get_part swapGroups): their nets change places. This changes the netlist; the schematic and the board follow. Refused for pins in no group or in different groups, and, for MCU GPIOs, for a net moved to a pin lacking a function it needs (set_net needs).');

export const NoConnectOp = z.object({
  op: z.literal('no_connect'),
  pins: z.array(pinRef).min(1).describe('Pins deliberately left unconnected'),
});

export const SetNetOp = z.object({
  op: z.literal('set_net'),
  net: netName,
  rename: netName.optional(),
  voltage: z.number().nullable().optional().describe('Nominal DC voltage in volts'),
  external: z.boolean().optional().describe('True for nets driven from outside the design (e.g. supply input on a connector)'),
  power: z.boolean().optional().describe('Draw as a power rail'),
  max_current: z.number().nullable().optional().describe('Expected maximum current in amps: get_net suggests a track width for it and how many vias it needs (about 0.9 A per 0.3 mm via) where it flows through a pad: place them with add_vias drop'),
  loads: z
    .array(z.object({ pin: z.string().min(1).describe('A pin of the net, e.g. "U3.VDD" (a name on several pins: the current is shared between them)'), amps: z.number().positive().describe('What it draws (A, DC or RMS), from its datasheet'), scenario: z.string().trim().min(1).max(40).optional().describe('The operating case it draws in, e.g. "5V in" or "15V in": loads of different scenarios never draw at once (a bypass switch or a buck on one input), so the check takes each copper piece\'s worst scenario, not the sum; loads without one draw in every scenario') }))
    .min(1)
    .nullable()
    .optional()
    .describe('What the net\'s pins draw: the current check then splits the net\'s current over its copper from where it comes in to these pins (a stub to a pull-up carries its milliamps, not max_current) and checks each track for its share (DRC.TRACK_CURRENT). Replaces the list; null clears it. Loads that never draw at the same time: give each its scenario. A pad with add_vias drop amps counts as stated already (a load here for the same pad wins), except a capacitor\'s pad and a pad of the net\'s source (where its current comes in, e.g. a connector\'s supply pin): their drop amps size the vias only. Loads under max_current leave the rest unplaced (it may flow anywhere). With one source and the loads stated, the router lays track_mm only on the way from the source to the loads; branches to other pins get the power/signal width'),
  track_mm: z.number().positive().nullable().optional().describe('Track width for this net on the board (mm); null = the rules\' signal/power width. For current: about 0.3 mm per amp on 1 oz outer copper (10 °C rise). With board: its width on that board only (null: the net\'s again)'),
  board: designWideBoardRef.describe('Several boards: track_mm is this net\'s width on this board only (name or id), over the net\'s own; without it track_mm is the net\'s width on every board without its own'),
  route_first: z.boolean().nullable().optional().describe('Board: the router routes this net before the others, in every pass, so it gets the short, clean ways (a switching node, a clock, the high-current path); null = as any other'),
  layer: copperLayer.nullable().optional().describe('Board: the copper layer its tracks should keep to (a cost on the others, not a ban: it still changes layer where it must; not for connections laid with draw_track); null = any'),
  needs: z
    .array(z.string().trim().min(1))
    .min(1)
    .nullable()
    .optional()
    .describe('The MCU pin functions this net uses, from the firmware\'s point of view, named as in the MCU card\'s swapGroups functions: "GPIO" (plain digital in/out), a function such as "SCL", "MOSI", "OC0A", or a kind ending in * where any channel serves ("ADC*", "PCINT*"; never for paired roles like AIN0/AIN1). swap_pins then moves the net only to a pin offering them all; without it, only to a pin offering the same functions. null clears it'),
  draw_as: z.enum(['label', 'wire']).nullable().optional().describe('Force how the schematic draws this net, now and after every later change, on each sheet it is on (the sheet\'s drawing becomes yours, as with place_symbol, and auto_draw redraws it but does not hand it back while a net on it is forced). label: a label or supply symbol at every pin, no wire between them. wire: wires and no label; a label stays only where no wire can go (another page or sheet, no clear path), and a supply keeps one symbol per drawn piece. null: no longer forced, drawn afresh: wires where they draw cleanly, labels where not. While it is forced, wire (draw_as label), label (draw_as wire) and erase on the net are refused. The app\'s net panel sets it: the user\'s choice, so change it only when asked'),
});

export const MergeNetsOp = z.object({
  op: z.literal('merge_nets'),
  from: netName.describe('The net that goes, e.g. "+4V5_LED": every pin of it joins into, and so does everything that hangs on it'),
  into: netName.describe('The net it joins, e.g. "VBUS": it keeps its name and its attributes'),
}).describe('Make two nets one: the step after taking out a regulator, a 0 Ω link or a jumper that kept them apart (its output becomes its input\'s net). Every pin of from goes onto into, with what hangs on the net: the schematic\'s wires, labels and supply symbols (they show into), on every board its drawn tracks and vias, laid and locked connections, via groups (drop, pad, stitching), mounting holes, planes and pours, and impedance rules; the spec\'s, waivers\' and layout rules\' references to it; the loads its pins draw join into\'s. A layer with a plane of each: one is kept, the full plane over an area plane, else into\'s. into\'s other attributes (voltage, max_current, track_mm, …) win; the effect lists each that differed, and what from had, so set_net into where the joined net needs another (its current is now both nets\'). The router\'s copper was routed for the nets before: route the board again. Refused for an unknown net or the same net twice. On a design of several boards a net that now spans boards needs a mate (ERC.BOARD_CROSSING). To move only some pins: disconnect, then connect');

export const AddSheetOp = z.object({
  op: z.literal('add_sheet'),
  name: z.string().min(1),
});

export const MoveToSheetOp = z.object({
  op: z.literal('move_to_sheet'),
  refs: z.array(componentRef).min(1),
  sheet: sheetRef,
});

export const RemoveSheetOp = z.object({
  op: z.literal('remove_sheet'),
  sheet: sheetRef.describe('The sheet to take away. It must be empty: first move its parts to another sheet (move_to_sheet) or take them off (clear_sheet), in the same transaction if you like. A design keeps at least one sheet'),
});

export const AddBoardOp = z.object({
  op: z.literal('add_board'),
  name: z.string().min(1).describe('What the board is called ("Display"): how the user and the ops name it'),
  sheets: z.array(z.string()).optional().describe('Sheets whose parts go on the new board (a sheet belongs to one board); later: assign_board'),
}).describe('Another board in the design, for a product of several boards (a main board and a display board joined by a header or a cable). Its parts are those of the sheets assigned to it; each board has its own outline, layers, placement, copper, panel and production files, and the fab house is shared. The first board is the design\'s board as before');

export const RemoveBoardOp = z.object({
  op: z.literal('remove_board'),
  board: z.string().min(1).describe('The board to take away (name or id). Its sheets and parts go back to the first board; the first board itself stays'),
});

export const MateOp = z.object({
  op: z.literal('mate'),
  a: componentRef.describe('The connector on one board, e.g. "J1"'),
  b: componentRef.describe('The connector it joins on another board, e.g. "J2"'),
  kind: z
    .enum(['stack', 'cable', 'edge', 'wire'])
    .describe('stack: board to board, one plugged into the other (pin header into socket, mezzanine): each pin meets the pin it lands on, from the two footprints facing each other, so a mirrored footprint shows. cable: JST, ribbon, FFC/FPC, a harness (pin n to pin n, or reversed). edge: card edge into a slot, contact to contact by number. wire: solder pads and loose wires, map needed'),
  cable: z.enum(['straight', 'reversed']).optional().describe('cable: pin n reaches pin n at the other end (straight, default) or pin N+1−n (reversed: an FFC/FPC or a cable whose end turns over; the cable\'s datasheet says which)'),
  map: z
    .array(z.tuple([z.string().min(1), z.string().min(1)]))
    .min(1)
    .optional()
    .describe('Explicit pin pairs [pin of a, pin of b] by pin name or number, instead of what the kind says: anything odd, and wire'),
  length_mm: z.number().positive().optional().describe('cable: its length'),
  height_mm: z.number().positive().optional().describe('stack: the distance between the boards when mated, from the connectors\' datasheets (header and socket: the stacking height); without it the taller connector\'s body height is assumed. The second board is placed from it (get_board lists where each board stands)'),
}).describe('Join two boards through a connector on each (a design of several boards). The kernel then checks the connection: two mated pins on different nets (ERC.MATE_MISMATCH: the mirrored or shifted header), a signal that ends at a mated pin (ERC.MATE_OPEN), a stack whose footprints do not land on each other (ERC.MATE_FIT), a net on two boards with no mated pin carrying it (ERC.BOARD_CROSSING), and a net\'s current (max_current, else its loads) over its mated pins\' rating (ERC.MATE_CURRENT; ERC.MATE_CURRENT_UNKNOWN where the card has no rating). Mating the same pair again changes it. Put both connectors\' pins on the nets as for any part');

export const RemoveMateOp = z.object({
  op: z.literal('remove_mate'),
  ref: z.string().min(1).describe('The mate\'s id, or one of its connectors ("J1")'),
});

export const AssignBoardOp = z.object({
  op: z.literal('assign_board'),
  board: z.string().min(1).describe('The board (name or id)'),
  sheets: z.array(z.string()).optional().describe('Sheets whose parts go on it'),
  refs: z.array(componentRef).optional().describe('Single parts that go on it whatever their sheet\'s board'),
}).describe('Put parts on a board: whole sheets (the usual way: a sheet per board), or single parts. Their placement on the board they leave is dropped, and drawn copper or via groups on their pads stay behind as loose copper there');

export const ClearSheetOp = z.object({
  op: z.literal('clear_sheet'),
  sheet: sheetRef,
  keep: z.array(componentRef).optional().describe('Parts on the sheet that stay; without it every part goes'),
}).describe('Take the parts off a sheet in one op, when the user wants them gone (starting over): as remove does for one part, with their connections and constraints, and also the waivers naming them, the description\'s blocks left without a part, and what stood on them on the board (drawn copper, via groups, planes, impedance rules and keep-outs on nets left without pins and on parts that are gone). The sheet stays; if nothing stays on it, the auto-layout draws it afresh.');

export const ConstrainOp = z.object({
  op: z.literal('constrain'),
  kind: z
    .enum(['left_of', 'right_of', 'above', 'below', 'near', 'param', 'layer', 'arrangement', 'room', 'note'])
    .describe('room: a functional block (block, its title as in describe) keeps its parts inside a rectangle of the board (rect), courtyards included; one room per block, a new one replaces it. layer: the board side a part is mounted on, a = the part, value "top" (the default) | "bottom"; SMD parts on opposite sides may share the same area (a cap under its IC). arrangement: how a recognised sub-circuit is drawn; a = one of its parts. Bridge rectifier diode: "diamond" (default) | "inline". Regulator IC: "power_flow" (default, datasheet style) | "compact". A two-pin part at an IC\'s or connector\'s pin (a pull-up, a series resistor, a filter cap): "up" (standing above the pin\'s wire, its far end on top) | "down" (hanging below it); the layout\'s guess otherwise, which stands a pull-up up unless a part below another pin is in the way. An IC or connector in a block: "mirrored" (its left pins on the right) | "unmirrored", over the layout\'s choice (it mirrors a part so its pins face the part they connect to)'),
  a: componentRef.optional().describe('Subject component; for left_of/right_of/above/below also one unit of a split symbol, e.g. "U3B"'),
  b: componentRef.optional().describe('Reference component (left_of/right_of/above/below/near), or a unit such as "U3A"'),
  key: z.string().optional().describe('param: parameter name; layer: omit'),
  value: z.string().optional().describe('param: required value; layer: "top"|"bottom"; arrangement: see kind; note: free text'),
  max_mm: z.number().positive().optional().describe('near: maximum distance on the board in mm (default 3)'),
  pin: z.string().optional().describe('near only: a pin of b ("VIN" or its number); a\'s pad on that pin\'s net is kept within max_mm of the pin\'s pad, pad edge to pad edge. Without it, part centre to part centre'),
  from: z
    .object({ part: componentRef.describe('The part whose datasheet says so (its refdes)'), page: z.number().int().positive().describe('The datasheet page, as read_datasheet numbers it') })
    .optional()
    .describe('The datasheet page this constraint comes from: recorded as the agent\'s, with the page, and shown as "<MPN> datasheet p. N"'),
  block: z.string().optional().describe('room: the functional block\'s title, as in the description (describe) and get_schematic'),
  rect: z
    .object({ x: z.number().describe('Left edge, mm from the board\'s left edge'), y: z.number().describe('Top edge, mm from the board\'s top edge'), w: z.number().positive(), h: z.number().positive() })
    .optional()
    .describe('room: the area on the board in mm (top-left corner, width, height)'),
  strength: z.enum(['hard', 'soft']).default('soft'),
  quote: z.string().optional().describe("The user's words this constraint comes from (with from: the datasheet's sentence)"),
});

export const RemoveConstraintOp = z.object({
  op: z.literal('remove_constraint'),
  id: z.string(),
});

export const AddWaiverOp = z.object({
  op: z.literal('add_waiver'),
  board: designWideBoardRef.describe('A design of several boards: the board whose finding this is (a board check: DRC, placement, production files), by name or id. Without it the waiver holds on every board'),
  code: z.string().describe('Diagnostic code to waive, e.g. "SEM.EN_FLOATING"'),
  entities: z.array(z.string()).min(1).describe('Entities exactly as listed in the diagnostic'),
  reason: z.string().min(8),
});

export const RemoveWaiverOp = z.object({
  op: z.literal('remove_waiver'),
  id: z.string(),
});

/* the spec: what the product must do (docs/design/spec.md) */

const PART_CATEGORIES = ['resistor', 'capacitor', 'inductor', 'diode', 'led', 'ic', 'connector', 'transistor', 'crystal', 'other'] as const satisfies readonly PartCategory[];
const specBound = z.number().describe('Bound of the range, inclusive');

/** A spec item's verifier as an op gives it: nets, boards and parts by name. See docs/design/spec.md §2. */
export const SpecVerifierArg = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('part'),
    category: z.enum(PART_CATEGORIES).optional().describe("The part card's category"),
    pins: z.array(z.string().min(1)).min(1).optional().describe('Every one is the name of a pin of the card (any case): a USB-C receptacle is category connector with pins ["CC1", "CC2"], which no pin header matches'),
    text: z.array(z.string().min(1)).min(1).optional().describe("One of these occurs in the card's id, MPN, title, description or package (any case)"),
    min: z.number().int().min(0).optional().describe('Fitted parts that match, at least (default 1)'),
    max: z.number().int().min(0).optional().describe('At most (default no limit); min 0 and max 0: none of these may be fitted'),
    board: z.string().min(1).optional().describe('Only the parts on this board (name or id); without it every board'),
  }).describe('A part that must be fitted (or must not): counts the fitted parts (not DNP, not pad-only) whose card matches everything given; at least one of category, pins and text'),
  z.object({
    kind: z.literal('measure'),
    of: z.enum(SPEC_MEASURES).describe('board.width_mm, board.height_mm (the outline), board.layers, board.open_connections (unknown until the board is routed), parts.fitted (fitted parts), net.voltage (the declared voltage of net, and the tolerance band of the divider or fixed regulator that makes it, see get_tolerances), net.max_current (the declared attribute; unknown while it is not set), led.current (the current band of the LED part through its resistor, in A), net.rc_time (the time constant band of the RC node net, in s)'),
    net: netName.optional().describe('net.voltage, net.max_current, net.rc_time: the net'),
    board: z.string().min(1).optional().describe('board.* and parts.fitted: this board (name or id); without it every board, and all must hold'),
    part: z.string().min(1).optional().describe('led.current: the LED (refdes)'),
    min: specBound.optional(),
    max: specBound.optional(),
    basis: z.enum(SPEC_BASES).optional().describe("net.voltage, led.current, net.rc_time: which band must be inside, the worst case over every corner (default) or RSS. rss on a user's item only with their words in quote"),
  }).describe('A value the kernel knows inside a range: at least one of min and max'),
  z.object({
    kind: z.literal('check'),
    code: z.string().min(1).describe('A check code, exactly as findings carry it ("SEM.ABS_MAX", "DRC.TRACK_CURRENT"). Not FAB.*, PANEL.*, ENC.* (worked out outside the kernel) or SPEC.*'),
    entities: z.array(z.string().min(1)).min(1).optional().describe('Only findings naming one of these (refdes, "U1.EN", "net:+3V3"); without it anywhere'),
  }).describe('A named check finds nothing: holds while no open finding with exactly this code names one of entities. Unknown while a board check\'s board is not routed, or while the check says it could not judge there'),
  z.object({
    kind: z.literal('manual'),
    done: z.literal(true).optional().describe("The user's tick: only the user sets it (or you, with their words in quote)"),
    note: z.string().optional().describe('What the user checks by hand'),
  }).describe("The user's own tick, for what the kernel cannot tell (how a button feels)"),
]);

export const SpecifyOp = z.object({
  op: z.literal('specify'),
  id: z.string().optional().describe('An existing item to change (only the fields given); without it a new item'),
  text: z.string().min(3).optional().describe('What the product must do: one statement that can be true or false. Required for a new item'),
  quote: z.string().optional().describe("The user's words it comes from. Without it the item is yours: an assumption the user is asked to confirm"),
  verify: z.array(SpecVerifierArg).optional().describe("How the kernel can tell; replaces the item's verifiers"),
  done: z.boolean().optional().describe("The item's manual verifier: the user says it holds (true) or no longer does (false). From you only with the user's words in quote"),
  asked: z
    .object({ question: z.string(), options: z.array(z.string()), default: z.string() })
    .optional()
    .describe('Set by ask_user with a default (a new item only): the question this assumption answers until the user does. Leave it out'),
}).describe("Write down what the product must do (the spec), or change an item. An item of the user's (said by them, or with their words in quote) is theirs: without quote you may only add verifiers to it. One without quote is an assumption of yours until the user confirms it (specify its id again with their words in quote). See get_spec");

export const RemoveSpecOp = z.object({
  op: z.literal('remove_spec'),
  id: z.string(),
  quote: z.string().optional().describe("The user's words that drop it; required from you for an item of the user's"),
}).describe('Remove a spec item, and the waivers that name it');

export const SetRuleOp = z.object({
  op: z.literal('set_rule'),
  id: z.string().optional().describe('An existing rule to replace; without it a new rule'),
  kind: z
    .enum(USER_RULE_KINDS)
    .describe('min_vias_per_pad: each pad of the parts that drops onto its net\'s plane has at least count vias of its own (in the pad, or at the end of a short track from it; a pad in its own pour is left out). track_entry_long_axis: every track that ends on a pad of the parts comes in through one of the pad\'s short ends, along its long axis (round and square pads are left out)'),
  refs: z.array(z.string().min(1)).min(1).optional().describe('The parts it holds, by refdes ("C3") or prefix ("C": C1, C2, …); without it every part'),
  min_capacitance: z.string().optional().describe('Only capacitors of at least this capacitance, e.g. "10uF"'),
  net: netName.optional().describe("Only the parts' pads on this net"),
  count: z.number().int().min(1).max(20).optional().describe('min_vias_per_pad: the vias each pad needs (required for that kind)'),
  quote: z.string().optional().describe("The user's words it comes from"),
}).describe('A layout rule of the user\'s, checked with the DRC on every board after every edit: each pad or track that breaks it is a RULE.<KIND> warning naming the rule and the part (waivable). Set one when the user states a rule for the layout ("caps of 10 µF and more: 3 vias per pad"); the design summary lists them');

export const RemoveRuleOp = z.object({
  op: z.literal('remove_rule'),
  id: z.string().describe('The rule\'s id (set_rule\'s effect, the design summary\'s rules)'),
}).describe('Remove a layout rule of the user\'s; its RULE.* findings go with it');

/**
 * A reviewer run's findings for one scope (docs/design/reviewers.md §3). The findings are checked in
 * the kernel (checkFinding), so they are loose here: the schema's ReviewFinding imports QueryOp.
 */
export const RecordReviewOp = z.object({
  op: z.literal('record_review'),
  scope: z.string().min(1).describe('The scope\'s key, as get_review_scopes lists it ("schematic:block:Power in")'),
  fingerprint: z.string().regex(/^[0-9a-f]{8}$/).describe("The scope's fingerprint when the run started (get_review_scopes)"),
  findings: z.array(z.record(z.string(), z.unknown())).describe('What the run reported, each as report_finding recorded it: code (REV.SCHEMATIC), severity, message, entities, evidence. Empty: reviewed, nothing found'),
  cost: z
    .object({
      tokens: z.object({ input: z.number().nonnegative(), cacheRead: z.number().nonnegative(), cacheWrite: z.number().nonnegative(), output: z.number().nonnegative() }).optional().describe('Absent: unknown (an external agent does not report them)'),
      ms: z.number().nonnegative(),
      engine: z.enum(['app', 'chat', 'cli', 'eval']),
    })
    .optional()
    .describe('What the run cost, when known'),
  model: z.string().optional().describe('The model that reviewed, when known'),
}).describe("Store a reviewer run's findings for one scope, replacing the scope's earlier record. Its findings are listed with the diagnostics while the scope's fingerprint is the one given; each must name the design's parts, pins or nets, one of them in the scope, with evidence. Changes no circuit");

const layoutEntry = z
  .union([z.string().min(1), z.array(z.string().min(1)).min(1), z.null()])
  .describe('A pin name or number; a name several pins share (GND, SW) stacks them at one position, as does an array of numbers; null leaves a gap');
const layoutSide = z.array(layoutEntry).optional();

export const SetSymbolOp = z.object({
  op: z.literal('set_symbol'),
  ref: componentRef.describe('A component using the part, e.g. "U3"'),
  style: z
    .enum(['single', 'units'])
    .optional()
    .describe('units: draw a big IC as several symbols (U1A power/system, U1B… two GPIO ports each); single: one symbol. Pins, nets and refdes stay the same; applies to every component of that part.'),
  layout: z
    .object({
      left: layoutSide.describe('Pins on the left side, top to bottom'),
      right: layoutSide.describe('Pins on the right side, top to bottom'),
      top: layoutSide.describe('Pins along the top, left to right'),
      bottom: layoutSide.describe('Pins along the bottom, left to right'),
    })
    .nullable()
    .optional()
    .describe('Your own pin arrangement for an IC or connector symbol (one symbol), e.g. to match a reference drawing: every pin exactly once, on its side in drawing order. null: back to the generated arrangement. Applies to every component of that part, and goes back to the library part once accepted. Pins, nets and refdes stay the same.'),
}).describe('How a part\'s symbol is drawn: one symbol or units (style), or which pin goes where (layout). Give style or layout.');

export const SetFootprintOp = z.object({
  op: z.literal('set_footprint'),
  ref: componentRef.describe('A component using the part, e.g. "BZ1"; applies to every component of that part'),
  name: z.string().min(2).describe('Package name, e.g. "Buzzer_12x9.5RM7.6"'),
  pads: z.array(LandPad).min(1).describe('One pad per pin (pad number = pin number; pins the datasheet puts on one pad share it with also), from the datasheet\'s recommended footprint or package drawing, mm from the body centre, as drawn (view says which way)'),
  view: PadsView.optional().describe('Which way the drawing is seen: top (default), or bottom ("bottom view", "viewed from below", "pad side", as many LED, connector and module datasheets draw it). A bottom view is mirrored to the top view here, once; check the label and the polarity mark (anode, cathode, pin 1) before you give the pads'),
  body_mm: z.tuple([z.number().positive(), z.number().positive()]).optional().describe('Body width × length (round: diameter × diameter); default: around the pads'),
  round: z.boolean().optional().describe('A cylindrical body (buzzer, electrolytic cap)'),
  height_mm: z.number().positive().optional().describe('Body height above the board'),
  page: z.number().int().optional().describe('Datasheet page with the drawing'),
  mating: Mating.optional().describe('Connectors, card slots, switches: where the plug, card or finger comes in (also set_mating)'),
});

export const EditPadsOp = z.object({
  op: z.literal('edit_pads'),
  ref: componentRef.describe('A component using the part, e.g. "J2"; applies to every component of that part (the library part changes)'),
  pads: z
    .array(
      z
        .object({
          number: z.string().min(1).optional().describe('The pad number; every pad with it changes (a USB-C shell\'s four "17" pads)'),
          index: z.number().int().min(0).optional().describe('Or one pad by its position in the part\'s packageInfo.pads (get_part), from 0'),
          x: LandPad.shape.x.optional(),
          y: LandPad.shape.y.optional(),
          w: LandPad.shape.w.optional(),
          h: LandPad.shape.h,
          shape: LandPad.shape.shape,
          drill: LandPad.shape.drill.describe('Only on a pad that has a round drill'),
          slot: LandPad.shape.slot.describe('Only on a pad that has a slot: its width × height (x × y, top view)'),
        })
        .strict(),
    )
    .min(1)
    .describe('Only the pads to change, each by number or index, with only the fields that change (mm, top view as get_part shows the pads)'),
}).describe('Change some pads of a part\'s explicit footprint (as set_footprint gave it or the import read it): only the fields given change, every other pad, the body, height and mating stay. E.g. widen a connector\'s shell pads for its annular ring. Applies to every component of that part. For a new land pattern use set_footprint.');

export const UseKicadFootprintOp = z.object({
  op: z.literal('use_kicad_footprint'),
  ref: componentRef.optional().describe('A component using the part, e.g. "U3"; applies to every component of that part, on every board. Or give part'),
  part: z.string().min(3).optional().describe('Or the part id (a part this design carries), e.g. "ti:TPS54331DR"'),
  footprint: z
    .string()
    .regex(/^[^:]+:.+$/, 'a KiCad lib id, <Library>:<Name>')
    .optional()
    .describe('A footprint of the user\'s KiCad libraries by its lib id "<Library>:<Name>", e.g. "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"; read through the 4k7 server. Or give text'),
  text: z.string().min(1).optional().describe('Or the text of the .kicad_mod file, as read (a file outside the KiCad libraries)'),
  accept: z.string().trim().min(3).optional().describe('Take it although pads disagree with the datasheet (position, drill): the reason, after reading the datasheet\'s land pattern, e.g. "datasheet p. 31 land pattern is KiCad\'s". Never for a pin error'),
}).describe('Use a KiCad footprint (.kicad_mod) for a part, by lib id (footprint) or as the file (text), one of them: held against its pins and its datasheet package. Pin errors are refused; a pad off the datasheet is refused unless accept gives a reason; warnings apply and are listed. Applies to every component of that part. For a footprint read off the datasheet, use set_footprint.');

export const SetPolarityOp = z.object({
  op: z.literal('set_polarity'),
  ref: componentRef.describe('A component using the part, e.g. "D3"; applies to every component of that part'),
  mark: z
    .enum(['pin1', 'cathode', 'plus', 'none', 'auto'])
    .describe('What the silkscreen marks: pin1 (a dot by pin 1: ICs, connectors, LEDs with a controller), cathode (a band across the body at the cathode: diodes, LEDs), plus (a "+" by the plus terminal: polarised capacitors, batteries, buzzers), none (fits either way round: a bidirectional TVS, a non-polarised part), auto (as its pin names say: K and A, + and −, pin 1 for the rest)'),
  pin: z.string().optional().describe('The pin it marks, by number (default: the pin named K or +, else pin 1)'),
}).describe('Which way round a part goes, when its pin names do not say it (DRC.POLARITY_UNKNOWN): the board marks it on the silkscreen so the assembler places it right. Read it off the datasheet (the cathode band, the + terminal, pin 1).');

export const SetPinDescriptionsOp = z.object({
  op: z.literal('set_pin_descriptions'),
  ref: componentRef.describe('A component using the part, e.g. "J2"; applies to every component of that part'),
  pins: z
    .array(
      z.object({
        pin: z.string().min(1).describe('A pin number, or a name several pins share (GND): each of them gets the text'),
        description: z.string().trim().min(1).describe('What the pin does, in a few words, e.g. "Configuration channel". Replaces its text; the alternate functions an import noted ("alt: …") stay unless you give them yourself'),
      }),
    )
    .min(1)
    .describe('Only the pins to change; the others keep their text'),
}).describe('What a part\'s pins do, as the pin table in Parts and unconnected-pin errors show it. Goes back to the library part once accepted, so a part already in the library needs no new import. From the datasheet\'s pin table (read_datasheet); where it has none, from the standard the part follows, and say so. On a switch, a text saying which pins are joined inside ("internally connected to B") also decides how its symbol is drawn.');

export const SetModelOp = z.object({
  op: z.literal('set_model'),
  ref: componentRef.describe('A component using the part, e.g. "U3"; applies to every component of that part, on every board'),
  text: z.string().min(1).describe('The model as the vendor or user wrote it: one .subckt … .ends (with the .model lines it uses), or one .model line. Refused: .control, .include, .lib, analyses, .options, .temp, .end, an encrypted model, more than 256 kB'),
  name: z.string().min(1).optional().describe('The subckt or .model the part uses, where the text defines several (default: the only one)'),
  instances: z
    .array(z.array(z.string().min(1).nullable()).min(1))
    .min(1)
    .describe('One row per gate or channel (a dual op-amp has two), each the card pin on every port in the order of the .subckt line (a .model: D is A K; NPN/PNP C B E; NMOS/PMOS D G S B), by number or a name one pin has; null leaves a port open. Only a supply or ground pin may be in several rows on different ports, e.g. [["3","2","8","4","1"],["5","6","8","4","7"]]'),
  dialect: z.enum(['spice3', 'pspice', 'ltspice']).optional().describe('The simulator it was written for (default spice3); a vendor model for PSpice or LTspice says so in its header'),
  from: z
    .object({
      kind: z.enum(['vendor', 'user', 'kicad']).describe('vendor: the manufacturer\'s model; user: the user\'s own; kicad: from a KiCad library'),
      url: z.string().optional().describe('Where it was downloaded, e.g. the product page\'s model link'),
      file: z.string().optional().describe('The file it came in, e.g. "LM358.lib"'),
      licence: z.string().optional().describe('The terms it is used under, as the vendor states them: an SPDX id, or the terms\' name and URL'),
      note: z.string().optional().describe('Anything else worth knowing, e.g. "typical only, no temperature"'),
    })
    .describe('Where the model came from; its hash and the date are added'),
}).describe('A SPICE model for a part, with where it came from and the terms it is used under, and which card pins each instance (gate, channel) puts on its ports. The text is checked, not run. Replaces a model the part had. Goes back to the library part once accepted. Never write a vendor model from memory: take the text the user or the vendor\'s page gives.');

export const RemoveModelOp = z.object({
  op: z.literal('remove_model'),
  ref: componentRef.describe('A component using the part, e.g. "U3"; applies to every component of that part'),
}).describe('Take a part\'s SPICE model off it (set_model)');

export const SetRegulationOp = z.object({
  op: z.literal('set_regulation'),
  ref: componentRef.describe('A component using the part, e.g. "U1"; applies to every component of that part, on every board'),
  pin: z.string().min(1).describe('The pin, by number or name: a feedback pin (FB, VSNS, ADJ) for its reference, a fixed regulator\'s output (VOUT)'),
  v: z.number().positive().describe('Typical voltage, V, e.g. 0.8'),
  min: z.number().positive().optional().describe('Minimum, V, from the same row of the table, e.g. 0.772'),
  max: z.number().positive().optional().describe('Maximum, V, e.g. 0.828'),
  page: z.number().int().positive().optional().describe('Datasheet page of the electrical characteristics row'),
}).describe('The voltage a regulator\'s pin holds, with its spread: a feedback pin\'s reference or a fixed output, read off the datasheet\'s electrical characteristics table (read_datasheet). Replaces what the pin said. Goes back to the library part once accepted.');

export const SetMatingOp = z.object({
  op: z.literal('set_mating'),
  ref: componentRef.describe('A component using the part, e.g. "J1"; applies to every component of that part'),
  face: z
    .enum(['left', 'right', 'top', 'bottom', 'up'])
    .nullable()
    .describe('The side of the footprint drawing (top view, as get_component\'s footprint is drawn, before the part is turned on the board) the plug goes in from; up: from above, straight down onto the board. null: the part is not plugged (forget it)'),
  plug_mm: Mating.shape.plug_mm,
  axis_mm: Mating.shape.axis_mm,
  along_mm: Mating.shape.along_mm,
}).describe('Where a connector, card slot or switch is used from: the face the plug comes in through and the size of the plug (its overmold), read off the datasheet. The enclosure leaves that way clear (mating_path in its script), get_board shows which way it faces on the board.');

export const SetEnclosureBriefOp = z.object({
  op: z.literal('set_enclosure_brief'),
  brief: EnclosureBrief.nullable().describe('The whole brief (replaces the one before); null removes it'),
}).describe('The enclosure brief: what the box must do, decided items with their reason and questions for the user (2–4 options, your pick first). The user answers the questions in the app; then set it again with their answers as decisions.');

export const SetEnclosureScriptOp = z.object({
  op: z.literal('set_enclosure_script'),
  script: z
    .string()
    .min(20)
    .nullable()
    .describe("The whole script (replaces the one before), JavaScript against get_enclosure's board_api: parameters at the top, const pieces = ['base', 'lid']; and one function per piece, returning a solid built in assembled position. A syntax error is refused here, with its line. null removes it"),
}).describe('The enclosure as a script. Render it with render_enclosure (pictures and the measured report) after every change.');

export const SetEnclosureGraphicOp = z.object({
  op: z.literal('set_enclosure_graphic'),
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/, 'letters, digits, - and _, starting with a letter').describe("What the script calls it: graphic('logo'). Setting a name again replaces that graphic"),
  artwork: z.string().optional().describe('A saved artwork by name (the artwork library: the user\'s logos, imported SVGs, traced pictures). List it with the artwork tool'),
  svg_path: z.string().min(1).optional().describe('Or SVG path data you write (an icon: a USB trident, a power symbol, an arrow; any units, M L H V C S Q T A Z), filled even-odd: figures inside figures are holes'),
  remove: z.boolean().optional().describe('true: remove the graphic of this name'),
}).describe("A graphic for the box (a logo, an icon), kept in the design: the script draws it as graphic(name, { width, height }), 2D and centred, to emboss, engrave or inlay on a face like a label. Text needs no graphic: label('USB').");

const pkgName = z.string().nullable().optional();
export const SetPackageDefaultsOp = z.object({
  op: z.literal('set_package_defaults'),
  resistor: pkgName.describe('Package for generic resistors without their own, e.g. "0805", "AXIAL-0.4"; null = the library default (0603)'),
  capacitor: pkgName.describe('Ceramic capacitors, e.g. "0805"'),
  electrolytic: pkgName.describe('Polarized capacitors, e.g. "CAP-8x10", "RADIAL-D8"'),
  inductor: pkgName.describe('e.g. "IND-6x6"'),
  diode: pkgName.describe('e.g. "SMA", "DO-41"'),
  led: pkgName.describe('e.g. "0805", "LED-5mm", "LED-3535"'),
  passives: z.string().optional().describe('Shorthand: resistors, ceramic capacitors and LEDs at once, e.g. "0805" for hand soldering'),
  auto_size: z.boolean().optional().describe('Size up where the value demands it (capacitors ≥ 4.7 µF or > 25 V, resistor power, inductor/diode current); default on'),
});

const seriesName = z.enum(E_SERIES).nullable().optional();
export const SetValueSeriesOp = z.object({
  op: z.literal('set_value_series'),
  resistors: seriesName.describe('Series generic resistors take their values from, e.g. "E24" (5 %), "E96" (1 %); null = any value'),
  capacitors: seriesName.describe('Ceramic and electrolytic capacitors, e.g. "E6" or "E12"'),
  inductors: seriesName.describe('Inductors, e.g. "E6"'),
  all: z.enum(E_SERIES).optional().describe('Shorthand: resistors, capacitors and inductors at once'),
}).describe('The standard-value ranges (E-series) of generic resistors, capacitors and inductors. calc rounds to them, and the checks warn about values outside them.');

export const SetPaperOp = z.object({
  op: z.literal('set_paper'),
  size: z.enum(PAPER_IDS as [PaperId, ...PaperId[]]).describe('Paper size of the schematic pages, landscape: A4 (297 × 210 mm, the default), A3 (420 × 297) or A2 (594 × 420). Drawn at 1:1, so a bigger sheet holds more per page'),
});

export const RenamePartOp = z.object({
  op: z.literal('rename_part'),
  part: z.string().min(1).describe('Part id ("adi:ADIN2111BCPZ") or a component using it ("U4")'),
  mpn: z.string().min(1).optional().describe('The new part number shown on the symbol and in the BOM; the part id stays'),
  title: z.string().optional().describe('The name a person calls it ("Raspberry Pi Pico"), shown in the parts list; empty = none'),
});

export const SetBoardOp = z.object({
  op: z.literal('set_board'),
  board: boardRef,
  name: z.string().min(1).optional().describe('A new name for the board (several boards: add_board)'),
  placement3d: z.object({
    x: z.number(),
    y: z.number(),
    z: z.number(),
    rot: z.number().describe('Degrees about z, counter-clockwise as the board view shows it'),
    flipped: z.boolean().describe('Turned over (about its own y axis)'),
  }).nullable().optional().describe('Several boards: where this board stands in the assembly (3D view, STEP, enclosure, ASM checks), in the first board\'s frame (x right, y down from its top-left corner, z up from its top surface, mm), for a board no stack mate places (one on a cable or wires). null = beside the others again. Not for the first board (the frame) or a stacked board (the stack places it)'),
  width_mm: z.number().positive().nullable().optional().describe('Board width; null = size to fit the parts'),
  height_mm: z.number().positive().nullable().optional().describe('Board height; null = size to fit the parts'),
  layers: z.union([z.literal(2), z.literal(4)]).optional(),
  clearance_mm: z.number().positive().optional().describe('Copper clearance (default 0.2)'),
  track_mm: z.number().positive().optional().describe('Signal track width (default 0.25)'),
  power_track_mm: z.number().positive().optional().describe('Supply/ground track width (default 0.5)'),
  via_drill_mm: z.number().positive().optional().describe('Via drill (default 0.3)'),
  via_pad_mm: z.number().positive().optional().describe('Via pad diameter (default 0.6)'),
  edge_clearance_mm: z.number().positive().optional().describe('Keep copper this far from the board edge (default 0.5)'),
  via_in_pad: z.boolean().optional().describe('Let the router put its vias inside pads, anywhere on the board (default false; only when the user asks for it, e.g. for tight BGA fan-out). Thermal vias in one pad need no such switch: add_vias kind pad'),
  corner_radius_mm: z.number().min(0).optional().describe('Rounded board corners: the radius (0 = square corners)'),
  current_rise_c: z.union([z.literal(10), z.literal(20), z.literal(30)]).optional().describe('How much tracks and vias may heat with their net\'s current (°C): 10 (default), 20 or 30. A denser board may trade copper for heat; it changes what the current check (get_current_map) asks of the copper, not the copper'),
}).describe('Board size, layers and design rules, and (several boards) a board\'s name and its place in the assembly (placement3d, for a board on a cable or wires). With a fab profile chosen (set_fab_profile) a rule below the manufacturer\'s limit is refused.');

const fabLimitsInput = z.object({
  track_mm: z.number().positive().describe('Narrowest copper track the fab makes'),
  clearance_mm: z.number().positive().describe('Smallest copper-to-copper gap'),
  via_drill_mm: z.number().positive().optional().describe('Smallest via drill (finished hole)'),
  via_pad_mm: z.number().positive().optional().describe('Smallest via pad diameter'),
  via_ring_mm: z.number().positive().optional().describe('Smallest via ring, (pad − drill) / 2'),
  annular_ring_mm: z.number().positive().optional().describe('Smallest annular ring of a plated component hole, (pad − drill) / 2. If the fab measures it from the drill tool, add half the tool allowance'),
  pth_drill_mm: z.number().positive().optional().describe('Smallest plated component hole'),
  npth_drill_mm: z.number().positive().optional().describe('Smallest non-plated (mounting) hole'),
  hole_to_hole_mm: z.number().positive().optional().describe('Smallest wall between two holes, edge to edge (vias; any hole unless pad_hole_to_hole_mm is given)'),
  pad_hole_to_hole_mm: z.number().positive().optional().describe('The same when a component or mounting hole is involved'),
  copper_to_edge_mm: z.number().positive().optional().describe('Copper to the routed board edge (outer layers)'),
  copper_to_edge_inner_mm: z.number().positive().optional().describe('Copper to the routed board edge on inner layers, when larger'),
  silk_width_mm: z.number().positive().optional().describe('Narrowest silkscreen line'),
  silk_height_mm: z.number().positive().optional().describe('Smallest silkscreen text height'),
  mask_bridge_mm: z.number().positive().optional().describe('Narrowest solder-mask web between pads'),
  min_board_mm: z.tuple([z.number().positive(), z.number().positive()]).optional().describe('Smallest board [width, height]'),
  max_board_mm: z.tuple([z.number().positive(), z.number().positive()]).optional().describe('Largest board [width, height]'),
});

export const SetFabProfileOp = z.object({
  op: z.literal('set_fab_profile'),
  board: designWideBoardRef.describe('A design of several boards: set the profile of this board only (name or id), e.g. the 2-layer tier of the same house for a 2-layer board. Without it every board gets the profile. One house for the design: a board takes another tier of it, not another house'),
  preset: z.string().optional().describe('A built-in profile: "jlcpcb", "pcbway" or "eurocircuits" (the tier matching the board\'s layers; Eurocircuits 6C), or a tier: "jlcpcb/4l-2oz", "pcbway/2l-1oz", "eurocircuits/7D" (any pattern class 3–9 with drill class A–E). design_query get_fab_profiles lists them'),
  none: z.boolean().optional().describe('true: remove the fab profile (no manufacturer limits are checked)'),
  house: z.string().min(1).optional().describe('Import: the manufacturer\'s name ("Seeed Fusion"), with tier, source_url and limits, read from its capabilities page. Never guess a number: leave out what the page does not state'),
  tier: z.string().min(1).optional().describe('Import: the service or class these limits belong to ("2-layer, 1 oz copper", "standard")'),
  layers: z.array(z.union([z.literal(2), z.literal(4)])).optional().describe('Import: layer counts the tier is made in (default both)'),
  source_url: z.string().url().optional().describe('Import: the page the limits were read from (required)'),
  checked: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Import: the date the page was read, YYYY-MM-DD'),
  limits: fabLimitsInput.optional().describe('Import: the limits as the page states them, in mm (convert mil: 1 mil = 0.0254 mm)'),
  notes: z.array(z.string()).max(8).optional().describe('Import: caveats the page gives (conditions, surcharges, what a limit applies to)'),
  keep_rules: z.boolean().optional().describe('true: leave the design rules alone even where they are below the new limits (the DRC then reports the rules as violations). Default: raise rules up to the limits, never lower them'),
}).describe('Choose the manufacturer the board is made by. Its limits are kept apart from the design rules: rules are raised to the limits where they are below (never lowered), set_board refuses rules below them, and the DRC checks tracks, vias, holes, rings, edge distance and board size against them. Give one of: preset, none, or an import (house, tier, source_url, limits).');

const stackupDielectric = z.object({
  mm: z.number().positive().describe('Thickness (mm); plies in one gap added up'),
  er: z.number().describe('Relative permittivity εr (Dk) as the page states it, at about 1 GHz (FR-4: 3.9–4.8)'),
  what: z.string().optional().describe('What it is: "7628 prepreg", "core"'),
});

export const SetStackupOp = z.object({
  op: z.literal('set_stackup'),
  board: boardRef,
  preset: z.string().optional().describe('A built-in stack-up: "JLC04161H-7628" (JLCPCB\'s standard 4 layers, 0.21 mm to the plane), "JLC04161H-3313", "JLC04161H-2116", "JLC04161H-1080" (thinner prepreg: narrower lines for the same impedance), "jlcpcb/2l-1.6", "pcbway/4l-1.6", "generic/2l-1.6", "generic/4l-1.6"'),
  none: z.boolean().optional().describe('true: back to the default for the board\'s fab and layer count (JLCPCB: JLC04161H-7628 on 4 layers)'),
  house: z.string().min(1).optional().describe('Import: the manufacturer, with name, copper_mm, dielectric and source_url read off its stack-up page. Never guess a number'),
  name: z.string().min(1).optional().describe('Import: what the manufacturer calls the build-up'),
  copper_mm: z.array(z.number().positive()).optional().describe('Import: finished copper per layer, top to bottom (1 oz = 0.035 mm; 0.5 oz inner layers often 0.0152 mm)'),
  dielectric: z.array(stackupDielectric).optional().describe('Import: the dielectric between each two copper layers, top to bottom: one entry on 2 layers, three on 4'),
  mask: z
    .object({
      over_laminate_mm: z.number().min(0).describe('Mask thickness over bare laminate'),
      over_copper_mm: z.number().min(0).describe('Mask thickness over copper'),
      er: z.number().describe('Its εr (typically 3.5–4)'),
    })
    .nullable()
    .optional()
    .describe('Import: the solder mask, when the page states it'),
  source_url: z.string().url().optional().describe('Import: the page the numbers come from (required)'),
  checked: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Import: the date the page was read, YYYY-MM-DD'),
  notes: z.array(z.string()).max(8).optional().describe('Import: caveats the page gives'),
}).describe('The board\'s layer build-up as ordered: copper thickness per layer, the dielectric between them (thickness, εr) and the solder mask. Impedances depend on it: set it to the manufacturer\'s stack-up the board is ordered with before routing controlled-impedance lines (set_impedance works its widths out from it). Give one of: preset, none, or an import (house, name, copper_mm, dielectric, source_url).');

export const SetImpedanceOp = z.object({
  op: z.literal('set_impedance'),
  board: boardRef,
  nets: z.array(netName).min(1).max(2).describe('One net (a single-ended line: an RF feed to an antenna or a connector, a fast clock), or a differential pair\'s two nets, positive first (["USB_DP", "USB_DN"])'),
  ohms: z.number().min(20).max(200).describe('Target: a single line\'s impedance (RF: 50 Ω), or the pair\'s differential impedance (USB 90 Ω; Ethernet, LVDS, HDMI, MIPI 100 Ω; PCIe 85 Ω); the interface\'s spec or the part\'s datasheet says'),
  style: z.enum(['microstrip', 'coplanar']).optional().describe('microstrip: over its plane alone, other copper kept back; coplanar: with ground copper beside it on its own layer at coplanar_gap_mm too (narrower for the same impedance: the way on 2 layers and for RF lines, with a via fence). Default: microstrip on 4 layers, coplanar on 2'),
  width_mm: z.number().positive().optional().describe('Fix the track width (e.g. a connector\'s or a matching part\'s pad): a pair\'s gap, or a coplanar line\'s gap to the ground, is then found for it'),
  gap_mm: z.number().positive().optional().describe('A pair: the gap between its two tracks, edge to edge (default: the board\'s clearance, at least 0.1 mm; not below the clearance); the width is found for it'),
  coplanar_gap_mm: z.number().positive().optional().describe('Coplanar: the gap from the line to the ground copper beside it (default: the board\'s clearance, at least 0.15 mm; not below the clearance); the pour keeps exactly this gap from the net. Given without style, the line is coplanar'),
  tolerance_pct: z.number().min(1).max(30).optional().describe('How far the impedance may stray, ± % (default 10, what fabs hold)'),
  max_skew_mm: z.number().positive().optional().describe('A pair: the most its two tracks\' lengths may differ (USB 2.0: about 1.25 mm; USB 3, PCIe, HDMI: 0.13 mm; default 0.5 mm)'),
  max_length_mm: z.number().positive().optional().describe('The longest the line may run on the board'),
  keep_mm: z.number().positive().optional().describe('Other signals keep at least this far from it, edge to edge (default: twice its width, the 3W rule; a coplanar line: twice its gap, room for the ground beside it; TI asks 0.76 mm for USB 3, PCIe and HDMI pairs)'),
  label: z.string().optional().describe('What it is: "USB 2.0", "2.4 GHz antenna feed"'),
}).describe('Route a net or a differential pair at a set impedance. The kernel works out from the stack-up, for each layer it can run on, the width (and a pair\'s gap, a coplanar line\'s gap to the ground) that gives it, and the effect says it; the router and draw_track take that width, draw_pair draws a pair, and the checks (IMP.*) hold the copper to it: width, the plane under it unbroken, a pair kept together and matched in length, a ground via beside each via, no sharp corners, other copper kept away. Setting it again for the same nets replaces it.');

export const RemoveImpedanceOp = z.object({
  op: z.literal('remove_impedance'),
  board: boardRef,
  id: z.string().describe('Rule id ("Z1", from get_board impedance) or "all"'),
});

export const SetOutlineOp = z.object({
  op: z.literal('set_outline'),
  board: boardRef,
  svg_path: z.string().optional().describe('The outline as an SVG path (M L H V C S Q T A Z, absolute or relative, y down), in any units: it is scaled to width_mm / height_mm. One closed figure; cutouts are separate (add_cutout). E.g. a Christmas tree, a circle, a shield shape.'),
  points: z.array(z.tuple([z.number(), z.number()])).optional().describe('Or the outline as corner points [x, y] (y down), in any units'),
  width_mm: z.number().positive().optional().describe('Scale the shape to this width (only one of width/height: proportional)'),
  height_mm: z.number().positive().optional().describe('Scale the shape to this height (only one of width/height: proportional)'),
  rectangle: z.boolean().optional().describe('true: back to a rectangular board (keeping width × height)'),
}).describe('A free-form board outline. Parts, copper and pours keep the edge clearance from it; the Edge_Cuts Gerber carries it.');

const cutoutAnchor = z.enum(['top_left', 'top', 'top_right', 'left', 'center', 'right', 'bottom_left', 'bottom', 'bottom_right']);

export const AddCutoutOp = z.object({
  op: z.literal('add_cutout'),
  board: boardRef,
  shape: z.enum(['rect', 'circle', 'slot']).describe('rect: an opening (optionally with rounded corners); circle: a round cutout; slot: an oblong with round ends (e.g. an isolation slot)'),
  x_mm: z.number().describe('Centre x, measured from the anchor point (x right)'),
  y_mm: z.number().describe('Centre y, measured from the anchor point (y down)'),
  anchor: cutoutAnchor.optional().describe('What x/y are measured from (default top_left, the board corner): a corner, the middle of an edge (top, left, right, bottom) or the centre. A cutout anchored to an edge or corner follows the board size.'),
  width_mm: z.number().positive().optional().describe('rect: width; slot: length, end to end'),
  height_mm: z.number().positive().optional().describe('rect: height; slot: width'),
  diameter_mm: z.number().positive().optional().describe('circle: diameter'),
  corner_radius_mm: z.number().min(0).optional().describe('rect: rounded corners'),
  angle_deg: z.number().optional().describe('rect, slot: rotation, degrees clockwise (default 0: along x)'),
});

export const AddGraphicOp = z.object({
  op: z.literal('add_graphic'),
  board: boardRef,
  svg_path: z.string().min(1).optional().describe('SVG path data of the graphic: a shape, logo or symbol (for words use text) (any units; M L H V C S Q T A Z, absolute or relative; several figures allowed). Filled: figures inside figures are holes (even-odd), as in a logo'),
  artwork: z.string().optional().describe('Instead of svg_path: a saved artwork by name (the artwork library); without width/height it keeps its saved size'),
  text: z.string().min(1).optional().describe('Instead of svg_path: silkscreen text in the board\'s stroke font (A–Z, drawn in capitals, 0–9, space and - + . / _ : , \' ( ) = < > ! ? *; "\\n" starts a new line). height_mm is the letter height (default 1.5; at least 1 reads well, 2–3 for labels meant to stand out); line_mm the stroke (default height / 7, at least 0.15). Always drawn as strokes, read the right way from its side (mirrored on the bottom). Use this for any words, names or pin labels: do not draw letters as paths'),
  mode: z.enum(['fill', 'outline']).optional().describe('fill (default; an artwork: its own): the figures are filled with ink; outline: only their contours are drawn'),
  line_mm: z.number().min(0.1).optional().describe('outline: the line width (default 0.2; at least 0.15 prints reliably)'),
  width_mm: z.number().positive().optional().describe('Scale the graphic to this width (with only one of width/height the other keeps the proportions; neither: path units are mm)'),
  height_mm: z.number().positive().optional(),
  x_mm: z.number().describe('Centre x, measured from the anchor point'),
  y_mm: z.number().describe('Centre y, measured from the anchor point (y down)'),
  anchor: cutoutAnchor.optional().describe('What x/y are measured from (default top_left): a corner, an edge\'s middle or the centre; it then follows the board size'),
  angle_deg: z.number().optional().describe('Rotation, degrees clockwise'),
  side: z.enum(['top', 'bottom']).optional().describe('Silkscreen side (default top)'),
  name: z.string().optional().describe('What it is, e.g. "logo"'),
});

export const EditGraphicOp = z.object({
  op: z.literal('edit_graphic'),
  board: boardRef,
  id: z.string().describe('Graphic id ("G1")'),
  dx_mm: z.number().optional().describe('Move by this much (x right)'),
  dy_mm: z.number().optional().describe('Move by this much (y down)'),
  x_mm: z.number().optional().describe('New centre x from the anchor'),
  y_mm: z.number().optional().describe('New centre y from the anchor'),
  anchor: cutoutAnchor.optional().describe('Measure from another anchor (x/y then from it; without x/y it keeps its place)'),
  angle_deg: z.number().optional().describe('New rotation, degrees clockwise'),
  width_mm: z.number().positive().optional().describe('Scale to this width (height in proportion unless given)'),
  height_mm: z.number().positive().optional(),
  mode: z.enum(['fill', 'outline']).optional(),
  line_mm: z.number().min(0.1).optional(),
  side: z.enum(['top', 'bottom']).optional(),
  name: z.string().optional(),
});

export const RemoveGraphicOp = z.object({
  op: z.literal('remove_graphic'),
  board: boardRef,
  id: z.string().describe('Graphic id ("G1"), or "all"'),
});

export const RemoveCutoutOp = z.object({
  op: z.literal('remove_cutout'),
  board: boardRef,
  id: z.string().describe('Cutout id ("CO1"), or "all"'),
});

const keepoutShape = {
  rect: rectMm
    .optional()
    .describe('The area as a rectangle (top-left corner and size, mm). With part: in the part\'s own frame (origin at the part, x right, y down, the part at rotation 0 on the top side as its footprint is drawn), so the keep-out moves and turns with it; without: on the board (origin at the board\'s top-left corner)'),
  polygon: z
    .array(z.object({ x_mm: z.number(), y_mm: z.number() }))
    .min(3)
    .max(64)
    .optional()
    .describe('Or the area as a polygon (corners in order, at least 3; same frame as rect)'),
  layers: z.union([z.literal('all'), z.array(copperLayer).min(1)]).optional().describe('Which copper layers it holds on: "all" (default) or a list such as ["F.Cu", "In1.Cu"]. A via or a through-hole part goes through every layer'),
  forbid: z
    .array(z.enum(['tracks', 'vias', 'pours', 'parts']))
    .min(1)
    .optional()
    .describe('What may not be in it: tracks; vias; pours (the copper fill of pours and planes, also the inner planes: cleared in it); parts (their courtyards, on the sides the layers name). Default: tracks, vias and pours'),
};
export const AddKeepoutOp = z
  .object({
    op: z.literal('add_keepout'),
    board: boardRef,
    name: z.string().min(1).max(40).optional().describe('What it is for ("antenna clearance", "no plane under L1"); drawn on the keep-out'),
    ...keepoutShape,
    part: componentRef.optional().describe('Attach it to this part: the area is in the part\'s frame and follows it (the antenna\'s clearance goes where the antenna goes; the part itself may stand in it)'),
  })
  .describe('A copper keep-out: an area where tracks, vias, pours or parts are not allowed on some layers. Use it for an antenna\'s clearance (nothing under or round it, on every layer), the plane cleared under a wide pad, a coil or a RF connector\'s centre pin, a no-via zone, a no-track zone, a no-part zone. The pours and planes are cut round it, the router and the placer keep out of it, draw_track and draw_via refuse to enter it, and DRC.KEEPOUT finds copper or parts that are in it anyway. It is not artwork: the fab files show only the cleared copper.');

export const EditKeepoutOp = z
  .object({
    op: z.literal('edit_keepout'),
    board: boardRef,
    id: z.string().describe('Keep-out id ("KO1")'),
    name: z.string().min(1).max(40).nullable().optional().describe('null removes the name'),
    ...keepoutShape,
    part: componentRef.nullable().optional().describe('Attach it to this part (rect / polygon then in its frame; give the new area with it), or null: detach (rect / polygon then on the board)'),
  })
  .describe('Change a keep-out: only the fields given change. Moving an attached keep-out: give rect or polygon in the part\'s frame.');

export const RemoveKeepoutOp = z.object({
  op: z.literal('remove_keepout'),
  board: boardRef,
  id: z.string().describe('Keep-out id ("KO1"), or "all"'),
});

const panelSide = z.enum(['top', 'right', 'bottom', 'left']);

export const SetPanelOp = z.object({
  op: z.literal('set_panel'),
  board: boardRef,
  none: z.boolean().optional().describe('true: remove the panel (single boards)'),
  cols: z.number().int().min(1).max(20).optional().describe('Copies side by side (default 2)'),
  rows: z.number().int().min(1).max(20).optional().describe('Copies one above the other (default 2)'),
  gap_mm: z.number().min(1).max(10).optional().describe('Milled channel between boards and to the frame, the router width (default 2)'),
  rail_mm: z.number().min(0).max(30).optional().describe('Frame width on all four sides (default 5; 0 = no frame)'),
  rails_mm: z.object({ top: z.number().min(0).max(30).optional(), right: z.number().min(0).max(30).optional(), bottom: z.number().min(0).max(30).optional(), left: z.number().min(0).max(30).optional() }).optional().describe('Frame width per side, e.g. {"left": 0, "right": 0} for rails on top and bottom only'),
  tab_sides: z.array(panelSide).optional().describe('The board sides that get tabs (default all four); the other sides are milled through. Places tabs evenly: one on a side up to 30 mm, then one per 50 mm'),
  tabs_per_side: z.number().int().min(1).max(10).optional().describe('With tab_sides: this many tabs per side instead'),
  tabs: z.array(z.object({ side: panelSide, at: z.number().min(0).max(1).describe('Position along the side, 0–1: left to right, top to bottom') })).optional().describe('Exact tab positions instead of tab_sides (replaces all tabs)'),
  tab_width_mm: z.number().min(2).max(20).optional().describe('Tab width along the edge (default 5; JLCPCB asks for at least 5 with mouse bites)'),
  hole_mm: z.number().min(0.3).max(1.2).optional().describe('Mouse-bite hole diameter (default 0.5)'),
  hole_pitch_mm: z.number().min(0.5).max(2).optional().describe('Mouse-bite hole centre spacing, at most (default 0.75)'),
  frame_holes: z.boolean().optional().describe('A row of mouse bites on the frame\'s end of each tab too, so the whole tab breaks out (default true); false: only at the board edge. Tabs between two boards always get a row at each board'),
  fiducials: z.boolean().optional().describe('Three fiducials on the rails (default true; needs 5 mm rails)'),
  tooling_holes: z.boolean().optional().describe('Four Ø2 mm tooling holes on the rails (default true; needs 5 mm rails)'),
}).describe('Make the board in a fabrication panel: copies in a grid inside a frame, milled apart except at tabs with mouse bites (rows of small holes at each board edge, so the boards snap out). Only the given fields change; the first call starts from the defaults (2 × 2, 2 mm gap, 5 mm rails, tabs on every side, fiducials and tooling holes).');

export const PlaceOp = z.object({
  op: z.literal('place'),
  board: boardRef,
  ref: componentRef,
  x_mm: z.number().describe('Centre x on the board, from the left edge'),
  y_mm: z.number().describe('Centre y on the board, from the top edge'),
  rot: rot90.optional().describe('Clockwise rotation as seen from the top, on either side; omit it to keep the current one. On the bottom the footprint is mirrored first, then turned the same way as on the top (so at rot 0 the pads a top part has on its left are on its right). A two-pin part whose pad on a signal net ends up facing away from the nearest pin of that net (within 15 mm) gets a note in the effect naming the rot that turns it toward the pin'),
  side: z.enum(['top', 'bottom']).optional().describe('The board side it is mounted on; omit it to keep the current one (top unless it was put on the bottom). On the bottom the footprint is mirrored (seen from the top), its SMD pads are on B.Cu and it shares the area with the SMD parts on the top side; through-hole parts occupy both. Putting a part on the bottom is a choice with a price: see the layout guide'),
  lock: z.boolean().optional().describe('true: lock the part exactly there (a hard pin, e.g. connectors at the edge). Default: a choice for this part, in board coordinates: it stays there when other parts move, nudged only if it must. Kept relative to (following) a parent part only if that was declared with attach'),
  quote: z.string().optional().describe("The user's words when they asked for this placement: it is then their choice, not yours"),
  reroute: z.boolean().optional().describe('Drawn copper only. Left out (the default): what the route helper laid (or was taken over from the router) and this move leaves shorted, too close to other copper or stretched out of shape is taken up and laid again by the helper, round your own copper (which only follows the part and is reported). The effect says what was laid again and what stays open. false: all copper stays as the move left it, for you to fix'),
});

export const PlaceAtOp = z.object({
  op: z.literal('place_at'),
  board: boardRef,
  ref: componentRef.describe('The part to place, e.g. a decoupling cap, a series resistor, a crystal\'s load cap'),
  at: pinRef.describe('The pad it stands by, e.g. "U5.44" (the pin it serves) or "C3.2" (the next part of a chain)'),
  pad: z.string().min(1).optional().describe('Which pad of ref faces that pad (number or pin name). Default: its pad on the same net; needed when it has none or several'),
  gap_mm: z.number().min(0).max(20).optional().describe('Copper edge to copper edge between the two pads. Left out: as close as the two parts\' courtyards allow (touching), at least 0.2 mm'),
  dir: z.enum(['out', 'left', 'right', 'up', 'down']).optional().describe('Where ref stands, seen from the pad it stands by. out (default): away from the centre of that pad\'s part, on the side the pad is on (a pad on an IC\'s left edge: to the left). left, right, up, down: on the board as you see it (up is towards y = 0)'),
  along_mm: z.number().min(-20).max(20).optional().describe('Shift sideways from the line through the two pads: positive is to the right (dir up or down) or down (dir left or right, out), mm. For a part that cannot stand straight in front of its pin (a neighbour is there)'),
  rot: rot90.optional().describe('Its rotation; left out, it is turned so that the pad named is its nearest to the pad it stands by and the rest of it points away (a two-pin part in line with the connection)'),
  side: PlaceOp.shape.side,
}).describe('Place a part by a pad instead of by coordinates: ref stands with one of its pads facing the pad `at`, `gap_mm` away, in direction `dir`, the two pads in line. The kernel works out the centre and the turn and places it as place does (the effect gives the coordinates and what it now overlaps, if anything). For the small parts of a block: the cap at its supply pin, the series resistor at the pin it comes from, the next part of a chain at the last one\'s free pad. Move it further with place.');

export const ParkOp = z.object({
  op: z.literal('park'),
  board: boardRef,
  refs: z.array(componentRef).min(1).optional().describe('Only these parts, to take one block off again and place it afresh. Left out (the start of a new layout): every part that is not locked'),
}).describe('Drawn copper only. Take parts off the board: they stand in rows beside it (below the outline, a block\'s parts together), where nothing is in the way of the parts you place, and each comes onto the board when you place it (place, place_at, arrange). Without `refs` it starts a new layout: every part that is not locked goes, whoever placed it and however good its place looks, and all drawn copper is erased; only a locked part stays (lock what must stay first: place with lock). With `refs` only those parts go, with their placement choices, the drawn tracks that end on their pads and the vias at them. A parked part counts as not placed: DRC.NOT_PLACED (an error) lists them until every part is on the board. See get_guide topic "layout_blocks".');

const arrangeAt = (what: string) => z.object({ x_mm: z.number(), y_mm: z.number() }).describe(`${what}, mm on the board from its top-left corner`);
const arrangeRot = rot90.optional().describe('Clockwise rotation of every part (omit it to keep each one\'s)');

export const ArrangeOp = z.object({
  op: z.literal('arrange'),
  board: boardRef,
  parts: z.array(componentRef).min(1).describe('The parts in order along the pattern, all on one board, e.g. ["D1", …, "D24"]'),
  pattern: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('ring'),
      center: arrangeAt('The centre of the circle'),
      radius_mm: z.number().positive(),
      start_deg: z.number().optional().describe('Angle of the first part, clockwise from the right (+x, y down; default 0: right of the centre, 90: below it)'),
      sweep_deg: z.number().min(-360).max(360).optional().describe('The arc they spread over (default 360: evenly round the whole circle, the last one step before the first; otherwise the first and last at its ends; negative: anticlockwise)'),
      rotate: z.enum(['radial', 'tangent', 'none']).optional().describe('radial (default): each part turned by its angle (its +x side facing out); tangent: by its angle + 90 (along the circle); none: not turned by the pattern'),
      rot: z.number().optional().describe('Degrees added to each part\'s turn (with none: the turn of every part)'),
    }),
    z.object({
      kind: z.literal('grid'),
      origin: arrangeAt('The first part\'s centre (top left; the parts fill the rows left to right, then the next row down)'),
      columns: z.number().int().min(1),
      pitch_x_mm: z.number().positive(),
      pitch_y_mm: z.number().positive().optional().describe('Row pitch (default pitch_x_mm)'),
      rot: arrangeRot,
    }),
    z.object({
      kind: z.literal('line'),
      start: arrangeAt('The first part\'s centre'),
      pitch_mm: z.number().positive(),
      angle_deg: z.number().optional().describe('Direction of the line, clockwise from the right (default 0: to the right; 90: down)'),
      rot: arrangeRot,
    }),
  ]),
  side: PlaceOp.shape.side,
  quote: PlaceOp.shape.quote,
}).describe('Place parts in a regular pattern in one step (a ring of LEDs, a grid of buttons, a row of connectors): each part is placed as place places it, at its spot in the pattern. The board turns parts by quarter turns only, so a ring\'s turns are rounded to the nearest 90° (the effect says so); the positions are exact. The placement checks then apply as after place.');

export const AttachOp = z.object({
  op: z.literal('attach'),
  board: boardRef,
  ref: componentRef.describe('The part, e.g. a decoupling cap, a pull-up, a crystal'),
  to: componentRef.nullable().describe('The part it belongs with on the board (an IC it serves): it stays at that part and follows it when it moves. null: it stands on its own (a bulk cap at the input, a part the placer wrongly put at an IC)'),
  pin: z.string().optional().describe('The pin of `to` it serves (number or name), e.g. the VDD pin a decoupling cap is for: it goes right at that pin. It must share a net with it'),
}).describe("Say which part a small part belongs with on the board, where the placer's guess (shown in get_board belongs_to, marked guessed) is wrong. Declared once, it holds for every later placement; remove_constraint goes back to the guess. A part you placed is placed afresh at its new parent; one the user placed stays where it is.");

export const AddTestPointsOp = z.object({
  op: z.literal('add_test_points'),
  board: boardRef,
  nets: z.array(z.string().min(1)).min(1).describe('Nets to probe, e.g. ["+3V3", "GND"]; "rails" stands for every supply rail (a net with a voltage, marked power or external, or named like +3V3, VCC, VBUS; not ground)'),
}).describe('Add a test point to each net: a bare round 1.5 mm SMD pad (generic:TP; nothing to buy or assemble) on the net, named TP<n>, with TP_<net> on the silkscreen, placed at the part that drives the net (its regulator or inductor, the input connector) as attach would. A net that already has a test point gets no second one, so it is safe to run again. Use add_part generic:TP with package TP-1.0 for a smaller pad, or generic:TP_LOOP for a through-hole loop a probe hooks onto.');

export const PlaceSymbolOp = z.object({
  op: z.literal('place_symbol'),
  ref: componentRef.describe('Component, or one unit of a split symbol ("U3B")'),
  page: z.number().int().min(1).optional().describe('Page number as get_schematic and get_schematic_image count them, on the part\'s own sheet; omit it to keep the page the part is on now'),
  x: z.number().optional().describe('Centre of the symbol, mils from the left edge of the paper (get_schematic gives the paper size and where everything is now)'),
  y: z.number().optional().describe('Centre of the symbol, mils from the top edge of the paper'),
  orient: z.enum(['upright', 'lying']).optional().describe('Two-pin parts: standing or lying, e.g. a resistor in series in a signal path. Omit it to keep how it is drawn'),
  rotate: rot90.optional().describe('Every symbol but a two-pin part: degrees clockwise from how it is usually drawn, after any mirror, e.g. 90 stands a crystal up with its left terminal on top and its case on the left. Like mirror it says how the symbol ends up: 0 is as usual, and get_schematic shows it as rotated. Omit it to keep how it is drawn'),
  mirror: z.boolean().optional().describe('Which way round the symbol ends up, not "swap it": true draws it mirrored (the pins of the left side on the right, e.g. a connector at the right edge facing the circuit; a two-pin part with pin 1 at the bottom or, lying, on the right), false not. get_schematic says which symbols are mirrored now: give the opposite to swap one. Omit it to keep how it is drawn (a two-pin part given a new orient then has pin 1 on top or on the left)'),
  auto: z.boolean().optional().describe('true: take the part out of your drawing; it is drawn afresh in free space'),
  rewire: z.boolean().optional().describe('true: the connections the symbol had by wire are wired again after the move (the path finder of wire; a connection with no clear path shows as a net label). The app\'s drag and turn of a symbol use it'),
}).describe('Move a part on the schematic: its symbol\'s centre goes there (rounded so that its pin ends land on the 100-mil grid; the result says where it ended up). The first move on a sheet makes its drawing yours: from then on it stays as you arrange it, and parts added later are drawn in free space. An IC or connector takes the small parts drawn at its pins with it, wired as before; a two-pin part goes on its own, and is wired to the nearest pin of each signal net it is on when that draws cleanly (no crossing, no jog, short; the result says which), else connected by net labels. Wires to parts that stay behind are cut back, and those connections show as net labels. A wire it is put down on goes round it (the result says which). Use it to make a drawing look like a reference or the user\'s sketch.');

const pagePoint = z.object({ x: z.number(), y: z.number() }).describe('Page coordinates in mils from the paper\'s top-left corner (as get_schematic gives them)');

export const WireOp = z.object({
  op: z.literal('wire'),
  from: pinRef,
  to: pinRef.describe('Another pin on the same net, on the same page'),
  via: z.array(pagePoint).max(8).optional().describe('Corners the wire must pass, in order (put on the nearest 100-mil grid point, unless on a pin or wire of the net or in line with an end pin; the result says where one moved); omit them and the kernel finds a clear orthogonal path. One on a pin runs through that pin; one on the wires already at either end needs no drawing. The wire then keeps this exact path and is not tidied: to have a step or hump taken out, erase it and wire again without corners'),
}).describe('Draw a wire between two pins that are on one net in the netlist (a wire never makes a connection, it shows one). The kernel finds an orthogonal path that keeps clear of parts and other wires. It joins a pin from any side (straight out of it where that is no longer): a wire along the top of a standing part ends on its top pin, or runs on through it with a dot, and a pin of the net in the way is run through, which joins it. Where either pin is already wired, the new wire may start or end with a T on that wire, and pins already joined by wires get nothing. Net labels at the pins are taken away. After every change the kernel tidies the wires (no loops, runs drawn twice or U-turns; a wire given via corners keeps them), so wire pin by pin and let it straighten. Use it for paths the reader should follow (feedback, sense lines, a signal chain).');

export const LabelOp = z.object({
  op: z.literal('label'),
  pin: pinRef,
  dir: z.enum(['left', 'right', 'up', 'down']).optional().describe('Net labels: the way the label points. Default: the way the pin leaves the part. Across that (e.g. right on a top pin) a short lead runs out first, so a label at a top or bottom pin can still be horizontal. Supply symbols always point their own way (rails up, ground down)'),
}).describe('Show a pin\'s net by a net label, or a supply symbol for a rail or ground, at that pin; it replaces the labels there. Labels of one net connect by name, so use them between blocks and across pages.');

export const EraseOp = z.object({
  op: z.literal('erase'),
  pins: z.array(pinRef).optional().describe('Erase the wires and labels drawn at these pins'),
  net: netName.optional().describe('Erase every wire and label of this net'),
  at: z.array(z.object({
    page: z.number().int().min(1).describe('Page number as get_schematic counts them'),
    x: z.number().describe('Mils from the paper\'s left edge'),
    y: z.number().describe('Mils from the paper\'s top edge'),
    what: z.enum(['wire', 'label']).describe('wire: the drawn wires that pass through this point (a wire runs between two joints, so its middle is a safe spot); label: the net labels and supply symbols standing at this point'),
  })).max(20).optional().describe('Erase this one wire or label rather than all that is drawn at a pin (the app\'s Delete key on a selected wire or label)'),
}).describe('Take wires and labels out of the drawing (the netlist does not change). Connections no longer drawn show as automatic labels until you draw them again (wire, label).');

export const MoveSupplyOp = z.object({
  op: z.literal('move_supply'),
  page: z.number().int().min(1).describe('Page number as get_schematic counts them'),
  x: z.number().describe('Where the symbol stands now, mils from the paper\'s left edge (get_schematic: supplies)'),
  y: z.number().describe('Where the symbol stands now, mils from the paper\'s top edge'),
  to: pagePoint.describe('Where the foot of its stem goes, on the same page'),
}).describe('Move one supply symbol (a rail or ground) to another spot on its page: it stands there on a wire the kernel draws from what it stood on (its pin, or the wires joined to it), and the old lead goes. It still points its own way (rails up, ground down), and the wire never comes in through it. The netlist does not change. Refused on a part, on a wire or pin of another net, or with no clear path. The app\'s drag of a supply symbol uses it. Use it to clear a symbol out of the way of a wire or a name; a redraw of its block draws the symbol afresh.');

const textSpot = z.object({
  x: z.number().describe('Mils from the left edge of the paper of the page the part stands on'),
  y: z.number().describe('Mils from the top edge of that paper: the baseline of the text'),
  anchor: z.enum(['start', 'middle', 'end']).optional().describe('Which part of the text stands at x: its left end (start), its middle or its right end (end). Omit it to keep the one it has'),
});

export const PlaceTextOp = z.object({
  op: z.literal('place_text'),
  ref: componentRef.optional().describe('The part, or one unit of a split symbol ("U3B")'),
  refs: z.array(componentRef).optional().describe('Several parts at once, for at, arrange or auto'),
  sheet: sheetRef.optional().describe('With auto and no ref or refs: only this sheet (omit it for every sheet you arranged)'),
  at: z.enum(['above', 'below', 'left', 'right']).optional().describe('The side of the symbol the name and value go on. Omit it to keep the side they are on'),
  arrange: z.enum(['stacked', 'side_by_side']).optional().describe('stacked: the value under the name; side_by_side: name and value on one line, which needs a line\'s height only, so it fits between two wires 200 mils apart. Omit it to keep how they stand'),
  name: textSpot.optional().describe('The exact spot of the name (the reference designator), for one part'),
  value: textSpot.optional().describe('The exact spot of the value, for one part'),
  auto: z.boolean().optional().describe('true: only text that runs into a wire, a part, a label or other text moves, to the nearest clear spot round its part, side by side where that is what fits; text the user put somewhere stays'),
}).describe('Put a part\'s name and value where they read best, without moving the part: the last step of drawing a sheet, and whenever SCH.TEXT_OVERLAP says a name or value runs into something. Give at and/or arrange and the kernel works out the spot, sliding along that side to keep clear; or name and/or value for exact spots, each on its own; or auto. The result says what the text still runs into. It changes no wire and no part. On a sheet the auto-layout draws, at, arrange, name and value make the drawing yours, like place_symbol, and auto changes nothing, because the layout keeps its text clear itself. A moved part takes its text along; a part turned or drawn afresh gets its text back where the symbol has it.');

export const PlaceBlockOp = z.object({
  op: z.literal('place_block'),
  block: z.string().min(1).describe('The block\'s title, as in the description (describe) and get_schematic'),
  page: z.number().int().min(1).optional().describe('Page number as get_schematic and get_schematic_image count them; omit it to keep the page the block is on now'),
  x: z.number().optional().describe('Centre of the block\'s frame, mils from the left edge of the paper'),
  y: z.number().optional().describe('Centre of the block\'s frame, mils from the top edge of the paper'),
  auto: z.boolean().optional().describe('true: forget where you put it; the block flows with the others again'),
}).describe('Put a functional block roughly where it belongs on its page: the centre of its frame goes there (on the grid), the kernel draws the block\'s parts inside it and flows the other blocks around it; a block that would overlap one placed earlier moves aside to the nearest clear spot on its page, or flows with the others when the page has none (the result says where it ended up). On a sheet drawn as you arranged it (place_symbol), the block is drawn afresh there: its parts together and wired, labels for the nets that leave it (the result says what it runs into).');

export const AutoDrawOp = z.object({
  op: z.literal('auto_draw'),
  sheet: sheetRef.optional().describe('Sheet (name or id); omit it for every sheet (or the sheet of the parts in refs)'),
  refs: z.array(componentRef).optional().describe('Only these parts: taken out of your drawing and drawn afresh together, in free space'),
}).describe('Let the auto-layout draw: without refs it redraws the whole sheet from the netlist and the left_of/right_of/above/below hints, and keeps redrawing it after every change until you arrange it again (place_symbol); with refs it redraws just those parts in free space and the rest of your drawing stays.');

export const SnapToGridOp = z.object({
  op: z.literal('snap_to_grid'),
  sheet: sheetRef.optional().describe('Sheet (name or id); omit it for every sheet you arranged'),
}).describe('Put every part of a sheet you arranged whose pin ends are off the 100-mil grid on it (SCH.OFF_GRID): each moves by less than 50 mils to the nearest spot where its pin ends are on the grid, the wires at its pins drawn again to them; parts already on the grid stay. A part whose pins cannot all be on it (turned by 45 degrees) stays, and the result says so. A sheet the auto-layout draws keeps to the grid itself. Safe to run again.');

/** A main part's place in an arrangement the agent decides (propose_placement, try_placements). */
export const PartPlacement = z.object({
  ref: componentRef,
  x_mm: z.number().describe('Centre x on the board, from the left edge'),
  y_mm: z.number().describe('Centre y on the board, from the top edge'),
  rot: rot90.optional().describe('Clockwise rotation as seen from the top (default 0; on the bottom the mirrored footprint is turned the same way): turn the part so its pins face what they connect to'),
  side: z.enum(['top', 'bottom']).optional().describe('The board side (default: as it is now, top unless put on the bottom). A big part on the bottom is the exception: see the layout guide'),
});
export type PartPlacement = z.infer<typeof PartPlacement>;

export const ProposePlacementOp = z.object({
  op: z.literal('propose_placement'),
  board: boardRef,
  parts: z
    .array(PartPlacement)
    .optional()
    .describe('Your arrangement of the main parts (ICs, connectors, big parts): where each goes and how it is turned. The placer puts the small parts round them (decoupling and support parts at the pins they serve) and fits the board. Leave out for a placement the placer proposes alone (a starting point)'),
  width_mm: z.number().positive().optional().describe('With parts: the board size to arrange in (as set_board); omit to keep the size set, or let the board fit the parts'),
  height_mm: z.number().positive().optional(),
  keep_choices: z.boolean().optional().describe('Keep your earlier placement choices for parts not in parts (default true); false forgets them. Locked parts and the parts the user placed always stay'),
  refine: z.boolean().optional().describe('Then refine the small parts (as refine_placement does; default: true with parts, false without)'),
}).describe('Propose the placement afresh: a board size (unless set) and a placement. With parts, the main parts go where you decide (soft: kept, nudged only where parts would overlap); the placer does the rest, and then the small parts are refined (moved a little and turned where that untangles the ratsnest; with parts, or refine: true). Parts the user placed or locked stay where they are and cannot be in parts. Try arrangements with design_query try_placements first and apply the best one with this. Replaces the current placement.');

export const RefinePlacementOp = z.object({
  op: z.literal('refine_placement'),
  board: boardRef,
  parts: z.array(componentRef).optional().describe('Only these small parts (default: all the placer put down)'),
  near: z.array(componentRef).optional().describe('Only the small parts within 5 mm of these parts (e.g. the parts round an open connection)'),
}).describe('Refine the placement of the small parts the placer put down (resistors, capacitors, diodes; not the parts you or the user placed or locked, nor connectors): each is moved up to 2 mm and turned where that untangles the ratsnest and eases the congestion (the score: 4 × crossing lines + ratsnest mm + 8 × congestion mm), clear of the other parts, a decoupling cap staying at its pin. Kept only if placement_measures improve; the effect lists what moved. Routing is then out of date.');

export const RouteOp = z.object({
  op: z.literal('route'),
  board: boardRef,
  nets: z.array(netName).min(1).optional().describe('Drawn copper: route just the open connections of these nets. Router copper, with fresh: lay just these nets again'),
  together: z.boolean().optional().describe('Drawn copper, with nets (2 or more): route them as parallel lanes, a bus that runs from one part to another (I2C, SPI, QSPI, SWD): in the pin order at the part with most of them, one after another on one layer, each beside the one before. The effect says the layer, the crossings the two ends\' pin orders force (orders that disagree are named) and the vias per lane; a net not between those two parts, or one that cannot follow as a lane, is routed on its own and named'),
  from: pinRef.optional().describe('Drawn copper only: route just this one connection, from this pin …'),
  to: pinRef.optional().describe('… to this pin (same net)'),
  width_mm: z.number().positive().optional().describe('Drawn copper only: the width of the tracks laid (default: the net\'s width, power width for supplies where the pads take it, else the signal width)'),
  fresh: z.boolean().optional().describe('Router copper: drop the router\'s copper kept from the routing before (get_board routing.incremental) and route the whole board again from scratch, or with nets only those nets (the rest kept); locked copper (lock_copper) and the connections you laid (draw_track) stay as they are. Drawn copper: first take up the copper the helper laid before, or that was taken over from the router, of these nets (nothing given: all of it), then lay them again round your own copper, which never moves. For when the helper\'s copper is in the way (an open connection names the nets in the way) or should adapt to what you redrew. With rect or parts only the helper\'s copper there is taken up, not the whole net\'s'),
  rect: rectMm.optional().describe('Drawn copper, with fresh: take up only the helper\'s copper that runs through this rectangle (top-left corner and size, mm), with what that leaves hanging (each connection back to its next pad or junction), and lay those connections again; the rest of the net stays as it lies. With nets: only of those nets'),
  block: z.string().min(1).optional().describe('Drawn copper: route only inside this functional block (its title as in the description): the open connections with both ends on its parts, and the drops of its pads onto their planes; with nets, only those nets of it. What leaves the block stays open until you route it (nets, or from/to)'),
  parts: z.array(componentRef).min(1).optional().describe('Drawn copper, with fresh: take up only the helper\'s copper at these parts (the tracks ending on their pads and the vias by them, each connection back to its next pad or junction) and lay those connections again; the rest of the net stays as it lies. With nets: only of those nets'),
}).describe('Router copper: route the board as it is placed now (once the main parts are settled; the small parts may still change, and routing again after a small change takes seconds: suggest_moves), aiming at every connection: passes are repeated, pushing the nets in the way of open connections aside, which can take a minute on a big board (the user watches it fill in). get_board then lists any open connection with what blocks it and the parts near it. A later placement change shows the routing as out of date until route runs again. Drawn copper (set_copper_mode drawn): a helper that finds paths for the open connections you name (nets, or from/to; nothing given: every open one) round the copper already drawn, which it never moves; what it lays becomes drawn copper like your own (ids in the effect), so edit or erase it as you like. Connections it finds no way for stay open and are listed. Nets it laid with 2 or more layer changes or a detour of 1.5× or more (track length over the pads\' straight span) are named with both numbers, worst 8 first: look at those in get_copper. A net of up to four pads with max_current and no width of its own (set_net track_mm) is laid at the width that current needs, narrowed only in a short neck into a pad too small for it; a rail with more pads keeps the power width unless you set one. Loose pieces of the helper\'s own copper on the nets it routes (a stub left by an erase) are taken up first. Many connections can take up to half a minute; the user watches it fill in and may stop it (what it found by then is kept, the effect says so).');

const mmPoint = z.tuple([z.number(), z.number()]).describe('[x, y] in mm from the board\'s top-left corner');
const trackEnd = z
  .union([z.string().min(2), mmPoint])
  .describe('A pad ("U1.3": the end lies on its centre and follows it when the part moves), one of your vias ("v4": the end lies on its centre) or a point [x, y] in mm');
const bend = z
  .enum(['diagonal_first', 'straight_first'])
  .optional()
  .describe('45° corners for you: where two points in a row are not on one horizontal, vertical or 45° line, a corner is put between them, the diagonal piece first (diagonal_first) or the straight one (straight_first). Then you only give the waypoints. Without it the pieces run exactly as given');

export const SetCopperModeOp = z.object({
  op: z.literal('set_copper_mode'),
  board: boardRef,
  mode: z.enum(['drawn', 'router']).describe('drawn: the copper is yours, drawn with draw_track and draw_via (route helps on request); router: the autorouter lays it (route)'),
  keep: z.boolean().optional().describe('Switching to drawn: start from the router\'s copper as it is now (default true; false starts empty)'),
}).describe('Who lays the board\'s copper. In drawn mode you draw every track and via yourself (the router lays nothing unless you ask it with route nets / from, to); pours and planes still fill round your copper; get_board lists what is not connected yet and the DRC judges the copper. Switching to router throws the drawn copper away.');

export const DrawTrackOp = z.object({
  op: z.literal('draw_track'),
  board: boardRef,
  from: trackEnd,
  to: trackEnd,
  via: z
    .array(z.union([mmPoint, z.tuple([z.number(), z.number(), copperLayer])]))
    .max(64)
    .optional()
    .describe('Corners between from and to, in order. Drawn copper: each piece runs straight from one point to the next (with bend, the kernel adds the 45° corners). Router copper: points the connection must pass through, the router finding the way between them; [x, y, layer] goes on on that layer from the point (a via there)'),
  bend,
  layer: copperLayer.optional().describe('Default F.Cu, or the layer of an SMD pad it starts or ends on (router copper: the router\'s choice, with vias where it likes)'),
  net: netName.optional().describe('Default: the net of the pad or via at either end (required when both ends are points)'),
  width_mm: z.number().positive().optional().describe('Default: the net\'s width, else power width for supplies, else the signal width'),
  cap: z.enum(['round', 'square']).optional().describe('Drawn copper: how both its ends end. round: a half circle round the end point; square: cut off square at the end point. Default: square at an end where it meets the end of a thinner track of its net on its layer (and that track\'s end is left round; a thinner track drawn later to the end of a wider one squares the wider one\'s end), so a width change is a clean step, not a round bubble round the thinner track; round elsewhere. A pad end narrower than the track (by any amount; the µm of rounding aside): the track comes in straight along the pad (no 45° piece last) and ends square at its centre, or, where the pad is narrower than the track that way too, square at the pad\'s end with a neck at the pad\'s width on to its centre (a second track; the effect names it), so no copper sticks out toward the next pin (DRC.PAD_OVERHANG); round: to the centre as given'),
  taper_mm: z.number().positive().optional().describe('Drawn copper: where it meets the end of a track of its net on its layer of another width, the wider of the two narrows over its last taper_mm (at most its end piece) to the narrower width: a trapezoid of copper, not a step or a round bubble (e.g. 1.5 mm into 0.5 mm, taper_mm 2). The effect names the track tapered. Checked, exported (Gerber, KiCad as a filled polygon on the net) and shown as that trapezoid'),
  exact: z.boolean().optional().describe('Router copper only: lay this connection exactly as given, from pad centre through the points to pad centre (any angle, off the grid), not a way the router finds between them; it narrows only into a pad too small for the width. Refused at route time (DRC.TRACK_NOT_LAID) where it does not keep the clearance. The rest is routed round it: no need for drawn copper to get one exact path'),
}).describe('Drawn copper: draw one track (a polyline) of one net on one layer, as given: nothing else is moved or rerouted. A layer change needs a via (draw_via) where two tracks meet. The effect gives the track\'s id (t…) and checks it at once, when the whole transaction is applied: other copper too close (errors) and loose ends or pieces off 45° (warnings); get_board says which connections are still open. Router copper (the default mode): lay one connection yourself, pad to pad, where you know how it should go and the router does not (a switching loop tight, a high-current path short and wide, a sensitive trace round the side away from the noise): give only the points where the way matters. The route step lays it first, before anything else, through those points, and never rips it up; the rest is routed round it, and the points move with the end pad they are nearer. If it finds no way (a point too close to other copper, no room for a via) it is not laid: get_board laid_tracks and DRC.TRACK_NOT_LAID say why and where, naming what is in the way (a pad, a track or via of a net, a keep-out, the edge) and the clearance it needs, and the router routes that connection its own way. The same two pads again replace it; erase_copper takes it away.');

export const DrawRectOp = z.object({
  op: z.literal('draw_rect'),
  board: boardRef,
  from: z.union([z.string().min(2), mmPoint]).describe('One corner [x, y] mm, or a pad ("J1.A4"): the rectangle then takes in the whole pad'),
  to: z.union([z.string().min(2), mmPoint]).describe('The opposite corner [x, y] mm, or a pad ("C1.1"): the rectangle spans both, e.g. from a connector\'s pad to a bulk cap\'s'),
  net: netName.optional().describe('Default: the net of a pad given (required when both are points)'),
  layer: copperLayer.optional().describe('Default F.Cu, or the layer of an SMD pad given'),
}).describe('Drawn copper: a filled rectangle of copper (sides along x and y) on one net and layer, e.g. a short wide trunk from a connector\'s supply pads to a bulk cap, where a track would leave round blobs. It is a track as wide as the short side, cut square at both ends, so it is checked, joined, erased (erase_copper by its id t…) and exported like any track: it joins the copper of its net it overlaps (pads, tracks, vias) and is a short against any other. The effect gives its id. For a diagonal or another shape use draw_polygon; for a whole area of a net use set_plane.');

export const DrawPolygonOp = z.object({
  op: z.literal('draw_polygon'),
  board: boardRef,
  points: z.array(mmPoint).min(3).describe('The corners [x, y] mm in order round the outline (closed by itself: do not repeat the first), e.g. an L from a connector\'s supply pads along to its bulk cap. Its edges must not cross each other'),
  net: netName.describe('The net the copper is on'),
  layer: copperLayer.optional().describe('Default F.Cu'),
}).describe('Drawn copper: a filled polygon of copper on one net and layer (any angles, at least 3 corners, no edges crossing), where a rectangle (draw_rect) does not fit the shape: a supply trunk round a corner, a wide area under a part\'s power pads. It joins the copper of its net it overlaps (pads, tracks, vias, a pad wholly inside it too) and is a short against any other; it is checked, erased (erase_copper by its id t…) and moved (edit_copper move) like a track and goes into the Gerbers and KiCad as the polygon. On a net with max_current the current check judges it as a track as wide as its narrowest section between the copper it joins (to widen it, erase it and draw it again). Not anchored to pads: it stays where it is drawn when a part moves. For a whole area of a net that fills round other copper use set_plane.');

export const DrawPairOp = z.object({
  op: z.literal('draw_pair'),
  board: boardRef,
  from: z.tuple([trackEnd, trackEnd]).describe('Where the pair starts: its two pads (or your vias, or points), positive first, e.g. ["J1.D+", "J1.D-"]'),
  to: z.tuple([trackEnd, trackEnd]).describe('Where it ends: the two pads (vias, points), positive first, e.g. ["U1.DP", "U1.DM"]'),
  via: z.array(mmPoint).max(64).optional().describe('The pair\'s centre line between the two ends: its corners, in order. Leave room at each end for the tracks to come together from the pads (a few times the pads\' pitch)'),
  bend,
  layer: copperLayer.optional().describe('Default F.Cu, or the layer of the SMD pads it starts on'),
  width_mm: z.number().positive().optional().describe('Default: the width its impedance rule (set_impedance) gives on this layer'),
  gap_mm: z.number().positive().optional().describe('Gap between the two tracks, edge to edge. Default: the rule\'s on this layer'),
}).describe('Drawn copper: a differential pair as two tracks side by side, the gap kept along a centre line you give. Each track leaves its pad, comes in to the pair at 45°, runs along the centre line at the gap and goes out to its pad at the far end; the two stay on their sides (the positive track on the side of the positive pad at both ends). The effect gives both tracks\' ids (t…) and their lengths, and checks them like draw_track. A layer change: draw_pair to two points, a draw_via at each (with ground vias beside them), draw_pair on from those vias.');

export const DrawViaOp = z.object({
  op: z.literal('draw_via'),
  board: boardRef,
  at: mmPoint,
  net: netName,
  drill_mm: z.number().positive().optional().describe('Default the board\'s via drill'),
  size_mm: z.number().positive().optional().describe('Via pad diameter; default the board\'s via pad'),
  fill: z.literal('filled-capped').optional().describe('Optional: fill and cap it (epoxy, POFV) so a via in a pad does not wick the solder. Only when the user asks: JLCPCB charges extra for it on 4 layers. Default open (tented, no paste)'),
}).describe('Drawn copper: a through via at a spot, of one net: it joins that net\'s copper on every layer it touches (tracks ending on it, a plane or pour of the net it lies in). The effect gives its id (v…) and checks it at once like draw_track.');

export const EditCopperOp = z.object({
  op: z.literal('edit_copper'),
  board: boardRef,
  ids: z.array(z.string()).min(1).describe('Your tracks and vias by id (t3, v1); they keep their ids'),
  move: z.tuple([z.number(), z.number()]).optional().describe('Shift them by [dx, dy] mm. Track ends on a via that moves go with it; a track end on a pad stays on its pad (the piece next to it stretches)'),
  via: z.array(mmPoint).max(64).optional().describe('One track: its new corners between its two ends, which stay. via [] (no corners) takes any number of tracks: each runs straight from end to end'),
  bend: bend.describe('With via: 45° corners put in between your points, as for draw_track. Alone (or with via []), on any number of tracks as they lie: each piece off 45° becomes a 45° and a straight piece (the way given first, the other where that one is not clear of other copper), the other corners stay; refused, naming what is in the way, where neither is clear'),
  width_mm: z.number().positive().optional().describe('Tracks: the new width'),
  layer: copperLayer.optional().describe('Tracks: move them to this layer (vias at their ends join the layers)'),
  cap: z.enum(['round', 'square']).optional().describe('Tracks: how both their ends end, as draw_track cap. square: cut off square at the end point (a rectangular trunk, no round bubble past it); round: a half circle round it'),
  taper_mm: z.number().min(0).optional().describe('Tracks: at their ends where a track of their net on their layer of another width ends, the wider narrows over its last taper_mm to the narrower width, as draw_track taper_mm; 0 takes the tapers there away'),
  drill_mm: z.number().positive().optional().describe('Vias: the new drill'),
  size_mm: z.number().positive().optional().describe('Vias: the new pad diameter'),
  align_to_pad: z.boolean().optional().describe('Vias: put each drop via (a via with a track to a pad of its net) on that pad\'s axis, where it lies within its own radius of it: the via moves across onto the axis, the drop to it runs straight, the other tracks\' ends on it go along. A via that would come too near other copper or the edge stays where it is; the effect names it and what is in the way'),
  straighten: z.boolean().optional().describe('Tracks (and the tracks on the vias named): take out jogs (pieces shorter than the track\'s width; an end on a pad may slide within the pad onto the line of the next piece) and draw each diagonal/straight/diagonal staircase as one straight and one diagonal piece, where the result stays clear of other copper, the edge and the keep-outs and still meets all it met. Ends on vias never move. The effect says how many tracks changed and how many pieces went, and names a track it could not straighten with what is in the way'),
  fill: z.enum(['filled-capped', 'open']).optional().describe('Vias: filled-capped fills and caps them (epoxy, POFV: a via in a pad then does not wick the solder; JLCPCB charges extra on 4 layers), open takes that away. Only when the user asks'),
}).describe('Drawn copper: change tracks and vias in place (shift, new corners, width, layer, square or round ends, tapers at a width change, via size and fill, drop vias onto their pads\' axes, jogs and staircases straightened), keeping their ids, many at once, instead of erasing and drawing again. Checked at once like draw_track.');

export const TuneLengthOp = z.object({
  op: z.literal('tune_length'),
  board: boardRef,
  track: z.string().optional().describe('One of your tracks by id (t3): the meander goes into this track. Without it, net names the net and the meander goes into its longest straight stretch that has room'),
  net: netName.optional().describe('The net to lengthen (its drawn track; with several, the one with room). Required without track'),
  target_mm: z.number().positive().optional().describe('The length the net should have in all (its drawn copper, as get_board impedance counts it)'),
  match: z.array(netName).min(1).optional().describe('Or make the net as long as the longest of these nets: a pair\'s other member, the other lines of a group. Without target_mm and match, a pair member is matched to its partner'),
  tolerance_mm: z.number().min(0).optional().describe('Accept a length this close to the target. Default 0.1 mm, or the pair\'s max skew if that is smaller'),
  gap_mm: z.number().positive().optional().describe('Gap between the meander\'s legs, edge to edge. Default 3 times the width (more where the net\'s rule keeps other signals further off); never below that or the clearance'),
  height_mm: z.number().positive().optional().describe('The tallest a bump may be (centre line of its legs, mm). Default 4 mm, for a pair member twice the pair\'s gap (small bumps near the mismatch, as TI asks)'),
  side: z.enum(['left', 'right']).optional().describe('Which side of the track (looking along it from its first end) the bumps go. Default: away from the pair partner, else the side with room'),
  near: z.union([z.enum(['start', 'end']), mmPoint]).optional().describe('Where along the track: near its first or last end, or near a point [x, y]. Default: the longest straight stretch'),
}).describe('Drawn copper: add length to a drawn track with a meander (serpentine of square bumps with 45° corners, on the track\'s own layer, legs at least 3 widths apart) until its net reaches target_mm, or matches match (the other member of a pair, or the longest of a group), within tolerance_mm. Only straight stretches of your track are used, the gap and clearance to all other copper are kept; where there is no room the op is refused and says where and what to do. The effect gives the length reached and, for a pair, the skew (IMP.SKEW holds it). Use it after the pair is drawn: tune the shorter member close to where the difference arises.');

export const EraseCopperOp = z.object({
  op: z.literal('erase_copper'),
  board: boardRef,
  ids: z.array(z.string()).optional().describe('Tracks and vias by id (t3, v1)'),
  nets: z.array(netName).optional().describe('All drawn copper of these nets'),
  parts: z.array(componentRef).optional().describe('Tracks that end on these parts\' pads'),
  rect: rectMm
    .optional()
    .describe('Tracks with a point and vias inside this rectangle (top-left corner and size, mm)'),
  all: z.boolean().optional().describe('All drawn copper'),
}).describe('Drawn copper: take tracks and vias away (any given selector; they add up). Router copper: takes away the connections you laid with draw_track (by id, net, part, rect: a point or end pad inside, or all); the router routes them its own way again.');

export const LockCopperOp = z.object({
  op: z.literal('lock_copper'),
  board: boardRef,
  nets: z.array(netName).min(1).describe('The nets whose routed copper to keep as it is, e.g. ["SW", "+5V"]'),
}).describe('Router copper: keep the router\'s copper for these nets exactly as it lies now, when a route got a net right (the switching loop tight, the power path short) and later routes should not change it. The board must be routed as it stands. Route then lays it before anything else and never rips it up; the rest is routed round it. Locking does not make the routing out of date. A part moved off locked copper breaks the pieces it touched: those are not laid (get_board locked_copper and DRC.LOCKED_BROKEN say so) but stay locked, and come back if the part does. Locking a net again takes its copper as it lies then; unlock_copper lets it go. Connections you laid with draw_track are laid as asked anyway (not part of the lock).');

export const UnlockCopperOp = z.object({
  op: z.literal('unlock_copper'),
  board: boardRef,
  nets: z.array(netName).min(1).describe('The nets to let go, or ["all"]'),
}).describe('Let go of copper locked with lock_copper: the router may route those nets its own way again.');

export const SetPlaneOp = z.object({
  op: z.literal('set_plane'),
  board: boardRef,
  layer: copperLayer.optional().describe('Copper layer; inner layers (4-layer boards) become dedicated planes, outer layers get a pour around the tracks'),
  net: netName.nullable().optional().describe('Net to pour on that layer (e.g. "GND", "+3V3"); null removes every plane from the layer'),
  under: z.array(componentRef).min(1).optional().describe('The plane covers only the area under these parts (their box plus margin_mm; it follows them when they move), e.g. +3V3 under the MCU while +5V fills the rest of an inner layer, or GND on F.Cu only round a regulator. Pads inside the area join it (drop onto an inner one with vias); the net\'s other pads are joined with tracks'),
  margin_mm: z.number().min(0).max(20).optional().describe('With under: how far the area reaches past the parts (default 1.5 mm)'),
  rect: rectMm
    .optional()
    .describe('The plane covers only this rectangle (top-left corner and size, mm) instead of the whole layer'),
  auto: z.boolean().optional().describe('true: back to the automatic planes (GND on B.Cu; on 4 layers GND on In1.Cu and the main supply on In2.Cu)'),
}).describe('A net\'s copper plane on a layer. Without under/rect it fills the layer (replacing the layer\'s full plane; area planes on it stay, and it goes round them). With under or rect it covers only that area (replacing that net\'s area there): on an inner layer a split plane (In2.Cu +5V everywhere and +3V3 under U1), on an outer layer a local pour (F.Cu GND only round a switching regulator, as its layout guidelines ask; it replaces the net\'s pour over the whole layer). net null clears the layer.');

const planeMm = (what: string) => z.number().min(0).max(10).nullable().optional().describe(`${what} (mm); null: back to the default`);
export const SetPlaneStyleOp = z.object({
  op: z.literal('set_plane_style'),
  board: boardRef,
  layer: copperLayer,
  net: netName.describe('The net of the plane on that layer (a full plane or an area plane)'),
  gap_mm: planeMm('An area plane: the gap between it and the plane round it, e.g. 0.5 to separate +3V3 from +5V clearly (default: the board\'s clearance, at least 0.3; under 0.3 between two nets is PLANE.GAP_NARROW)'),
  clearance_mm: planeMm('How far the plane keeps from other nets\' pads, tracks and vias (default: the board\'s clearance); only the plane, tracks keep theirs'),
  edge_mm: planeMm('How far the plane is pulled back from the board edge and cutouts (default: the board\'s edge clearance)'),
  thermal: z.boolean().nullable().optional().describe('Thermal reliefs (a ring with four spokes) where the plane meets its own pads: true (default, easier to solder), false: joined solid (lower resistance, better for heat). Its own vias always join it solid, as in KiCad'),
  spoke_mm: z.number().min(0.15).max(2).nullable().optional().describe('Width of the relief spokes (mm); null: the default'),
}).describe('Shape a plane or pour: its gap to the plane round it (area planes), its clearance to other copper, its pull-back from the edge, thermal reliefs or solid joints. Only the given fields change. Never below the board\'s own clearances (raise those with set_board).');

export const AddHoleOp = z.object({
  op: z.literal('add_hole'),
  board: boardRef,
  diameter_mm: z.number().positive().describe('Drill diameter, e.g. 3.2 for M3 clearance, 3.5'),
  corner: z.enum(['top_left', 'top_right', 'bottom_left', 'bottom_right', 'all']).optional().describe('Anchor to a board corner ("all" = one in each corner); the hole follows the board size'),
  inset_mm: z.number().positive().optional().describe('Corner holes: centre distance from both edges (default diameter + 0.5)'),
  x_mm: z.number().optional().describe('Fixed position instead of a corner: centre x from the left edge'),
  y_mm: z.number().optional().describe('Fixed position: centre y from the top edge'),
  plated: z.boolean().optional().describe('Plated with an annular ring (default false: NPTH, no copper)'),
  net: netName.optional().describe('Plated holes only: connect to this net, e.g. "GND" (chassis/earth)'),
});

export const RemoveHoleOp = z.object({
  op: z.literal('remove_hole'),
  board: boardRef,
  id: z.string().describe('Hole id ("MH1") or "all"'),
});

const viaArea = {
  under: z.array(componentRef).min(1).optional().describe('grid, fence: the area round these parts (their box plus margin_mm; it follows them)'),
  margin_mm: z.number().min(0).max(20).optional().describe('With under: how far the area reaches past the parts (default 1.5 mm)'),
  rect: rectMm
    .optional()
    .describe('grid, fence: the area as a rectangle (top-left corner and size, mm)'),
};
export const AddViasOp = z.object({
  op: z.literal('add_vias'),
  board: boardRef,
  kind: z
    .enum(['pad', 'points', 'grid', 'fence', 'tie', 'drop'])
    .describe('drop: the vias one pad drops onto its plane through, where a current flows through it (a pad on a high-current path: a regulator\'s input or output, an inductor, a connector\'s supply pin, a bulk cap, and their ground return): you place each one (at: their centres, right beside the pad, clear of it by the clearance, in a row along the side facing away from the part\'s body), and each is joined to the pad by its own short stub; they move and turn with the part; amps (default the net\'s max_current: about 0.9 A per 0.3 mm via) says whether they are enough. Every pad gets one via without it; pad: thermal vias, a grid filling one exposed or thermal pad (not a passive\'s pad: they wick its solder), allowed in the pad and moving with the part; points: vias at the given spots; tie: a tight block of vias at one spot (at, one point) joining a net\'s copper on two layers where its current crosses (a pour or a wide track on top to an inner plane), as many as the current needs (amps, default the net\'s max_current: about 0.9 A per 0.3 mm via; at least 2); grid: stitching vias over an area (GND pours on both sides tied together for the return currents and shielding, not for a supply\'s current: a tie carries that); fence: a row of vias round the edge of an area (GND round an antenna or an RF part)'),
  net: netName.optional().describe('The vias\' net (pad: default the pad\'s net)'),
  ref: componentRef.optional().describe('pad, drop: the component, e.g. "U1"'),
  pad: z.string().min(1).optional().describe('pad, drop: the pad (pin) number, e.g. "9" or "EP"'),
  at: z.array(z.object({ x_mm: z.number(), y_mm: z.number() })).min(1).optional().describe('points, drop: via centres (mm from the board\'s top-left corner; drop: as the part stands now, each within 2 mm of its pad and at least half a via plus the clearance off it); tie: the spot, one point (on the net\'s copper on both layers: inside its pour or on its wide track, over its plane)'),
  amps: z.number().positive().max(100).optional().describe('tie: the current it carries (A), sets how many vias; drop: the current through the pad, to check the vias given carry it; default the net\'s max_current. It is also the load the current check takes as drawn at that pad (unless set_net loads names the pad), except on a capacitor\'s pad or the net\'s source (a connector\'s supply pin, a regulator\'s output): there it sizes the vias only'),
  ...viaArea,
  along: netName.optional().describe('fence: instead of an area, run along both sides of this net\'s tracks (a coplanar RF line or a pair, stitching the ground beside it to the plane below), at its gap to the ground plus half a via; pitch_mm under a twentieth of the wavelength (calc impedance with f gives it)'),
  pitch_mm: z.number().positive().optional().describe('Centre to centre (default: pad 1.0, grid 3.0, fence 2.0 mm); the datasheet\'s layout example gives it for thermal vias, a fence wants under a tenth of the wavelength'),
  drill_mm: z.number().positive().optional().describe('Drill (default the board\'s via drill)'),
  size_mm: z.number().positive().optional().describe('Via pad diameter (default the board\'s via pad)'),
  fill: z.literal('filled-capped').optional().describe('pad: fill and cap the thermal vias (epoxy, POFV) so they do not wick the pad\'s solder. Only when the user asks: JLCPCB charges extra for it on 4 layers. Default open: tented on the mask, no paste on them (DRC.VIA_IN_PAD_FILL is a hint then)'),
}).describe('Place vias on purpose, of one net: thermal vias in a pad, stitching over an area, a fence round one, or at given spots. pad, points and drop vias are copper from the start (the routing goes round them); grid and fence vias are laid by the route step where a via fits (no other net in the way, clear of pads) and joins the net\'s planes or pours on two layers or more. get_board lists each group (via_groups) with how many it got. Replaces nothing: remove_vias takes a group away.');

export const RemoveViasOp = z.object({
  op: z.literal('remove_vias'),
  board: boardRef,
  id: z.string().describe('Via group id ("V1", from get_board via_groups) or "all"'),
});

export const DescribeOp = z.object({
  op: z.literal('describe'),
  overview: z.string().min(1).optional().describe('The whole design in a few short paragraphs (Markdown): what it is for, its inputs and outputs, the supplies, how the blocks work together. Omit to keep the current one'),
  blocks: z
    .array(
      z.object({
        title: z.string().min(1).describe('Name of the block, e.g. "3.3 V buck regulator", "USB-C input and protection"'),
        refs: z.array(componentRef).min(1).describe('The parts of the block; every part of the design belongs to exactly one block'),
        text: z.string().min(1).optional().describe('How the block works (Markdown): its job, the key parts and why they have their values, the nets it takes and gives, anything to know when bringing it up. Omit it to keep the text of the block with this title, or to group the schematic before writing the document'),
      }),
    )
    .min(1)
    .optional()
    .describe('The functional blocks, in the order a reader should meet them (power first, then along the signal path). The schematic draws each block as one framed unit in this order: its parts together, the connections inside it as wires, labels only for nets that leave it. Replaces all blocks; omit to keep the current ones'),
}).describe('Write the design description: the functional blocks (which also group and order the schematic) and the text of the design document, printed with each block\'s schematic, its place on the board, the layout, the assembly drawing and the BOM.');

export const ImportBlockOp = z.object({
  op: z.literal('import_block'),
  project: z.string().min(1).describe('Another project in the projects folder, by its id (as for design_query list_blocks)'),
  block: z.union([z.number().int().positive(), z.string().min(1)]).describe('The block: its number or its title, as list_blocks gives them'),
  nets: z.record(z.string(), netName).describe('Every boundary net of the block (list_blocks boundary_nets) → the net of this design it joins, e.g. { "+5V": "VBUS", "GND": "GND" }; a net that does not exist yet is made. An internal net (list_blocks internal_nets) may be mapped too, to join a net already here instead of being made anew, e.g. { "NTC": "NTC" }'),
  prefix: z.string().min(1).optional().describe('Put before the names of the block\'s internal nets, e.g. "CH2_" for a second copy'),
  sheet: sheetRef.optional().describe('The sheet its parts are drawn on (name or id, as for move_to_sheet); defaults to the first sheet'),
  board: z.string().min(1).optional().describe('The board its parts go on (name or id, as for assign_board); defaults to the board of their sheet'),
  refdes: z.enum(['keep', 'board']).optional().describe("How the copied parts are numbered. 'keep' (default): a free refdes stays as it is; a taken one goes into the block of the board the parts land on (board 2: R201–R299, board 3: R301–R399, the source's number kept where free, R1 → R201), on the first board the next free number. 'board': every part goes into that board's block (R1 → R201, C12 → C212), so a whole board reads predictably; on the first board the same as 'keep'"),
}).describe('Copy a functional block from another project into this design: its parts with their params (each on the footprint it had there: a generic part on a card of its own or with its package pinned where it would differ here), its internal nets (made anew, renamed where the name is taken, unless nets maps them), its describe block, its arrangement constraints and notes. With sheet and board, the parts go straight onto that sheet and board (a design of several boards: no move_to_sheet or assign_board afterwards). Its boundary pins join the nets you map them to; refused unless every boundary net is mapped. A refdes that is taken goes into its board\'s block (R1 → R201 on board 2; on the first board the next free number). The effect lists the renames and the values to recheck: they were chosen for the other design');

export const ImportBoardOp = z.object({
  op: z.literal('import_board'),
  project: z.string().min(1).describe('Another project in the projects folder, by its id (as for design_query list_blocks and get_board project)'),
  board: z.string().min(1).optional().describe("The source project's board (name or id); defaults to its first"),
  as: z.string().min(1).describe('The board of this design it becomes: made when the design has no board of that name, else an existing board with no parts yet (one made with add_board)'),
  sheet: sheetRef.optional().describe('The sheet its parts are drawn on (name or id); made when there is none of that name. Defaults to a sheet named as the board'),
  nets: z
    .record(z.string(), netName)
    .optional()
    .describe('Overrides only: a source net → the net of this design it joins instead of the one of its own name, or "fresh" to keep it apart (made anew, renamed where the name is taken), e.g. { "VLED": "+5V_LED", "LED": "fresh" }. Without an entry a named net joins the net of the same name here, made with the source\'s attributes where there is none; automatic N$ nets are always made anew'),
  prefix: z.string().min(1).optional().describe('Put before the names of the nets made anew, e.g. "LED_"'),
  refdes: z.enum(['keep', 'board']).optional().describe("How the copied parts are numbered. 'keep' (default): a free refdes stays as it is; a taken one goes into the block of the board the parts land on (board 2: R201–R299, board 3: R301–R399, the source's number kept where free, R1 → R201), on the first board the next free number. 'board': every part goes into that board's block (R1 → R201, C12 → C212), so a whole board reads predictably; on the first board the same as 'keep'"),
}).describe('Copy a whole board of another project into this design as a board of its own: every part with its params and the footprint it had there, its nets joined by name (nets overrides), its describe blocks with their arrangement constraints and notes, the board\'s outline, cutouts, layers, rules, stack-up, fab tier and mounting holes, and its layout: every part where the source has it (side included), the parts it pinned pinned, its keep-outs, graphics and panel. Refused when the target board already has parts. Its copper comes along: drawn copper as drawn, the router\'s as locked copper where it is current (route the board to lay it and the rest); stale or stopped copper stays behind (route the board). A joined net keeps its width here; the source\'s width, where it differs, becomes its width on the new board only. A refdes that is taken goes into the new board\'s block (R1 → R301 on board 3); refdes: \'board\' numbers every part so. Nets joined across boards need a mate (ERC.BOARD_CROSSING until then): add it in the same transaction. The effect lists joined, new and merged nets, renames, joined nets whose attributes differ, and the widths kept for the new board');

export const EditOp = z.discriminatedUnion('op', [
  AddPartOp,
  RemoveOp,
  SetParamOp,
  SetDnpOp,
  RenameOp,
  ConnectOp,
  DisconnectOp,
  SwapPinsOp,
  NoConnectOp,
  SetNetOp,
  MergeNetsOp,
  AddSheetOp,
  MoveToSheetOp,
  RemoveSheetOp,
  ClearSheetOp,
  AddBoardOp,
  RemoveBoardOp,
  AssignBoardOp,
  MateOp,
  RemoveMateOp,
  ConstrainOp,
  RemoveConstraintOp,
  AddWaiverOp,
  RemoveWaiverOp,
  SpecifyOp,
  RemoveSpecOp,
  SetRuleOp,
  RemoveRuleOp,
  RecordReviewOp,
  SetSymbolOp,
  SetFootprintOp,
  RenamePartOp,
  SetPackageDefaultsOp,
  SetValueSeriesOp,
  SetPaperOp,
  SetBoardOp,
  SetFabProfileOp,
  SetStackupOp,
  SetImpedanceOp,
  RemoveImpedanceOp,
  PlaceOp,
  ArrangeOp,
  AttachOp,
  AddTestPointsOp,
  PlaceSymbolOp,
  WireOp,
  LabelOp,
  EraseOp,
  MoveSupplyOp,
  PlaceTextOp,
  AutoDrawOp,
  SnapToGridOp,
  PlaceBlockOp,
  ProposePlacementOp,
  RefinePlacementOp,
  PlaceAtOp,
  ParkOp,
  RouteOp,
  SetCopperModeOp,
  DrawTrackOp,
  DrawRectOp,
  DrawPolygonOp,
  DrawPairOp,
  DrawViaOp,
  EditCopperOp,
  TuneLengthOp,
  EraseCopperOp,
  LockCopperOp,
  UnlockCopperOp,
  SetPlaneOp,
  SetPlaneStyleOp,
  AddHoleOp,
  RemoveHoleOp,
  AddViasOp,
  RemoveViasOp,
  AddCutoutOp,
  RemoveCutoutOp,
  AddKeepoutOp,
  EditKeepoutOp,
  RemoveKeepoutOp,
  AddGraphicOp,
  EditGraphicOp,
  RemoveGraphicOp,
  SetOutlineOp,
  SetPanelOp,
  DescribeOp,
  ImportBlockOp,
  ImportBoardOp,
  SetMatingOp,
  EditPadsOp,
  UseKicadFootprintOp,
  SetPolarityOp,
  SetPinDescriptionsOp,
  SetRegulationOp,
  SetModelOp,
  RemoveModelOp,
  SetEnclosureBriefOp,
  SetEnclosureScriptOp,
  SetEnclosureGraphicOp,
]);
export type EditOp = z.infer<typeof EditOp>;

export const Transaction = z.object({
  summary: z.string().min(1).describe('One line describing the intent of this change'),
  ops: z.array(EditOp).min(1),
  dry_run: z.boolean().optional().describe('Validate and report diff + diagnostics without applying'),
  stage: z.string().trim().min(2).max(90).optional().describe('On a longer job (a board laid out block by block): what you are working on now, in a few words, shown to the user over the Layout view while you work, e.g. "Floor plan", "Planes", "RP2040 controller: placing", "RP2040 controller: copper", "Final checks". Name the block by its title: the view then frames it. Give it whenever it changes; it stays until the next one'),
});
export type Transaction = z.infer<typeof Transaction>;

/* ------------------------------- query ops -------------------------------- */

/** The get_guide topics: each is the agent guide in docs/design/<topic, _ as ->.md. */
export const GuideTopic = z.enum(['mechanics', 'cost', 'high_speed', 'schematic', 'boards', 'firmware', 'layout_blocks', 'review_schematic', 'review_datasheet']);
export type GuideTopic = z.infer<typeof GuideTopic>;

export const QueryOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('get_summary') }),
  z.object({ op: z.literal('get_scorecard') }).describe('The design in a few numbers, to compare and report: open findings by family and severity, the waived, what could not be judged (by code), the ledger, parts, power rails (over budget, unknown, hot regulators), and per board its size, layers, sides and routing (open connections, track length, vias, copper against current, only where routed for this placement). Routes nothing; the same design gives the same answer'),
  z.object({
    op: z.literal('find'),
    text: z.string().optional().describe('Substring of refdes, part id, value or net name'),
    category: z.string().optional(),
  }),
  z
    .object({
      op: z.literal('get_component'),
      ref: componentRef,
      x_mm: z.number().optional().describe('get_component: with rot/side, the centre to give the pad positions for (default 0: offsets from the centre)'),
      y_mm: z.number().optional().describe('get_component: as x_mm'),
      rot: rot90.optional().describe('get_component: pads as they would lie at this rotation (as for place), without placing the part'),
      side: z.enum(['top', 'bottom']).optional().describe('get_component: pads as they would lie on this side (default: its side now)'),
    })
    .describe("A part: its card facts, params, package, pins with their nets, constraints, and pads: each pad's centre (mm) and net. With any of x_mm, y_mm, rot, side: where the pads would land at that pose (place's rot and side; x_mm/y_mm default 0, giving offsets from the centre), so you can work out the place before you place it. Without them: where a placed part's pads are on its board now, or for a part not yet on the board (parked) their offsets from its centre at rot 0. pads_frame says which. A placed part also has orientation: facing (a two-pin part, per pad on a signal net: the nearest pin of that net, faces true/false and angle_deg between the pad's side and that pin, 0 straight ahead) and mark (a polarised part: which pad is its pin 1, cathode or plus and dir, the side of its centre it is on: N, NE, E … with y down)"),
  z
    .object({ op: z.literal('explain'), ref: componentRef.optional().describe('A part: explain it'), net: netName.optional().describe('A net: explain it (instead of ref)'), constraint: z.string().min(1).optional().describe('A ledger entry by its id ("k_12", as get_ledger and get_component show it): explain it (instead of ref or net)'), value: componentRef.optional().describe("A part's values: explain them (instead of ref, net or constraint)") })
    .describe("Why a part, a part's values, a net or a constraint is here, from what the design records; give one of ref, value, net, constraint. A part: the accepted changesets of this session that added and changed it (their summaries, who, when; then any pending change), the spec items that name or count it with their status, its ledger entries and waivers, its functional block, sheet and board, and its part card's provenance. A net: the changesets that created, renamed it or changed its attributes, each attribute (set_net names) with the changeset that last set it, the spec items that name or verify it, ledger entries and waivers that name it, its boards and the mates that carry it. A constraint (a ledger entry): its kind, text, value, strength and source (who, their words), the changesets that added it, changed it or replaced an earlier entry on the same subject with it, the parts (with their boards), pin, block and sheet it is about and the nets its words name, the spec items, waivers and findings that name it. A part's values (value: R1): each param with the changeset that last set it and the calc call that op gave (not re-run; matches: false when its result is not the value), the changesets that set and changed them (earlier values first), the param ledger entries and the spec items naming the part, its board. not_recorded says per kind what nothing records; nothing is guessed"),
  z.object({ op: z.literal('get_net'), net: netName }),
  z.object({
    op: z.literal('get_diagnostics'),
    code: z.string().min(1).optional().describe('get_diagnostics: only findings with this code (exact, not a prefix), e.g. "ERC.PIN_UNCONNECTED" or "XCHK.PIN_NO_PAD"'),
    severity: z.enum(['error', 'warning', 'info']).optional().describe('get_diagnostics: only findings of this severity'),
    offset: z.number().int().min(0).optional().describe('get_diagnostics: skip this many of the matching findings (default 0): the next page'),
    limit: z.number().int().min(1).max(200).optional().describe('get_diagnostics: list at most this many (default 20). Errors come first, waived ones last; when not all are listed, found counts them all by code and says the call for the next page'),
  }).describe('The design\'s check results (ERC, the schematic\'s and datasheet checks, XCHK.*, the board\'s copper shorts, on every board), errors first, the waived ones (waivedBy) last: diagnostics lists 20; when there are more, found counts all of them by code (with the nets and parts they name most) and says how many are not listed and the call that lists the next page. Page on with offset or narrow by code or severity'),
  z.object({ op: z.literal('get_ledger') }),
  z.object({ op: z.literal('get_spec') }).describe("The spec: what the product must do, each item with who said it (assumed: yours, not confirmed by the user), its status (verified, violated, unverified, waived) and each verifier's result (holds, fails, unknown) with why; counts by status"),
  z.object({ op: z.literal('get_review_scopes') }).describe("What a reviewer reviews: per functional block (the parts the layout guesses into it included), the parts in no block, each mate between boards, or the whole design when it has no blocks, the scope's key, its parts, its boards (several boards) and a fingerprint of its circuit (parts, values, part cards, nets, boards; not where symbols or footprints stand), and review: fresh (its findings are in get_diagnostics), stale (changed since) or missing"),
  z.object({ op: z.literal('get_description') }).describe('The design description (describe): overview, functional blocks with their parts, and the parts no block covers yet'),
  z.object({ op: z.literal('get_fab_profiles'), board: boardRef }).describe('The built-in manufacturer profiles (JLCPCB, PCBWay, Eurocircuits: ids, limits, source pages) and the one this board uses. Several boards: board answers for that board (its layers and profile); without board, boards lists every board\'s'),
  z.object({
    op: z.literal('get_schematic'),
    texts: z.boolean().optional().describe('true: also where each part\'s name and value stand, for exact spots with place_text'),
  }).describe('Schematic drawing: each page (number, name, paper size in mils, drawn by the auto-layout or as you arranged it), the functional blocks (title, page, centre and size of the frame, their parts; guessed: parts in no block that the layout drew with it), where each symbol stands (centre and size in mils from the paper\'s top-left) and the net labels with the pins they sit on (auto: a connection your drawing does not show yet)'),
  z.object({
    op: z.literal('get_copper'),
    board: boardRef,
    nets: z.array(netName).optional().describe('Only these nets'),
    rect: rectMm.optional().describe('Only copper with a point inside this rectangle (mm)'),
  }).describe('Drawn copper: every track (id, net, layer, width, points in mm, caps where an end is square, rect [x0, y0, x1, y1] for a rectangle draw_rect drew, polygon (its corners) for one draw_polygon drew, the pads its ends lie on) and via (id, net, at, drill, size), to edit or erase by id. The router\'s copper: listed read-only the same way (an add_vias group\'s vias by group), by the ids set_copper_mode drawn keep: true would give them (edit it only after taking it over), at most 100 tracks and 100 vias (more: narrow with nets or rect), total counts the board\'s'),
  z.object({
    op: z.literal('get_neighbourhood'),
    board: boardRef,
    ref: componentRef.optional().describe('get_neighbourhood: the centre is this part\'s pad (with pad; or ref "U1.3")'),
    pad: z.string().min(1).optional().describe('get_neighbourhood: the pad of ref (number or pin name)'),
    id: z.string().min(1).optional().describe('get_neighbourhood: the centre is this track or via, by its id (get_copper)'),
    x_mm: z.number().optional().describe('get_neighbourhood: the centre is this point (with y_mm)'),
    y_mm: z.number().optional(),
    layer: copperLayer.optional().describe('get_neighbourhood: only what is on this copper layer (vias and through-hole pads are on all; F.Cu/B.Cu: the courtyards of that side\'s parts)'),
    r_mm: z.number().positive().max(10).optional().describe('get_neighbourhood: how far to look, edge to edge (mm, default 3, at most 10)'),
  }).describe('What is next to a pad, track, via or point on the board, as text instead of a picture: every pad, track, via, pour, courtyard, keep-out and hole within r_mm, nearest first, each with its kind, id or ref.pad, net, layer, dir (the board direction from the centre, y down: N is up on screen towards y−, E is x+; "here" where it covers the centre) and dist_mm (edge to edge, 0 where it touches or overlaps); at most 40, then "and N more". The centre itself and its own part\'s courtyard are left out. Give the centre as ref + pad, id, or x_mm + y_mm. Drawn and router copper alike'),
  z.object({
    op: z.literal('get_region_ascii'),
    board: boardRef,
    rect: rectMm.optional().describe('get_region_ascii: the region (mm), at most 10 × 10 mm'),
    ref: componentRef.optional().describe('get_region_ascii: instead of rect, the square round this part\'s centre or pad ("U1", "C3.1"), r_mm each way'),
    r_mm: z.number().positive().max(5).optional().describe('get_region_ascii: with ref, how far the square reaches each way from it (mm, default 1.5, at most 5)'),
    layer: copperLayer.optional().describe('get_region_ascii: the copper layer (default F.Cu); vias and through-hole pads are on every layer, courtyards are those of the parts on that side'),
    cell_mm: z.number().min(0.05).max(1).optional().describe('get_region_ascii: the cell size (mm, default 0.1, at least 0.05); coarser by itself where the region would need more than 120 × 60 cells'),
  }).describe('An occupancy raster of a small board region on one copper layer, as text: one character per cell (letters: copper of a net, listed in legend; lower case: that net\'s pour; o: via or hole; X: two nets overlapping; #: keep-out; +: courtyard; .: free; space: off the board), with the x of every 10th column on top and each row\'s y in front (mm, y down), and the vias in it by id. For quick "is there room for a track or via here?" questions; get_neighbourhood gives exact distances. Give the region as rect, or ref (a part or pad) with r_mm. Drawn and router copper alike'),
  z.object({
    op: z.literal('get_region_svg'),
    board: boardRef,
    rect: rectMm.optional().describe('get_region_svg: the region (mm), at most 10 × 10 mm'),
    ref: componentRef.optional().describe('get_region_svg: instead of rect, the square round this part\'s centre or pad ("U1", "C3.1"), r_mm each way'),
    r_mm: z.number().positive().max(5).optional().describe('get_region_svg: with ref, how far the square reaches each way from it (mm, default 1.5, at most 5)'),
    layer: copperLayer.optional().describe('get_region_svg: only this copper layer (default: every copper layer of the board, the top drawn last); vias and through-hole pads are on every layer, courtyards those of the parts on the sides shown'),
  }).describe('A small board region as a vector SVG text, exact where get_region_ascii is coarse: viewBox = the region in board mm (y down), clipped to it. Tracks are polylines (stroke-width = the track\'s width, stroke-linecap round or butt as its ends, data-caps), vias circles (data-drill), pads rect, circle or rounded rect, each with data-id (tracks, vias) or data-ref ("C3.1"; courtyards "C3"), data-net and data-layer; pours, dashed courtyards and keep-outs, and the board outline where it runs through. A comment names each net\'s colour. At most 400 elements, then a note. Give the region as rect, or ref (a part or pad) with r_mm. Drawn and router copper alike'),
  z.object({
    op: z.literal('get_net_quality'),
    board: boardRef,
    nets: z.array(netName).optional().describe('get_net_quality: only these nets (default: every signal net with copper on the board, supplies and plane nets left out)'),
  }).describe('How well each net\'s copper is drawn, as numbers to read after a copper edit instead of a picture: length_mm (its tracks), detour (that length over its pads\' shortest tree, 1 = straight), vias, bends, short_pieces (pieces shorter than the track\'s width, as DRAW.JOG), staircases (a diagonal, straight, diagonal run edit_copper straighten may take out) and findings (its open board findings by code: DRAW.JOG, DRAW.ANGLE, DRC.PAD_OVERHANG, DRC.ACID_TRAP, ...). Worst first (findings, short pieces and staircases, then vias, then detour), at most 40, then "and N more". Drawn and router copper alike'),
  z.object({
    op: z.literal('get_changes'),
    board: boardRef,
    since: z.enum(['last', 'opened', 'committed']).optional().describe('get_changes: compared with what. last (default): this board at your previous get_changes (the first time: as the design was opened); opened: as the design was opened; committed: the last accepted design, so only the pending change'),
  }).describe('What changed on the board since you last looked, as numbers instead of comparing pictures: parts moved, turned, flipped, added or removed (ref, from and to, moved_mm), tracks and vias added, removed or changed (id, net, layer, length_mm), planes set or taken away, and board findings introduced and resolved by code. Empty lists left out: an answer with nothing but the board means nothing changed. At most 30 per list. Each call is the next one\'s "last" (per board); without board on a design of several boards, every board\'s'),
  z.object({
    op: z.literal('get_diff'),
    against: z
      .union([
        z.enum(['opened', 'committed']),
        z.object({ history: z.number().int().positive().describe('A history step by its id'), step: z.boolean().optional().describe('true: only what that step did (the design after it, not now)') }).strict(),
        z.object({ project: z.string().min(1).describe('Another project in the projects folder, by its id (as for list_blocks), e.g. a saved copy "board-revA"') }).strict(),
      ])
      .describe('get_diff: compared with what. opened: the design as it was opened; committed: the last accepted design, so only the pending change; {history: id}: the design before that history step; {project: id}: a stored project'),
    json: z.boolean().optional().describe('get_diff, true: the DesignDiff itself (per section boards, mates, parts, nets, constraints, spec, copper: entries with change, name, board and fields from → to) instead of the text'),
  }).describe('What differs between the design now and an earlier version, in words, one line per part, net, constraint, spec item, mate or board ("~ R1: resistance 10k → 4k7", "+ C9 [display]: …"), with the board copper as counts; the same text as 4k7pcb diff. Parts match by refdes, nets by name. For the geometry of a board change (poses, tracks by id), get_changes'),
  z.object({
    op: z.literal('get_board'),
    board: boardRef,
    project: z.string().min(1).optional().describe('Another project in the projects folder, by its id (as for list_blocks): its board as stored, read-only; board then names one of its boards (default its first). Copper only where its stored copper is current'),
    drc: z
      .object({
        code: z.string().min(1).optional().describe('Only findings with this code, e.g. "DRC.CLEARANCE"'),
        net: netName.optional().describe('Only findings that name this net'),
        ref: z.string().min(1).optional().describe('Only findings at this part (refdes), track or via (id)'),
        offset: z.number().int().min(0).optional().describe('Skip this many of the matching findings (default 0): the next page'),
        limit: z.number().int().min(1).max(200).optional().describe('List at most this many (default 20)'),
      })
      .optional()
      .describe('get_board: which DRC findings to list. Many findings (a stricter clearance, say) do not fit in one answer: get_board lists 20, counts all of them by code (with the nets and parts they name most) and says how many are not listed; page on with offset or narrow by code, net or ref. With several boards and none named, it applies to each board'),
    brief: z.boolean().optional().describe('true: only the DRC findings and the routing (connections made and open, with what blocks them) and placement_measures, without the parts, planes, stack-up and the rest. For the check after an edit: a fraction of the full answer on a big board'),
  }).describe('Board layout: outline, part positions (mm, centre, clockwise rotation, pinned or placed automatically), routing stats and DRC results (up to 20 listed; drc pages and filters them); planes with the gap (area planes) and clearance in effect, defaults included'),
  z.object({
    op: z.literal('get_block'),
    board: boardRef,
    block: z.string().min(1).optional().describe('The block\'s title as in the description (get_description); left out: the list of blocks with where each stands and how far it is'),
    pads: z.boolean().optional().describe('false leaves out the pads of each part (default true)'),
  }).describe('One functional block on the board, for placing and routing it: what it does (its text), its parts with centre, turn, courtyard size, every pad (net, position, size) and orientation (as get_component: which way the signal pads of a two-pin part face, where the mark of a polarised part is), its nets (inside: every pin in the block; leaves: where the other pins are, by part, block and position; plane: joined through a plane, with the connections still open that end in the block), the copper of each net against the straight distance (copper_mm over direct_mm, vias), what is still open, the parts of other blocks standing in its area, and the findings at its parts. Without block: every block with its box, parts placed, connections open inside and to which other blocks it connects'),
  z.object({
    op: z.literal('get_current_map'), board: boardRef,
    nets: z.array(netName).optional().describe('Only these nets'),
    rect: rectMm.optional().describe('Only hotspots inside this rectangle (mm)'),
    worst: z.number().int().min(0).max(200).optional().describe('Hotspots to list, worst first (default 20); the nets are always all listed'),
    include_ok: z.boolean().optional().describe('Also list the copper that carries its current (ratio up to 1)'),
  }).describe('The routed copper against its net\'s current: per net its max_current, status (ok: every track and the vias at its layer changes carry it, at the board\'s allowed heating; unverified: some copper does not carry all of max_current, and whether that much flows there is not known; unknown: a power net without max_current, never ok) and worst ratio; with loads stated, the drop to the load furthest down against 3 % of the net\'s voltage (ir_drop_mv, ir_budget_mv; DRC.IR_DROP); hotspots worst first (tracks too narrow for the current on their layer\'s copper, the vias that are the only way between two layers\' copper), each with what fixes it. Call it after routing'),
  z.object({ op: z.literal('get_power_tree') }).describe('What feeds what, and whether it runs hot: per power rail its voltage, source (the regulator, connector or battery nearest upstream, or unknown), the series parts between that source and the rail (through; a switching regulator is found from its SW/LX/PH pin through the inductor), a MOSFET from another rail as a second path (also_through: a bypass or load switch), the rails it feeds, the parts it supplies, its loads, its current (max_current, else the loads stated, else unknown) and budget (max_current against the loads plus what the rails it feeds draw: ok, over or unknown), and for a linear regulator\'s output its dissipation against the package (the numbers SEM.LDO_DISSIPATION uses); a rail a recognised divider or fixed regulator makes also its band (typ, min, max: worst case, as get_tolerances). Several boards: also its source\'s board, the boards it is on, each load\'s board, and the mates it crosses (crosses: both connectors with their boards, and how many mated pins carry it). Unknown is never fine: set max_current where it says unknown. Works on the schematic alone'),
  z.object({
    op: z.literal('get_tolerances'),
    board: z.string().min(1).optional().describe('Only the circuits with a part on this board (name or id), on a design of several; absent: every board\'s'),
  }).describe('Every band in the design: each circuit the kernel recognises (a feedback divider from its pin\'s reference (set_regulation) or a recorded calc divider, a fixed regulator\'s output, an LED with its series resistor between a supply and ground, an RC node: one resistor and capacitors to ground on a signal net) with its result\'s typical value, worst-case and RSS band (voltage in V, current in A, tau in s), and its inputs, each with its min/max and where its tolerance came from: stated (the part\'s tolerance param), card (a regulator pin\'s regulates, a rail\'s band), series (a resistor without one: E24 5 %, only E48 2 %, only E96 1 %, only E192 0.5 %), default (capacitor 20 %, C0G 5 %, LED vf 10 %) or exact (no spread known: it narrows the band, so give it one); and the circuits seen but not analysed, with why (a divider of three resistors, an LED without vf, a feedback pin without a reference). A band follows a net across mates. Initial tolerances at 25 °C. Works on the schematic alone'),
  z.object({
    op: z.literal('get_netlist'),
    block: z.string().min(1).optional().describe('get_netlist: a block by its title, with the parts the schematic guesses into it; give block or refs, not both'),
    refs: z.array(z.string().min(1)).min(1).optional().describe('get_netlist: parts by refdes ("R1", "C5"); give block or refs, not both'),
    board: z.string().min(1).optional().describe('get_netlist with block: only its parts on this board (name or id), on a design of several'),
  }).describe('A SPICE netlist of a block or of parts, as a flat deck ngspice reads (text), with nodes (each node\'s net), ports (nets leaving the selection, with the outside pins, and the board and mate they cross to), sources (a supply net with a declared voltage that no selected part drives: an ideal DC source), elements (what each part became and what was taken: ideal, no esr; an LED or diode from vf at current) and notes. Resistors, resistor arrays, capacitors (esr), inductors (dcr), LEDs and diodes (vf at current) are modelled from their params; connectors are no element, their nets are ports; a DNP part is left out. Anything else is listed in unmodelled with why, and then there is no text. Nominal values, each line with its tolerance as a comment. Works on the schematic alone'),
  z.object({
    op: z.literal('get_pinmap'),
    ref: z.string().min(1).optional().describe('One MCU by refdes ("U2"); absent: every MCU (a part whose card lists its GPIOs\' functions)'),
    format: z.enum(['json', 'c', 'dts']).optional().describe('"c": each MCU also carries header, a C header to paste into firmware: one #define PIN_<NET> <n> per signal pin, n the GPIO number its name gives (GPIO5, GP5, IO5 → 5; PB2 → 2, with PIN_<NET>_PORT B), commented out where the name gives none, a WARNING comment above a pin whose trace is broken, the unused GPIOs. "dts": each MCU also carries overlay, a Zephyr devicetree overlay: one <net>-gpios = <&<ctrl> <n> GPIO_ACTIVE_HIGH> per signal pin in zephyr,user (GPIO5, GP5 → &gpio0 5; ESP32 IO33 → &gpio1 1; PB2 → &gpiob 2), commented out where the name gives none, a bus pin marked for a pinctrl node (no pinctrl is generated), the same WARNING comments and unused GPIOs. Default json'),
  }).describe('The firmware pin map: per MCU signal pin on a net (power and ground pins left out) its number and name, the net, the function in use (the net\'s needs, else "unknown": record it with set_net needs), the functions the pin offers, the parts\' pins the net reaches, and a text line to paste for firmware; the MCU\'s GPIOs on no net as unused. Several boards: each reach\'s board and the mates the net crosses (J4.1 ⇄ J5.1, the boards), with a problem where the mated pin is on another net or none. Works on the schematic alone'),
  z.object({
    op: z.literal('try_placements'), board: boardRef,
    candidates: z
      .array(
        z.object({
          name: z.string().optional().describe('What this option is, e.g. "U1 turned 90°, J1 left"'),
          parts: z.array(PartPlacement).min(1).describe('The main parts\' places and rotations, as propose_placement takes them'),
          width_mm: z.number().positive().optional(),
          height_mm: z.number().positive().optional(),
        }),
      )
      .min(1)
      .max(8),
    route: z.boolean().optional().describe('Also route each option for a few seconds (a trial: how many connections it closes). Slower; use it to choose between options whose ratsnest is close'),
    explore: z.boolean().optional().describe('Then improve on the best option (default true): turn its main parts, swap two of them, shift one a few mm, keeping each change that makes the ratsnest cross less and shorter, the lines of a power net weighed by its current (1, +1 for a supply rail, +1 per amp of max_current; from the tab of a regulator on it); the result is one more option, with its parts to apply, and turned names a part with a power tab it turned (check that tab still faces its load)'),
  }).describe('Compare arrangements of the main parts without changing the design: each is placed as propose_placement would place it (small parts round them, refined) and measured (ratsnest length, crossing ratsnest lines, congestion, overlaps, board size; with route a trial routing). Then the kernel improves on the best (explore) and adds that as an option. Lists the current placement too, then the options best first. Apply the winner with design_edit propose_placement and its parts'),
  z.object({
    op: z.literal('suggest_moves'), board: boardRef,
    parts: z.array(componentRef).optional().describe('Try these small parts (default: those at the open connections)'),
    at: z.tuple([z.number(), z.number()]).optional().describe('Or the small parts round this spot [x, y] (mm), e.g. where a track of yours detours'),
    radius_mm: z.number().positive().max(20).optional().describe('With at: how far round it (default 3 mm)'),
    max: z.number().int().min(1).max(10).optional().describe('Suggestions to return (default 5)'),
  }).describe('Placement and copper hand in hand: where the copper leaves a connection open (or round a spot or parts you name), try the small parts there turned, swapped with an identical part close by and shifted 0.5–1 mm, each routed for the nets it touches round the rest of the copper, which stays. The tries that close connections come back best first, with the place ops to apply (with drawn copper: the copper by the part follows it, then route the nets named). Main parts, connectors, locked parts and what the user placed are not moved; nothing changes until you apply one. Takes a few seconds'),
  z.object({
    op: z.literal('search_parts'),
    text: z.string().describe('Search text: function, MPN, category ("buck", "capacitor", "555")'),
  }),
  // the keys agents reach for (ref, text) are taken as the id too; not part, whose merged schema property
  // must keep get_enclosure's enum. See docs/design/ops-api.md
  z.object({
    op: z.literal('get_part'),
    id: z.string().min(1).optional().describe('get_part: the part id, e.g. "generic:L", as search_parts returns it'),
    ref: z.string().min(1).optional().describe('get_part: the same as id'),
    text: z.string().min(1).optional().describe('get_part: the same as id'),
  }).refine((q) => (q.id ?? q.ref ?? q.text) !== undefined, { path: ['id'], message: 'get_part needs the part id in id, e.g. {op: "get_part", id: "generic:L"}, as search_parts returns it' })
    .describe('One part card from the library: its pins, params and where it comes from. The part id in id'),
  z.object({ op: z.literal('list_blocks'), project: z.string().min(1).describe('Another project in the projects folder, by its id (the file name without .twd.json)') }).describe('The functional blocks of another stored project, to reuse a proven one (a USB-C input, a charger, a buck): per block its number, title and text (describe), its parts (ref, part id, params), its internal nets and its boundary nets (those that leave the block: to parts outside it, off the board, or a supply or ground), each with the block\'s pins on it. Read-only; it changes neither project'),
  z.object({
    op: z.literal('get_enclosure'),
    part: z.enum(ENCLOSURE_PARTS).optional().describe('get_enclosure: only this part: brief (with the open questions, the graphics and how to work), script, board_api or last_render. Without: everything when it fits in one answer, else an overview with each part\'s size'),
    lines: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional().describe('get_enclosure, with part script, board_api or last_render: the lines [from, to], 1-based as render_enclosure\'s errors count them. A long part comes in ranges anyway: each answer has lines, total_lines and next'),
  }).describe("The enclosure: the brief, the script, board_api (the board as the script finds it: its variables and functions, the parts with where they are and which way they are plugged, and the geometry the script can call), the last render's report. A large one (several boards, many parts, a long script) answers with an overview: then read each part with part, and a long one in ranges with lines"),
  z.object({ op: z.literal('get_guide'), topic: GuideTopic }).describe('A guide: layout_blocks = laying a board out block by block with the copper drawn by you (the floor plan, the planes, then each block placed, routed and rearranged until it is right, before the next), read when the user asks for a layout by blocks or by hand; firmware = keeping a firmware repository you can see in step with the pin map (the needs to set before a pin swap, regenerating the header or overlay when a swap is accepted, a bring-up sketch, what is not generated, one file per MCU on several boards), read when the firmware is open next to the design; boards = a product of several boards in one design (a main board and a display board on a header or a cable): when to split, setting up the boards, which kind of mate, what the mate checks mean, changing from a header to a cable; read before you split a design or join boards; schematic = how to arrange a schematic that reads well (functional blocks, their order and place on the pages, what goes inside a block, wire or label), read before you arrange or tidy a sheet; cost = how to make a design cheaper to make (what costs money at the assembly house, how far each kind of part may move its value, series and parallel pairs, the board), read before optimising cost; mechanics = how to design an enclosure (the brief\'s questions, connectors, holding the board, fits, printing, the script), read before the first brief; high_speed = how to lay out lines at a set impedance (fast interfaces such as USB, Ethernet, HDMI, LVDS, and RF lines to antennas and connectors): which lines need it, the stack-up, widths and gaps, planes and return paths, pairs, vias, antennas. Read it before routing such lines; review_schematic = the task of a schematic reviewer (REV.SCHEMATIC): what to ask of a block\'s circuit and how to report findings; the review tool hands it out with the scopes; review_datasheet = the task of a datasheet reviewer (REV.DATASHEET): the circuit round one IC held against its datasheet, layout advice proposed as near constraints'),
]);
export type QueryOp = z.infer<typeof QueryOp>;
