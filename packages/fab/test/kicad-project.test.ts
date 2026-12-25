/**
 * The KiCad export's planes and pours as zones, keep-outs as rule areas, the stack-up, silkscreen
 * graphics, and the project file with its rules and net classes (docs/design/kicad-export.md §3, step 3
 * of §8), on one board and on each board of a design of two. Nothing here runs KiCad (§9).
 */
import { describe, expect, it } from 'vitest';
import { focusBoard, Kernel } from '@4k7/kernel';
import { boardPolygon, boardStackup, type BoardView, type Design, type EditOp } from '@4k7/schema';
import { KICAD_ORIGIN, kicadBoard, kicadBoardFiles, type KicadNets } from '../src/index.ts';
import { child, children, read, type SList, type SNode, text } from '../src/kicad/sexpr.ts';
import { isPowerNet } from '../../kernel/src/doc.ts';
import { ownTrackWidth } from '../../kernel/src/boards.ts';
import { buck as buckFixture, twoBoards } from '../../kernel/test/fixtures.ts';

const O = KICAD_ORIGIN;

function ok(k: Kernel, ops: unknown[]) {
  const r = k.transact({ summary: 'test', ops: ops as EditOp[] });
  if (r.status !== 'ok') throw new Error(JSON.stringify(r).slice(0, 600));
  return r;
}

/** The nets' classes as the kernel knows them, for the board a design is focused on. */
function netsOf(d: Design): KicadNets {
  const nets = Object.values(d.nets);
  return { power: nets.filter(isPowerNet).map((n) => n.id), widths: Object.fromEntries(nets.flatMap((n) => (ownTrackWidth(d, n) ? [[n.id, ownTrackWidth(d, n)!.mm]] : []))) };
}

const layerOf = (l: SList) => child(l, 'layer')?.[1] as string | undefined;
const xy = (l: SList) => child(child(l, 'polygon') ?? l, 'pts')!.slice(1).map((p) => [(p as SList)[1] as number, (p as SList)[2] as number]);
const words = (l: SList | undefined) => (l ?? []).slice(1).filter((x) => !Array.isArray(x)).map((x) => text(x as SNode));
const area = (p: number[][]) => Math.abs(p.reduce((s, [x, y], i) => s + x! * p[(i + 1) % p.length]![1]! - p[(i + 1) % p.length]![0]! * y!, 0) / 2);
function uuids(l: SNode, out: string[] = []): string[] {
  if (!Array.isArray(l)) return out;
  if (l[0] === 'uuid') out.push(l[1] as string);
  for (const x of l) uuids(x, out);
  return out;
}

/** The buck on four layers: GND on In1.Cu, +12V on In2.Cu with +3V3 under U1 as an area plane, joined solid, its own spokes and clearance; placed, not routed. */
function buck4(): Kernel {
  const k = buckFixture();
  ok(k, [
    { op: 'set_board', layers: 4, width_mm: 40, height_mm: 30 },
    { op: 'set_plane', layer: 'In1.Cu', net: 'GND' },
    { op: 'set_plane', layer: 'In2.Cu', net: '+12V' },
    { op: 'set_plane', layer: 'In2.Cu', net: '+3V3', under: ['U1'] },
    { op: 'set_plane_style', layer: 'In2.Cu', net: '+3V3', thermal: false, clearance_mm: 0.4 },
    { op: 'set_plane_style', layer: 'In1.Cu', net: 'GND', spoke_mm: 0.5 },
  ]);
  return k;
}

describe('planes and pours as zones', () => {
  it('a zone per plane with its net, layer, outline, clearance and reliefs, the area plane above the plane round it, unfilled', () => {
    const b = buck4().board();
    const pcb = read(kicadBoard(b, 'buck4').pcb);
    const zones = children(pcb, 'zone');
    expect(zones.length).toBe(b.planes.length);
    expect(b.planes.map((p) => p.layer)).toEqual(expect.arrayContaining(['In1.Cu', 'In2.Cu']));
    const shifted = (poly: number[]) => Array.from({ length: poly.length / 2 }, (_, i) => [+(poly[2 * i]! + O).toFixed(6), +(poly[2 * i + 1]! + O).toFixed(6)]);
    b.planes.forEach((pl, i) => {
      const z = zones[i]!;
      const name = b.netNames[pl.netId]!;
      expect(child(z, 'net')![1]).toBe(name);
      expect(layerOf(z)).toBe(pl.layer);
      // the area's rectangle above the plane round it; a full plane the board's outline
      if (pl.area) {
        const [x0, y0, x1, y1] = pl.area;
        expect(xy(z)).toEqual(shifted([x0, y0, x1, y0, x1, y1, x0, y1]));
        expect(child(z, 'priority')![1]).toBe(1);
      } else {
        expect(xy(z)).toEqual(shifted(boardPolygon(b)));
        expect(child(z, 'priority')).toBeUndefined();
      }
      const connect = child(z, 'connect_pads')!;
      const fill = child(z, 'fill')!;
      if (name === '+3V3') {
        expect(words(connect)).toEqual(['yes']); // joined solid
        expect(child(connect, 'clearance')![1]).toBe(0.4);
      } else {
        expect(words(connect)).toEqual([]); // thermal reliefs (KiCad's default, written bare)
        expect(child(connect, 'clearance')![1]).toBe(b.rules.clearance);
      }
      expect(child(fill, 'thermal_bridge_width')![1]).toBe(name === 'GND' && pl.layer === 'In1.Cu' ? 0.5 : Math.min(0.4, Math.max(0.3, b.rules.track)));
      expect(child(fill, 'thermal_gap')![1]).toBe(Math.max(child(connect, 'clearance')![1] as number, 0.25));
      expect(words(fill)).toEqual([]); // not filled: KiCad fills it
      expect(child(z, 'filled_polygon')).toBeUndefined();
      expect(child(z, 'keepout')).toBeUndefined();
    });
    // after the tracks and vias, before the end
    const heads = pcb.slice(1).map((x) => (x as SList)[0]);
    expect(heads.indexOf('zone')).toBeGreaterThan(heads.lastIndexOf('footprint'));
    expect(heads.at(-1)).toBe('embedded_fonts');
  });

  it('the pour of a two-layer board on its outline, rounded corners and all', () => {
    const k = buckFixture();
    ok(k, [{ op: 'set_board', width_mm: 40, height_mm: 30, corner_radius_mm: 2 }]);
    const b = k.board();
    const zones = children(read(kicadBoard(b, 'buck2').pcb), 'zone');
    expect(zones.map((z) => [child(z, 'net')![1], layerOf(z)])).toEqual(b.planes.map((p) => [b.netNames[p.netId], p.layer]));
    expect(xy(zones[0]!).length).toBe(boardPolygon(b).length / 2);
  });
});

describe('keep-outs as rule areas', () => {
  it('a zone without a net, on the keep-out\'s copper layers, forbidding what it forbids', () => {
    const k = buck4();
    ok(k, [
      { op: 'add_keepout', name: 'antenna', rect: { x_mm: 30, y_mm: 2, width_mm: 8, height_mm: 6 }, forbid: ['tracks', 'vias', 'pours', 'parts'] },
      { op: 'add_keepout', rect: { x_mm: 2, y_mm: 20, width_mm: 4, height_mm: 4 }, layers: ['F.Cu'], forbid: ['vias'] },
      { op: 'add_keepout', rect: { x_mm: 10, y_mm: 20, width_mm: 4, height_mm: 4 }, layers: ['In1.Cu', 'B.Cu'], forbid: ['pours', 'tracks'] },
    ]);
    const b = k.board();
    const zones = children(read(kicadBoard(b, 'ko').pcb), 'zone').filter((z) => child(z, 'keepout'));
    expect(zones.length).toBe(3);
    const flags = (z: SList) => Object.fromEntries(child(z, 'keepout')!.slice(1).map((f) => [(f as SList)[0], text((f as SList)[1]!)]));
    const N = 'not_allowed';
    const A = 'allowed';
    zones.forEach((z, i) => {
      const ko = b.keepouts[i]!;
      expect(child(z, 'net')).toBeUndefined();
      expect(child(z, 'name')![1]).toBe(ko.name ? `${ko.id} ${ko.name}` : ko.id);
      expect(xy(z)).toEqual(Array.from({ length: ko.poly.length / 2 }, (_, j) => [ko.poly[2 * j]! + O, ko.poly[2 * j + 1]! + O]));
    });
    expect(child(zones[0]!, 'layers')!.slice(1)).toEqual(['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu']);
    expect(flags(zones[0]!)).toEqual({ tracks: N, vias: N, pads: A, copperpour: N, footprints: N });
    expect(layerOf(zones[1]!)).toBe('F.Cu');
    expect(flags(zones[1]!)).toEqual({ tracks: A, vias: N, pads: A, copperpour: A, footprints: A });
    expect(child(zones[2]!, 'layers')!.slice(1)).toEqual(['In1.Cu', 'B.Cu']);
    expect(flags(zones[2]!)).toEqual({ tracks: N, vias: A, pads: A, copperpour: N, footprints: A });
  });
});

describe('the stack-up', () => {
  const layersOf = (pcb: SList) => children(child(child(pcb, 'setup')!, 'stackup')!, 'layer');

  it('the default two layers: mask, copper, the core and its εr; the board thickness KiCad adds up from it', () => {
    const k = buckFixture();
    const b = k.board();
    const s = boardStackup({ layers: 2 });
    const pcb = read(kicadBoard(b, 'buck').pcb);
    const layers = layersOf(pcb);
    expect(layers.map((l) => l[1])).toEqual(['F.SilkS', 'F.Paste', 'F.Mask', 'F.Cu', 'dielectric 1', 'B.Cu', 'B.Mask', 'B.Paste', 'B.SilkS']);
    const of = (name: string) => layers.find((l) => l[1] === name)!;
    expect(child(of('F.Cu'), 'thickness')![1]).toBe(s.copper[0]);
    expect(child(of('dielectric 1'), 'type')![1]).toBe('core');
    expect(child(of('dielectric 1'), 'thickness')![1]).toBe(s.dielectric[0]!.mm);
    expect(child(of('dielectric 1'), 'epsilon_r')![1]).toBe(s.dielectric[0]!.er);
    expect(child(of('F.Mask'), 'thickness')![1]).toBe(s.mask!.overCopper);
    expect(child(of('B.Mask'), 'epsilon_r')![1]).toBe(s.mask!.er);
    // the setup starts with it, as KiCad writes it
    expect((child(pcb, 'setup')![1] as SList)[0]).toBe('stackup');
    const sum = layers.reduce((t, l) => t + ((child(l, 'thickness')?.[1] as number | undefined) ?? 0), 0);
    expect(child(child(pcb, 'general')!, 'thickness')![1]).toBeCloseTo(sum, 6);
  });

  it('a stack-up set on four layers: prepreg, core, prepreg and inner copper as ordered', () => {
    const k = buck4();
    ok(k, [{ op: 'set_stackup', preset: 'JLC04161H-3313' }]);
    const b = k.board();
    const s = boardStackup({ layers: 4, ...(b.stackup ? { stackup: b.stackup } : {}) });
    expect(s.name).toBe('JLC04161H-3313');
    const layers = layersOf(read(kicadBoard(b, 'buck4').pcb));
    expect(layers.map((l) => l[1])).toEqual(['F.SilkS', 'F.Paste', 'F.Mask', 'F.Cu', 'dielectric 1', 'In1.Cu', 'dielectric 2', 'In2.Cu', 'dielectric 3', 'B.Cu', 'B.Mask', 'B.Paste', 'B.SilkS']);
    const copper = layers.filter((l) => child(l, 'type')![1] === 'copper');
    expect(copper.map((l) => child(l, 'thickness')![1])).toEqual(s.copper);
    const dielectric = layers.filter((l) => String(l[1]).startsWith('dielectric'));
    expect(dielectric.map((l) => [child(l, 'type')![1], child(l, 'thickness')![1], child(l, 'epsilon_r')![1]])).toEqual(s.dielectric.map((d) => [/prepreg/.test(d.what ?? '') ? 'prepreg' : 'core', d.mm, d.er]));
    const pcb = read(kicadBoard(b, 'buck4').pcb);
    const total = s.copper.reduce((a, v) => a + v, 0) + s.dielectric.reduce((a, d) => a + d.mm, 0) + 2 * s.mask!.overCopper;
    expect(child(child(pcb, 'general')!, 'thickness')![1]).toBeCloseTo(total, 6);
  });
});

describe('silkscreen graphics', () => {
  /** A 6 mm square with a 2 mm square hole in the middle. */
  const ring = 'M0 0 H6 V6 H0 Z M2 2 V4 H4 V2 Z';

  it('a filled graphic as one filled gr_poly per figure of ink, its hole joined in, on its side\'s silkscreen', () => {
    const k = buckFixture();
    ok(k, [
      { op: 'set_board', width_mm: 40, height_mm: 30 },
      { op: 'add_graphic', svg_path: ring, width_mm: 6, x_mm: 10, y_mm: 10, side: 'bottom', name: 'logo' },
      { op: 'add_graphic', svg_path: ring, width_mm: 6, x_mm: 30, y_mm: 20, mode: 'outline', line_mm: 0.2 },
    ]);
    const b = k.board();
    const polys = children(read(kicadBoard(b, 'logo').pcb), 'gr_poly').filter((g) => layerOf(g)?.endsWith('.SilkS'));
    const [filled, ...outline] = polys;
    // filled: one outline of ink with the hole cut in, 36 − 4 mm², on the bottom
    expect(layerOf(filled!)).toBe('B.SilkS');
    expect(text(child(filled!, 'fill')![1]!)).toBe('yes');
    expect(area(xy(filled!))).toBeCloseTo(36 - 4, 6);
    const g = b.graphics[0]!;
    const pts = xy(filled!);
    expect(Math.min(...pts.map((p) => p[0]!))).toBeCloseTo(g.bounds[0] + O, 6);
    expect(Math.min(...pts.map((p) => p[1]!))).toBeCloseTo(g.bounds[1] + O, 6);
    expect(Math.max(...pts.map((p) => p[0]!))).toBeCloseTo(g.bounds[2] + O, 6);
    // outlined: each figure a closed line of the graphic's width, unfilled, on the top
    expect(outline.length).toBe(2);
    for (const o of outline) {
      expect(layerOf(o)).toBe('F.SilkS');
      expect(text(child(o, 'fill')![1]!)).toBe('no');
      expect(child(child(o, 'stroke')!, 'width')![1]).toBe(0.2);
    }
    expect(outline.map((o) => area(xy(o)))).toEqual([expect.closeTo(36, 6), expect.closeTo(4, 6)]);
  });
});

describe('the project file', () => {
  /** The USB board of the impedance tests, with a fab profile, a pair at 90 Ω, a line at 50 Ω and a net 0.8 mm wide. */
  function usb() {
    const k = new Kernel();
    ok(k, [
      { op: 'add_part', part: 'generic:CONN_1x4', refdes: 'J1' },
      { op: 'add_part', part: 'generic:CONN_1x4', refdes: 'J2' },
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J3' },
      { op: 'add_part', part: 'generic:CONN_1x2', refdes: 'J4' },
      { op: 'connect', pins: ['J1.1', 'J2.1'], net: 'VBUS' },
      { op: 'connect', pins: ['J1.2', 'J2.2'], net: 'USB_DP' },
      { op: 'connect', pins: ['J1.3', 'J2.3'], net: 'USB_DN' },
      { op: 'connect', pins: ['J1.4', 'J2.4', 'J3.2', 'J4.2'], net: 'GND' },
      { op: 'connect', pins: ['J3.1', 'J4.1'], net: 'RF' },
      { op: 'set_net', net: 'VBUS', voltage: 5, external: true, track_mm: 0.8 },
      { op: 'set_board', layers: 4, width_mm: 40, height_mm: 30, clearance_mm: 0.15, track_mm: 0.2, edge_clearance_mm: 0.4 },
      { op: 'set_fab_profile', preset: 'jlcpcb' },
      { op: 'place', ref: 'J1', x_mm: 6, y_mm: 10, rot: 0, lock: true },
      { op: 'place', ref: 'J2', x_mm: 34, y_mm: 10, rot: 0, lock: true },
      { op: 'place', ref: 'J3', x_mm: 6, y_mm: 24, rot: 0, lock: true },
      { op: 'place', ref: 'J4', x_mm: 34, y_mm: 24, rot: 0, lock: true },
      { op: 'set_impedance', nets: ['USB_DP', 'USB_DN'], ohms: 90, label: 'USB 2.0' },
      { op: 'set_impedance', nets: ['RF'], ohms: 50 },
    ]);
    return k;
  }

  it('is KiCad 10\'s JSON with the board\'s rules, the fab\'s limits, and a net class for each width and impedance', () => {
    const k = usb();
    const b = k.board();
    const files = kicadBoardFiles(b, 'usb', { version: '0.6.1' }, netsOf(k.draftDesign()));
    expect(files.map((f) => f.name).slice(0, 3)).toEqual(['usb.kicad_pro', 'usb.kicad_pcb', 'fp-lib-table']);
    const text = files[0]!.content;
    const pro = JSON.parse(text);
    // keys in order, two spaces, a line break at the end, as KiCad saves it
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.split('\n')[1]).toBe('  "board": {');
    expect(pro.meta).toEqual({ filename: 'usb.kicad_pro', version: 3 });

    const l = b.fab!.limits;
    const r = b.rules;
    const rules = pro.board.design_settings.rules;
    expect(rules.min_clearance).toBe(l.clearance);
    expect(rules.min_track_width).toBe(l.track);
    expect(rules.min_via_diameter).toBe(l.viaPad);
    expect(rules.min_through_hole_diameter).toBe(Math.min(l.viaDrill!, l.pthDrill!));
    expect(rules.min_via_annular_width).toBe(l.viaRing);
    expect(rules.min_hole_to_hole).toBe(l.holeToHole);
    expect(rules.min_copper_edge_clearance).toBe(Math.max(r.edgeClearance, l.copperToEdge ?? 0));
    expect(r.edgeClearance).toBe(0.4);
    expect(pro.board.design_settings.via_dimensions[1]).toEqual({ diameter: r.viaPad, drill: r.viaDrill });

    const classes = Object.fromEntries(pro.net_settings.classes.map((c: { name: string }) => [c.name, c]));
    const of = (net: string) => pro.net_settings.netclass_patterns.find((p: { pattern: string }) => p.pattern === net)?.netclass;
    expect(classes.Default).toMatchObject({ clearance: 0.15, track_width: 0.2, via_diameter: r.viaPad, via_drill: r.viaDrill, priority: 2147483647 });
    expect(classes.Power).toMatchObject({ track_width: r.powerTrack });
    expect(of('GND')).toBe('Power');
    // VBUS has a width of its own
    expect(of('VBUS')).toBe('Track_0.8mm');
    expect(classes['Track_0.8mm']).toMatchObject({ track_width: 0.8, clearance: 0.15 });
    // the pair: its width and gap on its first layer; the line: its width
    const [pair, line] = b.impedance!;
    expect(pair!.pair).toBe(true);
    const cp = classes[`${pair!.id}_90ohm`];
    expect(cp).toMatchObject({ track_width: pair!.layers[0]!.width, diff_pair_width: pair!.layers[0]!.width, diff_pair_gap: pair!.layers[0]!.gap });
    expect([of('USB_DP'), of('USB_DN')]).toEqual([cp.name, cp.name]);
    expect(pro.board.design_settings.diff_pair_dimensions[1]).toMatchObject({ width: pair!.layers[0]!.width, gap: pair!.layers[0]!.gap });
    const cl = classes[`${line!.id}_50ohm`];
    expect(cl).toMatchObject({ track_width: line!.layers[0]!.width });
    expect(of('RF')).toBe(cl.name);
    // the classes before Default, in order of priority; every net of the board in one class at most
    expect(pro.net_settings.classes.map((c: { priority: number }) => c.priority)).toEqual([0, 1, 2, 3, 2147483647]);
    const pats = pro.net_settings.netclass_patterns.map((p: { pattern: string }) => p.pattern);
    expect(new Set(pats).size).toBe(pats.length);
    expect(pats.every((p: string) => Object.values(b.netNames).includes(p))).toBe(true);
  });

  it('without a fab profile, the board\'s own rules are the minimums; without the nets, every net is Default', () => {
    const k = buckFixture();
    const b = k.board();
    const pro = JSON.parse(kicadBoardFiles(b, 'buck')[0]!.content);
    expect(b.fab).toBeUndefined();
    const rules = pro.board.design_settings.rules;
    expect(rules).toMatchObject({ min_clearance: b.rules.clearance, min_track_width: b.rules.track, min_via_diameter: b.rules.viaPad, min_through_hole_diameter: b.rules.viaDrill, min_copper_edge_clearance: b.rules.edgeClearance });
    expect(rules.min_hole_to_hole).toBeUndefined();
    expect(pro.net_settings.netclass_patterns).toEqual([]);
    // with them: the supplies and ground are Power, the rest Default
    const withNets = JSON.parse(kicadBoardFiles(b, 'buck', undefined, netsOf(k.draftDesign()))[0]!.content);
    expect(withNets.net_settings.netclass_patterns.map((p: { pattern: string; netclass: string }) => `${p.pattern} ${p.netclass}`)).toEqual(['+12V Power', '+3V3 Power', 'GND Power']);
  });
});

describe('a design of two boards', () => {
  it('each board, from its focus, as a project of its own: board and project files, its own deterministic uuids', () => {
    const k = twoBoards();
    const d = k.draftDesign();
    const ids = { b_1: 'buck-Main', b_2: 'buck-LED_board' };
    const ok2 = (k2: Kernel) => ok(k2, [{ op: 'add_graphic', board: 'LED board', svg_path: 'M0 0 H4 V4 H0 Z', width_mm: 4, x_mm: 5, y_mm: 5 }, { op: 'add_keepout', board: 'LED board', rect: { x_mm: 1, y_mm: 1, width_mm: 3, height_mm: 3 }, forbid: ['vias'] }]);
    ok2(k);
    const exported = (kk: Kernel) => Object.entries(ids).map(([id, name]) => {
      const b: BoardView = kk.board({}, id);
      return { b, files: kicadBoardFiles(b, name, { version: '0.6.1' }, netsOf(focusBoard(kk.draftDesign(), id))) };
    });
    const [main, led] = exported(k);
    expect(Object.keys(d.boards ?? {})).toEqual(['b_1', 'b_2']);
    // each project holds its board's parts and nets only
    const pcbOf = (x: typeof main) => read(x!.files.find((f) => f.name.endsWith('.kicad_pcb'))!.content);
    const refs = (x: typeof main) => children(pcbOf(x), 'footprint').map((f) => children(f, 'property').find((p) => p[1] === 'Reference')![2]);
    expect(refs(led)).toEqual(expect.arrayContaining(['J3', 'R4', 'D2']));
    expect(refs(led)).not.toContain('U1');
    expect(refs(main)).toContain('U1');
    // the LED board's graphic and keep-out on it alone
    expect(children(pcbOf(led), 'gr_poly').some((g) => layerOf(g) === 'F.SilkS')).toBe(true);
    expect(children(pcbOf(main), 'gr_poly').some((g) => layerOf(g) === 'F.SilkS')).toBe(false);
    expect(children(pcbOf(led), 'zone').filter((z) => child(z, 'keepout')).length).toBe(1);
    expect(children(pcbOf(main), 'zone').filter((z) => child(z, 'keepout')).length).toBe(0);
    // the project files: valid, named for their board, the LED board's nets only
    for (const [x, name] of [[main, ids.b_1], [led, ids.b_2]] as const) {
      const pro = JSON.parse(x!.files[0]!.content);
      expect(pro.meta.filename).toBe(`${name}.kicad_pro`);
      for (const p of pro.net_settings.netclass_patterns) expect(Object.values(x!.b.netNames)).toContain(p.pattern);
    }
    expect(JSON.parse(led!.files[0]!.content).net_settings.netclass_patterns.map((p: { pattern: string }) => p.pattern)).toEqual(['+3V3', 'GND']);
    // every uuid once in each board, none shared between the two
    const a = uuids(pcbOf(main));
    const c = uuids(pcbOf(led));
    expect(new Set(a).size).toBe(a.length);
    expect(new Set(c).size).toBe(c.length);
    expect(a.filter((u) => c.includes(u))).toEqual([]);
    // the same bytes from the design built again
    const again = twoBoards();
    ok2(again);
    expect(exported(again).map((x) => x.files)).toEqual([main!.files, led!.files]);
  });
});

it('every zone and graphic has a uuid of its own, and the files are the same bytes twice', () => {
  const k = buck4();
  ok(k, [{ op: 'add_keepout', rect: { x_mm: 2, y_mm: 20, width_mm: 4, height_mm: 4 }, forbid: ['vias'] }, { op: 'add_graphic', svg_path: 'M0 0 H6 V6 H0 Z M2 2 V4 H4 V2 Z', width_mm: 6, x_mm: 30, y_mm: 20 }]);
  const b = k.board();
  const once = kicadBoardFiles(b, 'buck4', { version: '0.6.1' }, netsOf(k.draftDesign()));
  const all = uuids(read(once[1]!.content));
  expect(new Set(all).size).toBe(all.length);
  expect(kicadBoardFiles(b, 'buck4', { version: '0.6.1' }, netsOf(k.draftDesign()))).toEqual(once);
  expect(all.length).toBeGreaterThan(0);
});
