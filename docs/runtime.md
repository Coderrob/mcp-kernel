# Runtime and policies

This guide describes what happens while an application runs: who the caller is, what middleware sees, how tool policies apply, and what clients receive when something fails.

## Lifecycle and context

`createMcpServer` validates the server identity, names, and tool policies. `start` then creates the application context, runs plugin `setup` hooks in declaration order, registers features with the SDK, and connects the transport. The context may be `undefined` for an application without dependencies.

`stop` aborts the application signal, closes the SDK server, disposes initialized plugins in reverse order, and disposes the context. It is idempotent and final; create another application to restart.

Three behaviors need attention in your application:

- **A client disconnect does not stop the application.** The state stays `running`, and plugins and context stay allocated until you call `stop`. [Transports](transports.md) shows where to call it.
- **`stop` does not wait for running handlers.** It signals them and proceeds to disposal, so a handler must stop using application dependencies once `request.signal` aborts.
- **A plugin that throws from `setup` cleans up after itself.** The kernel disposes only plugins whose setup finished.

## Request metadata

Every handler receives `input`, `context`, and `request`. `request` contains:

| Field                            | Meaning                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `id`                             | JSON-RPC request ID. Clients choose it, often counting from zero, so it is unique only within one connection. |
| `feature`, `plugin`, `transport` | Names of the invoked feature, its plugin, and the transport.                                                  |
| `startedAt`                      | Time at which the kernel accepted the request.                                                                |
| `signal`                         | Aborts on client cancellation, timeout, or shutdown. The abort reason does not say which.                     |
| `principal`                      | Authenticated caller, or `undefined`.                                                                         |

Handlers do not receive the SDK's own request context, so progress notifications, elicitation, and sampling are not available through the kernel.

## Caller identity

The kernel does not verify credentials. An HTTP transport passes `authInfo` that your application has already verified, and the kernel builds the principal from it:

| Principal field | Source              |
| --------------- | ------------------- |
| `id`            | `authInfo.clientId` |
| `scopes`        | `authInfo.scopes`   |
| `attributes`    | `authInfo.extra`    |

Stdio and the in-memory test transport supply no `authInfo`, so their requests have no principal.

!!! warning "A client ID is not a user ID"

    An OAuth client ID identifies an application, such as a desktop MCP client. Everyone using that application has the same `principal.id`, and therefore shares cached results and rate limits. If results differ by user, make the principal ID user-specific, as shown below, before enabling a cache.

## Middleware

Middleware wraps every tool, resource, and prompt invocation in declaration order; the first entry is outermost. It runs before tool policies, so it can supply the identity those policies use.

```typescript
import {
  McpAuthenticationError,
  McpFeatureKind,
  type McpMiddleware,
  type McpMiddlewareInvocation,
} from '@coderrob/mcp-kernel';

/** Tools declare `requiredScopes`; resources and prompts need an explicit check. */
export const requireSignIn: McpMiddleware<unknown> = async (invocation, next) => {
  if (invocation.kind !== McpFeatureKind.TOOL && !invocation.request.principal) throw new McpAuthenticationError();
  return next();
};

/** Combines the client and user IDs so cache entries and rate limits are kept per user. */
export async function identifyUser<TResult>(
  invocation: McpMiddlewareInvocation<unknown>,
  next: () => Promise<TResult>
): Promise<TResult> {
  const { principal } = invocation.request;
  const subject = principal?.attributes?.['sub'];
  if (principal) {
    if (typeof subject !== 'string') throw new McpAuthenticationError('A user identity is required');
    invocation.request.principal = { ...principal, id: JSON.stringify([principal.id, subject]) };
  }
  return next();
}
```

`identifyUser` assumes that your token verifier stores the user's subject in `authInfo.extra.sub`. Register both when you create the server, with identity first:

```typescript
createMcpServer({
  // identity, plugins, createContext
  middleware: [identifyUser, requireSignIn],
});
```

Keep these rules in mind:

- `next()` runs the rest of the chain and returns its result. Call it once per invocation.
- Middleware may throw, change `request.principal`, or return without calling `next`. Skipping `next` also skips every tool policy, including `requiredScopes`.
- Assigning a new `invocation.input` does not change what the handler receives.
- Middleware does not run for requests the SDK rejects first, such as unknown tools or invalid arguments, or for `tools/list` and `prompts/list`. Listing is not filtered by scope.
- A template's lister runs through middleware with the same `resource-template` kind as a read.

`requestLogging(logger)` is a ready-made middleware that records the start, completion, duration, and failure of each invocation. A tool that returns an error result, rather than throwing, is logged as completed.

## Tool policies

| Policy           | Behavior                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `requiredScopes` | Requires a principal holding every listed scope. Always fails on transports without authentication.                              |
| `timeoutMs`      | Fails the call after this many milliseconds. Overrides `defaultTimeoutMs`. The maximum is `MAX_MCP_TIMEOUT_MS`, about 24.8 days. |
| `rateLimit`      | Allows `maxRequests` per tool and principal in a fixed window of `windowMs`. Unauthenticated callers share one window.           |
| `cache`          | Reuses successful results for `ttlMs`. Requires `annotations.readOnlyHint: true`.                                                |
| `invalidates`    | Clears cached results with a matching tag when the handler settles.                                                              |

A read-only tool can combine several policies:

```typescript
annotations: { readOnlyHint: true },
policy: {
  requiredScopes: ['records:read'],
  timeoutMs: 5_000,
  rateLimit: { maxRequests: 30, windowMs: 60_000 },
  cache: { ttlMs: 30_000, tags: ['records'] },
},
```

A tool that changes records declares `policy: { invalidates: ['records'] }` to clear those reads.

Policies apply in a fixed order: scopes, rate limit, cache lookup, handler, output validation, cache storage. Cache hits therefore still require authorization and count toward the rate limit. Resources and prompts have no policies except `defaultTimeoutMs`; protect them in middleware or their handlers.

### Caching

- **Keys** combine the tool name, the principal ID, and the parsed input, ignoring property order. Set `varyByPrincipal: false` only when every caller may see the same result.
- **Transformed inputs** are supported when they contain JSON values, `Date`, `URL`, or `bigint`. A call whose input contains anything else, such as a `Map` or class instance, runs without the cache.
- **Results** are stored as JSON copies, so changing a returned result never affects later hits. A result that JSON cannot represent is not cached.
- **Invalidation** happens whenever the writing handler settles, even after an error, cancellation, or timeout, because it may already have changed data. A read that was running at that moment is not cached.
- **Concurrent misses** are not combined: each identical call runs the handler until one result is stored.

Do not cache results that depend on scopes or attributes that can change under one principal ID.

### Capacity and scale

Cache entries and rate-limit windows live in memory. Each application has private state unless you pass a shared store, which you need when you create [an application per HTTP request or session](transports.md#serve-http):

```typescript
const policyStore = createPolicyStore({ cacheCapacity: 5_000 });

createMcpServer({
  // identity, plugins, createContext
  policyStore,
});
```

Share a store only between applications built from the same definitions and an equivalent context. Entries are separated by server name, tool, and principal, but cache tags apply to the whole store. Stopping an application leaves a shared store intact; call `policyStore.clear()` to empty it.

`cacheCapacity` defaults to 1,000 and `rateLimitCapacity` to 10,000; both accept positive integers. Set them on the store when you share one, and otherwise on `createMcpServer`. At capacity, expired entries go first and then the oldest, which can reset a caller's rate limit early.

A store does not coordinate several processes. Enforce abuse limits across processes at a gateway.

### Timeouts and cancellation

A timeout fails the call and aborts `request.signal`, but JavaScript cannot be stopped from outside. Pass the signal to `fetch` and other cancellable work, and check it before side effects. A timed-out write may still complete.

A cancelled call settles when its handler does. A handler that ignores the signal, and has no timeout, keeps the call open.

## Schemas and output

The SDK validates tool input and prompt arguments once, including transforms, before the kernel runs. Calling `app.invokeTool` or `app.invokePrompt` directly validates the input itself.

Both tool schemas are published as JSON Schema, so `createMcpServer` rejects any that cannot be represented. Input schemas may use transforms but not `z.custom`; output schemas may use neither. Use `z.json()` for arbitrary JSON.

When a tool declares `outputSchema`, successful results must include matching `structuredContent`. The kernel sends the parsed value: undeclared properties are removed and defaults are filled in, because clients reject results that differ from the published schema. It does not change `content`, so text produced by `jsonResult` still contains undeclared properties. Do not return data that the caller must not see.

- `jsonResult` returns an object as both compact JSON text and structured content. Use JSON-compatible values. A `bigint` is readable in the text but cannot be sent as structured content, and in-memory tests do not reveal that because they skip serialization.
- `textResult` returns plain text.
- `errorResult` returns an explicit tool failure.

`app.manifest()` describes inputs as clients send them and outputs as handlers return them, matching the schemas published by `tools/list`.

## Errors

Throw a typed `McpHarnessError`, or one of its subclasses, when the caller should see the reason. Its message and details are sent to the client, so keep secrets out of them. Any other error is hidden behind a generic message and a request ID.

| Failure                       | Tool call returns                                   | Resource or prompt request returns                                    |
| ----------------------------- | --------------------------------------------------- | --------------------------------------------------------------------- |
| Typed error                   | Error result with code, message, and details        | JSON-RPC error with the same code and details in `data`               |
| `McpNotFoundError`            | Error result with code `NOT_FOUND`                  | The protocol's resource-not-found error for reads; otherwise as above |
| `ProtocolError` from the SDK  | Generic internal error                              | The error unchanged                                                   |
| Any other error               | Generic internal error with the request ID          | Generic internal error with the request ID                            |
| Arguments rejected by the SDK | Plain-text error result without a kernel error code | JSON-RPC invalid-params error                                         |

Typed `INVALID_INPUT` and `NOT_FOUND` errors use JSON-RPC code `-32602`; other failures use `-32603`.

Direct calls to `app.invokeResource` and `app.invokePrompt` throw the original error, because no client is involved. Invalid arguments throw `McpInputError`.

## Logging

Pass a `logger` to `createMcpServer` to record lifecycle events and failures; the default discards everything. Failed invocations are logged with their original message, including the ones hidden from clients. A `causes` field lists the messages of underlying errors, such as the connection failure behind an `McpUpstreamError`, or the properties that did not match `outputSchema`. Clients never receive it.

With stdio, stdout carries protocol messages only. `createStderrLogger` writes structured JSON to stderr and replaces the values of fields whose names contain `authorization`, `cookie`, `credential`, `password`, `passwd`, `passphrase`, `secret`, `token`, or an access, API, or private key. URLs are written without credentials or query strings. Other names are not recognized, and message text, including `error` and `causes`, is never redacted.
