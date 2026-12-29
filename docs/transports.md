# Transports

An application owns one SDK server connected to one transport. Choose how to create and stop applications based on the transport:

| Transport             | Applications to create | When to call `stop`                         |
| --------------------- | ---------------------- | ------------------------------------------- |
| Stdio                 | One per process        | When stdin ends, and on termination signals |
| HTTP without sessions | One per request        | After producing the response                |
| HTTP with sessions    | One per session        | When the session closes or expires          |
| In-memory tests       | One per test           | `connection.close()` does it                |

The kernel never stops an application because a client disconnected. Until you call `stop`, plugins and context are not disposed.

## Protocol revisions

Kernel servers answer the `initialize` handshake used by protocol revision `2025-11-25` and earlier supported revisions. They do not offer revision `2026-07-28`. The SDK serves that revision through `serveStdio` and `createMcpHandler`, which build servers from a factory, and the kernel does not yet expose one. Clients that negotiate fall back to an earlier revision; a client pinned to `2026-07-28` cannot connect.

## Serve stdio

```typescript
// src/server.ts
import { stdioTransport } from '@coderrob/mcp-kernel';

import { createGreetingApp } from './greeting.js';

const app = createGreetingApp();
await app.start(stdioTransport());

process.stdin.once('end', () => void app.stop('client-disconnected'));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.stop(signal));
}
```

The `end` listener matters: without it, an open timer or connection pool can keep the process alive after the client has gone, and disposal hooks never run. Write logs to stderr, because stdout carries protocol messages.

Stdio has no authentication, so requests have no principal and tools with `requiredScopes` always fail. The operating system user who starts the process is the security boundary.

## Serve HTTP

These examples use the SDK's Web Standard transport, which turns a `Request` into a `Response`. Connect the function to your HTTP framework, and before calling it:

- verify the bearer token and pass the result as `authInfo`; and
- validate the `Host` and `Origin` headers. The SDK exports `hostHeaderValidationResponse` and `originValidationResponse` for this.

`createGreetingApp` is the factory from [Getting started](getting-started.md).

### Without sessions

Create an application for each request. This is the simplest option and works behind a load balancer.

```typescript
import { createPolicyStore, defineTransport } from '@coderrob/mcp-kernel';
import { WebStandardStreamableHTTPServerTransport, type AuthInfo } from '@modelcontextprotocol/server';

import { createGreetingApp } from './greeting.js';

const policyStore = createPolicyStore();

export async function handleMcpRequest(request: Request, authInfo?: AuthInfo): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const app = createGreetingApp({ policyStore });
  await app.start(defineTransport('http', () => transport));
  try {
    return await transport.handleRequest(request, { authInfo });
  } finally {
    await app.stop('request-complete');
  }
}
```

`enableJsonResponse` completes the response before the application stops. Without it, the transport returns a stream that `stop` would cut off.

The shared `policyStore` keeps cached results and rate-limit windows between requests. Without it, every request starts with an empty cache and no rate-limit history, so those policies have no effect. See [Capacity and scale](runtime.md#capacity-and-scale) for what a store may be shared between.

Create expensive clients once per process and return them from `createContext`, and do not close them in `disposeContext`.

Use a current SDK 2.x release. It rejects reuse of one stateless transport for several requests; early 2.x releases allowed that reuse, and concurrent clients could receive each other's responses.

### With sessions

Create an application for each session and route later requests by session ID. Cache and rate-limit state then lasts for the session. Pass a shared `policyStore`, as above, to apply it across sessions; otherwise a client can reset its rate limit by opening a new one.

```typescript
import { randomUUID } from 'node:crypto';

import { defineTransport } from '@coderrob/mcp-kernel';
import { WebStandardStreamableHTTPServerTransport, type AuthInfo } from '@modelcontextprotocol/server';

import { createGreetingApp } from './greeting.js';

interface Session {
  owner: string | undefined;
  transport: WebStandardStreamableHTTPServerTransport;
  close(): Promise<void>;
}

const sessions = new Map<string, Session>();

async function openSession(owner: string | undefined): Promise<Session> {
  const app = createGreetingApp();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => void sessions.set(id, session),
    onsessionclosed: async (id) => {
      sessions.delete(id);
      await app.stop('session-closed');
    },
  });
  const session: Session = { owner, transport, close: () => app.stop('session-rejected') };
  await app.start(defineTransport('http', () => transport));
  return session;
}

export async function handleSessionRequest(request: Request, authInfo?: AuthInfo): Promise<Response> {
  const owner = authInfo?.clientId;
  const id = request.headers.get('mcp-session-id');
  if (id !== null) {
    const existing = sessions.get(id);
    if (!existing || existing.owner !== owner) return new Response('Session not found', { status: 404 });
    return existing.transport.handleRequest(request, { authInfo });
  }
  const session = await openSession(owner);
  const response = await session.transport.handleRequest(request, { authInfo });
  if (session.transport.sessionId === undefined) await session.close();
  return response;
}
```

The owner check prevents one client from using another's session ID. If several users share a client application, compare the user as well. Clients often disappear without closing their session, so also expire idle sessions and call `close` on every session at shutdown.

## Use another transport

`defineTransport(name, create)` wraps any SDK `Transport`. The name appears in request metadata and logs. The kernel calls `create` once, after plugin setup, and closes the transport on `stop`.
