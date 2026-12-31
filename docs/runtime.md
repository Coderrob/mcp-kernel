# Runtime and policies

This guide describes what happens while an application runs: who the caller is, what middleware sees, how tool policies apply, and what clients receive when something fails.

## Lifecycle and context

`createMcpServer` validates the server identity, names, and tool policies. `start` then creates the application context, runs plugin `setup` hooks in declaration order, registers features with the SDK, and connects the transport. The context may be `undefined` for an application without dependencies.

`stop` aborts the application signal, waits for running handlers, closes the SDK server, disposes initialized plugins in reverse order, and disposes the context. It is idempotent and final; create another application to restart.

Three behaviors need attention in your application:

- **The application stops when its connection closes.** You need to call `stop` only for shutdown that your process starts, such as on a termination signal.
- **Shutdown waits for handlers, but not forever.** After `shutdownTimeoutMs`, 5 seconds by default, disposal proceeds and the kernel logs a warning. Stop using application dependencies once `request.signal` aborts. Set the option to `0` to skip the wait. A handler that awaits `stop` waits for itself until this limit.
- **A plugin that throws from `setup` cleans up after itself.** The kernel disposes only plugins whose setup finished.

## Request metadata

Every handler receives `input`, `context`, and `request`. `request` contains:

| Field                            | Meaning                                                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `id`                             | JSON-RPC request ID. Clients choose it, often counting from zero, so it is unique only within one connection.     |
| `feature`, `plugin`, `transport` | Names of the invoked feature, its plugin, and the transport.                                                      |
| `startedAt`                      | Time at which the kernel accepted the request.                                                                    |
| `signal`                         | Aborts on client cancellation, timeout, or shutdown. See [Timeouts and cancellation](#timeouts-and-cancellation). |
| `principal`                      | Authenticated caller, or `undefined`.                                                                             |
| `reportProgress`                 | Sends a progress update to the client.                                                                            |
| `inputResponses`, `requestState` | The client's answers to an earlier request for input, and the state you attached to it.                           |

### Report progress

```typescript
handler: async ({ input, request }) => {
  for (const [index, file] of input.files.entries()) {
    await processFile(file, request.signal);
    await request.reportProgress({ progress: index + 1, total: input.files.length });
  }
  return textResult('Done');
},
```

`progress` must increase with each update. Updates are sent only when the client asked for them, and a delivery failure is logged rather than thrown, so handlers can always call `reportProgress`.

### Ask the user for input

A tool, resource, or prompt handler can return the SDK's `inputRequired` result instead of an answer. The client asks the user, and the SDK then calls the handler again with the responses:

```typescript
import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';

const confirmation = z.object({ confirm: z.boolean() });

const deleteRecord = defineTool<AppContext>()({
  name: 'delete_record',
  description: 'Delete a record after confirmation.',
  inputSchema: z.object({ id: z.string() }),
  handler: async ({ input, context, request }) => {
    const answer = acceptedContent(request.inputResponses, 'confirm', confirmation);
    if (!answer) {
      return inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({ message: `Delete ${input.id}?`, requestedSchema: confirmation }),
        },
      });
    }
    if (!answer.confirm) return textResult('Kept the record.');
    await context.records.delete(input.id);
    return textResult('Deleted the record.');
  },
});
```

- The handler starts from the beginning on each round, so do not change anything before the answer arrives. Each round passes through middleware and counts toward rate limits and timeouts separately.
- `acceptedContent` also returns `undefined` when the user declines or the answer is invalid. This example then asks again; use the SDK's `inputResponse` to treat a refusal differently.
- Pass `requestState` to carry a string between rounds. It and the answers come back through the client, so never trust them for authorization without your own integrity check.
- Calls that carry answers bypass the cache.
- The client must support the kind of input requested. Over HTTP, earlier protocol revisions also need [sessions](transports.md#with-sessions). Otherwise the call fails immediately with an error that names the missing capability.

## Caller identity

The kernel does not verify credentials. An HTTP transport passes `authInfo` that your application has already verified, and the kernel builds the principal from it:

| Principal field | Source              |
| --------------- | ------------------- |
| `id`            | `authInfo.clientId` |
| `scopes`        | `authInfo.scopes`   |
| `attributes`    | `authInfo.extra`    |

Stdio supplies no `authInfo`, so its requests have no principal. Neither do in-memory test clients, unless you [sign them in](getting-started.md#test-a-tool-that-requires-scopes).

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
- Assign `invocation.input` before calling `next` to replace what the handler receives. Input has already been validated and transformed, and a replacement is not validated again, so keep the same shape.
- The chain runs once for each round when a handler asks the user for input.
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
- **Identical simultaneous calls** share one handler run: later callers wait for the first and use its cached result. If it fails, is cancelled, or cannot be cached, each waiting caller runs the handler itself. Set a timeout on cached tools, because a first call that never finishes otherwise holds the callers waiting for it.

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

Share a store only between applications built from the same definitions and an equivalent context. Cached results are separated by server name and version, tool, and principal, but cache tags apply to the whole store. Stopping an application leaves a shared store intact; call `policyStore.clear()` to empty it, for example after changing data outside your tools. Reads that are still running are then not cached.

`cacheCapacity` defaults to 1,000 and `rateLimitCapacity` to 10,000; both accept positive integers. Set them on the store when you share one, and otherwise on `createMcpServer`. At capacity, expired entries go first and then the oldest, which can reset a caller's rate limit early.

This store lives in one process. To cover several processes, enforce abuse limits at a gateway or write your own store.

### Share state between processes

Implement `McpPolicyStore` over a database or cache server and pass it as `policyStore`. Its methods may return promises. The kernel relies on these rules:

| Method        | Must do                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `readResult`  | Return the cached result, if any, and a `revision` that describes the current state of the given tags.                                   |
| `storeResult` | Save the result only if the revision still matches. Compare and save in one atomic step.                                                 |
| `invalidate`  | Delete results that share a tag, and change the revision of each tag even when nothing is cached.                                        |
| `countCall`   | Count in one atomic step. Return `undefined` when the call may run, or the milliseconds until the window ends when it is over the limit. |
| `clear`       | Delete all state and change every revision, including the one returned for no tags.                                                      |

- **Failures:** when the cache fails, the kernel logs an error and runs the handler. When `countCall` fails, the call is rejected, because its limit is unknown. A failed `invalidate` can leave old results in place until they expire.
- **Timeouts:** an operation that takes longer than 2 seconds counts as failed. Lookups, `countCall`, and `invalidate` also use up the tool's `timeoutMs`, so allow for them in writing tools. Saving a result does not delay the caller.
- **Releases:** results are cached per server `version`. Change the version whenever a tool's output changes, or the new release may return results in the old shape. Rate limits and tags carry over between versions.
- **Privacy:** cache keys contain the caller's ID and the tool input. Hash them if the store must not hold that data. Results are stored as returned.
- **Simultaneous calls:** identical calls share one handler run only within a process.

### Timeouts and cancellation

A timeout fails the call and aborts `request.signal`, but JavaScript cannot be stopped from outside. Pass the signal to `fetch` and other cancellable work, and check it before side effects. A timed-out write may still complete.

When the signal aborts, `request.signal.reason` says why:

| Reason                 | Cause                                                      |
| ---------------------- | ---------------------------------------------------------- |
| `McpTimeoutError`      | The timeout elapsed.                                       |
| `McpCancellationError` | The client cancelled the request.                          |
| `McpLifecycleError`    | The application is stopping, or the connection has closed. |

APIs such as `fetch` reject with this reason, so check for these types rather than an error named `AbortError`.

A cancelled call settles when its handler does. A handler that ignores the signal, and has no timeout, keeps the call open.

## Schemas and output

The SDK validates tool input and prompt arguments once, including transforms, before the kernel runs. Calling `app.invokeTool` or `app.invokePrompt` directly validates the input itself.

Both tool schemas are published as JSON Schema, so `createMcpServer` rejects any that cannot be represented. Input schemas may use transforms but not `z.custom`. Output schemas may transform a value only when they also describe the result, as a codec or `.transform(...).pipe(...)` does. Use `z.json()` for arbitrary JSON.

When a tool declares `outputSchema`, successful results must include matching `structuredContent`. The kernel sends the parsed value: undeclared properties are removed and defaults are filled in, because clients reject results that differ from the published schema. The JSON text that `jsonResult` adds is updated to match. Other `content` is sent unchanged, so do not put data there that the caller must not see.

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

Pass a `logger` to `createMcpServer` to record lifecycle events and failures; the default discards everything. Failed invocations are logged with their original message, including the ones hidden from clients. A `causes` field lists the messages of underlying errors, such as the connection failure behind an `McpUpstreamError`, or the properties that did not match `outputSchema`. Entries are cut at 1,000 characters, and only the first 20 schema problems are listed. Clients never receive it.

With stdio, stdout carries protocol messages only. `createStderrLogger` writes structured JSON to stderr and replaces the values of fields whose names contain `authorization`, `cookie`, `credential`, `password`, `passwd`, `passphrase`, `secret`, `token`, or an access, API, or private key. URLs are written without credentials or query strings. Other names are not recognized, and message text, including `error` and `causes`, is never redacted.
