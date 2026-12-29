# Transports

An application owns one SDK server connected to one transport. Choose how to create and stop applications based on the transport:

| Transport             | Applications to create | How it stops                                     |
| --------------------- | ---------------------- | ------------------------------------------------ |
| Stdio                 | One per process        | When stdin ends; call `stop` on a process signal |
| HTTP without sessions | One per request        | When the SDK closes the request                  |
| HTTP with sessions    | One per session        | When its transport closes; you expire idle ones  |
| In-memory tests       | One per test           | `connection.close()`                             |

An application stops itself when its connection closes, which disposes its plugins and context. `stop` remains available for shutdown that your process starts.

## Protocol revisions

How you start an application decides which protocol revisions it serves:

| Entry point                                          | Revisions                                            |
| ---------------------------------------------------- | ---------------------------------------------------- |
| `app.start(transport)`                               | `2025-11-25` and earlier supported revisions         |
| `createServerFactory` with `createMcpHandler` (HTTP) | `2026-07-28`, and earlier revisions without sessions |
| `createServerFactory` with `serveStdio` (stdio)      | `2026-07-28`, and earlier revisions                  |

`createServerFactory` adapts your application to these SDK entry points. Its callback must return a new, unstarted application each time, because the SDK requests one server for each HTTP request or stdio connection. A client pinned to `2026-07-28` cannot connect to an application started with `app.start`; clients that negotiate fall back to an earlier revision.

Load the kernel and the SDK in the same module format. If one uses `import` and the other `require`, Node.js loads two copies of the SDK, and its entry points do not recognize the kernel's servers.

## Serve stdio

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

To serve revision `2026-07-28` as well, let the SDK choose the revision for each connection:

```typescript
// src/server.ts
import { createServerFactory, stdioTransport } from '@coderrob/mcp-kernel';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { createGreetingApp } from './greeting.js';

const server = serveStdio(
  createServerFactory(() => createGreetingApp()),
  { transport: stdioTransport().create() }
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void server.close());
}
```

Passing the kernel's transport makes the connection close when stdin ends on every supported SDK version; early 2.x releases do not do that themselves. The SDK may create an extra application to answer a discovery request and then close it.

Write logs to stderr, because stdout carries protocol messages.

## Serve HTTP

These examples turn a Web Standard `Request` into a `Response`. Connect the function to your HTTP framework, and before calling it:

- verify the bearer token and pass the result as `authInfo`; and
- validate the `Host` and `Origin` headers. The SDK exports `hostHeaderValidationResponse` and `originValidationResponse` for this.

`createGreetingApp` is the factory from [Getting started](getting-started.md).

### Without sessions

Create an application for each request. This is the simplest option, works behind a load balancer, and serves every supported protocol revision.

```typescript
import { createPolicyStore, createServerFactory } from '@coderrob/mcp-kernel';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';

import { createGreetingApp } from './greeting.js';

const policyStore = createPolicyStore();
const handler = createMcpHandler(createServerFactory(() => createGreetingApp({ policyStore })));

export async function handleMcpRequest(request: Request, authInfo?: AuthInfo): Promise<Response> {
  return handler.fetch(request, { authInfo });
}
```

The application stops after the response is complete, including a streamed one. Call `handler.close()` when the process shuts down.

The shared `policyStore` keeps cached results and rate-limit windows between requests. Without it, every request starts with an empty cache and no rate-limit history, so those policies have no effect. See [Capacity and scale](runtime.md#capacity-and-scale) for what a store may be shared between.

Create expensive clients once per process and return them from `createContext`, and do not close them in `disposeContext`.

Clients on earlier revisions cannot answer [requests for input](runtime.md#ask-the-user-for-input) without a session, because their answer arrives as a separate request. Use sessions if those clients need it.

### With sessions

Sessions apply only to revision `2025-11-25` and earlier. Create an application for each session and route later requests by session ID. Cache and rate-limit state then lasts for the session. Pass a shared `policyStore`, as above, to apply it across sessions; otherwise a client can reset its rate limit by opening a new one.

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
    onsessionclosed: (id) => void sessions.delete(id),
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

`defineTransport(name, create)` wraps any SDK `Transport`. The name appears in request metadata and logs. The kernel calls `create` once, after plugin setup, and closes the transport on `stop`. The transport must call its `onclose` callback when the connection ends, as SDK transports do, so that the application can stop.
