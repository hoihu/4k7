import { describe, expect, it } from 'vitest';
import { ReviewFinding, type Design } from '@4k7/schema';
import { checkFinding, type ReviewScope, type ReviewSeen } from '../src/review.ts';
import { buck, twoBoards } from './fixtures.ts';

// The boundary check of a reviewer's finding (docs/design/reviewers.md §2).

const ids = (d: Design, ...refs: string[]) => refs.map((r) => Object.values(d.components).find((c) => c.refdes === r)!.id);
const d = buck().draftDesign();
const supply: ReviewScope = { parts: ids(d, 'U1', 'C4', 'L1') };
const seen: ReviewSeen = {
  pages: [{ part: 'U1', page: 12 }],
  queries: [{ op: 'get_net', net: 'BOOT' }],
  calcs: [{ call: { fn: 'divider', args: { vout: 3.3, vref: 0.8 } }, result: { r_top: '31.6k' } }],
  pictures: [{ tool: 'get_schematic_image', input: { sheet: 'Main' } }],
};
const good = { severity: 'warning', message: 'The boot capacitor is 100 nF; the datasheet asks for 100 nF X7R.', entities: ['u1.boot', 'net:boot', 'C4'], evidence: [{ kind: 'datasheet', part: 'U1', page: 12 }] };
const check = (over: object, o: { scope?: ReviewScope; reported?: ReviewFinding[]; design?: Design } = {}) =>
  checkFinding(o.design ?? d, { ...good, ...over }, { code: 'REV.SCHEMATIC', scope: o.scope ?? supply, seen, reported: o.reported ?? [] });
const refused = (over: object, o: Parameters<typeof check>[1] = {}) => {
  const r = check(over, o);
  if (r.ok) throw new Error('accepted');
  return r.refusal;
};

describe('checkFinding', () => {
  it('accepts a finding and returns it normalised, with the run’s code', () => {
    const r = check({ message: '  ' + good.message + ' ' });
    expect(r).toEqual({ ok: true, finding: { code: 'REV.SCHEMATIC', ...good, entities: ['U1.BOOT', 'net:BOOT', 'C4'] } });
    expect(ReviewFinding.safeParse(r.ok && r.finding).success).toBe(true);
  });

  it('refuses what does not parse: an error severity, an empty or long message, no entities, no evidence', () => {
    for (const over of [{ severity: 'error' }, { message: ' ' }, { message: 'x'.repeat(401) }, { entities: [] }, { evidence: [] }]) expect(refused(over).code, JSON.stringify(over).slice(0, 40)).toBe('INVALID_OP');
  });

  it('refuses an unknown part, pin or net, with the closest names', () => {
    expect(refused({ entities: ['U9'] })).toMatchObject({ code: 'REF_UNKNOWN', message: expect.stringContaining('U9'), candidates: expect.arrayContaining(['U1']) });
    expect(refused({ entities: ['U1.FOO'] })).toMatchObject({ code: 'PIN_UNKNOWN', candidates: expect.arrayContaining(['U1.BOOT']) });
    expect(refused({ entities: ['net:BOTO'] })).toMatchObject({ code: 'NET_UNKNOWN', candidates: expect.arrayContaining(['BOOT']) });
    expect(refused({ entities: ['GND'] }).message).toContain('"net:GND"');
  });

  it('refuses a finding none of whose entities is in the scope, but takes one that also names a part outside it', () => {
    expect(refused({ entities: ['R1', 'R2'] })).toMatchObject({ code: 'OUT_OF_SCOPE', message: expect.stringContaining('U1, C4, L1') });
    expect(check({ entities: ['U1.VSNS', 'R1'] }).ok).toBe(true);
  });

  it('refuses evidence that does not resolve or was not seen', () => {
    const ev = (e: object) => refused({ evidence: [e] });
    expect(ev({ kind: 'datasheet', part: 'U7', page: 12 })).toMatchObject({ code: 'EVIDENCE_UNRESOLVED', message: expect.stringContaining('not a component') });
    expect(ev({ kind: 'datasheet', part: 'R1', page: 1 }).message).toContain('no datasheet');
    expect(ev({ kind: 'datasheet', part: 'U1', page: 3 }).message).toContain('read_datasheet');
    expect(ev({ kind: 'query', query: { op: 'nope' } }).code).toBe('INVALID_OP');
    expect(ev({ kind: 'query', query: { op: 'suggest_moves' } }).message).toContain('may not use');
    expect(ev({ kind: 'query', query: { op: 'get_net', net: 'SW' } }).message).toContain('did not run');
    expect(ev({ kind: 'calc', call: { fn: 'divider', args: { vout: 5, vref: 0.8 } } }).message).toContain('calc');
    expect(ev({ kind: 'picture', tool: 'get_board_image', input: {} }).message).toContain('not shown');
  });

  it('takes seen evidence, with the calc result the run got', () => {
    const evidence = [
      { kind: 'query', query: { op: 'get_net', net: 'BOOT' } },
      { kind: 'calc', call: { fn: 'divider', args: { vref: 0.8, vout: 3.3 } }, result: { r_top: 'made up' } },
      { kind: 'picture', tool: 'get_schematic_image', input: { sheet: 'Main' } },
    ];
    const r = check({ evidence });
    expect(r.ok && r.finding.evidence[1]).toEqual({ kind: 'calc', call: { fn: 'divider', args: { vref: 0.8, vout: 3.3 } }, result: { r_top: '31.6k' } });
  });

  it('refuses the same entities and message reported twice in a run', () => {
    const first = check({});
    if (!first.ok) throw new Error(first.refusal.message);
    expect(refused({ entities: ['C4', 'net:BOOT', 'U1.BOOT'] }, { reported: [first.finding] }).code).toBe('FINDING_REPEATED');
    expect(check({ message: 'Another point.' }, { reported: [first.finding] }).ok).toBe(true);
  });
});

describe('checkFinding on two boards', () => {
  const two = twoBoards().draftDesign();
  const led: ReviewScope = { parts: ids(two, 'J3', 'R4', 'D2') };
  const main: ReviewScope = { parts: ids(two, 'U1', 'J1', 'J2') };
  const opts = (scope: ReviewScope) => ({ design: two, scope });
  const onLed = { entities: ['D2.K', 'net:LED_A', 'R4'], evidence: [{ kind: 'picture', tool: 'get_schematic_image', input: { sheet: 'Main' } }] };

  it('accepts entities on the second board when its parts are the scope', () => {
    expect(check(onLed, opts(led)).ok).toBe(true);
  });

  it('refuses them when the scope is the other board’s', () => {
    expect(refused(onLed, opts(main)).code).toBe('OUT_OF_SCOPE');
  });
});
