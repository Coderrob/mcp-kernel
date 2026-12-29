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
  Client,
  GetPromptResult,
  ListResourcesResult,
  ReadResourceResult,
  ToolAnnotations,
  Transport,
} from '@modelcontextprotocol/client';
import type { AuthInfo, InputRequiredResult, Notification, RequestId } from '@modelcontextprotocol/server';
import type { z } from 'zod';

import type { McpFeatureKind } from '../shared/constants/mcp-protocol.js';
import type { Logger } from './logging.js';

/** A value that may be produced synchronously or asynchronously. */
export type MaybePromise<T> = T | Promise<T>;

/** Identity and authorization data resolved by the active transport. */
export interface McpPrincipal {
  /** OAuth client ID. It identifies a client application, so users of the same client share it. */
  id: string;
  scopes: readonly string[];
  /** Verified transport attributes, such as a user subject supplied through `authInfo.extra`. */
  attributes?: Readonly<Record<string, unknown>>;
}

/** Metadata shared by middleware and handlers for one protocol request. */
export interface McpRequestContext {
  id: string;
  feature: string;
  plugin: string;
  transport: string;
  /**
   * Aborts on timeout, client cancellation, or shutdown. Its `reason` is an `McpTimeoutError`,
   * `McpCancellationError`, or `McpLifecycleError` respectively.
   */
  signal: AbortSignal;
  startedAt: Date;
  principal?: McpPrincipal;
  /** Answers to an earlier `inputRequired` result, keyed as requested. The client supplies them, so validate them. */
  inputResponses?: Readonly<Record<string, unknown>>;
  /** State returned by the client from an earlier `inputRequired` result. Treat it as untrusted input. */
  requestState?: string;
  /** Sends a progress update when the client asked for them, and otherwise does nothing. Never rejects. */
  reportProgress(update: McpProgressUpdate): Promise<void>;
}

/** Progress of a running request. */
export interface McpProgressUpdate {
  /** Amount completed so far; must increase with each update. */
  progress: number;
  total?: number;
  message?: string;
}

/** Strongly typed input, application dependencies, and request metadata passed to a handler. */
export interface McpInvocation<TInput, TContext> {
  input: TInput;
  context: TContext;
  request: McpRequestContext;
}

/** Controls local result caching for a read-only tool. */
export interface McpToolCachePolicy {
  ttlMs: number;
  /** Entries are isolated by principal ID (the OAuth client, not the user) unless this is explicitly false. */
  varyByPrincipal?: boolean;
  /** Groups that a writing tool can clear through `invalidates`. */
  tags?: readonly string[];
}

/** Controls the per-principal request allowance for a tool. */
export interface McpToolRateLimitPolicy {
  maxRequests: number;
  windowMs: number;
}

/** Declarative execution policies enforced by the MCP application boundary. */
export interface McpToolPolicy {
  /** Milliseconds before the call fails; at most `MAX_MCP_TIMEOUT_MS`. The handler is signalled, not terminated. */
  timeoutMs?: number;
  /** Scopes the authenticated principal must all hold. Unauthenticated transports always fail this check. */
  requiredScopes?: readonly string[];
  cache?: McpToolCachePolicy;
  rateLimit?: McpToolRateLimitPolicy;
  /** Cache tags cleared whenever the handler settles, including after an error, cancellation, or timeout. */
  invalidates?: readonly string[];
}

/** Immutable runtime definition for an MCP tool. */
export interface ToolDefinition<TContext> {
  readonly kind: McpFeatureKind.TOOL;
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly outputSchema?: z.ZodObject<z.ZodRawShape>;
  readonly annotations?: ToolAnnotations;
  readonly policy?: McpToolPolicy;
  handler(
    invocation: McpInvocation<Record<string, unknown>, TContext>
  ): MaybePromise<CallToolResult | InputRequiredResult>;
}

/** Immutable runtime definition for a fixed-URI MCP resource. */
export interface ResourceDefinition<TContext> {
  readonly kind: McpFeatureKind.RESOURCE;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly uri: string;
  readonly mimeType?: string;
  readonly handler: (
    invocation: McpInvocation<{ uri: URL }, TContext>
  ) => MaybePromise<ReadResourceResult | InputRequiredResult>;
}

/** Immutable runtime definition for a parameterized MCP resource. */
export interface ResourceTemplateDefinition<TContext> {
  readonly kind: McpFeatureKind.RESOURCE_TEMPLATE;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly uriTemplate: string;
  readonly mimeType?: string;
  readonly list?: (invocation: McpInvocation<Record<string, never>, TContext>) => MaybePromise<ListResourcesResult>;
  readonly handler: (
    invocation: McpInvocation<{ uri: URL; variables: Readonly<Record<string, string | string[]>> }, TContext>
  ) => MaybePromise<ReadResourceResult | InputRequiredResult>;
}

/** Zod shape accepted by the MCP SDK for prompt string arguments. */
export type McpPromptArgsShape = Record<string, z.ZodString | z.ZodOptional<z.ZodString>>;

/** Immutable runtime definition for an MCP prompt. */
export interface PromptDefinition<TContext> {
  readonly kind: McpFeatureKind.PROMPT;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly argsSchema: z.ZodObject<McpPromptArgsShape>;
  handler(
    invocation: McpInvocation<Record<string, unknown>, TContext>
  ): MaybePromise<GetPromptResult | InputRequiredResult>;
}

/** Union of all feature kinds supported by the kernel. */
export type McpFeature<TContext> =
  | ToolDefinition<TContext>
  | ResourceDefinition<TContext>
  | ResourceTemplateDefinition<TContext>
  | PromptDefinition<TContext>;

/** Dependencies supplied to plugin startup and disposal hooks. */
export interface McpPluginLifecycle<TContext> {
  context: TContext;
  signal: AbortSignal;
  logger: Logger;
}

/** A named, versioned collection of MCP features and lifecycle hooks. */
export interface PluginDefinition<TContext> {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly features: readonly McpFeature<TContext>[];
  readonly setup?: (lifecycle: McpPluginLifecycle<TContext>) => MaybePromise<void>;
  readonly dispose?: (lifecycle: McpPluginLifecycle<TContext>) => MaybePromise<void>;
}

/** Compiled tool entry with a top-level discriminant for safe dispatch. */
export interface CompiledToolFeature<TContext> {
  readonly kind: McpFeatureKind.TOOL;
  readonly plugin: PluginDefinition<TContext>;
  readonly feature: ToolDefinition<TContext>;
}

/** Compiled fixed-resource entry with a top-level discriminant for safe dispatch. */
export interface CompiledResourceFeature<TContext> {
  readonly kind: McpFeatureKind.RESOURCE;
  readonly plugin: PluginDefinition<TContext>;
  readonly feature: ResourceDefinition<TContext>;
}

/** Compiled resource-template entry with a top-level discriminant for safe dispatch. */
export interface CompiledResourceTemplateFeature<TContext> {
  readonly kind: McpFeatureKind.RESOURCE_TEMPLATE;
  readonly plugin: PluginDefinition<TContext>;
  readonly feature: ResourceTemplateDefinition<TContext>;
}

/** Compiled prompt entry with a top-level discriminant for safe dispatch. */
export interface CompiledPromptFeature<TContext> {
  readonly kind: McpFeatureKind.PROMPT;
  readonly plugin: PluginDefinition<TContext>;
  readonly feature: PromptDefinition<TContext>;
}

/** Registry entry that retains a narrowed feature and its owning plugin. */
export type CompiledFeature<TContext> =
  | CompiledToolFeature<TContext>
  | CompiledResourceFeature<TContext>
  | CompiledResourceTemplateFeature<TContext>
  | CompiledPromptFeature<TContext>;

/** Data visible to middleware for the current feature invocation. */
export interface McpMiddlewareInvocation<TContext, TInput = unknown> {
  /**
   * Input after validation. Assign a replacement before calling `next` to change what the handler receives.
   * The replacement must have the same parsed shape, because it is not validated again.
   */
  input: TInput;
  context: TContext;
  request: McpRequestContext;
  kind: McpFeatureKind;
}

/** Onion-style middleware that may observe, short-circuit, or delegate an invocation, or replace its input or result. */
export type McpMiddleware<TContext> = <TResult>(
  invocation: McpMiddlewareInvocation<TContext>,
  next: () => Promise<TResult>
) => Promise<TResult>;

/** Services available while the application context is being created. */
export interface McpRuntimeContext {
  signal: AbortSignal;
  logger: Logger;
}

/** Capacities of the in-memory state behind tool policies. */
export interface McpPolicyStoreOptions {
  /** Maximum number of cached tool results; 1,000 by default. */
  cacheCapacity?: number;
  /** Maximum number of rate-limit windows; 10,000 by default. */
  rateLimitCapacity?: number;
}

/** Outcome of looking up a cached result. */
export interface McpCacheLookup {
  /** Independent copy of the unexpired result, or undefined on a miss. */
  result?: CallToolResult;
  /** Opaque marker for the current state of the requested tags, passed back to `storeResult`. */
  revision: string;
}

/** Successful tool result to cache. */
export interface McpCacheEntry {
  /** JSON-compatible result that nothing else refers to. */
  result: CallToolResult;
  ttlMs: number;
  tags: readonly string[];
  /** Marker returned by the lookup that preceded the read. */
  revision: string;
}

/**
 * State behind caching and rate limiting. `createPolicyStore` keeps it in memory.
 *
 * Implement this interface to share state between processes, for example through a database. Methods may be
 * asynchronous; one that takes longer than two seconds counts as failed. A cache failure is logged and the handler runs;
 * a `countCall` failure rejects the call.
 */
export interface McpPolicyStore {
  /** Looks up a cached result and the current state of its tags. */
  readResult(key: string, tags: readonly string[]): MaybePromise<McpCacheLookup>;
  /** Caches a result unless the store was cleared or one of its tags was invalidated since `entry.revision`. */
  storeResult(key: string, entry: McpCacheEntry): MaybePromise<void>;
  /** Removes results that share a tag and prevents reads already in progress from being cached. */
  invalidate(tags: readonly string[]): MaybePromise<void>;
  /** Counts one call. Returns the milliseconds until the window ends when the call is over the limit. */
  countCall(key: string, policy: McpToolRateLimitPolicy): MaybePromise<number | undefined>;
  /** Discards every cached result and rate-limit window, and prevents reads already in progress from being cached. */
  clear(): MaybePromise<void>;
}

/** Caller identity simulated by `connectTestClient`. */
export interface McpTestPrincipal {
  id: string;
  scopes?: readonly string[];
  attributes?: Readonly<Record<string, unknown>>;
}

/** Options for an in-memory test connection. */
export interface McpTestClientOptions {
  /** Signs the client in, as an authenticated transport would. Omit it to test an unauthenticated caller. */
  principal?: McpTestPrincipal;
}

/** Configuration used to construct an isolated MCP application. */
export interface CreateMcpServerOptions<TContext> {
  identity: { name: string; version: string };
  instructions?: string;
  plugins: readonly PluginDefinition<TContext>[];
  createContext(runtime: McpRuntimeContext): MaybePromise<TContext>;
  disposeContext?(context: TContext): MaybePromise<void>;
  middleware?: readonly McpMiddleware<TContext>[];
  logger?: Logger;
  /** Timeout for every feature kind; a tool's `timeoutMs` takes precedence. At most `MAX_MCP_TIMEOUT_MS`. */
  defaultTimeoutMs?: number;
  /**
   * Milliseconds that shutdown waits for running handlers after signalling them; 5,000 by default.
   * Zero disposes plugins and context immediately.
   */
  shutdownTimeoutMs?: number;
  /**
   * State shared with other applications built from the same definitions, such as one from `createPolicyStore`.
   * Stopping an application leaves it intact. Cannot be combined with the capacity options.
   */
  policyStore?: McpPolicyStore;
  /** Maximum number of cached tool results retained by the application. */
  cacheCapacity?: number;
  /** Maximum number of principal-specific rate-limit records retained by the application. */
  rateLimitCapacity?: number;
}

/** Lazily creates a named SDK transport for an application instance. */
export interface McpTransportFactory {
  readonly name: string;
  create(): Transport;
}

/** The parts of the SDK request context used by the kernel. Any SDK `ServerContext` satisfies this contract. */
export interface SdkRequestExtra {
  mcpReq: {
    id: RequestId;
    signal: AbortSignal;
    _meta?: { progressToken?: string | number };
    inputResponses?: Record<string, unknown>;
    requestState?: () => unknown;
    notify?: (notification: Notification) => Promise<void>;
  };
  http?: { authInfo?: AuthInfo };
}

/** Invokes one compiled MCP tool through the application boundary. */
export type McpToolInvoker<TContext> = (
  compiled: CompiledToolFeature<TContext>,
  input: Record<string, unknown>,
  extra: SdkRequestExtra,
  inputValidated?: boolean
) => Promise<CallToolResult | InputRequiredResult>;

/** Invokes one compiled fixed resource through the application boundary. */
export type McpResourceInvoker<TContext> = (
  compiled: CompiledResourceFeature<TContext>,
  uri: URL,
  extra: SdkRequestExtra
) => Promise<ReadResourceResult | InputRequiredResult>;

/** Invokes one compiled resource template through the application boundary. */
export type McpResourceTemplateInvoker<TContext> = (
  compiled: CompiledResourceTemplateFeature<TContext>,
  uri: URL,
  variables: Readonly<Record<string, string | string[]>>,
  extra: SdkRequestExtra
) => Promise<ReadResourceResult | InputRequiredResult>;

/** Lists concrete resources exposed by one compiled resource template. */
export type McpResourceTemplateLister<TContext> = (
  compiled: CompiledResourceTemplateFeature<TContext>,
  extra: SdkRequestExtra
) => Promise<ListResourcesResult>;

/** Invokes one compiled MCP prompt through the application boundary. */
export type McpPromptInvoker<TContext> = (
  compiled: CompiledPromptFeature<TContext>,
  input: Record<string, unknown>,
  extra: SdkRequestExtra,
  inputValidated?: boolean
) => Promise<GetPromptResult | InputRequiredResult>;

/** Application callbacks consumed by the MCP SDK registration adapter. */
export interface McpFeatureRuntime<TContext> {
  invokeTool: McpToolInvoker<TContext>;
  invokeResource: McpResourceInvoker<TContext>;
  invokeResourceTemplate: McpResourceTemplateInvoker<TContext>;
  listResourceTemplate: McpResourceTemplateLister<TContext>;
  invokePrompt: McpPromptInvoker<TContext>;
}

/** Serializable manifest metadata for one registered feature. */
export interface McpManifestFeature {
  kind: McpFeatureKind;
  name: string;
  plugin: string;
  title?: string;
  description?: string;
  uri?: string;
  uriTemplate?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  policy?: McpToolPolicy;
}

/** Deterministic description of a server and all registered plugin features. */
export interface McpManifest {
  server: { name: string; version: string };
  plugins: Array<{ name: string; version: string; description?: string }>;
  features: McpManifestFeature[];
}

/** Official SDK client connection paired with an in-memory server transport. */
export interface McpTestConnection {
  client: Client;
  close(): Promise<void>;
}
