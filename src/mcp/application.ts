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
import type {
  CallToolResult,
  GetPromptResult,
  ListResourcesResult,
  ReadResourceResult,
} from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';
import { type z, ZodError } from 'zod';

import { MAX_MCP_TIMEOUT_MS, McpApplicationState, McpFeatureKind } from '../shared/constants/mcp-protocol.js';
import { describeCauses } from '../shared/logging/failure-causes.js';
import { noopLogger } from '../shared/logging/logger.js';
import type { Logger } from '../types/logging.js';
import type {
  CompiledFeature,
  CompiledPromptFeature,
  CompiledResourceFeature,
  CompiledResourceTemplateFeature,
  CompiledToolFeature,
  CreateMcpServerOptions,
  MaybePromise,
  McpFeatureRuntime,
  McpManifest,
  McpMiddlewareInvocation,
  McpPluginLifecycle,
  McpPolicyStore,
  McpPrincipal,
  McpRequestContext,
  McpTransportFactory,
  PluginDefinition,
  SdkRequestExtra,
  ToolDefinition,
} from '../types/mcp.js';
import {
  McpAuthenticationError,
  McpAuthorizationError,
  McpCancellationError,
  McpConfigurationError,
  McpInputError,
  McpLifecycleError,
  McpOutputError,
  McpTimeoutError,
} from './errors.js';
import { composeMiddleware } from './middleware.js';
import { createPolicyStore } from './policy-store.js';
import { McpRegistry } from './registry.js';
import { mapToolError } from './results.js';
import { registerSdkFeatures } from './sdk-adapter.js';
import { createCacheKey } from './tool-cache.js';

const ABORT_EVENT_NAME = 'abort';
const DEFAULT_STOP_REASON = 'requested';
const SHARED_CACHE_PRINCIPAL_ID = 'shared';
const STARTUP_FAILURE_REASON = 'startup-failure';
const UNSTARTED_TRANSPORT_NAME = 'not-started';

/**
 * Selects the shared policy store or creates a private one.
 * @param options - Application options.
 * @returns State used by cache and rate-limit policies.
 * @throws {McpConfigurationError} When capacities are invalid or accompany a shared store.
 */
function resolvePolicyStore<TContext>(options: Readonly<CreateMcpServerOptions<TContext>>): McpPolicyStore {
  const { policyStore, cacheCapacity, rateLimitCapacity } = options;
  if (!policyStore) return createPolicyStore({ cacheCapacity, rateLimitCapacity });
  if (cacheCapacity !== undefined || rateLimitCapacity !== undefined) {
    throw new McpConfigurationError('Set capacities on the shared policyStore instead of the application');
  }
  return policyStore;
}

interface InvocationCancellation {
  controller: AbortController;
  dispose(): void;
}

/** Wraps an in-progress lifecycle operation so a concurrent caller can wait for it. */
interface PendingOperation {
  completed: Promise<void>;
}

/**
 * Derives the request principal from authentication metadata verified by the transport.
 *
 * The principal ID is the OAuth client ID, which identifies a client application rather than an individual user.
 * @param extra - SDK request metadata.
 * @returns The caller's identity and scopes, or undefined for an unauthenticated request.
 */
function buildPrincipal(extra: Readonly<SdkRequestExtra>): McpPrincipal | undefined {
  const auth = extra.http?.authInfo;
  if (!auth) return undefined;
  return {
    id: auth.clientId,
    scopes: Object.freeze([...auth.scopes]),
    attributes: auth.extra,
  };
}

/** Owns an MCP registry, SDK server, context, policies, and transport lifecycle. */
export class McpApplication<TContext> implements McpFeatureRuntime<TContext> {
  private currentState = McpApplicationState.CREATED;
  private readonly registry: McpRegistry<TContext>;
  private readonly logger: Logger;
  private readonly rootController = new AbortController();
  private readonly policyStore: McpPolicyStore;
  private context?: { value: TContext };
  private server?: McpServer;
  private startup?: PendingOperation;
  private shutdown?: PendingOperation;
  private transportName = UNSTARTED_TRANSPORT_NAME;
  private initializedPlugins: PluginDefinition<TContext>[] = [];

  /**
   * Creates an application and validates its identity and policy definitions.
   * @param options - Plugins, context factory, middleware, and runtime services.
   * @throws {McpConfigurationError} When identity, timeout, or policy configuration is invalid.
   */
  constructor(private readonly options: Readonly<CreateMcpServerOptions<TContext>>) {
    if (!options.identity.name.trim() || !options.identity.version.trim()) {
      throw new McpConfigurationError('Server name and version are required');
    }
    if (
      options.defaultTimeoutMs !== undefined &&
      !(options.defaultTimeoutMs > 0 && options.defaultTimeoutMs <= MAX_MCP_TIMEOUT_MS)
    ) {
      throw new McpConfigurationError(
        `defaultTimeoutMs must be greater than zero and at most ${String(MAX_MCP_TIMEOUT_MS)}`
      );
    }
    this.policyStore = resolvePolicyStore(options);
    this.registry = new McpRegistry(options.plugins);
    this.logger = options.logger ?? noopLogger;
  }

  /**
   * Gets the current application lifecycle state.
   * @returns The current lifecycle state.
   */
  get state(): McpApplicationState {
    return this.currentState;
  }

  /**
   * Builds the deterministic manifest without starting a transport.
   * @returns Server, plugin, feature, schema, annotation, and policy metadata.
   */
  manifest(): McpManifest {
    return this.registry.manifest(this.options.identity);
  }

  /**
   * Lists the validated features together with their owning plugins.
   * @returns The immutable compiled feature collection.
   */
  listFeatures(): readonly CompiledFeature<TContext>[] {
    return this.registry.list();
  }

  /**
   * Creates the application context, initializes plugins, and connects the SDK server.
   * @param transportFactory - Factory for the transport owned by this application.
   * @throws {McpLifecycleError} When the application has already been started or stopped.
   */
  async start(transportFactory: Readonly<McpTransportFactory>): Promise<void> {
    if (this.currentState !== McpApplicationState.CREATED) {
      throw new McpLifecycleError(`Cannot start an application in state '${this.currentState}'`);
    }

    this.currentState = McpApplicationState.STARTING;
    this.transportName = transportFactory.name;
    const startup = this.initialize(transportFactory);
    this.startup = { completed: startup };
    try {
      await startup;
    } finally {
      this.startup = undefined;
    }
  }

  /**
   * Stops the transport and disposes plugins and context in reverse ownership order.
   * @param reason - Diagnostic shutdown reason written to the logger.
   */
  async stop(reason = DEFAULT_STOP_REASON): Promise<void> {
    if (this.currentState === McpApplicationState.STOPPED) return;
    if (this.currentState === McpApplicationState.CREATED) {
      this.currentState = McpApplicationState.STOPPED;
      return;
    }
    if (this.currentState === McpApplicationState.STOPPING) {
      await this.shutdown?.completed;
      return;
    }

    const startup = this.currentState === McpApplicationState.STARTING ? this.startup : undefined;
    this.currentState = McpApplicationState.STOPPING;
    this.rootController.abort(reason);
    const shutdown = startup ? this.cleanupAfterStartup(startup.completed, reason) : this.cleanup(reason);
    this.shutdown = { completed: shutdown };
    try {
      await shutdown;
    } finally {
      this.currentState = McpApplicationState.STOPPED;
      this.shutdown = undefined;
      this.logger.info('MCP application stopped', { reason });
    }
  }

  /**
   * Validates and executes a tool through middleware and configured policies.
   * @param compiled - The tool and its owning plugin.
   * @param input - Untrusted tool arguments supplied by the protocol client.
   * @param extra - SDK request metadata, identity, and cancellation signal.
   * @param inputValidated - Whether the SDK has already parsed the full input schema.
   * @returns A native MCP result, including a safe error result on failure.
   */
  async invokeTool(
    compiled: CompiledToolFeature<TContext>,
    input: Readonly<Record<string, unknown>>,
    extra: Readonly<SdkRequestExtra>,
    inputValidated = false
  ): Promise<CallToolResult> {
    const requestId = String(extra.mcpReq.id);
    try {
      const parsed = inputValidated ? input : this.parseInput(compiled.feature.inputSchema, input);
      return await this.executeFeature(
        compiled,
        parsed,
        extra,
        /** Invokes the compiled feature implementation. */ (invocation) =>
          this.executeToolHandler(compiled, parsed, invocation)
      );
    } catch (error) {
      this.logFailure('MCP tool failed', compiled, requestId, error);
      return mapToolError(error, requestId);
    }
  }

  /**
   * Creates application dependencies, initializes plugins, and connects the selected transport.
   * @param transportFactory - Factory for the transport owned by this application.
   * @throws {Error} When dependency creation, plugin setup, transport connection, or startup cancellation fails.
   */
  private async initialize(transportFactory: Readonly<McpTransportFactory>): Promise<void> {
    try {
      this.context = {
        value: await this.options.createContext({ signal: this.rootController.signal, logger: this.logger }),
      };
      this.assertStartupActive();
      const lifecycle = this.lifecycle(this.context.value);
      for (const plugin of this.options.plugins) {
        await plugin.setup?.(lifecycle);
        this.initializedPlugins.push(plugin);
        this.assertStartupActive();
      }

      this.server = new McpServer(this.options.identity, { instructions: this.options.instructions });
      registerSdkFeatures(this.server, this.registry.list(), this);
      await this.server.connect(transportFactory.create());
      this.assertStartupActive();
      this.currentState = McpApplicationState.RUNNING;
      this.logger.info('MCP application started', {
        transport: this.transportName,
        features: this.registry.list().length,
      });
    } catch (error) {
      await this.cleanup(STARTUP_FAILURE_REASON);
      this.currentState = McpApplicationState.STOPPED;
      throw error;
    }
  }

  /**
   * Rejects startup work that resumed after shutdown began.
   * @throws {McpLifecycleError} When startup has been cancelled.
   */
  private assertStartupActive(): void {
    if (this.currentState !== McpApplicationState.STARTING || this.rootController.signal.aborted) {
      throw new McpLifecycleError('MCP application startup was cancelled');
    }
  }

  /**
   * Parses untrusted input while keeping handler validation failures outside the input boundary.
   * @param schema - Tool input or prompt argument schema.
   * @param input - Untrusted arguments supplied by the caller.
   * @returns Parsed arguments.
   * @throws {McpInputError} When the arguments do not satisfy the schema.
   */
  private parseInput(
    schema: Readonly<z.ZodObject<z.ZodRawShape>>,
    input: Readonly<Record<string, unknown>>
  ): Record<string, unknown> {
    try {
      return schema.parse(input);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new McpInputError('Input validation failed', { issues: error.issues });
      }
      throw error;
    }
  }

  /**
   * Executes a fixed-URI resource through the common middleware boundary.
   * @param compiled - The resource and its owning plugin.
   * @param uri - Resolved resource URI.
   * @param extra - SDK request metadata and cancellation signal.
   * @returns The resource contents produced by the handler.
   */
  async invokeResource(
    compiled: CompiledResourceFeature<TContext>,
    uri: Readonly<URL>,
    extra: Readonly<SdkRequestExtra>
  ): Promise<ReadResourceResult> {
    return this.executeProtocolFeature(
      compiled,
      { uri },
      extra,
      /** Invokes the compiled feature implementation. */ (invocation) =>
        compiled.feature.handler({ input: { uri }, context: invocation.context, request: invocation.request })
    );
  }

  /**
   * Executes a parameterized resource through the common middleware boundary.
   * @param compiled - The resource template and its owning plugin.
   * @param uri - URI resolved from the template.
   * @param variables - Variables parsed from the URI template.
   * @param extra - SDK request metadata and cancellation signal.
   * @returns The resource contents produced by the handler.
   */
  async invokeResourceTemplate(
    compiled: CompiledResourceTemplateFeature<TContext>,
    uri: Readonly<URL>,
    variables: Readonly<Record<string, string | string[]>>,
    extra: Readonly<SdkRequestExtra>
  ): Promise<ReadResourceResult> {
    return this.executeProtocolFeature(
      compiled,
      { uri, variables },
      extra,
      /** Invokes the compiled feature implementation. */ (invocation) =>
        compiled.feature.handler({
          input: { uri, variables },
          context: invocation.context,
          request: invocation.request,
        })
    );
  }

  /**
   * Lists concrete resources exposed by a resource template.
   * @param compiled - The resource template and its owning plugin.
   * @param extra - SDK request metadata and cancellation signal.
   * @returns The listed resources, or an empty list when no lister is defined.
   */
  async listResourceTemplate(
    compiled: CompiledResourceTemplateFeature<TContext>,
    extra: Readonly<SdkRequestExtra>
  ): Promise<ListResourcesResult> {
    const list = compiled.feature.list;
    if (!list) return { resources: [] };
    return this.executeProtocolFeature(
      compiled,
      {},
      extra,
      /** Invokes the compiled feature implementation. */ (invocation) =>
        list({ input: {}, context: invocation.context, request: invocation.request })
    );
  }

  /**
   * Validates prompt arguments and executes the prompt handler through middleware.
   * @param compiled - The prompt and its owning plugin.
   * @param input - Untrusted prompt arguments supplied by the protocol client.
   * @param extra - SDK request metadata and cancellation signal.
   * @param inputValidated - Whether the SDK has already parsed the arguments.
   * @returns The generated MCP prompt messages.
   * @throws {McpInputError} When unvalidated arguments do not satisfy the schema.
   */
  async invokePrompt(
    compiled: CompiledPromptFeature<TContext>,
    input: Readonly<Record<string, unknown>>,
    extra: Readonly<SdkRequestExtra>,
    inputValidated = false
  ): Promise<GetPromptResult> {
    const parsed = inputValidated ? input : this.parseInput(compiled.feature.argsSchema, input);
    return this.executeProtocolFeature(
      compiled,
      parsed,
      extra,
      /** Invokes the compiled feature implementation. */ (invocation) =>
        compiled.feature.handler({ input: parsed, context: invocation.context, request: invocation.request })
    );
  }

  /**
   * Executes a resource or prompt, logging failures that the SDK adapter reports as protocol errors.
   * @param compiled - Feature and owning plugin metadata.
   * @param input - Input exposed to middleware.
   * @param extra - SDK request metadata and cancellation signal.
   * @param handler - Invokes the feature handler.
   * @returns The handler or middleware result.
   * @throws {unknown} The unchanged middleware, handler, timeout, or lifecycle failure.
   */
  private async executeProtocolFeature<TResult>(
    compiled: Readonly<CompiledFeature<TContext>>,
    input: unknown,
    extra: Readonly<SdkRequestExtra>,
    handler: (invocation: McpMiddlewareInvocation<TContext>) => MaybePromise<TResult>
  ): Promise<TResult> {
    try {
      return await this.executeFeature(compiled, input, extra, handler);
    } catch (error) {
      this.logFailure('MCP feature failed', compiled, String(extra.mcpReq.id), error);
      throw error;
    }
  }

  /**
   * Records a failed invocation with the original message and causes, which clients may not see.
   * @param message - Event description.
   * @param compiled - Feature and owning plugin metadata.
   * @param requestId - Request identifier returned to the client for correlation.
   * @param error - Original failure.
   */
  private logFailure(
    message: string,
    compiled: Readonly<CompiledFeature<TContext>>,
    requestId: string,
    error: unknown
  ): void {
    const causes = describeCauses(error);
    this.logger.error(message, {
      requestId,
      plugin: compiled.plugin.name,
      feature: compiled.feature.name,
      error: error instanceof Error ? error.message : String(error),
      ...(causes.length > 0 ? { causes } : {}),
    });
  }

  /**
   * Runs one invocation through middleware with linked cancellation and the effective timeout.
   * @param compiled - Feature and owning plugin metadata.
   * @param input - Input exposed to middleware.
   * @param extra - SDK request metadata and cancellation signal.
   * @param handler - Terminal step invoked after middleware.
   * @returns The handler or middleware result.
   * @throws {McpLifecycleError} When the application is not accepting requests.
   * @throws {McpCancellationError} When the request was cancelled before it started.
   * @throws {McpTimeoutError} When the invocation exceeds its timeout.
   */
  private async executeFeature<TResult>(
    compiled: Readonly<CompiledFeature<TContext>>,
    input: unknown,
    extra: Readonly<SdkRequestExtra>,
    handler: (invocation: McpMiddlewareInvocation<TContext>) => MaybePromise<TResult>
  ): Promise<TResult> {
    const context = this.requireRunningContext();
    const cancellation = this.createInvocationCancellation(extra);
    const timeoutMs = compiled.feature.kind === McpFeatureKind.TOOL ? compiled.feature.policy?.timeoutMs : undefined;
    const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs;
    const invocation: McpMiddlewareInvocation<TContext> = {
      input,
      context,
      request: this.createRequestContext(compiled, extra, cancellation.controller),
      kind: compiled.feature.kind,
    };
    try {
      if (cancellation.controller.signal.aborted) throw new McpCancellationError();
      const operation = composeMiddleware(
        this.options.middleware ?? [],
        invocation,
        /** Invokes the feature after middleware processing. */ () => Promise.resolve(handler(invocation))
      );
      return await this.executeWithTimeout(operation, cancellation.controller, effectiveTimeout);
    } finally {
      cancellation.dispose();
    }
  }

  /**
   * Returns the initialized context while the application accepts invocations.
   * @returns Active application context.
   * @throws {McpLifecycleError} When the application is not running or starting.
   */
  private requireRunningContext(): TContext {
    const acceptsRequests =
      this.currentState === McpApplicationState.RUNNING || this.currentState === McpApplicationState.STARTING;
    if (!acceptsRequests || this.context === undefined) {
      throw new McpLifecycleError('The MCP application is not running');
    }
    return this.context.value;
  }

  /**
   * Links application and SDK cancellation to one invocation controller.
   * @param extra - SDK request metadata containing its cancellation signal.
   * @returns Invocation controller and listener cleanup boundary.
   */
  private createInvocationCancellation(extra: Readonly<SdkRequestExtra>): InvocationCancellation {
    const controller = new AbortController();
    /**
     * Aborts the linked invocation controller.
     */
    const abort = (): void => {
      controller.abort();
    };
    this.rootController.signal.addEventListener(ABORT_EVENT_NAME, abort, { once: true });
    extra.mcpReq.signal.addEventListener(ABORT_EVENT_NAME, abort, { once: true });
    if (this.rootController.signal.aborted || extra.mcpReq.signal.aborted) abort();
    return {
      controller,
      /** Removes cancellation listeners owned by this invocation. */
      dispose: (): void => {
        this.rootController.signal.removeEventListener(ABORT_EVENT_NAME, abort);
        extra.mcpReq.signal.removeEventListener(ABORT_EVENT_NAME, abort);
      },
    };
  }

  /**
   * Builds request metadata shared with middleware and feature handlers.
   * @param compiled - Feature and owning plugin metadata.
   * @param extra - SDK request metadata.
   * @param controller - Invocation cancellation controller.
   * @returns Kernel request context.
   */
  private createRequestContext(
    compiled: Readonly<CompiledFeature<TContext>>,
    extra: Readonly<SdkRequestExtra>,
    controller: Readonly<AbortController>
  ): McpRequestContext {
    return {
      id: String(extra.mcpReq.id),
      feature: compiled.feature.name,
      plugin: compiled.plugin.name,
      transport: this.transportName,
      signal: controller.signal,
      startedAt: new Date(),
      principal: buildPrincipal(extra),
    };
  }

  /**
   * Races an invocation against its configured timeout.
   * @param operation - Pending middleware and handler execution.
   * @param controller - Invocation cancellation controller.
   * @param timeoutMs - Effective timeout, or undefined when disabled.
   * @returns First settled invocation or timeout result.
   */
  private async executeWithTimeout<TResult>(
    operation: Readonly<Promise<TResult>>,
    controller: Readonly<AbortController>,
    timeoutMs: number | undefined
  ): Promise<TResult> {
    if (!timeoutMs) return operation;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>(
        /** Rejects when the invocation timeout elapses. */ (_resolve, reject) => {
          timer = globalThis.setTimeout(
            /** Cancels and rejects the timed-out invocation. */ () => {
              controller.abort();
              reject(new McpTimeoutError(timeoutMs));
            },
            timeoutMs
          );
        }
      );
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer) globalThis.clearTimeout(timer);
    }
  }

  /**
   * Requires the caller to hold every scope declared by the tool.
   * @param tool - Tool whose policy is enforced.
   * @param principal - Caller identity, or undefined for an unauthenticated request.
   * @throws {McpAuthenticationError} When scopes are required and the caller is unauthenticated.
   * @throws {McpAuthorizationError} When the caller lacks a required scope.
   */
  private enforceAuthorization(tool: Readonly<ToolDefinition<TContext>>, principal: McpPrincipal | undefined): void {
    const required = tool.policy?.requiredScopes;
    if (!required?.length) return;
    if (!principal) throw new McpAuthenticationError();
    if (
      !required.every(
        /** Determines whether every item satisfies the predicate. */ (scope) => principal.scopes.includes(scope)
      )
    ) {
      throw new McpAuthorizationError(required);
    }
  }

  /**
   * Applies tool policies around the handler: scopes, rate limit, cache, output validation, then storage.
   * @param compiled - Tool and owning plugin metadata.
   * @param input - Parsed tool input.
   * @param invocation - Middleware invocation carrying the context and request metadata.
   * @returns A cached or newly produced tool result.
   * @throws {McpCancellationError} When the invocation was cancelled while the handler ran.
   */
  private async executeToolHandler(
    compiled: CompiledToolFeature<TContext>,
    input: Readonly<Record<string, unknown>>,
    invocation: Readonly<McpMiddlewareInvocation<TContext>>
  ): Promise<CallToolResult> {
    const { feature } = compiled;
    this.enforceAuthorization(feature, invocation.request.principal);
    this.enforceRateLimit(feature, invocation.request.principal);

    const cacheKey = this.cacheKey(feature, input, invocation.request.principal);
    const cached = cacheKey && this.policyStore.readResult(cacheKey);
    if (cached) return cached;

    const revision = this.policyStore.revision;
    const result = await this.runToolHandler(feature, input, invocation);
    if (invocation.request.signal.aborted) throw new McpCancellationError();
    const output = this.validateToolOutput(feature, result);
    const cachePolicy = feature.policy?.cache;
    if (cacheKey && cachePolicy && !output.isError) {
      this.policyStore.storeResult(cacheKey, cachePolicy, output, revision);
    }
    return output;
  }

  /**
   * Runs the handler and invalidates its declared tags once it settles.
   *
   * Invalidation also follows failures, cancellation, and timeouts, because the handler may already have changed data.
   * @param feature - Tool to run.
   * @param input - Parsed tool input.
   * @param invocation - Middleware invocation carrying the context and request metadata.
   * @returns The unmodified handler result.
   */
  private async runToolHandler(
    feature: Readonly<ToolDefinition<TContext>>,
    input: Readonly<Record<string, unknown>>,
    invocation: Readonly<McpMiddlewareInvocation<TContext>>
  ): Promise<CallToolResult> {
    try {
      return await feature.handler({ input, context: invocation.context, request: invocation.request });
    } finally {
      if (feature.policy?.invalidates?.length) this.policyStore.invalidate(feature.policy.invalidates);
    }
  }

  /**
   * Checks successful structured output and reduces it to the declared schema. Error results are exempt.
   *
   * Clients reject undeclared properties and missing defaults, so the parsed value replaces the handler's.
   * @param feature - Tool whose output schema applies.
   * @param result - Handler result to check.
   * @returns The result with schema-conforming structured content.
   * @throws {McpOutputError} When structured content is missing or does not match the schema.
   */
  private validateToolOutput(
    feature: Readonly<ToolDefinition<TContext>>,
    result: Readonly<CallToolResult>
  ): CallToolResult {
    if (result.isError || !feature.outputSchema) return result;
    if (!result.structuredContent) throw new McpOutputError();
    const parsed = feature.outputSchema.safeParse(result.structuredContent);
    if (!parsed.success) throw new McpOutputError({ cause: parsed.error });
    return { ...result, structuredContent: parsed.data };
  }

  /**
   * Counts the call against the caller's fixed window for this tool.
   * @param tool - Tool whose rate-limit policy applies.
   * @param principal - Caller identity; unauthenticated callers share one window.
   */
  private enforceRateLimit(tool: Readonly<ToolDefinition<TContext>>, principal: McpPrincipal | undefined): void {
    const policy = tool.policy?.rateLimit;
    if (!policy) return;
    this.policyStore.countCall(JSON.stringify([this.options.identity.name, tool.name, principal?.id ?? null]), policy);
  }

  /**
   * Builds the cache key for one tool call.
   * @param tool - Tool whose cache policy applies.
   * @param input - Parsed tool input.
   * @param principal - Caller identity used to isolate entries unless the policy shares them.
   * @returns The key, or undefined when the tool is not cached or the input has no canonical form.
   */
  private cacheKey(
    tool: Readonly<ToolDefinition<TContext>>,
    input: Readonly<Record<string, unknown>>,
    principal: McpPrincipal | undefined
  ): string | undefined {
    const policy = tool.policy?.cache;
    if (!policy) return undefined;
    const isolateByPrincipal = policy.varyByPrincipal ?? true;
    const principalKey = isolateByPrincipal ? (principal?.id ?? null) : SHARED_CACHE_PRINCIPAL_ID;
    return createCacheKey([this.options.identity.name, tool.name, principalKey, input]);
  }

  /**
   * Waits for cancelled startup to release partial resources before completing shutdown.
   * @param startup - In-progress startup operation cancelled by `stop`.
   * @param reason - Diagnostic shutdown reason written to the logger.
   */
  private async cleanupAfterStartup(startup: Readonly<Promise<void>>, reason: string): Promise<void> {
    try {
      await startup;
    } catch (error) {
      this.logger.debug('MCP startup cancellation settled before shutdown', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
    await this.cleanup(reason);
  }

  /**
   * Builds the dependencies passed to plugin setup and disposal hooks.
   * @param context - The application context.
   * @returns Context, application-wide abort signal, and logger.
   */
  private lifecycle(context: Readonly<TContext>): McpPluginLifecycle<TContext> {
    return { context, signal: this.rootController.signal, logger: this.logger };
  }

  /**
   * Aborts active work, closes the SDK server, then disposes plugins and context without waiting for handlers.
   * @param reason - Abort reason observed through the application signal.
   */
  private async cleanup(reason: string): Promise<void> {
    this.rootController.abort(reason);
    await this.closeSdkServer();
    const context = this.context;
    if (context !== undefined) {
      await this.disposePlugins(context.value);
      await this.disposeApplicationContext(context.value);
    }
    this.initializedPlugins = [];
    if (!this.options.policyStore) this.policyStore.clear();
    this.server = undefined;
    this.context = undefined;
  }

  /**
   * Closes the SDK server and its transport, logging rather than propagating failures.
   */
  private async closeSdkServer(): Promise<void> {
    try {
      await this.server?.close();
    } catch (error) {
      this.logger.error('Failed to close MCP server', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Disposes initialized plugins in reverse order, logging individual failures.
   * @param context - The application context.
   */
  private async disposePlugins(context: Readonly<TContext>): Promise<void> {
    const lifecycle = this.lifecycle(context);
    for (const plugin of [...this.initializedPlugins].reverse()) {
      try {
        await plugin.dispose?.(lifecycle);
      } catch (error) {
        this.logger.error('Failed to dispose MCP plugin', {
          plugin: plugin.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Runs the application's context disposal hook, logging any failure.
   * @param context - The application context.
   */
  private async disposeApplicationContext(context: Readonly<TContext>): Promise<void> {
    try {
      await this.options.disposeContext?.(context);
    } catch (error) {
      this.logger.error('Failed to dispose MCP context', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Creates an isolated MCP application without starting a transport or process.
 * @param options - Plugins, context factory, middleware, and runtime services.
 * @returns A new application instance in the `created` state.
 */
export function createMcpServer<TContext>(
  options: Readonly<CreateMcpServerOptions<TContext>>
): McpApplication<TContext> {
  return new McpApplication(options);
}
