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
import { UriTemplate } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  MAX_MCP_TIMEOUT_MS,
  McpFeatureKind,
  McpJsonSchemaReferenceStrategy,
} from '../shared/constants/mcp-protocol.js';
import type {
  CompiledFeature,
  McpFeature,
  McpManifest,
  McpManifestFeature,
  McpToolCachePolicy,
  McpToolPolicy,
  McpToolRateLimitPolicy,
  PluginDefinition,
  ToolDefinition,
} from '../types/mcp.js';
import { McpConfigurationError } from './errors.js';

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{1,127}$/;
const PLUGIN_DEFINITION_KIND = 'plugin';

/** Side of a schema described by generated JSON Schema: values before parsing or after it. */
enum SchemaDirection {
  INPUT = 'input',
  OUTPUT = 'output',
}

/** Schemas already known to be publishable, so applications created per request do not check them again. */
const verifiedSchemas: Readonly<Record<SchemaDirection, WeakSet<object>>> = {
  [SchemaDirection.INPUT]: new WeakSet(),
  [SchemaDirection.OUTPUT]: new WeakSet(),
};

/**
 * Requires an optional duration to be finite and greater than zero.
 * @param value - Configured value, or undefined when omitted.
 * @param message - Diagnostic used when the value is invalid.
 * @throws {McpConfigurationError} When the value is zero, negative, or not finite.
 */
function assertOptionalPositive(value: number | undefined, message: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new McpConfigurationError(message);
}

/**
 * Requires an optional count to be a whole number greater than zero.
 * @param value - Configured value, or undefined when omitted.
 * @param message - Diagnostic used when the value is invalid.
 * @throws {McpConfigurationError} When the value is not a positive integer.
 */
function assertOptionalPositiveInteger(value: number | undefined, message: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) throw new McpConfigurationError(message);
}

/**
 * Reserves a resource URI or template, because only the first registration could ever be read.
 * @param name - Resource name used in the diagnostic.
 * @param uri - Normalized URI or template text.
 * @param state - URIs claimed so far.
 * @throws {McpConfigurationError} When another resource already uses the URI.
 */
function claimUri(name: string, uri: string, state: Readonly<CompilationState>): void {
  const owner = state.uriOwners.get(uri);
  if (owner) throw new McpConfigurationError(`Resources '${owner}' and '${name}' use the same URI`, { uri });
  state.uriOwners.set(uri, name);
}

/**
 * Parses a fixed resource URI.
 * @param name - Resource name used in the diagnostic.
 * @param uri - Declared URI.
 * @returns The normalized URI.
 * @throws {McpConfigurationError} When the URI is not absolute and valid.
 */
function parseResourceUri(name: string, uri: string): string {
  const parsed = URL.parse(uri);
  if (!parsed) throw new McpConfigurationError(`Resource '${name}' has an invalid URI`, { uri });
  return parsed.href;
}

/**
 * Validates one feature and binds it to its plugin. Resources and templates share one namespace.
 * @param plugin - Plugin that owns the feature.
 * @param feature - Feature to validate.
 * @param state - Names registered so far.
 * @returns The immutable compiled feature.
 * @throws {McpConfigurationError} When the name is invalid or taken, or a policy, schema, or URI is invalid.
 */
function compileFeature<TContext>(
  plugin: Readonly<PluginDefinition<TContext>>,
  feature: Readonly<McpFeature<TContext>>,
  state: Readonly<CompilationState>
): CompiledFeature<TContext> {
  validateName(feature.kind, feature.name);
  const namespace = feature.kind === McpFeatureKind.RESOURCE_TEMPLATE ? McpFeatureKind.RESOURCE : feature.kind;
  const key = `${namespace}:${feature.name}`;
  const owner = state.featureNames.get(key);
  if (owner) {
    throw new McpConfigurationError(`Duplicate ${feature.kind} '${feature.name}'`, {
      firstPlugin: owner,
      secondPlugin: plugin.name,
    });
  }
  state.featureNames.set(key, plugin.name);
  validateDefinition(feature, state);
  if (feature.kind === McpFeatureKind.TOOL) return Object.freeze({ kind: feature.kind, plugin, feature });
  if (feature.kind === McpFeatureKind.RESOURCE) return Object.freeze({ kind: feature.kind, plugin, feature });
  if (feature.kind === McpFeatureKind.RESOURCE_TEMPLATE) return Object.freeze({ kind: feature.kind, plugin, feature });
  return Object.freeze({ kind: feature.kind, plugin, feature });
}

/**
 * Validates a plugin and compiles its features in declaration order.
 * @param plugin - Plugin to validate.
 * @param state - Names registered so far.
 * @returns The plugin's compiled features.
 * @throws {McpConfigurationError} When the plugin name, version, or one of its features is invalid.
 */
function compilePlugin<TContext>(
  plugin: Readonly<PluginDefinition<TContext>>,
  state: Readonly<CompilationState>
): CompiledFeature<TContext>[] {
  validateName(PLUGIN_DEFINITION_KIND, plugin.name);
  if (!plugin.version.trim()) throw new McpConfigurationError(`Plugin '${plugin.name}' must declare a version`);
  if (state.pluginNames.has(plugin.name)) throw new McpConfigurationError(`Duplicate plugin '${plugin.name}'`);
  state.pluginNames.add(plugin.name);
  return plugin.features.map(/** Compiles one declared feature. */ (feature) => compileFeature(plugin, feature, state));
}

/**
 * Checks the parts of a definition that are specific to its kind.
 * @param feature - Feature to validate.
 * @param state - URIs claimed so far.
 */
function validateDefinition<TContext>(
  feature: Readonly<McpFeature<TContext>>,
  state: Readonly<CompilationState>
): void {
  if (feature.kind === McpFeatureKind.TOOL) {
    validateToolSchemas(feature);
    validateToolPolicy(feature);
  } else if (feature.kind === McpFeatureKind.RESOURCE) {
    claimUri(feature.name, parseResourceUri(feature.name, feature.uri), state);
  } else if (feature.kind === McpFeatureKind.RESOURCE_TEMPLATE) {
    validateUriTemplate(feature.name, feature.uriTemplate);
    claimUri(feature.name, feature.uriTemplate, state);
  }
}

/**
 * Requires a positive TTL and limits caching to tools that declare themselves read-only.
 * @param tool - Tool that declares the policy.
 * @param cache - Cache policy, or undefined when omitted.
 * @throws {McpConfigurationError} When the TTL is invalid or `readOnlyHint` is missing.
 */
function validateCachePolicy<TContext>(
  tool: Readonly<ToolDefinition<TContext>>,
  cache: McpToolCachePolicy | undefined
): void {
  assertOptionalPositive(cache?.ttlMs, `Tool '${tool.name}' has an invalid cache TTL`);
  if (cache && !tool.annotations?.readOnlyHint) {
    throw new McpConfigurationError(`Cached tool '${tool.name}' must declare readOnlyHint`);
  }
}

/**
 * Requires a name of 2 to 128 characters that starts with a letter and then uses letters, digits, `_`, `.`, or `-`.
 * @param kind - Definition kind used in the diagnostic.
 * @param name - Plugin or feature name.
 * @throws {McpConfigurationError} When the name does not match.
 */
function validateName(kind: string, name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new McpConfigurationError(`Invalid ${kind} name '${name}'`, {
      expected: NAME_PATTERN.source,
    });
  }
}

/**
 * Validates each configured execution policy.
 * @param tool - Tool that declares the policy.
 * @param policy - Policy to validate.
 * @throws {McpConfigurationError} When a policy value is outside its supported range.
 */
function validatePolicyFields<TContext>(
  tool: Readonly<ToolDefinition<TContext>>,
  policy: Readonly<McpToolPolicy>
): void {
  assertOptionalPositive(policy.timeoutMs, `Tool '${tool.name}' has an invalid timeout`);
  if (policy.timeoutMs !== undefined && policy.timeoutMs > MAX_MCP_TIMEOUT_MS) {
    throw new McpConfigurationError(`Tool '${tool.name}' timeout must be at most ${String(MAX_MCP_TIMEOUT_MS)}`);
  }
  validateCachePolicy(tool, policy.cache);
  validateRateLimitPolicy(tool, policy.rateLimit);
}

interface CompilationState {
  pluginNames: Set<string>;
  featureNames: Map<string, string>;
  uriOwners: Map<string, string>;
}

/**
 * Requires a whole-number allowance and a positive window.
 * @param tool - Tool that declares the policy.
 * @param rateLimit - Rate-limit policy, or undefined when omitted.
 */
function validateRateLimitPolicy<TContext>(
  tool: Readonly<ToolDefinition<TContext>>,
  rateLimit: McpToolRateLimitPolicy | undefined
): void {
  assertOptionalPositiveInteger(rateLimit?.maxRequests, `Tool '${tool.name}' has an invalid rate-limit maximum`);
  assertOptionalPositive(rateLimit?.windowMs, `Tool '${tool.name}' has an invalid rate-limit window`);
}

/**
 * Requires a schema that can be published, because one failure would break `tools/list` for every tool.
 * @param tool - Tool that declares the schema.
 * @param schema - Schema to check, or undefined when omitted.
 * @param io - Side of the schema that clients see.
 * @throws {McpConfigurationError} When the schema has no JSON Schema form.
 */
function validatePublishedSchema<TContext>(
  tool: Readonly<ToolDefinition<TContext>>,
  schema: Readonly<z.ZodType> | undefined,
  io: SchemaDirection
): void {
  const verified = verifiedSchemas[io];
  if (!schema || verified.has(schema)) return;
  try {
    serializeSchema(schema, io);
  } catch (error) {
    throw new McpConfigurationError(`Tool '${tool.name}' has an ${io} schema that JSON Schema cannot represent`, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  verified.add(schema);
}

/**
 * Checks both schemas that a tool publishes.
 * @param tool - Tool to validate.
 */
function validateToolSchemas<TContext>(tool: Readonly<ToolDefinition<TContext>>): void {
  validatePublishedSchema(tool, tool.inputSchema, SchemaDirection.INPUT);
  validatePublishedSchema(tool, tool.outputSchema, SchemaDirection.OUTPUT);
}

/**
 * Requires a template the SDK can parse.
 * @param name - Resource name used in the diagnostic.
 * @param uriTemplate - Declared URI template.
 * @throws {McpConfigurationError} When the template is malformed.
 */
function validateUriTemplate(name: string, uriTemplate: string): void {
  try {
    new UriTemplate(uriTemplate).toString();
  } catch (error) {
    throw new McpConfigurationError(`Resource template '${name}' has an invalid URI template`, {
      uriTemplate,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Validates a tool's policy when it declares one.
 * @param tool - Tool to validate.
 */
function validateToolPolicy<TContext>(tool: Readonly<ToolDefinition<TContext>>): void {
  if (tool.policy) validatePolicyFields(tool, tool.policy);
}

/**
 * Converts a Zod schema into the inline JSON Schema stored in the manifest.
 * @param schema - Runtime schema to serialize.
 * @param io - Whether to describe values before parsing (input) or after it (output).
 * @returns JSON Schema without the redundant draft declaration.
 */
function serializeSchema(schema: Readonly<z.ZodType>, io: SchemaDirection): Record<string, unknown> {
  const { $schema: _schemaDeclaration, ...document } = z.toJSONSchema(schema, {
    io,
    reused: McpJsonSchemaReferenceStrategy.INLINE,
  });
  return document;
}

/**
 * Creates metadata shared by every serialized MCP feature.
 * @param compiled - Feature and owning plugin metadata.
 * @returns Common manifest feature fields.
 */
function manifestFeatureBase<TContext>(compiled: Readonly<CompiledFeature<TContext>>): McpManifestFeature {
  const { feature, plugin } = compiled;
  return {
    kind: feature.kind,
    name: feature.name,
    plugin: plugin.name,
    title: feature.title,
    description: feature.description,
  };
}

/**
 * Serializes one compiled feature for the deterministic manifest.
 * @param compiled - Feature and owning plugin metadata.
 * @returns Manifest representation of the feature.
 */
function manifestFeature<TContext>(compiled: Readonly<CompiledFeature<TContext>>): McpManifestFeature {
  const { feature } = compiled;
  const common = manifestFeatureBase(compiled);
  if (feature.kind === McpFeatureKind.TOOL) {
    return {
      ...common,
      inputSchema: serializeSchema(feature.inputSchema, SchemaDirection.INPUT),
      outputSchema: feature.outputSchema ? serializeSchema(feature.outputSchema, SchemaDirection.OUTPUT) : undefined,
      annotations: feature.annotations,
      policy: feature.policy,
    };
  }
  if (feature.kind === McpFeatureKind.RESOURCE) return { ...common, uri: feature.uri };
  if (feature.kind === McpFeatureKind.RESOURCE_TEMPLATE) return { ...common, uriTemplate: feature.uriTemplate };
  return { ...common, inputSchema: serializeSchema(feature.argsSchema, SchemaDirection.INPUT) };
}

/** Validates plugins, detects collisions, and exposes compiled features and manifests. */
export class McpRegistry<TContext> {
  private readonly compiled: readonly CompiledFeature<TContext>[];

  /**
   * Compiles and validates an immutable plugin collection.
   * @param plugins - Plugins to validate and register.
   */
  constructor(readonly plugins: readonly PluginDefinition<TContext>[]) {
    const state: CompilationState = { pluginNames: new Set(), featureNames: new Map(), uriOwners: new Map() };
    const compiled = plugins.flatMap(/** Compiles one plugin's features. */ (plugin) => compilePlugin(plugin, state));
    this.compiled = Object.freeze(compiled);
  }

  /**
   * Lists compiled features in deterministic plugin declaration order.
   * @returns The immutable compiled feature collection.
   */
  list(): readonly CompiledFeature<TContext>[] {
    return this.compiled;
  }

  /**
   * Serializes registered definitions into a deterministic manifest.
   * @param identity - Public server name and version.
   * @returns The server, plugin, feature, schema, annotation, and policy metadata.
   */
  manifest(identity: Readonly<{ name: string; version: string }>): McpManifest {
    return {
      server: { ...identity },
      plugins: this.plugins.map(
        /** Selects public plugin metadata. */ ({ name, version, description }) => ({
          name,
          version,
          description,
        })
      ),
      features: this.compiled.map(manifestFeature),
    };
  }
}
