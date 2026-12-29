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
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult, InputRequiredResult } from '@modelcontextprotocol/server';
import {
  acceptedContent,
  InMemoryTransport,
  inputRequired,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  MAX_MCP_TIMEOUT_MS,
  MCP_POLICY_STORE_TIMEOUT_MS,
  McpApplicationState,
  McpFeatureKind,
} from '../shared/constants/mcp-protocol.js';
import type { Logger } from '../types/logging.js';
import type {
  CompiledToolFeature,
  McpFeature,
  McpInvocation,
  McpMiddleware,
  McpMiddlewareInvocation,
  McpPolicyStore,
  SdkRequestExtra,
} from '../types/mcp.js';
import type { ICachedReadFixture, IMcpApplicationTestContext as TestContext } from '../types/mcp-testing.js';
import type { McpApplication } from './application.js';
import { createMcpServer } from './application.js';
import { definePlugin, definePrompt, defineResource, defineResourceTemplate, defineTool } from './definitions.js';
import {
  McpCancellationError,
  McpConfigurationError,
  McpErrorCode,
  McpHarnessError,
  McpInputError,
  McpLifecycleError,
  McpNotFoundError,
  McpTimeoutError,
  McpUpstreamError,
} from './errors.js';
import { createPolicyStore } from './policy-store.js';
import { errorResult as createErrorResult, jsonResult, textResult } from './results.js';
import { connectTestClient } from './testing.js';
import { defineTransport } from './transports.js';

const CACHE_TAG = 'values';
const EMPTY_STORE: McpPolicyStore = {
  readResult: () => ({ revision: '' }),
  storeResult: () => undefined,
  invalidate: () => undefined,
  countCall: () => undefined,
  clear: () => undefined,
};
const RECORDS_READ_SCOPE = 'records:read';

/**
 * Creates a logger that records error messages without writing test output.
 * @param errors - Mutable collection receiving error messages.
 * @returns A logger suitable for lifecycle failure tests.
 */
function createRecordingLogger(errors: string[]): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message) => errors.push(message),
  };
}

/**
 * Creates the SDK request metadata needed for direct application-boundary tests.
 * @param scopes - Optional authenticated caller scopes.
 * @param clientId - Authenticated caller identity used by principal-aware policies.
 * @returns Request metadata with an isolated cancellation signal.
 */
function createRequestExtra(
  scopes?: readonly string[],
  clientId = 'test-client',
  signal = new AbortController().signal
): SdkRequestExtra {
  return {
    mcpReq: { id: 'direct-request', signal },
    http: scopes
      ? { authInfo: { token: 'test-token', clientId, scopes: [...scopes], extra: { tenant: 'test' } } }
      : undefined,
  };
}

/**
 * Creates an application containing every supported MCP feature kind.
 * @param counter - Mutable call counter used to verify result caching.
 * @returns An isolated MCP application for a contract test.
 */
function createTestApplication(counter = { calls: 0 }): McpApplication<TestContext> {
  const echo = defineTool<TestContext>()({
    name: 'echo_value',
    description: 'Echo a value.',
    inputSchema: z.object({ value: z.string().min(1) }),
    outputSchema: z.object({ echo: z.string() }),
    annotations: { readOnlyHint: true },
    policy: { cache: { ttlMs: 10_000 } },
    handler({ input, context }) {
      counter.calls += 1;
      return jsonResult({ echo: `${context.prefix}${input.value}` });
    },
  });

  const missing = defineTool<TestContext>()({
    name: 'missing_value',
    description: 'Return a typed not-found error.',
    inputSchema: z.object({}),
    handler() {
      throw new McpNotFoundError('Value', 'missing');
    },
  });

  const status = defineResource<TestContext>({
    name: 'server_status',
    uri: 'test://status',
    description: 'Current test status.',
    handler({ input, context }) {
      return { contents: [{ uri: String(input.uri), mimeType: 'text/plain', text: `${context.prefix}ready` }] };
    },
  });

  const item = defineResourceTemplate<TestContext>({
    name: 'example_item',
    uriTemplate: 'test://items/{id}',
    description: 'A test item.',
    list() {
      return { resources: [{ name: 'one', uri: 'test://items/one' }] };
    },
    handler({ input }) {
      return { contents: [{ uri: String(input.uri), text: String(input.variables.id) }] };
    },
  });

  const explain = definePrompt<TestContext>()({
    name: 'explain_topic',
    description: 'Create an explanation request.',
    argsSchema: z.object({ topic: z.string().min(1) }),
    handler({ input, context }) {
      return {
        messages: [{ role: 'user', content: { type: 'text', text: `${context.prefix}${input.topic}` } }],
      };
    },
  });

  return createMcpServer<TestContext>({
    identity: { name: 'test-server', version: '1.0.0' },
    plugins: [
      definePlugin({ name: 'test-plugin', version: '1.0.0', features: [echo, missing, status, item, explain] }),
    ],
    createContext: () => ({ prefix: 'test:' }),
  });
}

/**
 * Finds a compiled tool and preserves its discriminated runtime type.
 * @param app - Application whose registry is inspected.
 * @param name - Tool name to resolve.
 * @returns The named compiled tool.
 */
function findTool(app: Readonly<McpApplication<TestContext>>, name: string): CompiledToolFeature<TestContext> {
  const compiled = app
    .listFeatures()
    .find(
      /** Selects the requested compiled tool. */ (entry): entry is CompiledToolFeature<TestContext> =>
        entry.kind === McpFeatureKind.TOOL && entry.feature.name === name
    );
  if (!compiled) throw new Error(`Missing test tool '${name}'`);
  return compiled;
}

/**
 * Creates a rejected promise for testing defensive handling of non-Error failures.
 * @param reason - Foreign rejection value to propagate.
 * @returns A promise rejected with the supplied value.
 */
function rejectWith(reason: unknown): Promise<never> {
  const deferred = Promise.withResolvers<never>();
  deferred.reject(reason);
  return deferred.promise;
}

/**
 * Creates an application around the supplied features.
 * @param features - Features placed in one plugin.
 * @param middleware - Optional middleware applied to every feature.
 * @param logger - Optional logger receiving kernel events.
 * @returns An isolated application.
 */
function createFeatureApplication(
  features: readonly McpFeature<TestContext>[],
  middleware: readonly McpMiddleware<TestContext>[] = [],
  logger?: Logger
): McpApplication<TestContext> {
  return createMcpServer<TestContext>({
    identity: { name: 'feature-server', version: '1.0.0' },
    plugins: [definePlugin({ name: 'feature-plugin', version: '1.0.0', features })],
    middleware,
    logger,
    createContext: () => ({ prefix: '' }),
  });
}

describe('MCP application', () => {
  it('should cache transformed inputs without mixing distinct dates', async () => {
    const tool = defineTool<TestContext>()({
      name: 'by_date',
      description: 'Return the requested date.',
      inputSchema: z.object({ day: z.string().transform((value) => new Date(value)) }),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler: ({ input }) => textResult(input.day.toISOString()),
    });
    const connection = await connectTestClient(createFeatureApplication([tool]));
    try {
      await connection.client.callTool({ name: tool.name, arguments: { day: '2020-01-01' } });
      expect(await connection.client.callTool({ name: tool.name, arguments: { day: '2026-06-06' } })).toMatchObject(
        textResult('2026-06-06T00:00:00.000Z')
      );
    } finally {
      await connection.close();
    }
  });

  it('should run a tool without caching when its input or result has no safe cached form', async () => {
    const handler = vi.fn((): CallToolResult => jsonResult({ count: 1n }));
    const bigintResult = defineTool<TestContext>()({
      name: 'bigint_result',
      description: 'Return a value that JSON cannot represent.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler,
    });
    const mapInput = defineTool<TestContext>()({
      name: 'map_input',
      description: 'Receive a map.',
      inputSchema: z.object({ value: z.string().transform((value) => new Map([[value, value]])) }),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler: ({ input }) => textResult([...input.value.keys()].join()),
    });
    const app = createFeatureApplication([bigintResult, mapInput]);
    const connection = await connectTestClient(app);
    try {
      await app.invokeTool(findTool(app, bigintResult.name), {}, createRequestExtra());
      await app.invokeTool(findTool(app, bigintResult.name), {}, createRequestExtra());
      expect(handler).toHaveBeenCalledTimes(2);
      const map = findTool(app, mapInput.name);
      expect(await app.invokeTool(map, { value: 'one' }, createRequestExtra())).toEqual(textResult('one'));
      expect(await app.invokeTool(map, { value: 'two' }, createRequestExtra())).toEqual(textResult('two'));
    } finally {
      await connection.close();
    }
  });

  it('should protect cached results from later mutation', async () => {
    const tool = defineTool<TestContext>()({
      name: 'cached_text',
      description: 'Return cached text.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler: () => textResult('value'),
    });
    const app = createFeatureApplication([tool]);
    const connection = await connectTestClient(app);
    try {
      const produced = await app.invokeTool(findTool(app, tool.name), {}, createRequestExtra());
      if (Array.isArray(produced.content)) produced.content.push({ type: 'text', text: 'mutated' });
      const firstHit = await app.invokeTool(findTool(app, tool.name), {}, createRequestExtra());
      expect(firstHit).toEqual(textResult('value'));
      if (Array.isArray(firstHit.content)) firstHit.content.push({ type: 'text', text: 'mutated' });
      const secondHit = await app.invokeTool(findTool(app, tool.name), {}, createRequestExtra());
      expect(secondHit).toEqual(textResult('value'));
    } finally {
      await connection.close();
    }
  });

  it('should not cache a read that overlapped an invalidating write', async () => {
    let value = 1;
    const firstRead = Promise.withResolvers<undefined>();
    const readStarted = Promise.withResolvers<undefined>();
    const read = defineTool<TestContext>()({
      name: 'overlapped_read',
      description: 'Read a value, pausing the first call.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000, tags: [CACHE_TAG] } },
      async handler() {
        const observed = value;
        readStarted.resolve(undefined);
        await firstRead.promise;
        return jsonResult({ value: observed });
      },
    });
    const write = defineTool<TestContext>()({
      name: 'overlapping_write',
      description: 'Change the value.',
      inputSchema: z.object({}),
      policy: { invalidates: [CACHE_TAG] },
      handler() {
        value = 2;
        return jsonResult({ value });
      },
    });
    const app = createFeatureApplication([read, write]);
    const connection = await connectTestClient(app);
    try {
      const pending = app.invokeTool(findTool(app, read.name), {}, createRequestExtra());
      await readStarted.promise;
      await app.invokeTool(findTool(app, write.name), {}, createRequestExtra());
      firstRead.resolve(undefined);
      await pending;
      expect(await app.invokeTool(findTool(app, read.name), {}, createRequestExtra())).toMatchObject({
        structuredContent: { value: 2 },
      });
    } finally {
      await connection.close();
    }
  });

  it('should invalidate after a write that commits and then times out or fails', async () => {
    let value = 1;
    const finishWrite = Promise.withResolvers<undefined>();
    const read = defineTool<TestContext>()({
      name: 'tagged_read',
      description: 'Read a cached value.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 60_000, tags: [CACHE_TAG] } },
      handler: () => jsonResult({ value }),
    });
    const slowWrite = defineTool<TestContext>()({
      name: 'slow_write',
      description: 'Commit before exceeding the timeout.',
      inputSchema: z.object({}),
      policy: { timeoutMs: 5, invalidates: [CACHE_TAG] },
      async handler() {
        value = 2;
        await finishWrite.promise;
        return jsonResult({ value });
      },
    });
    const failingWrite = defineTool<TestContext>()({
      name: 'failing_write',
      description: 'Commit before failing.',
      inputSchema: z.object({}),
      policy: { invalidates: [CACHE_TAG] },
      handler() {
        value = 3;
        throw new Error('failed after commit');
      },
    });
    const app = createFeatureApplication([read, slowWrite, failingWrite]);
    const connection = await connectTestClient(app);
    const call = (name: string): Promise<CallToolResult | InputRequiredResult> =>
      app.invokeTool(findTool(app, name), {}, createRequestExtra());
    vi.useFakeTimers();
    try {
      expect(await call(read.name)).toMatchObject({ structuredContent: { value: 1 } });
      const timedOut = call(slowWrite.name);
      await vi.advanceTimersByTimeAsync(5);
      expect(await timedOut).toMatchObject({ structuredContent: { error: { code: McpErrorCode.TIMEOUT } } });
      finishWrite.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(await call(read.name)).toMatchObject({ structuredContent: { value: 2 } });
      expect(await call(failingWrite.name)).toMatchObject({ isError: true });
      expect(await call(read.name)).toMatchObject({ structuredContent: { value: 3 } });
    } finally {
      vi.useRealTimers();
      await connection.close();
    }
  });

  it('should report a call cancelled while its handler ran as cancelled', async () => {
    const controller = new AbortController();
    const tool = defineTool<TestContext>()({
      name: 'cancelled_midway',
      description: 'Finish after cancellation.',
      inputSchema: z.object({}),
      handler() {
        controller.abort();
        return textResult('too late');
      },
    });
    const app = createFeatureApplication([tool]);
    const connection = await connectTestClient(app);
    try {
      expect(
        await app.invokeTool(findTool(app, tool.name), {}, createRequestExtra([], 'client', controller.signal))
      ).toMatchObject({ structuredContent: { error: { code: McpErrorCode.CANCELLED } } });
    } finally {
      await connection.close();
    }
  });

  it('should sanitize and log resource and prompt failures', async () => {
    const errors: string[] = [];
    const privateFailure = (): never => {
      throw new Error('private connection details');
    };
    const features = [
      defineResource<TestContext>({ name: 'private_resource', uri: 'test://private', handler: privateFailure }),
      defineResource<TestContext>({
        name: 'missing_resource',
        uri: 'test://missing',
        handler() {
          throw new McpNotFoundError('Record');
        },
      }),
      defineResource<TestContext>({
        name: 'conflicting_resource',
        uri: 'test://conflict',
        handler() {
          throw new McpHarnessError(McpErrorCode.CONFLICT, 'Record is locked', { retry: true });
        },
      }),
      defineResource<TestContext>({
        name: 'protocol_resource',
        uri: 'test://protocol',
        handler() {
          throw new ProtocolError(ProtocolErrorCode.InvalidRequest, 'deliberate protocol error');
        },
      }),
      defineResourceTemplate<TestContext>({
        name: 'private_template',
        uriTemplate: 'test://templates/{id}',
        list: privateFailure,
        handler: privateFailure,
      }),
      definePrompt<TestContext>()({ name: 'private_prompt', argsSchema: z.object({}), handler: privateFailure }),
      definePrompt<TestContext>()({
        name: 'invalid_prompt',
        argsSchema: z.object({}),
        handler() {
          throw new McpInputError('Topic is not supported');
        },
      }),
    ];
    const connection = await connectTestClient(createFeatureApplication(features, [], createRecordingLogger(errors)));
    const generic = { code: ProtocolErrorCode.InternalError, message: 'An unexpected error occurred' };
    const { client } = connection;
    try {
      await expect(client.readResource({ uri: 'test://private' })).rejects.toMatchObject(generic);
      await expect(client.readResource({ uri: 'test://templates/one' })).rejects.toMatchObject(generic);
      await expect(client.listResources()).rejects.toMatchObject(generic);
      await expect(client.getPrompt({ name: 'private_prompt', arguments: {} })).rejects.toMatchObject(generic);
      await expect(client.readResource({ uri: 'test://missing' })).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
        message: 'Record was not found',
        data: { uri: 'test://missing' },
      });
      await expect(client.readResource({ uri: 'test://conflict' })).rejects.toMatchObject({
        code: ProtocolErrorCode.InternalError,
        message: 'Record is locked',
        data: { code: McpErrorCode.CONFLICT, details: { retry: true } },
      });
      await expect(client.readResource({ uri: 'test://protocol' })).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidRequest,
        message: 'deliberate protocol error',
      });
      await expect(client.getPrompt({ name: 'invalid_prompt', arguments: {} })).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
        data: { code: McpErrorCode.INVALID_INPUT },
      });
    } finally {
      await connection.close();
    }
    expect(errors).toEqual(Array.from({ length: 8 }, () => 'MCP feature failed'));
  });

  it('should apply tool transforms once and preserve strict object validation through the SDK', async () => {
    const handler = vi.fn((invocation: McpInvocation<{ value: number }, TestContext>) => jsonResult(invocation.input));
    const tool = defineTool<TestContext>()({
      name: 'transformed_input',
      description: 'Transform an input once.',
      inputSchema: z.object({ value: z.string().transform((value) => value.length) }).strict(),
      handler,
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'transform-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'transform-plugin', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    try {
      expect(await connection.client.callTool({ name: tool.name, arguments: { value: 'hello' } })).toMatchObject({
        structuredContent: { value: 5 },
      });
      expect(
        await connection.client.callTool({ name: tool.name, arguments: { value: 'hello', extra: true } })
      ).toMatchObject({
        isError: true,
      });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await connection.close();
    }
  });

  it('should isolate anonymous callers from an authenticated principal named anonymous', async () => {
    const tool = defineTool<TestContext>()({
      name: 'isolated_identity',
      description: 'Keep authenticated and anonymous state separate.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 }, rateLimit: { maxRequests: 1, windowMs: 10_000 } },
      handler: ({ request }) => jsonResult({ authenticated: request.principal !== undefined }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'identity-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'identity-plugin', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    try {
      const compiled = findTool(app, tool.name);
      expect(await app.invokeTool(compiled, {}, createRequestExtra([], 'anonymous'))).toMatchObject({
        structuredContent: { authenticated: true },
      });
      expect(await app.invokeTool(compiled, {}, createRequestExtra())).toMatchObject({
        structuredContent: { authenticated: false },
      });
    } finally {
      await connection.close();
    }
  });

  it('should validate construction and enforce terminal lifecycle states', async () => {
    expect(() =>
      createMcpServer({ identity: { name: '', version: '1.0.0' }, plugins: [], createContext: () => ({}) })
    ).toThrow(McpConfigurationError);
    expect(() =>
      createMcpServer({
        identity: { name: 'invalid-capacity', version: '1.0.0' },
        plugins: [],
        cacheCapacity: 0,
        createContext: () => ({}),
      })
    ).toThrow(McpConfigurationError);
    expect(() =>
      createMcpServer({
        identity: { name: 'invalid-timeout', version: '1.0.0' },
        plugins: [],
        defaultTimeoutMs: 0,
        createContext: () => ({}),
      })
    ).toThrow(McpConfigurationError);
    expect(() =>
      createMcpServer({
        identity: { name: 'overflowing-timeout', version: '1.0.0' },
        plugins: [],
        defaultTimeoutMs: MAX_MCP_TIMEOUT_MS + 1,
        createContext: () => ({}),
      })
    ).toThrow(McpConfigurationError);

    const app = createTestApplication();
    expect(app.listFeatures()).toHaveLength(5);
    await app.stop();
    expect(app.state).toBe(McpApplicationState.STOPPED);
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    await expect(app.start(defineTransport('invalid-restart', () => serverTransport))).rejects.toThrow(
      /Cannot start an application/
    );
  });

  it('should serve tools, resources, templates, and prompts through the SDK', async () => {
    const app = createTestApplication();
    const connection = await connectTestClient(app);
    try {
      const tools = await connection.client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(['echo_value', 'missing_value']);

      const called = await connection.client.callTool({ name: 'echo_value', arguments: { value: 'hello' } });
      expect(called.isError).not.toBe(true);
      expect(called.structuredContent).toEqual({ echo: 'test:hello' });

      const resources = await connection.client.listResources();
      expect(resources.resources.map((resource) => resource.uri)).toContain('test://status');
      const read = await connection.client.readResource({ uri: 'test://status' });
      expect(read.contents[0]).toMatchObject({ text: 'test:ready' });

      const templates = await connection.client.listResourceTemplates();
      expect(templates.resourceTemplates[0]).toMatchObject({ name: 'example_item', uriTemplate: 'test://items/{id}' });
      const templated = await connection.client.readResource({ uri: 'test://items/one' });
      expect(templated.contents[0]).toMatchObject({ text: 'one' });

      const prompts = await connection.client.listPrompts();
      expect(prompts.prompts.map((prompt) => prompt.name)).toContain('explain_topic');
      const prompt = await connection.client.getPrompt({ name: 'explain_topic', arguments: { topic: 'MCP' } });
      expect(prompt.messages[0]).toMatchObject({ content: { type: 'text', text: 'test:MCP' } });
    } finally {
      await connection.close();
    }
    expect(app.state).toBe(McpApplicationState.STOPPED);
  });

  it('should map typed failures to MCP error results', async () => {
    const app = createTestApplication();
    const connection = await connectTestClient(app);
    try {
      const result = await connection.client.callTool({ name: 'missing_value', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: { code: McpErrorCode.NOT_FOUND, message: 'Value was not found', details: { reference: 'missing' } },
      });
    } finally {
      await connection.close();
    }
  });

  it('should enforce cache policy and create a deterministic manifest', async () => {
    const counter = { calls: 0 };
    const app = createTestApplication(counter);
    const firstManifest = app.manifest();
    expect(app.manifest()).toEqual(firstManifest);
    expect(firstManifest.features).toHaveLength(5);
    expect(firstManifest.features[0]).toMatchObject({
      kind: 'tool',
      name: 'echo_value',
      plugin: 'test-plugin',
      outputSchema: { type: 'object' },
    });

    const connection = await connectTestClient(app);
    try {
      await connection.client.callTool({ name: 'echo_value', arguments: { value: 'cached' } });
      await connection.client.callTool({ name: 'echo_value', arguments: { value: 'cached' } });
      expect(counter.calls).toBe(1);
    } finally {
      await connection.close();
    }
  });

  it('should enforce authorization, rate limits, timeouts, and output schemas', async () => {
    const protectedTool = defineTool<TestContext>()({
      name: 'protected_value',
      description: 'Require a caller scope.',
      inputSchema: z.object({}),
      policy: { requiredScopes: [RECORDS_READ_SCOPE] },
      handler: () => jsonResult({ allowed: true }),
    });
    const limitedTool = defineTool<TestContext>()({
      name: 'limited_value',
      description: 'Allow one request.',
      inputSchema: z.object({}),
      policy: { rateLimit: { maxRequests: 1, windowMs: 10_000 } },
      handler: () => jsonResult({ allowed: true }),
    });
    const slowTool = defineTool<TestContext>()({
      name: 'slow_value',
      description: 'Exceed its timeout.',
      inputSchema: z.object({}),
      policy: { timeoutMs: 5 },
      async handler() {
        await new Promise<never>(() => undefined);
        return jsonResult({ completed: true });
      },
    });
    const invalidOutputTool = defineTool<TestContext>()({
      name: 'invalid_output',
      description: 'Return output that violates its schema.',
      inputSchema: z.object({}),
      outputSchema: z.object({ value: z.string() }),
      handler: () => jsonResult({ value: 42 }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'policy-server', version: '1.0.0' },
      plugins: [
        definePlugin({
          name: 'policy-plugin',
          version: '1.0.0',
          features: [protectedTool, limitedTool, slowTool, invalidOutputTool],
        }),
      ],
      shutdownTimeoutMs: 0,
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    try {
      const unauthorized = await connection.client.callTool({ name: 'protected_value', arguments: {} });
      expect(unauthorized).toMatchObject({
        isError: true,
        structuredContent: { error: { code: McpErrorCode.AUTHENTICATION_REQUIRED } },
      });

      const first = await connection.client.callTool({ name: 'limited_value', arguments: {} });
      const second = await connection.client.callTool({ name: 'limited_value', arguments: {} });
      expect(first.isError).not.toBe(true);
      expect(second).toMatchObject({
        isError: true,
        structuredContent: { error: { code: McpErrorCode.RATE_LIMITED } },
      });

      vi.useFakeTimers();
      const timedOutPromise = connection.client.callTool({ name: 'slow_value', arguments: {} });
      await vi.advanceTimersByTimeAsync(5);
      const timedOut = await timedOutPromise;
      vi.useRealTimers();
      expect(timedOut).toMatchObject({
        isError: true,
        structuredContent: { error: { code: McpErrorCode.TIMEOUT } },
      });

      const invalidOutput = await connection.client.callTool({ name: 'invalid_output', arguments: {} });
      expect(invalidOutput).toMatchObject({
        isError: true,
        structuredContent: { error: { code: McpErrorCode.INTERNAL_ERROR } },
      });
    } finally {
      vi.useRealTimers();
      await connection.close();
    }
  });

  it('should cover authenticated policy, cache, rate-limit, and output-result branches', async () => {
    let cachedCalls = 0;
    let sharedCachedCalls = 0;
    const authenticated = defineTool<TestContext>()({
      name: 'authenticated',
      description: 'Require both test scopes.',
      inputSchema: z.object({}),
      policy: { requiredScopes: [RECORDS_READ_SCOPE, 'records:write'] },
      handler: () => jsonResult({ allowed: true }),
    });
    const cached = defineTool<TestContext>()({
      name: 'principal_cache',
      description: 'Cache independently for each caller.',
      inputSchema: z.object({ nested: z.object({ values: z.array(z.string()) }) }),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10, tags: ['principal-values'] } },
      handler: () => jsonResult({ call: ++cachedCalls }),
    });
    const limited = defineTool<TestContext>()({
      name: 'two_requests',
      description: 'Permit two requests per window.',
      inputSchema: z.object({}),
      policy: { rateLimit: { maxRequests: 2, windowMs: 10_000 } },
      handler: () => jsonResult({ allowed: true }),
    });
    const sharedCached = defineTool<TestContext>()({
      name: 'shared_cache',
      description: 'Share cached values only when explicitly configured.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10, varyByPrincipal: false } },
      handler: () => jsonResult({ call: ++sharedCachedCalls }),
    });
    const missingStructuredOutput = defineTool<TestContext>()({
      name: 'missing_structured_output',
      description: 'Return no structured output.',
      inputSchema: z.object({}),
      outputSchema: z.object({ value: z.string() }),
      handler: () => ({ content: [{ type: 'text', text: 'missing' }] }),
    });
    const errorResult = defineTool<TestContext>()({
      name: 'error_result',
      description: 'Return an explicit error result.',
      inputSchema: z.object({}),
      outputSchema: z.object({ status: z.literal('success') }),
      handler: () => createErrorResult(McpErrorCode.CONFLICT, 'expected error'),
    });
    const unmatchedInvalidation = defineTool<TestContext>()({
      name: 'unmatched_invalidation',
      description: 'Invalidate an unrelated cache tag.',
      inputSchema: z.object({}),
      policy: { invalidates: ['other-values'] },
      handler: () => jsonResult({ updated: true }),
    });
    const stringFailure = defineTool<TestContext>()({
      name: 'string_failure',
      description: 'Throw a non-Error value.',
      inputSchema: z.object({}),
      handler: () => rejectWith('string failure'),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'branch-server', version: '1.0.0' },
      plugins: [
        definePlugin({
          name: 'branch-plugin',
          version: '1.0.0',
          features: [
            authenticated,
            cached,
            sharedCached,
            limited,
            missingStructuredOutput,
            errorResult,
            unmatchedInvalidation,
            stringFailure,
          ],
        }),
      ],
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const insufficient = await app.invokeTool(
        findTool(app, 'authenticated'),
        {},
        createRequestExtra([RECORDS_READ_SCOPE])
      );
      expect(insufficient.structuredContent).toMatchObject({
        error: { code: McpErrorCode.INSUFFICIENT_PERMISSIONS },
      });
      const allowed = await app.invokeTool(
        findTool(app, 'authenticated'),
        {},
        createRequestExtra([RECORDS_READ_SCOPE, 'records:write'])
      );
      expect(allowed.isError).not.toBe(true);

      const cacheInput = { nested: { values: ['b', 'a'] } };
      await app.invokeTool(findTool(app, 'principal_cache'), cacheInput, createRequestExtra([RECORDS_READ_SCOPE]));
      await app.invokeTool(findTool(app, 'principal_cache'), cacheInput, createRequestExtra([RECORDS_READ_SCOPE]));
      await app.invokeTool(findTool(app, 'principal_cache'), cacheInput, createRequestExtra());
      await app.invokeTool(
        findTool(app, 'principal_cache'),
        cacheInput,
        createRequestExtra([RECORDS_READ_SCOPE], 'other-client')
      );
      expect(cachedCalls).toBe(3);
      vi.advanceTimersByTime(11);
      await app.invokeTool(findTool(app, 'principal_cache'), cacheInput, createRequestExtra([RECORDS_READ_SCOPE]));
      expect(cachedCalls).toBe(4);

      await app.invokeTool(findTool(app, 'shared_cache'), {}, createRequestExtra([RECORDS_READ_SCOPE], 'first-client'));
      await app.invokeTool(
        findTool(app, 'shared_cache'),
        {},
        createRequestExtra([RECORDS_READ_SCOPE], 'second-client')
      );
      expect(sharedCachedCalls).toBe(1);

      await app.invokeTool(findTool(app, 'two_requests'), {}, createRequestExtra());
      const second = await app.invokeTool(findTool(app, 'two_requests'), {}, createRequestExtra());
      const third = await app.invokeTool(findTool(app, 'two_requests'), {}, createRequestExtra());
      expect(second.isError).not.toBe(true);
      expect(third.structuredContent).toMatchObject({ error: { code: McpErrorCode.RATE_LIMITED } });

      const missingOutput = await app.invokeTool(findTool(app, 'missing_structured_output'), {}, createRequestExtra());
      expect(missingOutput.structuredContent).toMatchObject({ error: { code: McpErrorCode.INTERNAL_ERROR } });
      const expectedError = await app.invokeTool(findTool(app, 'error_result'), {}, createRequestExtra());
      expect(expectedError.structuredContent).toMatchObject({ error: { code: McpErrorCode.CONFLICT } });
      await app.invokeTool(findTool(app, 'unmatched_invalidation'), {}, createRequestExtra());
      expect((await app.invokeTool(findTool(app, 'string_failure'), {}, createRequestExtra())).isError).toBe(true);
    } finally {
      vi.useRealTimers();
      await connection.close();
    }
  });

  it('should return an empty template list and reject invocation before startup', async () => {
    const unlisted = defineResourceTemplate<TestContext>({
      name: 'unlisted',
      uriTemplate: 'test://unlisted/{id}',
      handler: ({ input }) => ({ contents: [{ uri: String(input.uri), text: 'value' }] }),
    });
    const tool = defineTool<TestContext>()({
      name: 'not_started',
      description: 'Exercise lifecycle validation.',
      inputSchema: z.object({}),
      handler: () => jsonResult({ value: true }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'created-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'created-plugin', version: '1.0.0', features: [unlisted, tool] })],
      createContext: () => ({ prefix: '' }),
    });
    const [template, compiledTool] = app.listFeatures();
    if (template.kind !== McpFeatureKind.RESOURCE_TEMPLATE || compiledTool.kind !== McpFeatureKind.TOOL) {
      throw new Error('Expected test features were not compiled');
    }
    await expect(
      app.listResourceTemplate({ ...template, feature: template.feature }, createRequestExtra())
    ).resolves.toEqual({
      resources: [],
    });
    const result = await app.invokeTool({ ...compiledTool, feature: compiledTool.feature }, {}, createRequestExtra());
    expect(result.structuredContent).toMatchObject({ error: { code: McpErrorCode.INVALID_LIFECYCLE } });
  });

  it('should cancel active work and make concurrent stops idempotent', async () => {
    const pending = defineTool<TestContext>()({
      name: 'pending',
      description: 'Wait until application shutdown.',
      inputSchema: z.object({}),
      handler: ({ request }) =>
        new Promise((resolve) => {
          request.signal.addEventListener(
            'abort',
            () => {
              resolve(jsonResult({ aborted: true }));
            },
            { once: true }
          );
        }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'cancellation-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'cancellation-plugin', version: '1.0.0', features: [pending] })],
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    const invocation = app.invokeTool(findTool(app, 'pending'), {}, createRequestExtra());
    const firstStop = app.stop('first-stop');
    const secondStop = app.stop('second-stop');
    await Promise.all([firstStop, secondStop, invocation]);
    await connection.close();
    expect(app.state).toBe(McpApplicationState.STOPPED);
  });

  it('should reject an already-aborted request without invoking its handler', async () => {
    const handler = vi.fn(() => jsonResult({ invoked: true }));
    const tool = defineTool<TestContext>()({
      name: 'pre_aborted',
      description: 'Must not run after request cancellation.',
      inputSchema: z.object({}),
      handler,
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'pre-aborted-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'pre-aborted-plugin', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    const controller = new AbortController();
    controller.abort();
    try {
      const result = await app.invokeTool(
        findTool(app, 'pre_aborted'),
        {},
        createRequestExtra([], 'client', controller.signal)
      );
      expect(handler).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({ error: { code: McpErrorCode.CANCELLED } });
    } finally {
      await connection.close();
    }
  });

  it('should cancel and clean up startup before stop resolves', async () => {
    const context = Promise.withResolvers<TestContext>();
    const disposeContext = vi.fn();
    const app = createMcpServer<TestContext>({
      identity: { name: 'startup-race-server', version: '1.0.0' },
      plugins: [],
      createContext: () => context.promise,
      disposeContext,
    });
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const startTransport = vi.spyOn(serverTransport, 'start');

    const starting = app.start(defineTransport('delayed-start', () => serverTransport));
    expect(app.state).toBe(McpApplicationState.STARTING);
    const stopping = app.stop('cancel-startup');
    context.resolve({ prefix: '' });

    await expect(starting).rejects.toThrow('startup was cancelled');
    await expect(stopping).resolves.toBeUndefined();
    expect(app.state).toBe(McpApplicationState.STOPPED);
    expect(startTransport).toHaveBeenCalledTimes(0);
    expect(disposeContext).toHaveBeenCalledTimes(1);
  });

  it('should classify only request-schema failures as invalid input', async () => {
    const validating = defineTool<TestContext>()({
      name: 'validate_inside_handler',
      description: 'Validate an internal value after request parsing.',
      inputSchema: z.object({ value: z.string() }),
      handler() {
        z.object({ upstreamValue: z.string() }).parse({ upstreamValue: false });
        return jsonResult({ unreachable: true });
      },
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'validation-boundary-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'validation-plugin', version: '1.0.0', features: [validating] })],
      createContext: () => ({ prefix: '' }),
    });
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    await app.start(defineTransport('validation-test', () => serverTransport));
    try {
      const compiled = findTool(app, 'validate_inside_handler');
      const invalidRequest = await app.invokeTool(compiled, { value: false }, createRequestExtra());
      const internalFailure = await app.invokeTool(compiled, { value: 'valid' }, createRequestExtra());

      expect(invalidRequest.structuredContent).toMatchObject({ error: { code: McpErrorCode.INVALID_INPUT } });
      expect(internalFailure.structuredContent).toEqual({
        error: {
          code: McpErrorCode.INTERNAL_ERROR,
          message: 'An unexpected error occurred',
          details: { requestId: 'direct-request' },
        },
      });
    } finally {
      await app.stop('validation-test-complete');
    }
  });

  it('should isolate cleanup failures and continue releasing owned resources', async () => {
    const errors: string[] = [];
    const firstPlugin = definePlugin<TestContext>({
      name: 'first-cleanup-plugin',
      version: '1.0.0',
      features: [],
      dispose() {
        throw new Error('first dispose failed');
      },
    });
    const secondPlugin = definePlugin<TestContext>({
      name: 'second-cleanup-plugin',
      version: '1.0.0',
      features: [],
      dispose: () => rejectWith('second dispose failed'),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'cleanup-server', version: '1.0.0' },
      plugins: [firstPlugin, secondPlugin],
      logger: createRecordingLogger(errors),
      createContext: () => ({ prefix: '' }),
      disposeContext: () => rejectWith('context dispose failed'),
    });
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    vi.spyOn(serverTransport, 'close').mockRejectedValueOnce(new Error('transport close failed'));
    await app.start(defineTransport('failing-close', () => serverTransport));
    await app.stop('cleanup-test');
    expect(errors).toEqual([
      'Failed to close MCP server',
      'Failed to dispose MCP plugin',
      'Failed to dispose MCP plugin',
      'Failed to dispose MCP context',
    ]);
  });

  it('should invalidate tagged cache entries after successful mutations', async () => {
    let reads = 0;
    const read = defineTool<TestContext>()({
      name: 'read_value',
      description: 'Read a cached value.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000, tags: ['values'] } },
      handler() {
        reads += 1;
        return jsonResult({ reads });
      },
    });
    const write = defineTool<TestContext>()({
      name: 'write_value',
      description: 'Invalidate cached values.',
      inputSchema: z.object({}),
      policy: { invalidates: ['values'] },
      handler: () => jsonResult({ updated: true }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'cache-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'cache-plugin', version: '1.0.0', features: [read, write] })],
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    try {
      await connection.client.callTool({ name: 'read_value', arguments: {} });
      await connection.client.callTool({ name: 'read_value', arguments: {} });
      expect(reads).toBe(1);
      await connection.client.callTool({ name: 'write_value', arguments: {} });
      await connection.client.callTool({ name: 'read_value', arguments: {} });
      expect(reads).toBe(2);
    } finally {
      await connection.close();
    }
  });

  it('should bound cache and rate-limit state by evicting the oldest entries', async () => {
    let cachedCalls = 0;
    const cached = defineTool<TestContext>()({
      name: 'bounded_cache',
      description: 'Cache unique values within a fixed capacity.',
      inputSchema: z.object({ key: z.string() }),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler() {
        cachedCalls += 1;
        return jsonResult({ cachedCalls });
      },
    });
    const limited = defineTool<TestContext>()({
      name: 'bounded_rate_limit',
      description: 'Rate limit callers within a fixed capacity.',
      inputSchema: z.object({}),
      policy: { rateLimit: { maxRequests: 1, windowMs: 10_000 } },
      handler: () => jsonResult({ allowed: true }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'bounded-state-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'bounded-state-plugin', version: '1.0.0', features: [cached, limited] })],
      cacheCapacity: 1,
      rateLimitCapacity: 1,
      createContext: () => ({ prefix: '' }),
    });
    const connection = await connectTestClient(app);
    try {
      for (const key of ['first', 'second', 'third', 'first']) {
        await app.invokeTool(findTool(app, 'bounded_cache'), { key }, createRequestExtra());
      }
      expect(cachedCalls).toBe(4);
      for (const clientId of ['first', 'second', 'third']) {
        await app.invokeTool(findTool(app, 'bounded_rate_limit'), {}, createRequestExtra([], clientId));
      }
      const evictedCaller = await app.invokeTool(
        findTool(app, 'bounded_rate_limit'),
        {},
        createRequestExtra([], 'first')
      );
      expect(evictedCaller.isError).not.toBe(true);
    } finally {
      await connection.close();
    }
  });

  it('should roll back initialized plugins and context when startup fails', async () => {
    const events: string[] = [];
    const app = createMcpServer<Record<string, never>>({
      identity: { name: 'rollback-server', version: '1.0.0' },
      plugins: [
        definePlugin({
          name: 'first-plugin',
          version: '1.0.0',
          features: [],
          setup: () => {
            events.push('setup:first');
          },
          dispose: () => {
            events.push('dispose:first');
          },
        }),
        definePlugin({
          name: 'second-plugin',
          version: '1.0.0',
          features: [],
          setup() {
            events.push('setup:second');
            throw new Error('setup failed');
          },
        }),
      ],
      createContext() {
        events.push('context:create');
        return {};
      },
      disposeContext() {
        events.push('context:dispose');
      },
    });
    const [, serverTransport] = InMemoryTransport.createLinkedPair();

    await expect(app.start(defineTransport('unused', () => serverTransport))).rejects.toThrow('setup failed');
    expect(app.state).toBe(McpApplicationState.STOPPED);
    expect(events).toEqual(['context:create', 'setup:first', 'setup:second', 'dispose:first', 'context:dispose']);
  });

  it('should parse prompt arguments once through the SDK and report direct input errors', async () => {
    const prompt = definePrompt<TestContext>()({
      name: 'mark_value',
      argsSchema: z.object({ value: z.string().overwrite((value) => `${value}!`) }),
      handler: ({ input }) => ({ messages: [{ role: 'user', content: { type: 'text', text: input.value } }] }),
    });
    const app = createFeatureApplication([prompt]);
    const connection = await connectTestClient(app);
    try {
      expect(await connection.client.getPrompt({ name: prompt.name, arguments: { value: 'x' } })).toMatchObject({
        messages: [{ content: { text: 'x!' } }],
      });
      const [compiled] = app.listFeatures();
      if (compiled.kind !== McpFeatureKind.PROMPT) throw new Error('Expected a prompt');
      await expect(app.invokePrompt(compiled, {}, createRequestExtra())).rejects.toThrow(McpInputError);
    } finally {
      await connection.close();
    }
  });

  it('should send clients only structured output that matches the published schema', async () => {
    const tool = defineTool<TestContext>()({
      name: 'loose_output',
      description: 'Return extra properties and omit a default.',
      inputSchema: z.object({}),
      outputSchema: z.object({ id: z.number(), status: z.string().default('active') }),
      handler: () => jsonResult({ id: 1, internal: true }),
    });
    const connection = await connectTestClient(createFeatureApplication([tool]));
    try {
      await connection.client.listTools();
      const result = await connection.client.callTool({ name: tool.name, arguments: {} });
      expect(result.structuredContent).toEqual({ id: 1, status: 'active' });
    } finally {
      await connection.close();
    }
  });

  it('should log underlying causes without sending them to clients', async () => {
    const records: unknown[] = [];
    const tool = defineTool<TestContext>()({
      name: 'failing_upstream',
      description: 'Fail with a private cause.',
      inputSchema: z.object({}),
      handler() {
        throw new McpUpstreamError('Service unavailable', { cause: new Error('connection refused') });
      },
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'cause-server', version: '1.0.0' },
      plugins: [definePlugin({ name: 'causes', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
      logger: { ...createRecordingLogger([]), error: (_message, fields) => records.push(fields) },
    });
    const connection = await connectTestClient(app);
    try {
      const result = await connection.client.callTool({ name: tool.name, arguments: {} });
      expect(JSON.stringify(result)).not.toContain('connection refused');
      expect(records).toEqual([expect.objectContaining({ causes: ['Error: connection refused'] })]);
    } finally {
      await connection.close();
    }
  });

  it('should share policy state between short-lived applications', async () => {
    const counter = { calls: 0 };
    const cached = defineTool<TestContext>()({
      name: 'shared_read',
      description: 'Count uncached reads.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 }, rateLimit: { maxRequests: 2, windowMs: 10_000 } },
      handler() {
        counter.calls += 1;
        return jsonResult({ calls: counter.calls });
      },
    });
    const policyStore = createPolicyStore();

    /** Serves one call with a new application, as a stateless HTTP server does. */
    const callOnce = async (name: string, clientId = 'one'): Promise<CallToolResult | InputRequiredResult> => {
      const app = createMcpServer<TestContext>({
        identity: { name, version: '1.0.0' },
        plugins: [definePlugin({ name: 'shared', version: '1.0.0', features: [cached] })],
        createContext: () => ({ prefix: '' }),
        policyStore,
      });
      const connection = await connectTestClient(app);
      try {
        return await app.invokeTool(findTool(app, cached.name), {}, createRequestExtra([], clientId));
      } finally {
        await connection.close();
      }
    };

    expect(await callOnce('first-server')).toMatchObject({ structuredContent: { calls: 1 } });
    expect(await callOnce('first-server')).toMatchObject({ structuredContent: { calls: 1 } });
    expect(await callOnce('first-server')).toMatchObject({
      structuredContent: { error: { code: McpErrorCode.RATE_LIMITED } },
    });
    expect(await callOnce('first-server', 'two')).toMatchObject({ structuredContent: { calls: 2 } });
    expect(await callOnce('second-server')).toMatchObject({ structuredContent: { calls: 3 } });
    expect(() =>
      createMcpServer<TestContext>({
        identity: { name: 'conflict', version: '1.0.0' },
        plugins: [],
        createContext: () => ({ prefix: '' }),
        policyStore,
        cacheCapacity: 1,
      })
    ).toThrow(McpConfigurationError);
  });
});

describe('MCP application shutdown', () => {
  it('should stop once when the client disconnects', async () => {
    const dispose = vi.fn();
    const app = createMcpServer<TestContext>({
      identity: { name: 'disconnect', version: '1.0.0' },
      plugins: [definePlugin<TestContext>({ name: 'owner', version: '1.0.0', features: [], dispose })],
      createContext: () => ({ prefix: '' }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await app.start(defineTransport('memory', () => serverTransport));
    await clientTransport.close();
    await vi.waitFor(() => {
      expect(app.state).toBe(McpApplicationState.STOPPED);
    });
    await app.stop();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('should dispose once when connecting fails', async () => {
    const dispose = vi.fn();
    const app = createMcpServer<TestContext>({
      identity: { name: 'connect-failure', version: '1.0.0' },
      plugins: [definePlugin<TestContext>({ name: 'owner', version: '1.0.0', features: [], dispose })],
      createContext: () => ({ prefix: '' }),
    });
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.start = (): Promise<never> => Promise.reject(new Error('connect failed'));
    await expect(app.start(defineTransport('memory', () => serverTransport))).rejects.toThrow('connect failed');
    expect(app.state).toBe(McpApplicationState.STOPPED);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('should let running handlers finish before disposing their dependencies', async () => {
    const events: string[] = [];
    const cleanup = Promise.withResolvers<undefined>();
    const tool = defineTool<TestContext>()({
      name: 'slow_cleanup',
      description: 'Clean up after shutdown is signalled.',
      inputSchema: z.object({}),
      async handler() {
        await cleanup.promise;
        events.push('handler finished');
        return textResult('done');
      },
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'drain', version: '1.0.0' },
      plugins: [definePlugin({ name: 'drain', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
      disposeContext: (): void => {
        events.push('context disposed');
      },
    });
    await connectTestClient(app);
    const call = app.invokeTool(findTool(app, tool.name), {}, createRequestExtra());
    const stopped = app.stop();
    cleanup.resolve(undefined);
    await Promise.all([call, stopped]);
    expect(events).toEqual(['handler finished', 'context disposed']);
  });

  it('should finish a running handler before disposal when the client disconnects', async () => {
    const events: unknown[] = [];
    const started = Promise.withResolvers<undefined>();
    const tool = defineTool<TestContext>()({
      name: 'interrupted_work',
      description: 'Clean up after a disconnect.',
      inputSchema: z.object({}),
      async handler({ request }) {
        const aborted = new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => {
            resolve();
          });
        });
        started.resolve(undefined);
        await aborted;
        await Promise.resolve();
        events.push(request.signal.reason);
        return textResult('done');
      },
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'interrupted', version: '1.0.0' },
      plugins: [definePlugin({ name: 'interrupted', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
      disposeContext: (): void => {
        events.push('context disposed');
      },
    });
    const { client } = await connectTestClient(app);
    const call = client.callTool({ name: tool.name, arguments: {} });
    const rejected = expect(call).rejects.toThrow('Connection closed');
    await started.promise;
    await client.close();
    await rejected;
    await vi.waitFor(() => {
      expect(app.state).toBe(McpApplicationState.STOPPED);
    });
    expect(events).toEqual([expect.any(McpLifecycleError), 'context disposed']);
  });

  it('should stop waiting for a stuck handler after the shutdown timeout', async () => {
    const warn = vi.fn();
    const tool = defineTool<TestContext>()({
      name: 'stuck_value',
      description: 'Never settle.',
      inputSchema: z.object({}),
      handler: (): Promise<never> => new Promise<never>(() => undefined),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'stuck', version: '1.0.0' },
      plugins: [definePlugin({ name: 'stuck', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
      shutdownTimeoutMs: 5,
      logger: { ...createRecordingLogger([]), warn },
    });
    await connectTestClient(app);
    void app.invokeTool(findTool(app, tool.name), {}, createRequestExtra());
    await app.stop();
    expect(app.state).toBe(McpApplicationState.STOPPED);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([-1, Number.NaN, MAX_MCP_TIMEOUT_MS + 1])('should reject a shutdown timeout of %s', (shutdownTimeoutMs) => {
    expect(() =>
      createMcpServer<TestContext>({
        identity: { name: 'invalid', version: '1.0.0' },
        plugins: [],
        createContext: () => ({ prefix: '' }),
        shutdownTimeoutMs,
      })
    ).toThrow('shutdownTimeoutMs must be at least zero');
  });
});

describe('MCP handler requests', () => {
  it('should tell handlers why they were aborted', async () => {
    const reasons: unknown[] = [];
    const tool = defineTool<TestContext>()({
      name: 'await_abort',
      description: 'Record the abort reason.',
      inputSchema: z.object({}),
      policy: { timeoutMs: 50 },
      async handler({ request }) {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => {
            resolve();
          });
        });
        reasons.push(request.signal.reason);
        return textResult('aborted');
      },
    });
    const app = createFeatureApplication([tool]);
    await connectTestClient(app);
    const compiled = findTool(app, tool.name);
    await app.invokeTool(compiled, {}, createRequestExtra());
    const client = new AbortController();
    const cancelled = app.invokeTool(compiled, {}, createRequestExtra(undefined, 'test-client', client.signal));
    client.abort();
    await cancelled;
    const interrupted = app.invokeTool(compiled, {}, createRequestExtra());
    await app.stop();
    await interrupted;
    expect(reasons).toEqual([
      expect.any(McpTimeoutError),
      expect.any(McpCancellationError),
      expect.any(McpLifecycleError),
    ]);
  });

  it('should pass input replaced by middleware without transforming it again', async () => {
    const tool = defineTool<TestContext>()({
      name: 'measure_text',
      description: 'Return a text length.',
      inputSchema: z.object({ text: z.string().transform((text) => text.length), tenant: z.string().default('none') }),
      handler: ({ input }) => jsonResult({ ...input }),
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'replace', version: '1.0.0' },
      plugins: [definePlugin({ name: 'replace', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
      middleware: [
        async <TResult>(
          invocation: McpMiddlewareInvocation<TestContext>,
          next: () => Promise<TResult>
        ): Promise<TResult> => {
          invocation.input = Object.assign({}, invocation.input, { tenant: 'acme' });
          return next();
        },
      ],
    });
    const connection = await connectTestClient(app);
    try {
      const result = await connection.client.callTool({ name: tool.name, arguments: { text: 'four' } });
      expect(result.structuredContent).toEqual({ text: 4, tenant: 'acme' });
    } finally {
      await connection.close();
    }
  });

  it('should report progress only when it is requested and can be delivered', async () => {
    const tool = defineTool<TestContext>()({
      name: 'report_progress',
      description: 'Report progress.',
      inputSchema: z.object({}),
      async handler({ request }) {
        await request.reportProgress({ progress: 1, total: 2 });
        return textResult('done');
      },
    });
    const app = createFeatureApplication([tool]);
    const connection = await connectTestClient(app);
    const updates: unknown[] = [];
    try {
      await connection.client.callTool(
        { name: tool.name, arguments: {} },
        { onprogress: (update) => updates.push(update) }
      );
      expect(updates).toEqual([{ progress: 1, total: 2 }]);
      const notify = vi.fn(() => Promise.reject(new Error('connection lost')));
      const { signal } = new AbortController();
      const compiled = findTool(app, tool.name);
      expect(await app.invokeTool(compiled, {}, { mcpReq: { id: 1, signal, notify } })).toEqual(textResult('done'));
      expect(notify).not.toHaveBeenCalled();
      const requested = { mcpReq: { id: 2, signal, notify, _meta: { progressToken: 'token' } } };
      expect(await app.invokeTool(compiled, {}, requested)).toEqual(textResult('done'));
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      await connection.close();
    }
  });

  it('should ask an earlier-revision client for input without caching the answer', async () => {
    const answerSchema = z.object({ name: z.string() });
    const handler = vi.fn(
      ({ request }: McpInvocation<Record<string, never>, TestContext>): CallToolResult | InputRequiredResult => {
        const answer = acceptedContent(request.inputResponses, 'name', answerSchema);
        if (answer) return textResult(`${answer.name} ${String(request.requestState)}`);
        return inputRequired({
          inputRequests: { name: inputRequired.elicit({ message: 'Name?', requestedSchema: answerSchema }) },
          requestState: 'step-two',
        });
      }
    );
    const tool = defineTool<TestContext>()({
      name: 'ask_name',
      description: 'Ask for a name.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler,
    });
    const app = createFeatureApplication([tool]);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await app.start(defineTransport('memory', () => serverTransport));
    const client = new Client({ name: 'answers', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: { name: 'Ada' } }));
    await client.connect(clientTransport);
    try {
      const first = await client.callTool({ name: tool.name, arguments: {} });
      expect(first.content).toEqual([{ type: 'text', text: 'Ada step-two' }]);
      await client.callTool({ name: tool.name, arguments: {} });
      expect(handler).toHaveBeenCalledTimes(4);
    } finally {
      await client.close();
      await app.stop();
    }
  });
});

describe('MCP identical reads', () => {
  /**
   * Starts an application with one cached tool.
   * @param handler - Handler under test.
   * @returns The application and a function that calls the tool.
   */
  async function createCachedRead(
    handler: (signal: AbortSignal) => Promise<CallToolResult>
  ): Promise<ICachedReadFixture> {
    const tool = defineTool<TestContext>()({
      name: 'shared_read',
      description: 'Read a shared value.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler: ({ request }) => handler(request.signal),
    });
    const app = createFeatureApplication([tool]);
    const connection = await connectTestClient(app);
    const call = (signal?: AbortSignal): Promise<CallToolResult | InputRequiredResult> =>
      app.invokeTool(findTool(app, tool.name), {}, createRequestExtra(undefined, 'test-client', signal));
    return { connection, call };
  }

  it('should run the handler once for simultaneous identical reads', async () => {
    const value = Promise.withResolvers<CallToolResult>();
    const handler = vi.fn(() => value.promise);
    const { call, connection } = await createCachedRead(handler);
    const calls = [call(), call(), call()];
    value.resolve(textResult('value'));
    expect(await Promise.all(calls)).toEqual([textResult('value'), textResult('value'), textResult('value')]);
    expect(handler).toHaveBeenCalledTimes(1);
    await connection.close();
  });

  it('should run the handler once for applications that share a policy store', async () => {
    const value = Promise.withResolvers<CallToolResult>();
    const handler = vi.fn(() => value.promise);
    const tool = defineTool<TestContext>()({
      name: 'shared_read',
      description: 'Read a shared value.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler,
    });
    const policyStore = createPolicyStore();
    const apps = [1, 2].map(() =>
      createMcpServer<TestContext>({
        identity: { name: 'shared', version: '1.0.0' },
        plugins: [definePlugin({ name: 'shared', version: '1.0.0', features: [tool] })],
        createContext: () => ({ prefix: '' }),
        policyStore,
      })
    );
    const connections = await Promise.all(apps.map((app) => connectTestClient(app)));
    const calls = apps.map((app) => app.invokeTool(findTool(app, tool.name), {}, createRequestExtra()));
    value.resolve(textResult('value'));
    expect(await Promise.all(calls)).toEqual([textResult('value'), textResult('value')]);
    expect(handler).toHaveBeenCalledTimes(1);
    await Promise.all(connections.map((connection) => connection.close()));
  });

  it('should run waiting reads after the first one fails', async () => {
    const value = Promise.withResolvers<CallToolResult>();
    const handler = vi.fn(() => Promise.resolve(textResult('value')));
    handler.mockImplementationOnce(() => value.promise);
    const { call, connection } = await createCachedRead(handler);
    const calls = [call(), call(), call()];
    value.reject(new Error('failed'));
    const results = await Promise.all(calls);
    expect(results.map((result) => result.isError === true)).toEqual([true, false, false]);
    expect(handler).toHaveBeenCalledTimes(3);
    await connection.close();
  });

  it('should release callers when they or the running read are cancelled', async () => {
    const stuck = Promise.withResolvers<CallToolResult>();
    const handler = vi.fn(() => Promise.resolve(textResult('value')));
    handler.mockImplementationOnce(() => stuck.promise);
    const { call, connection } = await createCachedRead(handler);
    const leader = new AbortController();
    const waiter = new AbortController();
    const leading = call(leader.signal);
    const cancelled = call(waiter.signal);
    const waiting = call();
    waiter.abort();
    expect(await cancelled).toMatchObject({ structuredContent: { error: { code: McpErrorCode.CANCELLED } } });
    leader.abort();
    expect(await waiting).toEqual(textResult('value'));
    stuck.resolve(textResult('late'));
    expect(await leading).toMatchObject({ structuredContent: { error: { code: McpErrorCode.CANCELLED } } });
    expect(await call()).toEqual(textResult('value'));
    await connection.close();
  });

  it('should keep sharing a running read after a waiting caller is cancelled', async () => {
    const value = Promise.withResolvers<CallToolResult>();
    const handler = vi.fn(() => value.promise);
    const { call, connection } = await createCachedRead(handler);
    const waiter = new AbortController();
    const leading = call();
    const cancelled = call(waiter.signal);
    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledTimes(1);
    });
    waiter.abort();
    expect(await cancelled).toMatchObject({ structuredContent: { error: { code: McpErrorCode.CANCELLED } } });
    const later = call();
    value.resolve(textResult('value'));
    expect(await Promise.all([leading, later])).toEqual([textResult('value'), textResult('value')]);
    expect(handler).toHaveBeenCalledTimes(1);
    await connection.close();
  });

  it('should return a cached result while another identical read is stuck', async () => {
    const first = Promise.withResolvers<CallToolResult>();
    const stuck = Promise.withResolvers<CallToolResult>();
    const handler = vi.fn(() => stuck.promise);
    handler.mockImplementationOnce(() => first.promise);
    handler.mockImplementationOnce(() => Promise.resolve(textResult('value')));
    const { call, connection } = await createCachedRead(handler);
    const [failing, succeeding, waiting] = [call(), call(), call()];
    first.reject(new Error('failed'));
    expect((await failing).isError).toBe(true);
    expect(await succeeding).toEqual(textResult('value'));
    expect(await call()).toEqual(textResult('value'));
    expect(handler).toHaveBeenCalledTimes(3);
    stuck.resolve(textResult('late'));
    await waiting;
    await connection.close();
  });
});

describe('MCP startup cleanup', () => {
  it('should reject calls that arrive while a failed startup is cleaned up', async () => {
    const handler = vi.fn(() => textResult('ran'));
    const tool = defineTool<TestContext>()({
      name: 'late_call',
      description: 'Must not use disposed dependencies.',
      inputSchema: z.object({}),
      handler,
    });
    const results: unknown[] = [];
    const app: McpApplication<TestContext> = createMcpServer<TestContext>({
      identity: { name: 'late', version: '1.0.0' },
      plugins: [
        definePlugin({
          name: 'late',
          version: '1.0.0',
          features: [tool],
          async dispose() {
            results.push(await app.invokeTool(findTool(app, tool.name), {}, createRequestExtra()));
          },
        }),
      ],
      createContext: () => ({ prefix: '' }),
    });
    const [transport] = InMemoryTransport.createLinkedPair();
    vi.spyOn(transport, 'start').mockRejectedValueOnce(new Error('offline'));
    await expect(app.start({ name: 'offline', create: () => transport })).rejects.toThrow('offline');
    expect(results).toMatchObject([{ isError: true }]);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('MCP asynchronous policy stores', () => {
  const read = defineTool<TestContext>()({
    name: 'stored_read',
    description: 'Read a value.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    policy: { cache: { ttlMs: 10_000, tags: [CACHE_TAG] }, rateLimit: { maxRequests: 2, windowMs: 10_000 } },
    handler: () => jsonResult({ id: globalThis.crypto.randomUUID() }),
  });
  const write = defineTool<TestContext>()({
    name: 'stored_write',
    description: 'Change a value.',
    inputSchema: z.object({}),
    policy: { invalidates: [CACHE_TAG] },
    handler: () => textResult('written'),
  });

  /**
   * Starts an application that uses a policy store.
   * @param policyStore - Store under test.
   * @param errors - Receives logged error messages.
   * @param version - Server version.
   * @returns A function that calls a tool by name.
   */
  async function createCaller(
    policyStore: McpPolicyStore,
    errors: string[] = [],
    version = '1.0.0'
  ): Promise<(name: string) => Promise<CallToolResult | InputRequiredResult>> {
    const app = createMcpServer<TestContext>({
      identity: { name: 'stored', version },
      plugins: [definePlugin({ name: 'stored', version: '1.0.0', features: [read, write] })],
      createContext: () => ({ prefix: '' }),
      logger: createRecordingLogger(errors),
      policyStore,
    });
    await connectTestClient(app);
    return (name) => app.invokeTool(findTool(app, name), {}, createRequestExtra());
  }

  it('should cache, invalidate, and limit calls through promises', async () => {
    const memory = createPolicyStore();
    const call = await createCaller({
      readResult: async (key, tags) => memory.readResult(key, tags),
      storeResult: async (key, entry) => memory.storeResult(key, entry),
      invalidate: async (tags) => memory.invalidate(tags),
      countCall: async (key, policy) => memory.countCall(key, policy),
      clear: async () => memory.clear(),
    });
    const [first, second] = await Promise.all([call(read.name), call(read.name)]);
    expect(second).toEqual(first);
    expect(await call(read.name)).toMatchObject({ structuredContent: { error: { code: McpErrorCode.RATE_LIMITED } } });
    await memory.clear();
    const third = await call(read.name);
    await call(write.name);
    expect(await call(read.name)).not.toEqual(third);
  });

  it('should keep serving when the cache fails but reject calls it cannot count', async () => {
    const errors: string[] = [];
    const memory = createPolicyStore();
    const fail = (): Promise<never> => Promise.reject(new Error('store offline'));
    const readFails = await createCaller({ ...EMPTY_STORE, readResult: fail }, errors);
    expect((await readFails(read.name)).isError).not.toBe(true);
    const writeFails = await createCaller(
      {
        ...EMPTY_STORE,
        readResult: (key, tags) => memory.readResult(key, tags),
        storeResult: fail,
        invalidate: fail,
      },
      errors
    );
    expect((await writeFails(read.name)).isError).not.toBe(true);
    expect(await writeFails(write.name)).toEqual(textResult('written'));
    expect(errors).toEqual([
      'Failed to read the MCP cache',
      'Failed to write the MCP cache',
      'Failed to invalidate the MCP cache; results may be out of date',
    ]);
    const countFails = await createCaller({ ...EMPTY_STORE, countCall: fail });
    expect(await countFails(read.name)).toMatchObject({
      structuredContent: { error: { code: McpErrorCode.INTERNAL_ERROR } },
    });
  });

  it('should not let a stalled store hold up calls', async () => {
    const errors: string[] = [];
    const stall = (): Promise<never> => Promise.withResolvers<never>().promise;
    const cacheStalls = await createCaller(
      { ...EMPTY_STORE, readResult: stall, storeResult: stall, invalidate: stall },
      errors
    );
    const writeStalls = await createCaller({ ...EMPTY_STORE, storeResult: stall }, errors);
    const countStalls = await createCaller({ ...EMPTY_STORE, countCall: stall });
    vi.useFakeTimers();
    try {
      expect((await writeStalls(read.name)).isError).not.toBe(true);
      const calls = Promise.all([cacheStalls(read.name), cacheStalls(write.name), countStalls(read.name)]);
      await vi.advanceTimersByTimeAsync(MCP_POLICY_STORE_TIMEOUT_MS);
      const [readResult, writeResult, countResult] = await calls;
      expect(readResult.isError).not.toBe(true);
      expect(writeResult).toEqual(textResult('written'));
      expect(countResult).toMatchObject({ structuredContent: { error: { code: McpErrorCode.TIMEOUT } } });
    } finally {
      vi.useRealTimers();
    }
    expect(errors.toSorted()).toEqual([
      'Failed to invalidate the MCP cache; results may be out of date',
      'Failed to read the MCP cache',
      'Failed to write the MCP cache',
    ]);
  });

  it('should not reuse results cached by another server version', async () => {
    const policyStore = createPolicyStore();
    const current = await createCaller(policyStore);
    const next = await createCaller(policyStore, [], '2.0.0');
    const result = await current(read.name);
    expect(await next(read.name)).not.toEqual(result);
  });

  it('should not start a handler that was cancelled while its call was being counted', async () => {
    const handler = vi.fn(() => textResult('ran'));
    const counted = Promise.withResolvers<undefined>();
    const tool = defineTool<TestContext>()({
      name: 'counted_write',
      description: 'Change a value.',
      inputSchema: z.object({}),
      policy: { rateLimit: { maxRequests: 1, windowMs: 1_000 } },
      handler,
    });
    const app = createMcpServer<TestContext>({
      identity: { name: 'counted', version: '1.0.0' },
      plugins: [definePlugin({ name: 'counted', version: '1.0.0', features: [tool] })],
      createContext: () => ({ prefix: '' }),
      policyStore: { ...EMPTY_STORE, countCall: () => counted.promise },
    });
    const connection = await connectTestClient(app);
    const client = new AbortController();
    const call = app.invokeTool(
      findTool(app, tool.name),
      {},
      createRequestExtra(undefined, 'test-client', client.signal)
    );
    client.abort();
    counted.resolve(undefined);
    expect((await call).isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    await connection.close();
  });
});
