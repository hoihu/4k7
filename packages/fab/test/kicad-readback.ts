/**
 * The nets of an exported KiCad schematic read back from its files alone, as KiCad joins things (the
 * tests of docs/design/kicad-export.md §5).
 */
import type { FabFile } from '../src/index.ts';
import { child, children, read } from '../src/kicad/sexpr.ts';

/**
 * The nets of an exported schematic, rebuilt from its files as KiCad joins things: wire pieces, pins and
 * power symbols' pins where their ends meet (on one page), global labels and power symbols by their
 * name across pages. Each net as its sorted pins (`R1.2`), and the names of the global ones.
 */
export function readBack(files: FabFile[], rootFile: string): { pins: string[]; names: string[] }[] {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  const join = (a: string, b: string) => {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parent.set(x, y);
  };
  const pinsAt = new Map<string, string>();
  const names = new Set<string>();
  const fileOf = (name: string) => read(files.find((f) => f.name === name)!.content);
  const root = fileOf(rootFile);
  for (const sheet of children(root, 'sheet')) {
    const file = children(sheet, 'property').find((p) => p[1] === 'Sheetfile')![2] as string;
    const page = fileOf(file);
    const key = (x: number, y: number) => `${file}|${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
    const lib = new Map(children(child(page, 'lib_symbols')!, 'symbol').map((n) => [n[1] as string, n]));
    for (const w of children(page, 'wire')) {
      const [a, b] = children(child(w, 'pts')!, 'xy');
      join(key(a![1] as number, a![2] as number), key(b![1] as number, b![2] as number));
    }
    for (const l of children(page, 'global_label')) {
      const at = child(l, 'at')!;
      names.add(l[1] as string);
      join(key(at[1] as number, at[2] as number), `net:${l[1] as string}`);
    }
    for (const sym of children(page, 'symbol')) {
      const libId = child(sym, 'lib_id')![1] as string;
      const node = lib.get(libId)!;
      const base = libId.replace(/^4k7:/, '');
      const unit = child(sym, 'unit')![1] as number;
      const [, x, y] = child(sym, 'at')! as [string, number, number];
      const pins = children(node, 'symbol')
        .filter((u) => u[1] === `${base}_0_1` || u[1] === `${base}_${unit}_1`)
        .flatMap((u) => children(u, 'pin'));
      const power = !!child(node, 'power');
      const value = children(sym, 'property').find((p) => p[1] === 'Value')![2] as string;
      const ref = child(child(child(child(sym, 'instances')!, 'project')!, 'path')!, 'reference')![1] as string;
      for (const p of pins) {
        const at = child(p, 'at')!;
        // KiCad negates the library's y when it places a symbol
        const k = key(x + (at[1] as number), y - (at[2] as number));
        if (power) {
          names.add(value);
          join(k, `net:${value}`);
        } else {
          const id = `pin:${ref}.${child(p, 'number')![1] as string}`;
          pinsAt.set(id, ref);
          join(id, k);
        }
      }
    }
  }
  const nets = new Map<string, { pins: string[]; names: string[] }>();
  const net = (k: string) => nets.get(find(k)) ?? nets.set(find(k), { pins: [], names: [] }).get(find(k))!;
  for (const id of pinsAt.keys()) net(id).pins.push(id.slice(4));
  for (const n of names) net(`net:${n}`).names.push(n);
  return [...nets.values()].map((n) => ({ pins: n.pins.sort(), names: n.names.sort() }));
}

