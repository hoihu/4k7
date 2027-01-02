/**
 * The layout_blocks guide (docs/design/layout-blocks.md, get_guide topic "layout_blocks") and its
 * bullet in DESIGN_GUIDE tell the agent which ops to call. Each op they name must exist and be in the
 * schema of the tool the model calls it with, or the agent is told to do what it cannot (hoihu/4k7#401:
 * `park`). Rule for the guide: every backticked snake_case word is an op, a tool, a field or value of
 * any tool's input, or one of the result fields below; anything else is taken for an op that does not
 * exist. See docs/design/layout-blocks.md.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DESIGN_GUIDE } from '../src/guide.ts';
import { EditOp, QueryOp } from '../src/ops.ts';
import { SPEC_BASES, SPEC_MEASURES } from '../src/model.ts';
import { agentTools } from '../src/tools.ts';

const editOps = EditOp.options.map((o) => o.shape.op.value as string);
const queryOps = QueryOp.options.map((o) => o.shape.op.value as string);
const ENGINES = ['app', 'chat', 'cli'] as const;

/** Fields of query results the guide names (get_block, get_board), which no input schema has. */
const RESULT_FIELDS = ['about', 'detour', 'other_parts_here', 'overlapping', 'plane_plan'];

/** The ops a tool's input schema offers (the values of its `op` properties), and every property name and string value in it. */
function offered(schema: unknown) {
  const ops = new Set<string>();
  const words = new Set<string>();
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    const o = n as Record<string, unknown>;
    if (o.properties && typeof o.properties === 'object') {
      for (const [k, v] of Object.entries(o.properties)) {
        words.add(k);
        // design_edit: one object per op, its `op` a const; design_query: one flattened object, `op` an enum
        const { const: c, enum: e } = v as { const?: unknown; enum?: unknown[] };
        if (k === 'op') for (const x of [c, ...(e ?? [])]) if (typeof x === 'string') ops.add(x);
      }
    }
    if (typeof o.const === 'string') words.add(o.const);
    if (Array.isArray(o.enum)) for (const e of o.enum) if (typeof e === 'string') words.add(e);
    Object.values(o).forEach(walk);
  };
  walk(schema);
  return { ops, words };
}

const guide = readFileSync(new URL('../../../docs/design/layout-blocks.md', import.meta.url), 'utf8');
const named = [...new Set([...guide.matchAll(/`([a-z][a-z0-9_]*)`/g)].map((m) => m[1]!))];
const bullet = DESIGN_GUIDE.split('\n').find((l) => l.startsWith('- Layout by blocks'))!;

describe('the layout_blocks guide names only ops the agent can call', () => {
  for (const engine of ENGINES) {
    const tools = agentTools(engine);
    const edit = offered(tools.find((t) => t.name === 'design_edit')!.input_schema);
    const query = offered(tools.find((t) => t.name === 'design_query')!.input_schema);
    const toolNames = new Set(ENGINES.flatMap((e) => agentTools(e).map((t) => t.name)));
    const fields = new Set(tools.flatMap((t) => [...offered(t.input_schema).words]));

    it(`the guide's backticked words are ops design_edit or design_query offers, or known fields (${engine})`, () => {
      const ops = named.filter((w) => editOps.includes(w) || queryOps.includes(w));
      expect(ops).toEqual(expect.arrayContaining(['set_copper_mode', 'park', 'place', 'place_at', 'route', 'get_block']));
      expect(ops.filter((w) => editOps.includes(w) && !edit.ops.has(w)), 'edit ops missing from design_edit').toEqual([]);
      expect(ops.filter((w) => queryOps.includes(w) && !query.ops.has(w)), 'query ops missing from design_query').toEqual([]);
      const unknown = named.filter((w) => !ops.includes(w) && !toolNames.has(w) && !fields.has(w) && !RESULT_FIELDS.includes(w));
      expect(unknown, 'backticked words in layout-blocks.md that are no op, tool or field (an op that does not exist?)').toEqual([]);
    });

    it(`the Layout by blocks bullet of the design guide names ops design_edit offers (${engine})`, () => {
      expect(bullet).toBeDefined();
      for (const op of ['set_copper_mode', 'park', 'place_at', 'route']) {
        expect(bullet).toMatch(new RegExp(`\\b${op}\\b`));
        expect(edit.ops.has(op), op).toBe(true);
      }
      for (const op of ['get_guide', 'get_block']) {
        expect(bullet).toMatch(new RegExp(`\\b${op}\\b`));
        expect(query.ops.has(op), op).toBe(true);
      }
    });
  }

  it('every edit op is offered by design_edit and every query op by design_query, for every engine', () => {
    for (const engine of ENGINES) {
      const tools = agentTools(engine);
      const edit = offered(tools.find((t) => t.name === 'design_edit')!.input_schema).ops;
      const query = offered(tools.find((t) => t.name === 'design_query')!.input_schema).ops;
      expect(editOps.filter((op) => !edit.has(op)), engine).toEqual([]);
      expect(queryOps.filter((op) => !query.has(op)), engine).toEqual([]);
    }
  });
});

describe('the tolerance bullet names only what the agent can call (docs/design/tolerances.md, step 5)', () => {
  const bullet = DESIGN_GUIDE.split('\n').find((l) => l.startsWith('- Tolerances:'))!;

  it('its ops, queries, measures and basis exist under the names it uses', () => {
    expect(editOps).toEqual(expect.arrayContaining(['set_regulation', 'set_param']));
    expect(queryOps).toContain('get_tolerances');
    for (const m of ['net.voltage', 'led.current', 'net.rc_time']) expect(SPEC_MEASURES as readonly string[], m).toContain(m);
    expect(SPEC_BASES).toContain('rss');
    for (const w of ['set_regulation', 'get_tolerances', 'set_param tolerance', 'calc divider', 'vref_min/vref_max', 'led.current', 'net.rc_time', 'basis rss', 'SPEC.VIOLATED', 'mates']) expect(bullet, w).toContain(w);
  });
});

describe('the simulate bullet names only what the agent can call (docs/design/simulator.md §3)', () => {
  const bullet = DESIGN_GUIDE.split('\n').find((l) => l.startsWith('- Simulate:'))!;

  it('its tool and the bench field it names are in every engine\'s tools', () => {
    expect(bullet).toBeDefined();
    for (const engine of ENGINES) {
      const tool = agentTools(engine).find((t) => t.name === 'simulate');
      expect(tool, engine).toBeDefined();
      const words = offered(tool!.input_schema).words;
      for (const w of ['outputs', 'sources', 'measures', 'deck']) expect(words.has(w), w).toBe(true);
    }
    for (const w of ['simulate tool', 'outputs', 'not settled', 'stop ≥', 'bench source you name']) expect(bullet, w).toContain(w);
  });
});
