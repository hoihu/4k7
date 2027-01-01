import { describe, expect, it } from 'vitest';
import { agentTools, ingestTools } from '@4k7/schema';

describe('tool schemas', () => {
  const all = [...agentTools('app'), ...agentTools('cli')];

  it.each(all.map((t) => [t.name, t] as const))('%s has a plain object input schema (Anthropic + MCP requirement)', (_n, t) => {
    expect(t.input_schema.type).toBe('object');
    expect(t.input_schema).not.toHaveProperty('anyOf');
    expect(t.input_schema).not.toHaveProperty('oneOf');
    expect(t.input_schema).not.toHaveProperty('allOf');
  });

  it('gives every array an items schema (VS Code refuses tuples with items: false)', () => {
    const arrays: Array<[string, Record<string, unknown>]> = [];
    const walk = (o: unknown, path: string) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${path}[${i}]`));
      const s = o as Record<string, unknown>;
      if (s.type === 'array') arrays.push([path, s]);
      for (const [k, v] of Object.entries(s)) walk(v, `${path}.${k}`);
    };
    for (const t of [...all, ...ingestTools()]) walk(t.input_schema, t.name);
    expect(arrays.length).toBeGreaterThan(5);
    for (const [path, s] of arrays) expect(s.items, path).toBeTypeOf('object');
    const region = agentTools('cli').find((t) => t.name === 'read_datasheet')!.input_schema as { properties: { region: Record<string, unknown> } };
    expect(region.properties.region).toMatchObject({ type: 'array', minItems: 4, maxItems: 4, items: { type: 'number', minimum: 0, maximum: 1 } });
    expect(region.properties.region.prefixItems).toHaveLength(4);
  });

  it('flattens the query union into an op enum', () => {
    const q = agentTools('app').find((t) => t.name === 'design_query')!.input_schema as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    expect(q.properties.op?.enum).toEqual(['get_summary', 'get_scorecard', 'find', 'get_component', 'explain', 'get_net', 'get_diagnostics', 'get_ledger', 'get_spec', 'get_review_scopes', 'get_description', 'get_fab_profiles', 'get_schematic', 'get_copper', 'get_neighbourhood', 'get_region_ascii', 'get_region_svg', 'get_net_quality', 'get_changes', 'get_diff', 'get_board', 'get_block', 'get_current_map', 'get_power_tree', 'get_tolerances', 'get_netlist', 'get_pinmap', 'try_placements', 'suggest_moves', 'search_parts', 'get_part', 'list_blocks', 'get_enclosure', 'get_guide']);
    expect(q.required).toEqual(['op']);
    expect(Object.keys(q.properties).sort()).toEqual(['against', 'at', 'block', 'board', 'brief', 'candidates', 'category', 'cell_mm', 'code', 'constraint', 'drc', 'explore', 'format', 'id', 'include_ok', 'json', 'layer', 'limit', 'lines', 'max', 'net', 'nets', 'offset', 'op', 'pad', 'pads', 'part', 'parts', 'project', 'r_mm', 'radius_mm', 'rect', 'ref', 'refs', 'rot', 'route', 'severity', 'side', 'since', 'text', 'texts', 'topic', 'value', 'worst', 'x_mm', 'y_mm']);
  });

  it('says get_part takes the part id in id (issue 453)', () => {
    const t = agentTools('app').find((x) => x.name === 'design_query')!;
    const q = t.input_schema as { properties: Record<string, { description?: string; type?: string }> };
    expect(q.properties.id?.description).toMatch(/get_part: the part id/);
    expect(t.description).toMatch(/get_part \([^)]*\bid\b/);
  });

  it("keeps get_enclosure's enum on part, and ref and text as they were", () => {
    const t = agentTools('app').find((x) => x.name === 'design_query')!;
    const q = t.input_schema as { properties: Record<string, { type?: string; enum?: string[]; minLength?: number; description?: string }> };
    expect(q.properties.part?.enum).toEqual(['brief', 'script', 'board_api', 'last_render']);
    expect(q.properties.ref).toMatchObject({ type: 'string', minLength: 1, description: expect.stringMatching(/^Component reference: refdes/) });
    expect(q.properties.text).toMatchObject({ type: 'string', description: expect.stringMatching(/^Substring of refdes/) });
  });
});
