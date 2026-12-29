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
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { McpApplicationState } from '../shared/constants/mcp-protocol.js';
import { createMcpServer } from './application.js';
import { definePlugin, defineTool } from './definitions.js';
import { jsonResult } from './results.js';
import { connectTestClient } from './testing.js';
import { parseToolOutput } from './tool-output.js';

const OUTPUT = z.object({ count: z.string().transform(Number).pipe(z.number()) });

describe('tool output', () => {
  it('should send transformed output that the schema would not accept again, also from the cache', async () => {
    const handler = vi.fn(() => jsonResult({ count: '5', internal: 'undeclared' }));
    const tool = defineTool<object>()({
      name: 'count_items',
      description: 'Count items.',
      inputSchema: z.object({}),
      outputSchema: OUTPUT,
      annotations: { readOnlyHint: true },
      policy: { cache: { ttlMs: 10_000 } },
      handler,
    });
    const app = createMcpServer({
      identity: { name: 'outputs', version: '1.0.0' },
      plugins: [definePlugin({ name: 'outputs', version: '1.0.0', features: [tool] })],
      createContext: () => ({}),
    });
    const connection = await connectTestClient(app);
    try {
      const listed = await connection.client.listTools();
      expect(listed.tools[0]?.outputSchema).toMatchObject({ properties: { count: { type: 'number' } } });
      const expected = { content: [{ type: 'text', text: '{"count":5}' }], structuredContent: { count: 5 } };
      expect(await connection.client.callTool({ name: tool.name, arguments: {} })).toMatchObject(expected);
      expect(await connection.client.callTool({ name: tool.name, arguments: {} })).toMatchObject(expected);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await connection.close();
    }
  });

  it('should still check results that middleware creates', async () => {
    const tool = defineTool<object>()({
      name: 'replaced_tool',
      description: 'Return a result replaced by middleware.',
      inputSchema: z.object({}),
      outputSchema: z.object({ count: z.number() }),
      handler: () => jsonResult({ count: 1 }),
    });
    const replacement: CallToolResult = jsonResult({ count: 'many' });
    const app = createMcpServer({
      identity: { name: 'outputs', version: '1.0.0' },
      plugins: [definePlugin({ name: 'outputs', version: '1.0.0', features: [tool] })],
      createContext: () => ({}),
      middleware: [
        async <TResult>(_invocation: unknown, next: () => Promise<TResult>): Promise<TResult> =>
          Object.assign({}, await next(), replacement),
      ],
    });
    const connection = await connectTestClient(app);
    try {
      expect(await connection.client.callTool({ name: tool.name, arguments: {} })).toMatchObject({ isError: true });
      expect(app.state).toBe(McpApplicationState.RUNNING);
    } finally {
      await connection.close();
    }
  });

  it('should accept structured content without content blocks', () => {
    const result = jsonResult({ count: '5' });
    Reflect.deleteProperty(result, 'content');
    expect(parseToolOutput(OUTPUT, result)).toEqual({ content: undefined, structuredContent: { count: 5 } });
  });
});
