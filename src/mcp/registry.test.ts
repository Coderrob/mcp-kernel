/**
 * Copyright (C) 2025 Robert Lindley
 *
 * This file is part of the project and is licensed under the GNU General Public License v3.0.
 * You may redistribute it and/or modify it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { McpToolPolicy, ToolDefinition } from '../types/mcp.js';
import { definePlugin, definePrompt, defineResource, defineResourceTemplate, defineTool } from './definitions.js';
import { McpConfigurationError } from './errors.js';
import { McpRegistry } from './registry.js';
import { jsonResult } from './results.js';

/** Creates a minimal tool with optional policy overrides. */
function tool(name: string, policy?: Readonly<McpToolPolicy>): ToolDefinition<object> {
  return defineTool<object>()({
    name,
    description: 'Test tool.',
    inputSchema: z.object({ value: z.string().optional() }),
    outputSchema: z.object({ value: z.string().optional() }),
    annotations: { readOnlyHint: true },
    policy,
    handler: () => jsonResult({ value: 'ok' }),
  });
}

describe('McpRegistry', () => {
  it('should compile every feature kind into a deterministic manifest', () => {
    const resource = defineResource<object>({
      name: 'fixed_resource',
      uri: 'test://fixed',
      handler: () => ({ contents: [] }),
    });
    const template = defineResourceTemplate<object>({
      name: 'templated_resource',
      uriTemplate: 'test://items/{id}',
      handler: () => ({ contents: [] }),
    });
    const prompt = definePrompt<object>()({
      name: 'explain_prompt',
      argsSchema: z.object({ topic: z.string() }),
      handler: () => ({ messages: [] }),
    });
    const plugin = definePlugin({
      name: 'example_plugin',
      version: '1.0.0',
      description: 'Example features',
      features: [tool('read_value', { timeoutMs: 10 }), resource, template, prompt],
    });
    const registry = new McpRegistry([plugin]);

    expect(registry.list()).toHaveLength(4);
    expect(registry.manifest({ name: 'server', version: '2.0.0' })).toMatchObject({
      server: { name: 'server', version: '2.0.0' },
      plugins: [{ name: 'example_plugin', description: 'Example features' }],
      features: [
        { kind: 'tool', name: 'read_value', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } },
        { kind: 'resource', uri: 'test://fixed' },
        { kind: 'resource-template', uriTemplate: 'test://items/{id}' },
        { kind: 'prompt', inputSchema: { type: 'object' } },
      ],
    });
  });

  it('should serialize Zod 4 schemas inline without a draft declaration', () => {
    const shared = z.object({ id: z.string() });
    const nested = defineTool<object>()({
      name: 'nested_value',
      description: 'Serialize reused schemas inline.',
      inputSchema: z.object({ left: shared, right: shared }),
      handler: () => jsonResult({ ok: true }),
    });
    const registry = new McpRegistry([definePlugin({ name: 'schema_plugin', version: '1.0.0', features: [nested] })]);

    const [feature] = registry.manifest({ name: 'server', version: '2.0.0' }).features;
    expect(feature.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        left: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        right: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
      required: ['left', 'right'],
    });
    expect(feature.inputSchema).not.toHaveProperty('$schema');
    expect(feature.inputSchema).not.toHaveProperty('$defs');
  });

  it('should describe inputs before parsing and outputs after parsing', () => {
    const transformed = defineTool<object>()({
      name: 'transformed_value',
      description: 'Accept defaults and transforms.',
      inputSchema: z.object({ limit: z.number().default(10), size: z.string().transform((value) => value.length) }),
      outputSchema: z.object({ limit: z.number().default(10) }),
      handler: () => jsonResult({ limit: 10 }),
    });
    const registry = new McpRegistry([
      definePlugin({ name: 'schema_plugin', version: '1.0.0', features: [transformed] }),
    ]);

    const [feature] = registry.manifest({ name: 'server', version: '1.0.0' }).features;
    expect(feature.inputSchema).toMatchObject({ properties: { size: { type: 'string' } }, required: ['size'] });
    expect(feature.outputSchema).toMatchObject({ required: ['limit'] });
  });

  it.each([
    ['invalid plugin name', [definePlugin({ name: '_bad', version: '1', features: [] })]],
    ['missing plugin version', [definePlugin({ name: 'valid_plugin', version: ' ', features: [] })]],
    [
      'duplicate plugin',
      [
        definePlugin({ name: 'same_plugin', version: '1', features: [] }),
        definePlugin({ name: 'same_plugin', version: '2', features: [] }),
      ],
    ],
    ['invalid feature name', [definePlugin({ name: 'valid_plugin', version: '1', features: [tool('_bad')] })]],
  ])('should reject %s', (_description, plugins) => {
    expect(() => new McpRegistry(plugins)).toThrow(McpConfigurationError);
  });

  it('should reject duplicate feature namespaces and unsafe cache declarations', () => {
    const resource = defineResource<object>({
      name: 'same_name',
      uri: 'test://one',
      handler: () => ({ contents: [] }),
    });
    const template = defineResourceTemplate<object>({
      name: 'same_name',
      uriTemplate: 'test://{id}',
      handler: () => ({ contents: [] }),
    });
    expect(
      () => new McpRegistry([definePlugin({ name: 'duplicates', version: '1', features: [resource, template] })])
    ).toThrow(/Duplicate/);

    const cached = defineTool<object>()({
      name: 'unsafe_cache',
      description: 'Unsafe cached tool.',
      inputSchema: z.object({}),
      policy: { cache: { ttlMs: 1 } },
      handler: () => jsonResult({ ok: true }),
    });
    expect(() => new McpRegistry([definePlugin({ name: 'cache_plugin', version: '1', features: [cached] })])).toThrow(
      /readOnlyHint/
    );
  });

  it.each([
    { timeoutMs: 0 },
    { timeoutMs: 2_147_483_648 },
    { cache: { ttlMs: Number.NaN } },
    { rateLimit: { maxRequests: 1.5, windowMs: 100 } },
    { rateLimit: { maxRequests: 1, windowMs: -1 } },
  ])('should reject invalid policy %#', (policy) => {
    expect(
      () =>
        new McpRegistry([
          definePlugin({ name: 'policy_plugin', version: '1', features: [tool('invalid_policy', policy)] }),
        ])
    ).toThrow(McpConfigurationError);
  });

  it.each([
    ['duplicate', ['test://one', 'test://one']],
    ['equivalent', ['https://EXAMPLE.com', 'https://example.com/']],
    ['malformed', ['not a uri']],
  ])('should reject %s resource URIs before startup', (_case, uris) => {
    const features = uris.map((uri, index) =>
      defineResource<object>({ name: `resource_${String(index)}`, uri, handler: () => ({ contents: [] }) })
    );

    expect(() => new McpRegistry([definePlugin({ name: 'resources', version: '1.0.0', features })])).toThrow(
      McpConfigurationError
    );
  });

  it('should reject malformed resource templates before startup', () => {
    const template = defineResourceTemplate<object>({
      name: 'broken_template',
      uriTemplate: 'test://{id',
      handler: () => ({ contents: [] }),
    });

    expect(
      () => new McpRegistry([definePlugin({ name: 'templates', version: '1.0.0', features: [template] })])
    ).toThrow(/invalid URI template/);
  });

  it('should reject schemas that would break tool listing', () => {
    const inputSchema = z.object({ value: z.custom<string>() });
    const custom = defineTool<object>()({
      name: 'custom_input',
      description: 'Test tool.',
      inputSchema,
      handler: () => jsonResult({}),
    });
    const transformed = defineTool<object>()({
      name: 'transformed_output',
      description: 'Test tool.',
      inputSchema: z.object({}),
      outputSchema: z.object({ value: z.string().transform(Number) }),
      handler: () => jsonResult({}),
    });

    expect(() => new McpRegistry([definePlugin({ name: 'custom', version: '1.0.0', features: [custom] })])).toThrow(
      /'custom_input' has an input schema/
    );
    expect(
      () => new McpRegistry([definePlugin({ name: 'transformed', version: '1.0.0', features: [transformed] })])
    ).toThrow(/'transformed_output' has an output schema/);
  });
});
