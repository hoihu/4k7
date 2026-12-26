/**
 * The schematic as KiCad 10 schematic files (`.kicad_sch`), read from the `SchematicView` the app draws
 * and the symbol library made from it (symbol.ts). See docs/design/kicad-export.md §4, step 6 of §8.
 *
 * A 4k7 sheet flows onto pages; a KiCad sheet is one page. Each page becomes a file of its own,
 * `<project>-<n>.kicad_sch` (n the page's number in 4k7), and the root sheet `<project>.kicad_sch` holds a
 * sheet symbol for each page, in order, and nothing else, also where there is one page. The root is page
 * 0, so every page keeps the number it has in 4k7.
 *
 * Units: the view is in mils, y down; the file in mm, y down, each page's own top-left corner at 0, 0.
 * The view's 100 mil grid is on KiCad's 50 mil grid.
 *
 * Connections: KiCad joins wires, pins and labels where their ends meet, not where an end touches the
 * middle of a wire, so a wire is cut where a point of its own net lies on it (another wire's end, a
 * pin, a label, a supply symbol) and at every junction. A wire passing over a point of another net
 * stays whole, as 4k7 has it. Net labels are global labels and supply symbols power symbols, both global
 * in KiCad, so a net joins across pages by its name as it does in 4k7. A net the view names nowhere (drawn
 * as wires only) gets a small global label of its name at one of its pins, so KiCad gives it 4k7's name,
 * the name the board file has, and does not make one up (`Net-(R1-Pad1)`). A supply symbol's stub and extra
 * stem (`stub`, `rise`) are wires; the power symbol starts where the app's standard stem does.
 *
 * Item order within a file is KiCad's own (by kind, then by UUID: SCH_IO_KICAD_SEXPR::Format), so a
 * file KiCad saves again differs little. Tokens are those of KiCad 10.0's writer (sch_io_kicad_sexpr.cpp,
 * tag 10.0.0); the version is SEXPR_SCHEMATIC_FILE_VERSION of eeschema/sch_file_versions.h.
 */
import type { Design, LabelView, PageView, PaperId, Point, Rect, SchematicView, SheetView, SymbolView } from '@4k7/schema';
import { PAPERS } from '@4k7/schema';
import { getBuiltinPart, packageOf } from '@4k7/parts';
import type { FabFile, FabStamp } from '../gerber.ts';
import { footprintName } from './footprint.ts';
import { type SList, type SNode, sym, write, yn } from './sexpr.ts';
import { effects, FONT, placementKey, supplyKey, textMm, type KicadSymbolLib } from './symbol.ts';
import { uuidsFor } from './uuid.ts';

/** The schematic file version of KiCad 10.0 (SEXPR_SCHEMATIC_FILE_VERSION in eeschema/sch_file_versions.h, tag 10.0.0). */
export const KICAD_SCHEMATIC_VERSION = 20260306;

const MM = 0.0254;
const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;
const mm = (v: number) => r6(v * MM);

/** Where a symbol of the view is in the KiCad project. */
export interface KicadSchematicSymbol {
  /** The page (4k7's number) and its file. */
  page: number;
  file: string;
  /** The UUID of the page's sheet symbol in the root sheet. */
  sheet: string;
  /** The placed symbol's UUID. */
  symbol: string;
  /** `/<sheet>/<symbol>`: the `path` a footprint on the board carries to be linked to this symbol. */
  path: string;
}

export interface KicadSchematicPage {
  number: number;
  name: string;
  file: string;
  /** The UUID of its sheet symbol in the root sheet (the first element of each path on it). */
  sheet: string;
}

export interface KicadSchematic {
  /** The root sheet first, then a file per page, in order. */
  files: FabFile[];
  root: { file: string; uuid: string };
  pages: KicadSchematicPage[];
  /** Each symbol of the view, by `placementKey` (component and unit letter). */
  symbols: Map<string, KicadSchematicSymbol>;
  /** Each component's path (its first unit's, as KiCad links a footprint to a symbol of several units). */
  paths: Map<string, string>;
}

export interface KicadSchematicOptions {
  stamp?: FabStamp;
  /** A component's footprint in the project (`4k7:<name>`), where the board names it; else `4k7:<package>`. */
  footprint?: (componentId: string) => string | undefined;
}

/* ---- pages ---- */

/** The page a point is on: the page that holds it, else the nearest (as the kernel's pageAt). */
function pageAt(pages: Rect[], p: Point): number {
  const inside = (r: Rect) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  const on = pages.findIndex(inside);
  if (on >= 0) return on;
  let best = 0;
  let dist = Infinity;
  pages.forEach((r, i) => {
    const d = Math.max(r.x - p.x, 0, p.x - r.x - r.w) + Math.max(r.y - p.y, 0, p.y - r.y - r.h);
    if (d < dist) (dist = d), (best = i);
  });
  return best;
}

const centre = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** KiCad's paper: the design's size where the page is no bigger, else a user size of the page (an oversized page). */
function paperNode(paper: PaperId, w: number, h: number): SList {
  const p = PAPERS[paper];
  return w <= p.w && h <= p.h ? ['paper', paper] : ['paper', 'User', mm(w), mm(h)];
}

interface Page {
  view: PageView;
  sheet: SheetView;
  symbols: SymbolView[];
  wires: { netId: string; a: Point; b: Point }[];
  junctions: Point[];
  noConnects: Point[];
  labels: LabelView[];
  blocks: NonNullable<SheetView['blocks']>;
}

/** Everything of the view by the page it is on. */
function pagesOf(view: SchematicView): Page[] {
  const out: Page[] = [];
  let n = 0;
  for (const sheet of view.sheets) {
    const views: PageView[] = sheet.pages.length ? sheet.pages : [{ number: n + 1, name: sheet.name, rect: { x: 0, y: 0, w: PAPERS[view.paper].w, h: PAPERS[view.paper].h } }];
    const pages: Page[] = views.map((v) => ({ view: v, sheet, symbols: [], wires: [], junctions: [], noConnects: [], labels: [], blocks: [] }));
    n = Math.max(n, ...views.map((v) => v.number));
    const rects = views.map((v) => v.rect);
    const of = (p: Point) => pages[pageAt(rects, p)]!;
    for (const s of sheet.symbols) of(centre(s.bbox)).symbols.push(s);
    for (const w of sheet.wires) {
      const pts: Point[] = [];
      for (let i = 0; i + 1 < w.pts.length; i += 2) pts.push({ x: w.pts[i]!, y: w.pts[i + 1]! });
      if (!pts.length) continue;
      const page = of(pts[0]!);
      for (let i = 0; i + 1 < pts.length; i++) if (pts[i]!.x !== pts[i + 1]!.x || pts[i]!.y !== pts[i + 1]!.y) page.wires.push({ netId: w.netId, a: pts[i]!, b: pts[i + 1]! });
    }
    for (const j of sheet.junctions) of(j).junctions.push(j);
    for (const p of sheet.noConnects) of(p).noConnects.push(p);
    for (const l of sheet.labels) of(l).labels.push(l);
    for (const b of sheet.blocks ?? []) of(centre(b.rect)).blocks.push(b);
    out.push(...pages);
  }
  return out;
}

/* ---- connections ---- */

const same = (a: Point, b: Point) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6;

/** Whether p lies on the segment a–b strictly between its ends. */
function within(p: Point, a: Point, b: Point): boolean {
  if (same(p, a) || same(p, b)) return false;
  const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (Math.abs(cross) / len > 1e-6) return false;
  const t = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (len * len);
  return t > 0 && t < 1;
}

/** Where a supply symbol starts: after its stub and its extra stem (wires), as the app draws it. */
function supplyWires(l: LabelView): { at: Point; wires: [Point, Point][] } {
  const sx = l.x + (l.stub === 'left' ? -1 : l.stub === 'right' ? 1 : 0) * (l.stubLen ?? 100);
  const s = l.dir === 'up' ? -1 : 1;
  const wires: [Point, Point][] = [];
  const corner = { x: sx, y: l.y };
  if (sx !== l.x) wires.push([{ x: l.x, y: l.y }, corner]);
  const at = { x: sx, y: l.y + s * (l.rise ?? 0) };
  if (!same(at, corner)) wires.push([corner, at]);
  return { at, wires };
}

/**
 * The wires of a page as KiCad's pieces: each cut where a point of its own net lies on it (an end of
 * another of its wires, a pin, a label, the start of a supply symbol) and at every junction.
 */
function pieces(wires: Page['wires'], points: { netId: string; p: Point }[], junctions: Point[]): { netId: string; a: Point; b: Point }[] {
  const out: { netId: string; a: Point; b: Point }[] = [];
  for (const w of wires) {
    const cuts = [...wires.filter((o) => o.netId === w.netId).flatMap((o) => [o.a, o.b]), ...points.filter((q) => q.netId === w.netId).map((q) => q.p), ...junctions].filter((p) => within(p, w.a, w.b));
    const len = (p: Point) => Math.hypot(p.x - w.a.x, p.y - w.a.y);
    const along = [w.a, ...cuts.sort((p, q) => len(p) - len(q)), w.b].filter((p, i, all) => i === 0 || !same(p, all[i - 1]!));
    for (let i = 0; i + 1 < along.length; i++) out.push({ netId: w.netId, a: along[i]!, b: along[i + 1]! });
  }
  return out;
}

/* ---- nets without a name in the view ---- */

const PIN_DIR = { left: 'left', right: 'right', top: 'up', bottom: 'down' } as const;

/**
 * A label for each net on a pin of the view that no net label or supply symbol names: at the first of
 * its pins (pages in order, symbols as the view lists them), pointing the way the pin does, by page
 * index. KiCad would otherwise name such a net after one of its pins, a name the board does not have
 * (docs/design/kicad-export.md §4, "Net names").
 */
function unnamedNetLabels(design: Pick<Design, 'components' | 'nets'>, view: SchematicView, pages: Page[]): Map<number, LabelView[]> {
  const named = new Set(view.sheets.flatMap((s) => s.labels.map((l) => l.netId)));
  const out = new Map<number, LabelView[]>();
  pages.forEach((page, i) => {
    for (const s of page.symbols) {
      const c = design.components[s.componentId];
      for (const pin of s.pins) {
        const net = c?.pins[pin.number];
        if (!net || named.has(net)) continue;
        named.add(net);
        out.set(i, [...(out.get(i) ?? []), { x: pin.x, y: pin.y, text: design.nets[net]?.name ?? net, netId: net, kind: 'net', dir: PIN_DIR[pin.side] }]);
      }
    }
  });
  return out;
}

/* ---- the files ---- */

/** KiCad's shape of a global label, from the way the signal goes at its pin; a label without one is passive. */
const SHAPES = { in: 'input', out: 'output', io: 'bidirectional' } as const;
/** A global label's angle: the way it points away from its connection point (on a wire: as to the right). */
const LABEL_ANGLES: Record<LabelView['dir'], number> = { right: 0, on: 0, up: 90, left: 180, down: 270 };
const H_OF = { start: 'left', middle: 'center', end: 'right' } as const;
/** Line width of a wire, a junction's diameter: 0 is KiCad's default. */
const STROKE_DEFAULT: SList = ['stroke', ['width', 0], ['type', sym('default')]];

function field(name: string, value: string, at: [number, number], eff: SList, hide = false): SList {
  return ['property', name, value, ['at', at[0], at[1], 0], ...(hide ? [['hide', yn(true)] as SList] : []), ['show_name', yn(false)], ['do_not_autoplace', yn(false)], eff];
}

const sortedByUuid = (items: SList[]) => items.sort((a, b) => {
  const ua = (a.find((x): x is SList => Array.isArray(x) && x[0] === 'uuid')?.[1] ?? '') as string;
  const ub = (b.find((x): x is SList => Array.isArray(x) && x[0] === 'uuid')?.[1] ?? '') as string;
  return ua < ub ? -1 : ua > ub ? 1 : 0;
});

/** The header of a schematic file. */
function header(uuid: string, paper: SList, title: string, stamp?: FabStamp): SNode[] {
  return [['version', KICAD_SCHEMATIC_VERSION], ['generator', '4k7'], ['generator_version', stamp?.version ?? 'unknown'], ['uuid', uuid], paper, ['title_block', ['title', title]]];
}

/** A sheet's name in KiCad: unique among its siblings and without the path separator. */
function sheetNames(pages: Page[]): string[] {
  const taken = new Set<string>();
  return pages.map((p) => {
    const base = (p.view.name || `Page ${p.view.number}`).replace(/\//g, '-');
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base} (${i})`;
    taken.add(name);
    return name;
  });
}

/** Sheet symbols on the root sheet (mm): a grid of boxes on the 50 mil grid. */
const SHEET_BOX = { w: 2400, h: 1200, gap: 600, margin: 1000 };

/**
 * The schematic as KiCad files: `view` what the app shows (for a design of several boards, the view
 * of one board's focus), `lib` its symbol library (`kicadSymbolLib(design, view)`), `project` the
 * project's name (the files are named after it and every UUID is derived from it). The same view gives
 * the same bytes.
 */
export function kicadSchematic(design: Pick<Design, 'components' | 'parts' | 'packageDefaults' | 'nets'>, view: SchematicView, lib: KicadSymbolLib, project: string, options: KicadSchematicOptions = {}): KicadSchematic {
  const uuid = uuidsFor(project);
  const { stamp } = options;
  const rootUuid = uuid('sch/root');
  const rootFile = `${project}.kicad_sch`;
  const pages = pagesOf(view);
  const names = sheetNames(pages);
  const libNodes = new Map(lib.symbols.map((s) => [s.name, s.node]));
  const cardOf = (id: string) => design.parts[id] ?? getBuiltinPart(id);

  const symbols = new Map<string, KicadSchematicSymbol>();
  const paths = new Map<string, { unit: number; path: string }>();
  const infos: KicadSchematicPage[] = pages.map((p, i) => ({ number: p.view.number, name: names[i]!, file: `${project}-${p.view.number}.kicad_sch`, sheet: uuid(`sch/sheet/${p.view.number}`) }));
  let power = 0;
  const files: FabFile[] = [];
  const unnamed = unnamedNetLabels(design, view, pages);

  pages.forEach((page, i) => {
    const info = infos[i]!;
    const r = page.view.rect;
    const at = (p: Point): [number, number] => [mm(p.x - r.x), mm(p.y - r.y)];
    const used = new Set<string>();
    const items = { junction: [] as SList[], no_connect: [] as SList[], wire: [] as SList[], rectangle: [] as SList[], text: [] as SList[], global_label: [] as SList[], symbol: [] as SList[] };
    const instances = (reference: string, unit: number): SList => ['instances', ['project', project, ['path', `/${rootUuid}/${info.sheet}`, ['reference', reference], ['unit', unit]]]];

    /* symbols */
    const points: { netId: string; p: Point }[] = [];
    for (const s of page.symbols) {
      const key = placementKey(s);
      const place = lib.placements.get(key);
      if (!place) continue;
      used.add(place.lib);
      const c = design.components[s.componentId];
      const card = c ? cardOf(c.part) : undefined;
      for (const pin of s.pins) {
        const net = c?.pins[pin.number];
        if (net) points.push({ netId: net, p: pin });
      }
      const id = uuid(`sch/symbol/${key}`);
      symbols.set(key, { page: info.number, file: info.file, sheet: info.sheet, symbol: id, path: `/${info.sheet}/${id}` });
      const first = paths.get(s.componentId);
      if (!first || place.unit < first.unit) paths.set(s.componentId, { unit: place.unit, path: `/${info.sheet}/${id}` });
      const pkg = card ? (packageOf(card, c?.params ?? {}, design.packageDefaults)?.name ?? card.package) : undefined;
      const footprint = options.footprint?.(s.componentId) ?? (pkg ? `4k7:${footprintName(pkg)}` : '');
      const excluded = !!c?.dnp || !!card?.padOnly;
      const hidden = effects(1.27, 'center', 'center');
      const extra: [string, string | undefined][] = [
        ['Manufacturer', card?.manufacturer],
        ['MPN', c?.params.mpn ?? card?.mpn],
        ['LCSC', c?.params.lcsc],
        ['Eurocircuits', c?.params.eurocircuits],
      ];
      items.symbol.push([
        'symbol',
        ['lib_id', `4k7:${place.lib}`],
        ['at', ...at(place.at), 0],
        ['unit', place.unit],
        ['body_style', 1],
        ['exclude_from_sim', yn(false)],
        ['in_bom', yn(!excluded)],
        ['on_board', yn(true)],
        ['in_pos_files', yn(!excluded)],
        ['dnp', yn(!!c?.dnp)],
        ['uuid', id],
        field('Reference', s.refdes, at(s.refPos), effects(textMm(FONT.ref), H_OF[s.refPos.anchor], 'bottom')),
        field('Value', s.value, at(s.valuePos), effects(textMm(FONT.value), H_OF[s.valuePos.anchor], 'bottom')),
        field('Footprint', footprint, at(place.at), hidden, true),
        field('Datasheet', card?.datasheet ?? '', at(place.at), hidden, true),
        field('Description', card?.description ?? '', at(place.at), hidden, true),
        ...extra.filter((e): e is [string, string] => !!e[1]).map(([name, v]) => field(name, v, at(place.at), hidden, true)),
        ...s.pins.map((p): SList => ['pin', p.number, ['uuid', uuid(`sch/symbol/${key}/pin/${p.number}`)]]),
        instances(s.refdes, place.unit),
      ]);
    }

    /* labels and supply symbols */
    const extraWires: Page['wires'] = [];
    page.labels.forEach((l, k) => {
      const id = uuid(`sch/page/${info.number}/label/${k}`);
      if (l.kind === 'net') {
        points.push({ netId: l.netId, p: l });
        const angle = LABEL_ANGLES[l.dir];
        items.global_label.push([
          'global_label',
          l.text,
          ['shape', sym(l.flow ? SHAPES[l.flow] : 'passive')],
          ['at', ...at(l), angle],
          ['fields_autoplaced', yn(true)],
          effects(textMm(72), angle >= 180 ? 'right' : 'left', 'center'),
          ['uuid', id],
        ]);
        return;
      }
      const name = lib.supplies.get(supplyKey(l));
      if (!name) return;
      used.add(name);
      const { at: start, wires } = supplyWires(l);
      points.push({ netId: l.netId, p: l }, { netId: l.netId, p: start });
      for (const [a, b] of wires) extraWires.push({ netId: l.netId, a, b });
      const ref = `#PWR${String(++power).padStart(4, '0')}`;
      const valueAt = l.kind === 'ground' ? { x: start.x, y: start.y + (l.dir === 'up' ? -250 : 250) } : { x: start.x, y: l.dir === 'up' ? start.y - 300 : start.y + 360 };
      items.symbol.push([
        'symbol',
        ['lib_id', `4k7:${name}`],
        ['at', ...at(start), 0],
        ['unit', 1],
        ['body_style', 1],
        ['exclude_from_sim', yn(false)],
        ['in_bom', yn(true)],
        ['on_board', yn(true)],
        ['in_pos_files', yn(true)],
        ['dnp', yn(false)],
        ['uuid', id],
        field('Reference', ref, at(start), effects(1.27, 'center', 'center'), true),
        field('Value', l.text, at(valueAt), effects(textMm(FONT.rail), 'center', 'bottom'), l.kind === 'ground'),
        field('Footprint', '', at(start), effects(1.27, 'center', 'center'), true),
        field('Datasheet', '', at(start), effects(1.27, 'center', 'center'), true),
        field('Description', `Power symbol: the net ${l.text}`, at(start), effects(1.27, 'center', 'center'), true),
        ['pin', '1', ['uuid', uuid(`sch/page/${info.number}/label/${k}/pin`)]],
        instances(ref, 1),
      ]);
    });

    /* the label of a net the view names nowhere, at one of its pins: small, pointing away from the symbol */
    for (const l of unnamed.get(i) ?? []) {
      const angle = LABEL_ANGLES[l.dir];
      items.global_label.push(['global_label', l.text, ['shape', sym('passive')], ['at', ...at(l), angle], ['fields_autoplaced', yn(true)], effects(textMm(50), angle >= 180 ? 'right' : 'left', 'center'), ['uuid', uuid(`sch/page/${info.number}/net/${l.netId}`)]]);
    }

    /* wires, junctions, no-connects */
    pieces([...page.wires, ...extraWires], points, page.junctions).forEach((w, k) => {
      items.wire.push(['wire', ['pts', ['xy', ...at(w.a)], ['xy', ...at(w.b)]], STROKE_DEFAULT, ['uuid', uuid(`sch/page/${info.number}/wire/${k}`)]]);
    });
    page.junctions.forEach((j, k) => items.junction.push(['junction', ['at', ...at(j)], ['diameter', 0], ['color', 0, 0, 0, 0], ['uuid', uuid(`sch/page/${info.number}/junction/${k}`)]]));
    page.noConnects.forEach((p, k) => items.no_connect.push(['no_connect', ['at', ...at(p)], ['uuid', uuid(`sch/page/${info.number}/nc/${k}`)]]));

    /* blocks: the frame and its title */
    page.blocks.forEach((b, k) => {
      items.rectangle.push(['rectangle', ['start', ...at(b.rect)], ['end', ...at({ x: b.rect.x + b.rect.w, y: b.rect.y + b.rect.h })], ['stroke', ['width', 0], ['type', sym('dash')]], ['fill', ['type', sym('none')]], ['uuid', uuid(`sch/page/${info.number}/block/${k}`)]]);
      items.text.push(['text', b.title.toUpperCase(), ['exclude_from_sim', yn(false)], ['at', ...at({ x: b.rect.x + 80, y: b.rect.y + 150 }), 0], effects(textMm(100), 'left', 'bottom'), ['uuid', uuid(`sch/page/${info.number}/block/${k}/title`)]]);
    });

    const libSymbols: SList = ['lib_symbols', ...[...used].sort().map((name): SList => {
      const [, , ...rest] = libNodes.get(name)!;
      return ['symbol', `4k7:${name}`, ...rest];
    })];
    const root: SList = [
      'kicad_sch',
      ...header(uuid(`sch/page/${info.number}`), paperNode(view.paper, r.w, r.h), info.name, stamp),
      libSymbols,
      // KiCad's order: by kind, then by UUID
      ...(['junction', 'no_connect', 'wire', 'rectangle', 'text', 'global_label', 'symbol'] as const).flatMap((kind) => sortedByUuid(items[kind])),
    ];
    files.push({ name: info.file, content: write(root) });
  });

  /* the root: a sheet symbol per page */
  const paper = PAPERS[view.paper];
  const cols = Math.max(1, Math.floor((paper.w - 2 * SHEET_BOX.margin + SHEET_BOX.gap) / (SHEET_BOX.w + SHEET_BOX.gap)));
  const rows = Math.ceil(infos.length / cols) || 1;
  const height = 2 * SHEET_BOX.margin + rows * (SHEET_BOX.h + SHEET_BOX.gap);
  const sheets = infos.map((p, i): SList => {
    const x = SHEET_BOX.margin + (i % cols) * (SHEET_BOX.w + SHEET_BOX.gap);
    const y = SHEET_BOX.margin + Math.floor(i / cols) * (SHEET_BOX.h + SHEET_BOX.gap);
    return [
      'sheet',
      ['at', mm(x), mm(y)],
      ['size', mm(SHEET_BOX.w), mm(SHEET_BOX.h)],
      ['exclude_from_sim', yn(false)],
      ['in_bom', yn(true)],
      ['on_board', yn(true)],
      ['dnp', yn(false)],
      ['fields_autoplaced', yn(true)],
      ['stroke', ['width', 0.1524], ['type', sym('solid')]],
      ['fill', ['color', 0, 0, 0, 0]],
      ['uuid', p.sheet],
      field('Sheetname', p.name, [mm(x), r6(mm(y) - 0.7116)], effects(1.27, 'left', 'bottom')),
      ['property', 'Sheetfile', p.file, ['at', mm(x), r6(mm(y + SHEET_BOX.h) + 0.5846), 0], ['show_name', yn(false)], ['do_not_autoplace', yn(false)], ['effects', ['font', ['size', 1.27, 1.27]], ['justify', sym('left'), sym('top')]]],
      ['instances', ['project', project, ['path', `/${rootUuid}`, ['page', String(p.number)]]]],
    ];
  });
  const rootNode: SList = [
    'kicad_sch',
    ...header(rootUuid, paperNode(view.paper, paper.w, height), project, stamp),
    ['lib_symbols'],
    ...sortedByUuid(sheets),
    ['sheet_instances', ['path', '/', ['page', '0']]],
    ['embedded_fonts', yn(false)],
  ];
  files.unshift({ name: rootFile, content: write(rootNode) });
  return { files, root: { file: rootFile, uuid: rootUuid }, pages: infos, symbols, paths: new Map([...paths].map(([k, v]) => [k, v.path])) };
}
