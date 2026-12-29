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
  InputRequiredResult,
  ListResourcesResult,
  McpServer,
  ReadResourceResult,
} from '@modelcontextprotocol/server';
import { isInputRequiredResult } from '@modelcontextprotocol/server';
import { type z, ZodError } from 'zod';

import {
  DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS,
  MAX_MCP_TIMEOUT_MS,
  MCP_POLICY_STORE_TIMEOUT_MS,
  McpApplicationState,
  McpFeatureKind,
} from '../shared/constants/mcp-protocol.js';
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
  McpCacheLookup,
  McpFeatureRuntime,
  McpManifest,
  McpMiddlewareInvocation,
  McpPluginLifecycle,
  McpPolicyStore,
  McpPrincipal,
  McpProgressUpdate,
  McpRequestContext,
  McpToolRateLimitPolicy,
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
  McpRateLimitError,
  McpTimeoutError,
} from './errors.js';
import { createManagedServer } from './managed-server.js';
import { composeMiddleware } from './middleware.js';
import { type PendingReads, pendingReadsFor } from './pending-reads.js';
import { createPolicyStore } from './policy-store.js';
import { McpRegistry } from './registry.js';
import { mapToolError } from './results.js';
import { registerSdkFeatures } from './sdk-adapter.js';
import { createCacheKey, snapshotToolResult } from './tool-cache.js';
import { markParsedOutput, parseToolOutput } from './tool-output.js';

const ABORT_EVENT_NAME = 'abort';
const CONNECTION_CLOSED_REASON = 'connection-closed';
const DEFAULT_STOP_REASON = 'requested';
const PROGRESS_NOTIFICATION = 'notifications/progress';
const SHARED_CACHE_PRINCIPAL_ID = 'shared';
const STARTUP_FAILURE_REASON = 'startup-failure';
const UNSTARTED_TRANSPORT_NAME = 'not-started';

/**
 * Validates an optional duration that a Node.js timer must be able to represent.
 * @param value - Configured milliseconds, or undefined when omitted.
 * @param optionName - Option name used in the diagnostic.
 * @param allowZero - Whether zero is meaningful.
 * @throws {McpConfigurationError} When the value is outside the supported range.
 */
function validateDuration(value: number | undefined, optionName: string, allowZero = false): void {
  if (value === undefined || (value > 0 && value <= MAX_MCP_TIMEOUT_MS) || (allowZero && value === 0)) return;
  const minimum = allowZero ? 'at least zero' : 'greater than zero';
  throw new McpConfigurationError(`${optionName} must be ${minimum} and at most ${String(MAX_MCP_TIMEOUT_MS)}`);
}

/**
 * Waits until work settles, successfully or not, or until a signal aborts.
 * @param work - Work to wait for.
 * @param signal - Ends the wait early.
 */
async function settledOrAborted(work: Readonly<Promise<unknown>>, signal: Readonly<AbortSignal>): Promise<void> {
  if (signal.aborted) return;
  const aborted = Promise.withResolvers<undefined>();
  /** Ends the wait. */
  const finish = (): void => {
    aborted.resolve(undefined);
  };
  signal.addEventListener(ABORT_EVENT_NAME, finish, { once: true });
  await Promise.race([Promise.allSettled([work]), aborted.promise]);
  signal.removeEventListener(ABORT_EVENT_NAME, finish);
}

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
  completed: Promise<unknown>;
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
  private readonly pendingReads: PendingReads;
  private readonly activeOperations = new Set<Promise<void>>();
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
    validateDuration(options.defaultTimeoutMs, 'defaultTimeoutMs');
    validateDuration(options.shutdownTimeoutMs, 'shutdownTimeoutMs', true);
    this.policyStore = resolvePolicyStore(options);
    this.pendingReads = pendingReadsFor(this.policyStore);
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
   *
   * The application stops itself when the connection closes.
   * @param transportFactory - Factory for the transport owned by this application.
   * @throws {McpLifecycleError} When the application has already been started or stopped.
   */
  async start(transportFactory: Readonly<McpTransportFactory>): Promise<void> {
    await this.launch(
      transportFactory.name,
      /** Connects the selected transport. */ (server) => server.connect(transportFactory.create())
    );
  }

  /**
   * Starts the application for an SDK entry point that connects the server itself. See `createServerFactory`.
   *
   * The application stops itself when the returned server closes.
   * @param transportName - Transport name exposed in request metadata and logs.
   * @returns The unconnected SDK server.
   * @throws {McpLifecycleError} When the application has already been started or stopped.
   */
  async startServer(transportName: string): Promise<McpServer> {
    return this.launch(transportName, /** Leaves connection to the caller. */ () => Promise.resolve());
  }

  /**
   * Runs startup once and lets a concurrent `stop` wait for it.
   * @param transportName - Transport name exposed in request metadata and logs.
   * @param connect - Connects the initialized server.
   * @returns The running SDK server.
   * @throws {McpLifecycleError} When the application has already been started or stopped.
   */
  private async launch(transportName: string, connect: (server: McpServer) => Promise<void>): Promise<McpServer> {
    if (this.currentState !== McpApplicationState.CREATED) {
      throw new McpLifecycleError(`Cannot start an application in state '${this.currentState}'`);
    }

    this.currentState = McpApplicationState.STARTING;
    this.transportName = transportName;
    const startup = this.initialize(connect);
    this.startup = { completed: startup };
    try {
      return await startup;
    } finally {
      this.startup = undefined;
    }
  }

  /**
   * Signals running handlers, waits for them within `shutdownTimeoutMs`, then disposes plugins and context.
   *
   * A handler that awaits this method waits for itself, so shutdown then takes the full timeout.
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
  ): Promise<CallToolResult | InputRequiredResult> {
    const requestId = String(extra.mcpReq.id);
    try {
      const parsed = inputValidated ? input : this.parseInput(compiled.feature.inputSchema, input);
      return await this.executeFeature(
        compiled,
        parsed,
        extra,
        /** Invokes the compiled feature implementation. */ (effective, invocation) =>
          this.executeToolHandler(compiled, effective, invocation)
      );
    } catch (error) {
      this.logFailure('MCP tool failed', compiled, requestId, error);
      return mapToolError(error, requestId);
    }
  }

  /**
   * Creates application dependencies, initializes plugins, and connects the server.
   * @param connect - Connects the initialized server.
   * @returns The running SDK server.
   * @throws {Error} When dependency creation, plugin setup, transport connection, or startup cancellation fails.
   */
  private async initialize(connect: (server: McpServer) => Promise<void>): Promise<McpServer> {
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

      const server = this.createServer();
      await connect(server);
      this.assertStartupActive();
      this.currentState = McpApplicationState.RUNNING;
      this.logger.info('MCP application started', {
        transport: this.transportName,
        features: this.registry.list().length,
      });
      return server;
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
   * Creates the SDK server, registers features, and stops the application when the server closes.
   * @returns The unconnected SDK server.
   */
  private createServer(): McpServer {
    this.server = createManagedServer(
      this.options.identity,
      { instructions: this.options.instructions },
      /** Releases the application unless shutdown caused the close. */ () => {
        if (!this.rootController.signal.aborted) void this.stop(CONNECTION_CLOSED_REASON);
      }
    );
    registerSdkFeatures(this.server, this.registry.list(), this);
    return this.server;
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
  ): Promise<ReadResourceResult | InputRequiredResult> {
    return this.executeProtocolFeature(
      compiled,
      { uri },
      extra,
      /** Invokes the compiled feature implementation. */ (input, invocation) =>
        compiled.feature.handler({ input, context: invocation.context, request: invocation.request })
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
  ): Promise<ReadResourceResult | InputRequiredResult> {
    return this.executeProtocolFeature(
      compiled,
      { uri, variables },
      extra,
      /** Invokes the compiled feature implementation. */ (input, invocation) =>
        compiled.feature.handler({ input, context: invocation.context, request: invocation.request })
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
      /** Invokes the compiled feature implementation. */ (input, invocation) =>
        list({ input, context: invocation.context, request: invocation.request })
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
  ): Promise<GetPromptResult | InputRequiredResult> {
    const parsed = inputValidated ? input : this.parseInput(compiled.feature.argsSchema, input);
    return this.executeProtocolFeature(
      compiled,
      parsed,
      extra,
      /** Invokes the compiled feature implementation. */ (effective, invocation) =>
        compiled.feature.handler({ input: effective, context: invocation.context, request: invocation.request })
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
  private async executeProtocolFeature<TInput, TResult>(
    compiled: Readonly<CompiledFeature<TContext>>,
    input: TInput,
    extra: Readonly<SdkRequestExtra>,
    handler: (input: TInput, invocation: McpMiddlewareInvocation<TContext, TInput>) => MaybePromise<TResult>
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
   * @param handler - Terminal step, which receives the input as middleware left it.
   * @returns The handler or middleware result.
   * @throws {McpLifecycleError} When the application is not accepting requests.
   * @throws {McpCancellationError} When the request was cancelled before it started.
   * @throws {McpTimeoutError} When the invocation exceeds its timeout.
   */
  private async executeFeature<TInput, TResult>(
    compiled: Readonly<CompiledFeature<TContext>>,
    input: TInput,
    extra: Readonly<SdkRequestExtra>,
    handler: (input: TInput, invocation: McpMiddlewareInvocation<TContext, TInput>) => MaybePromise<TResult>
  ): Promise<TResult> {
    const context = this.requireRunningContext();
    const cancellation = this.createInvocationCancellation(extra);
    const timeoutMs = compiled.feature.kind === McpFeatureKind.TOOL ? compiled.feature.policy?.timeoutMs : undefined;
    const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs;
    const invocation: McpMiddlewareInvocation<TContext, TInput> = {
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
        /** Invokes the feature after middleware processing. */ () =>
          Promise.resolve(handler(invocation.input, invocation))
      );
      this.trackOperation(operation);
      return await this.executeWithTimeout(operation, cancellation.controller, effectiveTimeout);
    } finally {
      cancellation.dispose();
    }
  }

  /**
   * Remembers running work, including handlers that outlive their timeout, so shutdown can wait for it.
   * @param operation - Middleware and handler execution.
   */
  private trackOperation(operation: Readonly<Promise<unknown>>): void {
    /** Forgets the settled operation. */
    const finish = (): void => {
      this.activeOperations.delete(settled);
    };
    const settled = operation.then(finish, finish);
    this.activeOperations.add(settled);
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
    /** Reports client cancellation to the handler. */
    const cancel = (): void => {
      controller.abort(new McpCancellationError());
    };
    /** Reports shutdown to the handler. */
    const shutDown = (): void => {
      controller.abort(new McpLifecycleError('The MCP application is stopping'));
    };
    this.rootController.signal.addEventListener(ABORT_EVENT_NAME, shutDown, { once: true });
    extra.mcpReq.signal.addEventListener(ABORT_EVENT_NAME, cancel, { once: true });
    if (this.rootController.signal.aborted) shutDown();
    if (extra.mcpReq.signal.aborted) cancel();
    return {
      controller,
      /** Removes cancellation listeners owned by this invocation. */
      dispose: (): void => {
        this.rootController.signal.removeEventListener(ABORT_EVENT_NAME, shutDown);
        extra.mcpReq.signal.removeEventListener(ABORT_EVENT_NAME, cancel);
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
    const { signal } = controller;
    const requestState = extra.mcpReq.requestState?.();
    return {
      id: String(extra.mcpReq.id),
      feature: compiled.feature.name,
      plugin: compiled.plugin.name,
      transport: this.transportName,
      signal,
      startedAt: new Date(),
      principal: buildPrincipal(extra),
      inputResponses: extra.mcpReq.inputResponses,
      requestState: typeof requestState === 'string' ? requestState : undefined,
      /**
       * Sends progress while this request is active.
       * @param update - Progress to report.
       * @returns A promise that settles once the update is sent or dropped.
       */
      reportProgress: (update) => this.sendProgress(extra, signal, update),
    };
  }

  /**
   * Sends a progress notification if the client supplied a token. Failures are logged because progress is optional.
   * @param extra - SDK request metadata.
   * @param signal - Invocation signal; no progress follows its cancellation.
   * @param update - Progress to report.
   */
  private async sendProgress(
    extra: Readonly<SdkRequestExtra>,
    signal: Readonly<AbortSignal>,
    update: Readonly<McpProgressUpdate>
  ): Promise<void> {
    const progressToken = extra.mcpReq._meta?.progressToken;
    if (progressToken === undefined || signal.aborted) return;
    try {
      await extra.mcpReq.notify?.({ method: PROGRESS_NOTIFICATION, params: { ...update, progressToken } });
    } catch (error) {
      this.logger.debug('Failed to report MCP progress', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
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
              const error = new McpTimeoutError(timeoutMs);
              controller.abort(error);
              reject(error);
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
   * Applies tool policies around the handler: scopes, rate limit, cache, then execution.
   * @param compiled - Tool and owning plugin metadata.
   * @param input - Parsed tool input.
   * @param invocation - Middleware invocation carrying the context and request metadata.
   * @returns A cached or newly produced tool result.
   */
  private async executeToolHandler(
    compiled: CompiledToolFeature<TContext>,
    input: Readonly<Record<string, unknown>>,
    invocation: Readonly<McpMiddlewareInvocation<TContext>>
  ): Promise<CallToolResult | InputRequiredResult> {
    const { feature } = compiled;
    const { request } = invocation;
    this.enforceAuthorization(feature, request.principal);
    if (feature.policy?.rateLimit) await this.enforceRateLimit(feature, feature.policy.rateLimit, request.principal);

    const cacheKey = this.cacheKey(feature, input, request);
    if (!cacheKey) return this.produceToolResult(feature, input, invocation);
    return this.executeCachedRead(feature, input, invocation, cacheKey);
  }

  /**
   * Returns a cached result, waits for an identical running read, or runs the handler and caches its result.
   * @param feature - Tool to run on a miss.
   * @param input - Parsed tool input.
   * @param invocation - Middleware invocation carrying the context and request metadata.
   * @param cacheKey - Cache key.
   * @returns The cached or new result.
   * @throws {McpCancellationError} When the caller was cancelled before the handler started.
   */
  private async executeCachedRead(
    feature: Readonly<ToolDefinition<TContext>>,
    input: Readonly<Record<string, unknown>>,
    invocation: Readonly<McpMiddlewareInvocation<TContext>>,
    cacheKey: string
  ): Promise<CallToolResult | InputRequiredResult> {
    const { request } = invocation;
    const runningBefore = this.pendingReads.get(cacheKey);
    let lookup = await this.findCachedResult(feature, cacheKey);
    // Do not await between finding no running read and registering this one, or simultaneous calls would all run.
    // An earlier read may also have finished during the lookup, which then missed its result.
    const running = lookup?.result ? undefined : (this.pendingReads.get(cacheKey) ?? runningBefore);
    if (running) {
      // Callers wait once. When that read stores nothing, each of them runs the handler itself.
      await settledOrAborted(running, request.signal);
      lookup = await this.findCachedResult(feature, cacheKey);
    }
    if (lookup?.result) return markParsedOutput(lookup.result);
    if (request.signal.aborted) throw new McpCancellationError();
    const read = this.produceToolResult(feature, input, invocation);
    const stored = this.storeRead(feature, cacheKey, read, lookup?.revision);
    this.trackOperation(stored);
    this.pendingReads.track(cacheKey, settledOrAborted(stored, request.signal));
    return read;
  }

  /**
   * Caches the result of a read once it succeeds. Callers receive the result without waiting for the store.
   * @param feature - Tool whose cache policy applies.
   * @param cacheKey - Cache key.
   * @param read - Running handler, whose failure is reported to its own caller.
   * @param revision - Marker from the lookup that preceded the handler, or undefined to cache nothing.
   */
  private async storeRead(
    feature: Readonly<ToolDefinition<TContext>>,
    cacheKey: string,
    read: Readonly<Promise<CallToolResult | InputRequiredResult>>,
    revision: string | undefined
  ): Promise<void> {
    const result = await read;
    if (revision === undefined || isInputRequiredResult(result) || result.isError) return;
    await this.cacheResult(feature, cacheKey, result, revision);
  }

  /**
   * Looks up a cached result, treating a failing store as a miss.
   * @param feature - Tool whose cache policy applies.
   * @param cacheKey - Cache key.
   * @returns The lookup, or undefined when the store failed and the new result must not be cached.
   */
  private async findCachedResult(
    feature: Readonly<ToolDefinition<TContext>>,
    cacheKey: string
  ): Promise<McpCacheLookup | undefined> {
    try {
      const tags = feature.policy?.cache?.tags ?? [];
      return await this.limitStoreTime(/** Reads the cache. */ () => this.policyStore.readResult(cacheKey, tags));
    } catch (error) {
      this.logStoreFailure('Failed to read the MCP cache', feature.name, error);
      return undefined;
    }
  }

  /**
   * Caches a JSON copy of a result. A failing store does not fail the call.
   * @param feature - Tool whose cache policy applies.
   * @param cacheKey - Cache key.
   * @param result - Successful, validated result.
   * @param revision - Marker from the lookup that preceded the handler.
   */
  private async cacheResult(
    feature: Readonly<ToolDefinition<TContext>>,
    cacheKey: string,
    result: Readonly<CallToolResult>,
    revision: string
  ): Promise<void> {
    const policy = feature.policy?.cache;
    const snapshot = snapshotToolResult(result);
    if (!policy || !snapshot) return;
    try {
      const { ttlMs, tags = [] } = policy;
      const entry = { result: snapshot, ttlMs, tags, revision };
      await this.limitStoreTime(/** Writes the cache. */ () => this.policyStore.storeResult(cacheKey, entry));
    } catch (error) {
      this.logStoreFailure('Failed to write the MCP cache', feature.name, error);
    }
  }

  /**
   * Clears cached results after a tool that may have changed data. A failing store does not fail the call.
   * @param feature - Tool whose invalidation tags apply.
   */
  private async invalidateTags(feature: Readonly<ToolDefinition<TContext>>): Promise<void> {
    const tags = feature.policy?.invalidates;
    if (!tags?.length) return;
    try {
      await this.limitStoreTime(/** Clears tagged results. */ () => this.policyStore.invalidate(tags));
    } catch (error) {
      this.logStoreFailure('Failed to invalidate the MCP cache; results may be out of date', feature.name, error);
    }
  }

  /**
   * Runs a policy store operation, failing it when the store does not answer in time.
   * @param operation - Store operation.
   * @returns The operation's result.
   */
  private limitStoreTime<TResult>(operation: () => MaybePromise<TResult>): Promise<TResult> {
    return this.executeWithTimeout(
      Promise.resolve().then(operation),
      new AbortController(),
      MCP_POLICY_STORE_TIMEOUT_MS
    );
  }

  /**
   * Records a policy store failure that callers do not see.
   * @param message - Event description.
   * @param feature - Name of the affected tool.
   * @param error - Original failure.
   */
  private logStoreFailure(message: string, feature: string, error: unknown): void {
    this.logger.error(message, { feature, error: error instanceof Error ? error.message : String(error) });
  }

  /**
   * Runs the handler and validates its output.
   * @param feature - Tool to run.
   * @param input - Parsed tool input.
   * @param invocation - Middleware invocation carrying the context and request metadata.
   * @returns The validated result, or a request for more input.
   * @throws {McpCancellationError} When the invocation was cancelled while the handler ran.
   */
  private async produceToolResult(
    feature: Readonly<ToolDefinition<TContext>>,
    input: Readonly<Record<string, unknown>>,
    invocation: Readonly<McpMiddlewareInvocation<TContext>>
  ): Promise<CallToolResult | InputRequiredResult> {
    const result = await this.runToolHandler(feature, input, invocation);
    if (invocation.request.signal.aborted) throw new McpCancellationError();
    if (isInputRequiredResult(result)) return result;
    return parseToolOutput(feature.outputSchema, result);
  }

  /**
   * Runs the handler and invalidates its declared tags once it settles.
   *
   * Invalidation also follows failures, cancellation, and timeouts, because the handler may already have changed data.
   * @param feature - Tool to run.
   * @param input - Parsed tool input.
   * @param invocation - Middleware invocation carrying the context and request metadata.
   * @returns The unmodified handler result.
   * @throws {McpCancellationError} When the invocation was cancelled while policies were being applied.
   */
  private async runToolHandler(
    feature: Readonly<ToolDefinition<TContext>>,
    input: Readonly<Record<string, unknown>>,
    invocation: Readonly<McpMiddlewareInvocation<TContext>>
  ): Promise<CallToolResult | InputRequiredResult> {
    if (invocation.request.signal.aborted) throw new McpCancellationError();
    try {
      return await feature.handler({ input, context: invocation.context, request: invocation.request });
    } finally {
      await this.invalidateTags(feature);
    }
  }

  /**
   * Counts the call against the caller's fixed window for this tool.
   * @param tool - Tool being called.
   * @param policy - Its rate-limit policy.
   * @param principal - Caller identity; unauthenticated callers share one window.
   * @throws {McpRateLimitError} When the caller has used the window's allowance.
   */
  private async enforceRateLimit(
    tool: Readonly<ToolDefinition<TContext>>,
    policy: Readonly<McpToolRateLimitPolicy>,
    principal: McpPrincipal | undefined
  ): Promise<void> {
    const key = JSON.stringify([this.options.identity.name, tool.name, principal?.id ?? null]);
    const retryAfterMs = await this.limitStoreTime(
      /** Counts the call. */ () => this.policyStore.countCall(key, policy)
    );
    if (retryAfterMs !== undefined) throw new McpRateLimitError(retryAfterMs);
  }

  /**
   * Builds the cache key for one tool call.
   * @param tool - Tool whose cache policy applies.
   * @param input - Parsed tool input.
   * @param request - Supplies the principal that isolates entries, and any answers to an earlier input request.
   * @returns The key, or undefined when the tool is not cached, the input has no canonical form, or the call carries
   * answers, which must not affect other calls.
   */
  private cacheKey(
    tool: Readonly<ToolDefinition<TContext>>,
    input: Readonly<Record<string, unknown>>,
    request: Readonly<McpRequestContext>
  ): string | undefined {
    const policy = tool.policy?.cache;
    if (!policy || request.inputResponses !== undefined || request.requestState !== undefined) return undefined;
    // A store can outlive a release, whose results may not match the next release's output schema.
    const { name, version } = this.options.identity;
    const isolateByPrincipal = policy.varyByPrincipal ?? true;
    const principalKey = isolateByPrincipal ? (request.principal?.id ?? null) : SHARED_CACHE_PRINCIPAL_ID;
    return createCacheKey([name, version, tool.name, principalKey, input]);
  }

  /**
   * Waits for cancelled startup to release partial resources before completing shutdown.
   * @param startup - In-progress startup operation cancelled by `stop`.
   * @param reason - Diagnostic shutdown reason written to the logger.
   */
  private async cleanupAfterStartup(startup: Readonly<Promise<unknown>>, reason: string): Promise<void> {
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
   * Signals and waits for active work, closes the SDK server, then disposes plugins and context.
   * @param reason - Abort reason observed through the application signal.
   */
  private async cleanup(reason: string): Promise<void> {
    this.rootController.abort(reason);
    await this.drainOperations();
    await this.closeSdkServer();
    const context = this.context;
    if (context !== undefined) {
      await this.disposePlugins(context.value);
      await this.disposeApplicationContext(context.value);
    }
    this.initializedPlugins = [];
    if (!this.options.policyStore) await this.policyStore.clear();
    this.server = undefined;
    this.context = undefined;
  }

  /** Waits for running handlers so they do not use disposed dependencies, up to the shutdown timeout. */
  private async drainOperations(): Promise<void> {
    const timeoutMs = this.options.shutdownTimeoutMs ?? DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS;
    if (this.activeOperations.size === 0 || timeoutMs === 0) return;
    const deadline = new AbortController();
    const timer = globalThis.setTimeout(
      /** Ends the wait. */ () => {
        deadline.abort();
      },
      timeoutMs
    );
    await settledOrAborted(Promise.all(this.activeOperations), deadline.signal);
    globalThis.clearTimeout(timer);
    if (this.activeOperations.size > 0) {
      this.logger.warn('MCP handlers were still running at shutdown', { count: this.activeOperations.size });
    }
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
