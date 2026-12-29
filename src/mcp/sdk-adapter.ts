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
import type { CallToolResult, InputRequiredResult, ListResourcesResult } from '@modelcontextprotocol/server';
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from '@modelcontextprotocol/server';

import { McpFeatureKind } from '../shared/constants/mcp-protocol.js';
import type {
  CompiledFeature,
  CompiledPromptFeature,
  CompiledResourceFeature,
  CompiledResourceTemplateFeature,
  CompiledToolFeature,
  McpFeatureRuntime,
  SdkRequestExtra,
} from '../types/mcp.js';
import { McpErrorCode, McpHarnessError } from './errors.js';
import { UNEXPECTED_ERROR_MESSAGE } from './results.js';

const CLIENT_ERROR_CODES: ReadonlySet<McpErrorCode> = new Set([McpErrorCode.INVALID_INPUT, McpErrorCode.NOT_FOUND]);
import { createSdkOutputSchema } from './tool-output.js';

/**
 * Converts a typed kernel failure into a JSON-RPC error with its caller-safe message and details.
 * @param error - Typed failure.
 * @param uri - Requested resource, when the failure came from a resource read.
 * @returns The equivalent protocol error.
 */
function mapTypedError(error: Readonly<McpHarnessError>, uri: Readonly<URL> | undefined): ProtocolError {
  if (uri && error.code === McpErrorCode.NOT_FOUND) return new ResourceNotFoundError(uri.href, error.message);
  const protocolCode = CLIENT_ERROR_CODES.has(error.code)
    ? ProtocolErrorCode.InvalidParams
    : ProtocolErrorCode.InternalError;
  return new ProtocolError(protocolCode, error.message, { code: error.code, details: error.details });
}

/**
 * Converts a resource or prompt failure into a JSON-RPC error that is safe to send to a client.
 * @param error - Failure raised by middleware or a handler.
 * @param ctx - SDK request metadata used to correlate unexpected failures.
 * @param uri - Requested resource, when the failure came from a resource read.
 * @returns Protocol errors unchanged, typed errors with safe details, or a generic internal error.
 */
function mapProtocolError(error: unknown, ctx: Readonly<SdkRequestExtra>, uri?: Readonly<URL>): ProtocolError {
  if (error instanceof ProtocolError) return error;
  if (error instanceof McpHarnessError) return mapTypedError(error, uri);
  return new ProtocolError(ProtocolErrorCode.InternalError, UNEXPECTED_ERROR_MESSAGE, {
    requestId: String(ctx.mcpReq.id),
  });
}

/**
 * Runs a resource or prompt callback without exposing raw failures to the client.
 * @param operation - Application invocation to run.
 * @param ctx - SDK request metadata.
 * @param uri - Requested resource, when reading a resource.
 * @returns The invocation result.
 * @throws {ProtocolError} A sanitized protocol error when the invocation fails.
 */
async function sanitizeFailure<TResult>(
  operation: () => Promise<TResult>,
  ctx: Readonly<SdkRequestExtra>,
  uri?: Readonly<URL>
): Promise<TResult> {
  try {
    return await operation();
  } catch (error) {
    throw mapProtocolError(error, ctx, uri);
  }
}

/**
 * Creates the SDK template wrapper for a parameterized resource.
 * @param compiled - Resource template and owning plugin metadata.
 * @param runtime - Kernel callbacks used for listing resources.
 * @returns SDK resource template wrapper.
 */
function createSdkResourceTemplate<TContext>(
  compiled: Readonly<CompiledResourceTemplateFeature<TContext>>,
  runtime: Readonly<McpFeatureRuntime<TContext>>
): ResourceTemplate {
  const { feature } = compiled;
  return new ResourceTemplate(feature.uriTemplate, {
    list: feature.list
      ? /** Lists concrete resources exposed by the registered URI template. */ async (
          extra
        ): Promise<ListResourcesResult> =>
          sanitizeFailure(/** Runs the lister. */ () => runtime.listResourceTemplate(compiled, extra), extra)
      : undefined,
  });
}

/**
 * Registers one prompt with the SDK server.
 * @param server - SDK server receiving the prompt.
 * @param compiled - Prompt and owning plugin metadata.
 * @param runtime - Kernel callbacks used for invocation.
 */
function registerPromptFeature<TContext>(
  server: Readonly<McpServer>,
  compiled: Readonly<CompiledPromptFeature<TContext>>,
  runtime: Readonly<McpFeatureRuntime<TContext>>
): void {
  const { feature } = compiled;
  server.registerPrompt(
    feature.name,
    {
      title: feature.title,
      description: feature.description,
      argsSchema: feature.argsSchema,
    },
    /** Invokes the registered prompt. */ async (input, ctx) =>
      sanitizeFailure(/** Runs the prompt. */ () => runtime.invokePrompt(compiled, input, ctx, true), ctx)
  );
}

/**
 * Registers one fixed resource with the SDK server.
 * @param server - SDK server receiving the resource.
 * @param compiled - Resource and owning plugin metadata.
 * @param runtime - Kernel callbacks used for invocation.
 */
function registerResourceFeature<TContext>(
  server: Readonly<McpServer>,
  compiled: Readonly<CompiledResourceFeature<TContext>>,
  runtime: Readonly<McpFeatureRuntime<TContext>>
): void {
  const { feature } = compiled;
  server.registerResource(
    feature.name,
    feature.uri,
    { title: feature.title, description: feature.description, mimeType: feature.mimeType },
    /** Invokes the registered fixed resource. */ async (uri, ctx) =>
      sanitizeFailure(/** Reads the resource. */ () => runtime.invokeResource(compiled, uri, ctx), ctx, uri)
  );
}

/**
 * Registers one parameterized resource with the SDK server.
 * @param server - SDK server receiving the resource template.
 * @param compiled - Resource template and owning plugin metadata.
 * @param runtime - Kernel callbacks used for invocation.
 */
function registerResourceTemplateFeature<TContext>(
  server: Readonly<McpServer>,
  compiled: Readonly<CompiledResourceTemplateFeature<TContext>>,
  runtime: Readonly<McpFeatureRuntime<TContext>>
): void {
  const { feature } = compiled;
  server.registerResource(
    feature.name,
    createSdkResourceTemplate(compiled, runtime),
    { title: feature.title, description: feature.description, mimeType: feature.mimeType },
    /** Invokes the registered parameterized resource. */ async (uri, variables, ctx) =>
      sanitizeFailure(
        /** Reads the templated resource. */ () => runtime.invokeResourceTemplate(compiled, uri, variables, ctx),
        ctx,
        uri
      )
  );
}

/**
 * Dispatches one compiled feature to its SDK registration adapter.
 * @param server - SDK server receiving the feature.
 * @param compiled - Feature and owning plugin metadata.
 * @param runtime - Kernel callbacks used for invocation.
 */
function registerSdkFeature<TContext>(
  server: Readonly<McpServer>,
  compiled: Readonly<CompiledFeature<TContext>>,
  runtime: Readonly<McpFeatureRuntime<TContext>>
): void {
  if (compiled.kind === McpFeatureKind.TOOL) {
    registerToolFeature(server, compiled, runtime);
  } else if (compiled.kind === McpFeatureKind.RESOURCE) {
    registerResourceFeature(server, compiled, runtime);
  } else if (compiled.kind === McpFeatureKind.RESOURCE_TEMPLATE) {
    registerResourceTemplateFeature(server, compiled, runtime);
  } else {
    registerPromptFeature(server, compiled, runtime);
  }
}

/**
 * Registers compiled kernel features with an SDK server.
 * @param server - SDK server receiving the features.
 * @param features - Validated feature collection.
 * @param runtime - Kernel callbacks used for invocation.
 */
export function registerSdkFeatures<TContext>(
  server: Readonly<McpServer>,
  features: readonly CompiledFeature<TContext>[],
  runtime: Readonly<McpFeatureRuntime<TContext>>
): void {
  for (const compiled of features) {
    registerSdkFeature(server, compiled, runtime);
  }
}

/**
 * Registers one tool with the SDK server.
 * @param server - SDK server receiving the tool.
 * @param compiled - Tool and owning plugin metadata.
 * @param runtime - Kernel callbacks used for invocation.
 */
function registerToolFeature<TContext>(
  server: Readonly<McpServer>,
  compiled: Readonly<CompiledToolFeature<TContext>>,
  runtime: Readonly<McpFeatureRuntime<TContext>>
): void {
  const { feature } = compiled;
  server.registerTool(
    feature.name,
    {
      title: feature.title,
      description: feature.description,
      inputSchema: feature.inputSchema,
      outputSchema: feature.outputSchema && createSdkOutputSchema(feature.outputSchema),
      annotations: feature.annotations,
    },
    /** Invokes the registered tool. */ async (
      input: Readonly<Record<string, unknown>>,
      ctx: Readonly<SdkRequestExtra>
    ): Promise<CallToolResult | InputRequiredResult> => runtime.invokeTool(compiled, input, ctx, true)
  );
}
