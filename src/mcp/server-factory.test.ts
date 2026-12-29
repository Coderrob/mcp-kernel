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
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { acceptedContent, createMcpHandler, InMemoryTransport, inputRequired } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { McpApplicationState } from '../shared/constants/mcp-protocol.js';
import type { IFactoryFixture } from '../types/mcp-testing.js';
import type { McpApplication } from './application.js';
import { createMcpServer } from './application.js';
import { definePlugin, definePrompt, defineTool } from './definitions.js';
import { McpErrorCode } from './errors.js';
import { createPolicyStore } from './policy-store.js';
import { jsonResult, textResult } from './results.js';
import { createServerFactory } from './server-factory.js';

const EARLIER_REVISION = '2025-11-25';
const READ_SCOPE = 'read';
const MODERN_REVISION = '2026-07-28';
const confirmationSchema = z.object({ confirm: z.boolean() });

/**
 * Creates a factory whose applications share policy state and are recorded for inspection.
 * @returns The factory and every application it created.
 */
function createFixture(): IFactoryFixture {
  const applications: McpApplication<object>[] = [];
  const counter = { calls: 0 };
  const count = defineTool()({
    name: 'count_reads',
    description: 'Count uncached reads and report progress.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    policy: { cache: { ttlMs: 10_000 } },
    async handler({ request }) {
      counter.calls += 1;
      await request.reportProgress({ progress: 1, message: request.transport });
      return jsonResult({ calls: counter.calls });
    },
  });
  const confirm = defineTool()({
    name: 'confirm_action',
    description: 'Ask before acting.',
    inputSchema: z.object({}),
    handler({ request }) {
      if (acceptedContent(request.inputResponses, 'confirm', confirmationSchema)) return textResult('confirmed');
      return inputRequired({
        inputRequests: { confirm: inputRequired.elicit({ message: 'OK?', requestedSchema: confirmationSchema }) },
      });
    },
  });
  const identify = defineTool()({
    name: 'identify_caller',
    description: 'Return the cached caller identity.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    policy: { cache: { ttlMs: 10_000 }, requiredScopes: [READ_SCOPE] },
    handler: ({ request }) => jsonResult({ caller: request.principal?.id }),
  });
  const greet = definePrompt()({
    name: 'greet_confirmed',
    description: 'Ask before greeting.',
    argsSchema: z.object({}),
    handler({ request }) {
      if (acceptedContent(request.inputResponses, 'confirm', confirmationSchema)) return { messages: [] };
      return inputRequired({
        inputRequests: { confirm: inputRequired.elicit({ message: 'OK?', requestedSchema: confirmationSchema }) },
      });
    },
  });
  const policyStore = createPolicyStore();
  const factory = createServerFactory(() => {
    const app = createMcpServer<object>({
      identity: { name: 'factory', version: '1.0.0' },
      plugins: [definePlugin({ name: 'factory', version: '1.0.0', features: [count, confirm, identify, greet] })],
      createContext: () => ({}),
      policyStore,
    });
    applications.push(app);
    return app;
  });
  return { applications, factory };
}

/**
 * Creates a client that accepts confirmation requests.
 * @param revision - Protocol revision to require.
 * @returns An unconnected client.
 */
function createClient(revision: string): Client {
  const client = new Client(
    { name: 'factory-client', version: '1.0.0' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: revision === MODERN_REVISION ? { mode: { pin: MODERN_REVISION } } : undefined,
    }
  );
  client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: { confirm: true } }));
  return client;
}

/**
 * Waits until every application has released its resources.
 * @param applications - Applications created by the factory.
 */
async function expectAllStopped(applications: readonly McpApplication<object>[]): Promise<void> {
  await vi.waitFor(() => {
    expect(new Set(applications.map((app) => app.state))).toEqual(new Set([McpApplicationState.STOPPED]));
  });
}

describe('MCP server factory', () => {
  it.each([MODERN_REVISION, EARLIER_REVISION])('should share policies between %s HTTP requests', async (revision) => {
    const { applications, factory } = createFixture();
    const handler = createMcpHandler(factory);
    const client = createClient(revision);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (url, init): Promise<Response> => handler.fetch(new Request(url, init)),
      })
    );
    const updates: unknown[] = [];
    const first = await client.callTool(
      { name: 'count_reads', arguments: {} },
      { onprogress: (update) => updates.push(update) }
    );
    const second = await client.callTool({ name: 'count_reads', arguments: {} });
    expect([first.structuredContent, second.structuredContent]).toEqual([{ calls: 1 }, { calls: 1 }]);
    expect(updates).toEqual([{ progress: 1, message: 'http' }]);
    await client.close();
    expect(applications.length).toBeGreaterThan(1);
    await expectAllStopped(applications);
  });

  it.each([MODERN_REVISION, EARLIER_REVISION])('should serve one %s stdio connection', async (revision) => {
    const { applications, factory } = createFixture();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serveStdio(factory, { transport: serverTransport });
    const client = createClient(revision);
    await client.connect(clientTransport);
    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    const confirmed = await client.callTool({ name: 'confirm_action', arguments: {} });
    expect(confirmed.content).toEqual([{ type: 'text', text: 'confirmed' }]);
    await client.close();
    await expectAllStopped(applications);
  });

  it('should ask for input over HTTP on the newest revision', async () => {
    const { applications, factory } = createFixture();
    const handler = createMcpHandler(factory);
    const client = createClient(MODERN_REVISION);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (url, init): Promise<Response> => handler.fetch(new Request(url, init)),
      })
    );
    const confirmed = await client.callTool({ name: 'confirm_action', arguments: {} });
    expect(confirmed.content).toEqual([{ type: 'text', text: 'confirmed' }]);
    await client.close();
    await expectAllStopped(applications);
  });

  it.each([MODERN_REVISION, EARLIER_REVISION])('should keep callers separate over %s HTTP', async (revision) => {
    const { factory } = createFixture();
    const handler = createMcpHandler(factory);
    /** Calls the identity tool as one verified caller. */
    const callAs = async (clientId: string, scopes: string[]): Promise<unknown> => {
      const authInfo = { token: 'test-token', clientId, scopes };
      const client = createClient(revision);
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
          fetch: (url, init): Promise<Response> => handler.fetch(new Request(url, init), { authInfo }),
        })
      );
      const result = await client.callTool({ name: 'identify_caller', arguments: {} });
      await client.close();
      return result.structuredContent;
    };
    expect(await callAs('one', [READ_SCOPE])).toEqual({ caller: 'one' });
    expect(await callAs('two', [READ_SCOPE])).toEqual({ caller: 'two' });
    expect(await callAs('one', [])).toMatchObject({ error: { code: McpErrorCode.INSUFFICIENT_PERMISSIONS } });
  });

  it('should ask for input from a prompt', async () => {
    const { factory } = createFixture();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serveStdio(factory, { transport: serverTransport });
    const client = createClient(MODERN_REVISION);
    await client.connect(clientTransport);
    expect(await client.getPrompt({ name: 'greet_confirmed', arguments: {} })).toMatchObject({ messages: [] });
    await client.close();
  });

  it('should stop an application whose server closes without connecting', async () => {
    const { applications, factory } = createFixture();
    const server = await factory({ era: 'modern' });
    expect(applications[0]?.state).toBe(McpApplicationState.RUNNING);
    await server.close();
    await expectAllStopped(applications);
  });
});
