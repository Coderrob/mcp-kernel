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

import { createMcpKit } from './kit.js';
import { textResult } from './results.js';
import { connectTestClient } from './testing.js';

describe('createMcpKit', () => {
  it('should build a working server from one context type', async () => {
    const mcp = createMcpKit<{ greeting: string }>();
    const plugin = mcp.plugin({
      name: 'greetings',
      version: '1.0.0',
      features: [
        mcp.tool({
          name: 'greet_user',
          description: 'Greet someone.',
          inputSchema: z.object({ name: z.string() }),
          handler: ({ input, context }) => textResult(`${context.greeting}, ${input.name}`),
        }),
        mcp.prompt({
          name: 'greet_prompt',
          argsSchema: z.object({ name: z.string() }),
          handler: ({ input, context }) => ({
            messages: [{ role: 'user', content: { type: 'text', text: `${context.greeting}, ${input.name}` } }],
          }),
        }),
        mcp.resource({
          name: 'greeting_text',
          uri: 'greetings://default',
          handler: ({ input, context }) => ({ contents: [{ uri: input.uri.href, text: context.greeting }] }),
        }),
        mcp.resourceTemplate({
          name: 'greeting_for',
          uriTemplate: 'greetings://names/{name}',
          handler: ({ input, context }) => ({
            contents: [{ uri: input.uri.href, text: `${context.greeting}, ${String(input.variables['name'])}` }],
          }),
        }),
      ],
    });
    const app = mcp.server({
      identity: { name: 'kit', version: '1.0.0' },
      plugins: [plugin],
      createContext: () => ({ greeting: 'Hello' }),
    });
    const connection = await connectTestClient(app);
    try {
      const called = await connection.client.callTool({ name: 'greet_user', arguments: { name: 'Ada' } });
      expect(called.content).toEqual([{ type: 'text', text: 'Hello, Ada' }]);
      const prompt = await connection.client.getPrompt({ name: 'greet_prompt', arguments: { name: 'Ada' } });
      expect(prompt.messages[0]?.content).toEqual({ type: 'text', text: 'Hello, Ada' });
      expect((await connection.client.readResource({ uri: 'greetings://default' })).contents).toMatchObject([
        { text: 'Hello' },
      ]);
      expect((await connection.client.readResource({ uri: 'greetings://names/Ada' })).contents).toMatchObject([
        { text: 'Hello, Ada' },
      ]);
    } finally {
      await connection.close();
    }
  });
});
