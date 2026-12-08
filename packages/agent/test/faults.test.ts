import { describe, expect, it } from 'vitest';
import { cleanFindings, faultTable, loadFaults, reviewFaults, scoreFault, type Reviewer } from '../eval/faults.ts';
import { ScriptedProvider, type Block, type Provider } from '../src/index.ts';

// A scripted reviewer (docs/design/reviewers.md §7): per review, keyed `<fault id, or clean:base>|<scope>`, the
// read calls and the report_finding calls it replays. A review not scripted reports nothing. Each call is
// 1000 tokens in and 100 out; every review started is kept in `runs`.
const use = (name: string, input: unknown): Block => ({ type: 'tool_use', id: '', name, input });
const DIVIDER = { fn: 'divider', args: { vout: 3.3, vref: 0.8, r_bottom: '10k' } };
const ask = (query: object, finding: object): Block[][] => [[use('design_query', query)], [use('report_finding', { severity: 'warning', ...finding, evidence: [{ kind: 'query', query }] })]];
const SCRIPT: Record<string, Block[][]> = {
  // the clean original of rs485-isolated: a wrong finding, counted, not scored
  'clean:rs485-isolated.json|schematic:block:Bus side': ask({ op: 'get_component', ref: 'R2' }, { message: 'R2 terminates the bus at 120 ohm on a stub; it may belong at the far end only.', entities: ['R2'] }),
  // missed: a finding, but not about the planted entity (U1.VCC); printed, not scored
  'decoupling-missing|schematic:block:UART in and isolated transceiver': ask({ op: 'get_component', ref: 'U1' }, { message: 'U1 has no note of its isolation rating against the bus side.', entities: ['U1'] }),
  // found, on a design of two boards: names the split net and R4's pin
  'led-net-typo|schematic:block:LEDs and button': ask({ op: 'get_net', net: 'LED_1' }, { message: 'LED_1 carries only R4.1: a typo of LED1, so D1 never lights.', entities: ['net:LED_1', 'R4.1'] }),
  // found, by faults no check finds (seeded-faults.md): each cites what the run read and names the planted part
  'divider-sets-3v0|schematic:design': [[use('calc', DIVIDER)], [use('report_finding', { severity: 'warning', message: 'R1 = 27.4k over R2 = 10k at the 0.8 V reference sets 0.8 x (1 + 27.4/10) = 3.0 V on +3V3; 3.3 V needs 31.6k.', entities: ['R1', 'net:+3V3'], evidence: [{ kind: 'calc', call: DIVIDER }] })]],
  'crystal-caps-mismatch|schematic:block:MCU and USB': ask({ op: 'get_component', ref: 'Y1' }, { message: 'Y1 is an 18 pF load crystal; C10 and C11 at 6.8 pF give about 6 pF with the stray: the oscillator runs fast or does not start.', entities: ['C10', 'C11', 'Y1'] }),
  // on the LED board, the second of two: the pull-up BTN is read with is on the main board, across the mate
  'button-to-rail|schematic:block:LEDs and button': ask({ op: 'get_net', net: 'BTN' }, { message: 'SW1 ties BTN to +3V3, but U2 on the main board reads BTN with its internal pull-up: pressing it changes nothing. Its other side belongs on GND.', entities: ['SW1', 'net:BTN'] }),
};
function scripted() {
  const runs: string[] = [];
  const reviewer: Reviewer = ({ base, fault, scope }): Provider => {
    const key = `${fault ?? `clean:${base}`}|${scope}`;
    runs.push(key);
    const s = new ScriptedProvider([{ name: key, match: /./, steps: SCRIPT[key] ?? [] }]);
    return { id: 'scripted', label: 'scripted', step: async (r) => ({ ...(await s.step(r)), usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 } }) };
  };
  return { reviewer, runs };
}

describe('seeded faults (docs/design/seeded-faults.md)', () => {
  const faults = loadFaults();

  it('has twenty-six faults, six on a laid-out board, six on a two-board design, six missed by every check', () => {
    expect(faults.map((f) => f.id)).toEqual([
      'i2c-pullup-missing', 'cap-under-rated', 'regulator-input-over', 'boot-pin-loaded', 'mate-socket-reversed',
      'decoupling-missing', 'regulator-outputs-shorted', 'shutdown-pin-floating', 'led-net-typo', 'usb-dp-dm-swapped',
      'track-too-narrow', 'plane-split-cuts-vin', 'track-too-close', 'via-in-pad', 'led-off-board',
      'ldo-too-hot', 'strap-io8-pulled-down', 'swd-header-rotated', 'reset-button-off-header', 'connector-at-edge',
      'swd-header-mirrored', 'divider-sets-3v0', 'crystal-caps-mismatch', 'i2c-address-clash', 'button-to-rail',
      'input-cap-far',
    ]);
    expect(faults.filter((f) => f.expect.result === 'missed').map((f) => [f.id, f.expect.codes, f.expect.reviewer])).toEqual([
      ['swd-header-mirrored', [], undefined], ['divider-sets-3v0', [], 'found'], ['crystal-caps-mismatch', [], 'found'], ['i2c-address-clash', [], undefined], ['button-to-rail', [], 'found'],
      ['input-cap-far', [], undefined],
    ]);
    for (const id of ['mate-socket-reversed', 'led-net-typo', 'via-in-pad', 'led-off-board', 'reset-button-off-header', 'button-to-rail']) expect(faults.find((f) => f.id === id)!.base).toBe('two-board-stack.json');
    expect(faults.filter((f) => f.layout).map((f) => f.id)).toEqual(['track-too-narrow', 'plane-split-cuts-vin', 'track-too-close', 'via-in-pad', 'led-off-board', 'connector-at-edge']);
  });

  for (const fault of faults) {
    it(`${fault.id}: ${fault.expect.result} by a check${fault.expect.reviewer ? `, ${fault.expect.reviewer} by the scripted reviewer` : ''}`, async () => {
      const score = fault.expect.reviewer ? (await reviewFaults([fault], scripted().reviewer)).scores[0]! : scoreFault(fault);
      expect(score.check).toBe(fault.expect.result);
      expect(score.reviewer).toBe(fault.expect.reviewer ?? 'not run');
      if (fault.expect.result === 'missed') expect(fault.expect.why).toBeTruthy();
    });
  }

  // scores all twenty-six faults and the clean originals, the laid-out boards among them: about 2 s alone, past the
  // default 5 s when CI runs the other test files beside it
  it('lists the findings on the clean originals, and prints the table', () => {
    const clean = cleanFindings(faults);
    expect(clean.map((c) => c.base)).toEqual(['esp32c3-sensor.json', 'buck-12v.json', 'rp2040-qspi.json', 'two-board-stack.json', 'rs485-isolated.json', 'hbridge-5a.json', 'stm32-usb-swd.json',
      'buck-12v.json laid out', 'two-board-stack.json laid out',
    ]);
    // parts of these bases without a footprint, so in no BOM and not on the board: reported, counted, not failed on
    expect(clean.flatMap((c) => c.codes)).toEqual([
      'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM U3', 'DRC.NO_FOOTPRINT U1', 'DRC.NO_FOOTPRINT U3', 'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM Y1', 'DRC.NO_FOOTPRINT U1', 'DRC.NO_FOOTPRINT Y1',
      'XCHK.NOT_IN_BOM U1', 'DRC.NO_FOOTPRINT U1', 'XCHK.NOT_IN_BOM U1', 'XCHK.NOT_IN_BOM Y1', 'DRC.NO_FOOTPRINT U1', 'DRC.NO_FOOTPRINT Y1',
    ]);
    expect(faultTable(faults.map(scoreFault), clean)).toMatch(/found by a check: 20 of 26; by a reviewer: not run; missed: 6/);
  }, 60_000);

  it('reviews each clean original once and, after planting, only the scopes whose fingerprint changed', async () => {
    const { reviewer, runs } = scripted();
    const picked = faults.filter((f) => f.id === 'decoupling-missing' || f.id === 'led-net-typo');
    const { scores, clean } = await reviewFaults(picked, reviewer);
    expect(runs).toEqual([
      'clean:rs485-isolated.json|schematic:block:UART in and isolated transceiver', 'clean:rs485-isolated.json|schematic:block:Bus side', 'clean:rs485-isolated.json|datasheet:part:c_3',
      // the datasheet scope of its IC is reviewed too, and again after planting: its fingerprint changed
      'decoupling-missing|schematic:block:UART in and isolated transceiver', 'decoupling-missing|datasheet:part:c_3',
      'clean:two-board-stack.json|schematic:block:USB-C 5 V in and 3.3 V', 'clean:two-board-stack.json|schematic:block:MCU and stack header', 'clean:two-board-stack.json|schematic:block:LEDs and button', 'clean:two-board-stack.json|schematic:mate:m_v',
      // the 5 V block is on neither side of the typo: its record stays fresh
      'led-net-typo|schematic:block:MCU and stack header', 'led-net-typo|schematic:block:LEDs and button', 'led-net-typo|schematic:mate:m_v',
    ]);
    expect(clean).toMatchObject([{ base: 'rs485-isolated.json', findings: ['REV.SCHEMATIC R2'], scopes: 3, tokens: 5500 }, { base: 'two-board-stack.json', findings: [], scopes: 4, tokens: 4400 }]);
    expect(scores.map((s) => [s.id, s.check, s.reviewer])).toEqual([['decoupling-missing', 'found', 'missed'], ['led-net-typo', 'found', 'found']]);
    expect(scores[0]!.review).toMatchObject({ scopes: 2, findings: ['REV.SCHEMATIC U1'], tokens: 4400 });
    expect(scores[1]!.review).toMatchObject({ scopes: 3, findings: ['REV.SCHEMATIC net:LED_1,R4.1'], tokens: 5500 });
    expect(scores[1]!.new_codes).not.toContain('REV.SCHEMATIC'); // the check column counts checks only

    const table = faultTable(scores, cleanFindings(picked), clean);
    expect(table).toMatch(/^decoupling-missing\s+SEM.DECOUPLING\s+found\s+missed/m);
    expect(table).toMatch(/found by a check: 2 of 2; by a reviewer: 1 of 2; missed: 0/);
    expect(table).toContain('reviewer findings on the clean originals: 1');
    expect(table).toContain('rs485-isolated.json: REV.SCHEMATIC R2');
    expect(table).toMatch(/led-net-typo: 3 scopes, 5\.5k tokens, [\d.]+ s: REV.SCHEMATIC net:LED_1,R4.1/);
    expect(table).toMatch(/reviews: 12 scopes, 19\.8k tokens, [\d.]+ s in total/);
  });
});
