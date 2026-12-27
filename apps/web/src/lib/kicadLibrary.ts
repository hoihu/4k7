/**
 * The kicad_library agent tool: the user's KiCad footprint libraries as the 4k7 server finds them (libraries),
 * a search over their footprints (search), and one footprint's pads with, given a component or part, the
 * check use_kicad_footprint would run (show). It never changes the design. See docs/design/kicad-import.md §3.
 */
import { KicadLibraryInput, r3, type Design } from '@4k7/schema';
import { parseKicadMod, type ParsedKicadMod } from '@4k7/parts';
import { kicadFootprintVerdict } from '@4k7/kernel';
import type { ToolOutcome } from '@4k7/agent';

/** What the server answers (tools/server/src/kicad.ts), as far as the tool reads it. */
interface Libraries {
  version: string | null;
  configDir: string | null;
  libraries: { name: string; kind: string; path: string; descr: string; from: string }[];
  skipped: { name: string; kind: string; uri: string; reason: string; from: string }[];
  errors: string[];
}
export interface KicadSearchResult {
  query: string;
  footprints: { id: string }[];
  total: number;
  libraries: number;
}
type FootprintFile = { text: string } | { error: string; candidates?: string[] };

/** How the tool reaches the server and the design (the app's; a test's). Null from the server: an older one. */
export interface KicadLibraryPort {
  /** Whether the 4k7 server is connected. */
  connected(): boolean;
  libraries(): Promise<unknown>;
  search(text: string, limit: number): Promise<unknown>;
  footprint(id: string): Promise<FootprintFile | null>;
  /** The design as the agent sees it (the working copy); only read. */
  design(): Promise<Design>;
}

export const KICAD_NO_SERVER =
  'The KiCad libraries are read by the 4k7 server, which is not connected: connect the server (start 4k7 on this computer), or pass the .kicad_mod file to design_edit use_kicad_footprint as text.';
const OLD_SERVER = 'This 4k7 server does not read KiCad libraries: update it.';

/** Pads listed one by one up to this many; a bigger footprint is summed up. */
const MAX_PADS = 40;

export async function kicadLibraryTool(input: unknown, port: KicadLibraryPort): Promise<ToolOutcome> {
  const parsed = KicadLibraryInput.safeParse(input);
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return { content: `Invalid kicad_library input: ${why}`, isError: true, label: 'kicad', detail: 'invalid input' };
  }
  const a = parsed.data;
  const label = `kicad · ${a.action}${a.action === 'search' ? ` "${a.text}"` : a.action === 'show' ? ` ${a.footprint}${a.against ? ` against ${a.against}` : ''}` : ''}`;
  const fail = (content: string, detail = content): ToolOutcome => ({ content, isError: true, label, detail: detail.slice(0, 120) });
  if (!port.connected()) return fail(KICAD_NO_SERVER, 'the 4k7 server is not connected');
  try {
    if (a.action === 'libraries') {
      const l = (await port.libraries()) as Libraries | null;
      if (!l) return fail(OLD_SERVER);
      const fp = l.libraries.filter((x) => x.kind === 'footprint');
      const skipped = l.skipped.filter((x) => x.kind === 'footprint');
      const lines = [
        l.version ? `KiCad ${l.version}, settings in ${l.configDir}.` : 'No KiCad settings found; stock libraries only.',
        `${fp.length} footprint librar${fp.length === 1 ? 'y' : 'ies'}:`,
        ...fp.map((x) => `- ${x.name}${x.descr ? ` (${x.descr})` : ''} · ${x.path} · from ${x.from}`),
        ...(skipped.length ? [`Skipped ${skipped.length}:`, ...skipped.map((x) => `- ${x.name} · ${x.uri} · ${x.reason}`)] : []),
        ...(l.errors.length ? ['Not read:', ...l.errors.map((e) => `- ${e}`)] : []),
      ];
      return { content: lines.join('\n'), isError: false, label, detail: `${fp.length} footprint librar${fp.length === 1 ? 'y' : 'ies'}${skipped.length ? `, ${skipped.length} skipped` : ''}` };
    }
    if (a.action === 'search') {
      const r = (await port.search(a.text, a.limit)) as KicadSearchResult | { error: string } | null;
      if (!r) return fail(OLD_SERVER);
      if ('error' in r) return fail(r.error);
      if (!r.footprints.length) {
        return { content: `No footprint of the ${r.libraries} KiCad librar${r.libraries === 1 ? 'y' : 'ies'} found holds every word of "${r.query}". Try fewer or other words (the package name as KiCad writes it, e.g. "SOIC-8", "SOT-23-5", "QFN-32 5x5").`, isError: false, label, detail: 'none' };
      }
      const more = r.total > r.footprints.length ? ` (${r.total} match; the first ${r.footprints.length} here: give more words or a higher limit)` : '';
      const lines = [`${r.footprints.length} KiCad footprint(s) for "${r.query}"${more}:`, ...r.footprints.map((f) => `- ${f.id}`), 'Look at one with kicad_library show (against the component to check it), then take it with design_edit use_kicad_footprint footprint: "<lib id>".'];
      return { content: lines.join('\n'), isError: false, label, detail: `${r.total} result(s)` };
    }
    const got = await port.footprint(a.footprint);
    if (!got) return fail(OLD_SERVER);
    if ('error' in got) return fail(`KiCad footprint ${a.footprint}: ${got.error}.${got.candidates?.length ? ` Closest: ${got.candidates.join(', ')}.` : ''}`, got.error);
    const mod = parseKicadMod(got.text);
    if (!mod.ok) return fail(`KiCad footprint ${a.footprint}: ${mod.reason}.`);
    const lines = describeFootprint(a.footprint, mod.mod);
    if (!a.against) return { content: lines.join('\n'), isError: false, label, detail: `${mod.mod.footprint.pads.length} pads` };
    const v = kicadFootprintVerdict(await port.design(), a.against, got.text);
    if ('error' in v) return fail(`${lines.join('\n')}\n\nNot checked: ${v.error}${v.candidates?.length ? ` (${v.candidates.join(', ')})` : ''}`, v.error);
    lines.push(
      '',
      `Against ${v.part} (${v.used_by}), ${v.checked_against ? `its datasheet package ${v.checked_against}` : 'its pins only: the part has no datasheet package to check the pads with'}:`,
      ...(v.errors.length ? ['Errors:', ...v.errors.map((m) => `- ${m}`)] : []),
      ...(v.warnings.length ? ['Warnings:', ...v.warnings.map((m) => `- ${m}`)] : []),
      ...(!v.errors.length && !v.warnings.length ? ['Every pin has its pad and every pad is where the datasheet puts it.'] : []),
      `So ${v.verdict}. The design is unchanged.`,
    );
    return { content: lines.join('\n'), isError: false, label, detail: v.errors.length ? `${v.errors.length} error(s)` : v.warnings.length ? `${v.warnings.length} warning(s)` : 'fits' };
  } catch (e) {
    return fail(`The 4k7 server could not read the KiCad libraries: ${(e as Error).message}`);
  }
}

const mm = (v: number) => String(r3(v));

/** A footprint as the agent reads it: what it is, its pads, the closest two pads, body and courtyard. */
function describeFootprint(id: string, m: ParsedKicadMod): string[] {
  const f = m.footprint;
  const pads = f.pads;
  let closest = Infinity;
  for (let i = 0; i < pads.length; i++) for (let j = i + 1; j < pads.length; j++) closest = Math.min(closest, Math.hypot(pads[i]!.x - pads[j]!.x, pads[i]!.y - pads[j]!.y));
  const sizes = new Map<string, number>();
  for (const p of pads) {
    const k = `${mm(p.w)} × ${mm(p.h)} mm ${p.shape}${p.drill ? `, drill ${mm(p.drill)}${p.slot ? ` (slot ${mm(p.slot.w)} × ${mm(p.slot.h)})` : ''}` : ''}`;
    sizes.set(k, (sizes.get(k) ?? 0) + 1);
  }
  const padLine = (p: (typeof pads)[number]) => `- ${[p.number, ...(p.also ?? [])].join('/')} at (${mm(p.x)}, ${mm(p.y)}) ${mm(p.w)} × ${mm(p.h)} ${p.shape}${p.drill ? ` drill ${mm(p.drill)}` : ''}`;
  return [
    `${id}${m.description ? `: ${m.description}` : ''} (${m.attr === 'smd' ? 'SMD' : 'through-hole'})`,
    `${pads.length} pads${pads.length > 1 ? `, closest centres ${mm(closest)} mm apart` : ''}; ${[...sizes].map(([k, n]) => `${n} × ${k}`).join('; ')}.`,
    `Body ${mm(f.body.w)} × ${mm(f.body.h)} mm, courtyard ${mm(f.courtyard.w)} × ${mm(f.courtyard.h)} mm. Pads in mm from the body centre, top view, y down:`,
    ...pads.slice(0, MAX_PADS).map(padLine),
    ...(pads.length > MAX_PADS ? [`… and ${pads.length - MAX_PADS} more pads.`] : []),
    ...(m.mountingHoles.length ? [`${m.mountingHoles.length} hole(s) without a pin (not carried over: add them with add_hole where needed).`] : []),
    ...m.notes,
  ];
}
