# Getting started

MCP Kernel is a library that a consuming application uses to define and run an MCP server. The application supplies service clients, credentials, and domain behavior. The kernel supplies registration, lifecycle, policies, and protocol testing.

## Install

Use Node.js 24.15 or newer and TypeScript with NodeNext module resolution for an ESM application. Install MCP Kernel with the MCP SDK server and client packages, version 2.1 or newer, and Zod 4.2 or newer:

```bash
npm install @coderrob/mcp-kernel @modelcontextprotocol/server@^2.1.0 @modelcontextprotocol/client@^2.1.0 zod@^4.2.0
```

The test example below uses Vitest; install it as a development dependency in the consuming project if you use that runner.

## Define an application factory

Keep definitions and application construction separate from process startup. The factory below creates a fresh lifecycle for both a stdio process and each protocol test.

```typescript
// src/greeting.ts
import { createMcpKit, jsonResult, type McpPolicyStore } from '@coderrob/mcp-kernel';
import { z } from 'zod';

interface AppContext {
  greeting: string;
}

const mcp = createMcpKit<AppContext>();

const hello = mcp.tool({
  name: 'hello_user',
  description: 'Create a greeting.',
  inputSchema: z.object({ name: z.string().min(1) }).strict(),
  outputSchema: z.object({ message: z.string() }),
  annotations: { readOnlyHint: true },
  handler: ({ input, context }) => jsonResult({ message: `${context.greeting}, ${input.name}` }),
});

export function createGreetingApp(options: { policyStore?: McpPolicyStore } = {}) {
  return mcp.server({
    ...options,
    identity: { name: 'greeting-server', version: '1.0.0' },
    plugins: [mcp.plugin({ name: 'greetings', version: '1.0.0', features: [hello] })],
    createContext: () => ({ greeting: 'Hello' }),
  });
}
```

`createMcpKit` binds the context type once, so features in other files can import the same `mcp`. It is a shorthand for `defineTool<AppContext>()`, `definePlugin`, `createMcpServer<AppContext>`, and the other `define*` functions, which remain available.

`mcp.tool` infers `input.name` from its Zod schema. The output schema checks successful structured results. Plugins group features and may add setup and disposal hooks. The application creates one context for its lifetime; handlers receive that context and request metadata.

Plugin and feature names have 2 to 128 characters. They start with a letter and continue with letters, digits, `_`, `.`, or `-`. Tool names, prompt names, and resource names must each be unique across all plugins; resources and resource templates share one set of names. `createMcpServer` immediately rejects invalid or duplicate names, invalid or duplicate resource URIs, and schemas that cannot be published as JSON Schema.

The optional `policyStore` matters only for [HTTP servers](transports.md#serve-http), which create an application per request or session.

## Start a stdio server

Create a process entry point that starts one application instance. Configure an MCP client or host to launch the compiled JavaScript entry point with Node.js.

```typescript
// src/server.ts
import { stdioTransport } from '@coderrob/mcp-kernel';

import { createGreetingApp } from './greeting.js';

const app = createGreetingApp();
await app.start(stdioTransport());

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.stop(signal));
}
```

`stop` signals running handlers and waits up to 5 seconds for them, then closes the SDK server and disposes initialized plugins and the application context. The kernel calls it when the client disconnects; the entry point adds termination signals. Stopping is final: create another application instance to restart.

This server supports protocol revision `2025-11-25` and earlier. [Transports](transports.md#serve-stdio) shows how to support `2026-07-28` too.

Stdio reserves stdout for MCP messages. Send logs to stderr with `createStderrLogger`, and keep secrets out of free-form log messages. To serve HTTP instead, see [Transports](transports.md#serve-http).

## Test through the protocol

Use a **new** application instance for an in-memory test. `connectTestClient` starts it on linked official SDK transports and returns a client plus an idempotent cleanup method.

```typescript
// test/greeting.test.ts
import { connectTestClient } from '@coderrob/mcp-kernel';
import { expect, it } from 'vitest';

import { createGreetingApp } from '../src/greeting.js';

it('greets a caller through MCP', async () => {
  const connection = await connectTestClient(createGreetingApp());
  try {
    const result = await connection.client.callTool({ name: 'hello_user', arguments: { name: 'Ada' } });
    expect(result.structuredContent).toEqual({ message: 'Hello, Ada' });
  } finally {
    await connection.close();
  }
});
```

This exercises SDK registration, input validation, invocation, result conversion, and cleanup. It does not serialize messages, so add a test of the real stdio or HTTP entry point as well.

### Test a tool that requires scopes

The in-memory client is unauthenticated by default, so a tool with `requiredScopes` returns `AUTHENTICATION_REQUIRED`. Pass a `principal` to sign it in, as an authenticated HTTP transport would:

```typescript
const connection = await connectTestClient(createGreetingApp(), {
  principal: { id: 'test-client', scopes: ['records:read'], attributes: { sub: 'ada' } },
});
```

`attributes` holds other verified claims, which [middleware](runtime.md#middleware) can use to identify a user. Every message from this client carries the same identity; connect another application to test another caller.

## Add resources and prompts

A resource has a fixed URI, and a resource template has variables in its URI. Both return native MCP resource contents. A prompt accepts required or optional string arguments and returns messages.

```typescript
import { createMcpKit, McpNotFoundError } from '@coderrob/mcp-kernel';
import { z } from 'zod';

interface AppContext {
  greeting: string;
}

const mcp = createMcpKit<AppContext>();
const languages = new Map([['en', 'Hello']]);

export const status = mcp.resource({
  name: 'server_status',
  uri: 'greetings://status',
  mimeType: 'text/plain',
  handler: ({ input }) => ({ contents: [{ uri: input.uri.href, text: 'ready' }] }),
});

export const language = mcp.resourceTemplate({
  name: 'greeting_by_language',
  uriTemplate: 'greetings://languages/{code}',
  handler: ({ input }) => {
    const text = languages.get(String(input.variables['code']));
    if (text === undefined) throw new McpNotFoundError('Greeting');
    return { contents: [{ uri: input.uri.href, text }] };
  },
});

export const introduce = mcp.prompt({
  name: 'introduce_person',
  description: 'Ask for an introduction.',
  argsSchema: z.object({ name: z.string(), tone: z.string().optional() }),
  handler: ({ input }) => ({
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: `Introduce ${input.name} in a ${input.tone ?? 'friendly'} tone.` },
      },
    ],
  }),
});
```

Add them to a plugin's `features` next to its tools. An optional `list` function on a template lets clients discover concrete resources.

## Next steps

- `app.manifest()` describes the server, plugins, features, and schemas without starting a transport. `app.listFeatures()` returns the compiled definitions.
- [Runtime and policies](runtime.md) covers progress, user input, identity, middleware, authorization, caching, timeouts, and errors.
- [Transports](transports.md) covers HTTP, sessions, and supported protocol revisions.
- [Architecture](architecture.md) explains what the kernel owns and where to extend it.
