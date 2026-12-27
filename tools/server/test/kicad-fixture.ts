import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskFiles, type KicadHost } from '../src/kicad.ts';

/**
 * A fake KiCad in a temp dir for the /api/kicad tests and the kicad_library tool's: read through the real
 * file system. See docs/design/kicad-import.md §3.
 */

export const MOD = '(footprint "R_0603" (layer "F.Cu") (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu")))';

/**
 * A KiCad 9 config dir whose fp-lib-table names one library, Lib, with R_0603 in it (and the `files` given,
 * name → text); with `symbols` (a .kicad_sym text) a sym-lib-table naming one symbol library, Mine, with it; a
 * file outside them. The temp dir is removed by a function pushed onto `cleanups`.
 */
export function fakeKicad(cleanups: (() => void)[], files: Record<string, string> = {}, symbols?: string): { host: KicadHost; root: string; pretty: string; symLib: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), '4k7-kicad-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cfg = join(root, 'cfg', '9.0');
  const pretty = join(root, 'libs', 'Lib.pretty');
  mkdirSync(cfg, { recursive: true });
  mkdirSync(pretty, { recursive: true });
  // KiCad writes the uri with forward slashes on every platform
  writeFileSync(join(cfg, 'fp-lib-table'), `(fp_lib_table (version 7)\n  (lib (name "Lib")(type "KiCad")(uri "${pretty.replace(/\\/g, '/')}")(options "")(descr "mine"))\n)\n`);
  writeFileSync(join(pretty, 'R_0603.kicad_mod'), MOD);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(pretty, name), text);
  const symLib = join(root, 'libs', 'Mine.kicad_sym');
  if (symbols !== undefined) {
    writeFileSync(join(cfg, 'sym-lib-table'), `(sym_lib_table (version 7)\n  (lib (name "Mine")(type "KiCad")(uri "${symLib.replace(/\\/g, '/')}")(options "")(descr "my symbols"))\n)\n`);
    writeFileSync(symLib, symbols);
  }
  const outside = join(root, 'secret.kicad_mod');
  writeFileSync(outside, '(footprint "SECRET")');
  return { host: { platform: process.platform, env: { KICAD_CONFIG_HOME: join(root, 'cfg') }, home: root, files: diskFiles }, root, pretty, symLib, outside };
}
