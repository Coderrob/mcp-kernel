# MCP Kernel

[![npm version](https://img.shields.io/npm/v/%40coderrob%2Fmcp-kernel)](https://www.npmjs.com/package/@coderrob/mcp-kernel)
[![Code coverage threshold: at least 95% per file](https://img.shields.io/badge/coverage_threshold-%E2%89%A595%25-brightgreen)](https://github.com/Coderrob/mcp-kernel/blob/main/vitest.config.mjs)

<p align="center">
  <img src="https://raw.githubusercontent.com/Coderrob/mcp-kernel/main/docs/assets/mcp-kernel-logo.png" alt="MCP Kernel: modular teal K surrounding a golden core" width="680" />
</p>

`@coderrob/mcp-kernel` is a TypeScript library for composing Model Context Protocol (MCP) servers. Define tools, resources, and prompts with Zod schemas; group them into plugins; and run them through one lifecycle, middleware, and policy boundary. It is a library for applications to use, not a server executable.

| The kernel provides                                                                    | Your application provides                                         |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Feature registration, manifests, lifecycle, and transport integration                  | Service clients, credentials, and business logic                  |
| Middleware, tool authorization scopes, timeouts, rate limits, and local result caching | Authentication and deployment-specific authorization              |
| Native MCP results and an in-memory SDK test client                                    | A process entry point and integration tests for external services |

## Install

Use Node.js 24.15 or newer. Install MCP Kernel with the v2 server and client SDK packages and Zod 4.2 or newer:

```bash
npm install @coderrob/mcp-kernel@^0.2.0 @modelcontextprotocol/server@^2.1.0 @modelcontextprotocol/client@^2.1.0 zod@^4.2.0
```

Upgrading from `0.1.x` requires replacing the v1 `@modelcontextprotocol/sdk` peer with the v2 server and client packages and upgrading Zod 3 to 4. See the [v0.1.1 README](https://github.com/Coderrob/mcp-kernel/blob/v0.1.1/README.md) for the older release.

The package is an ES module with bundled TypeScript declarations. CommonJS applications can load it with `require()`, which Node.js supports for ES modules. Consumers import from `@coderrob/mcp-kernel` only.

## Create a server

```typescript
import { createMcpServer, definePlugin, defineTool, jsonResult, stdioTransport } from '@coderrob/mcp-kernel';
import { z } from 'zod';

interface AppContext {
  greeting: string;
}

const hello = defineTool<AppContext>()({
  name: 'hello_user',
  description: 'Create a greeting.',
  inputSchema: z.object({ name: z.string().min(1) }).strict(),
  outputSchema: z.object({ message: z.string() }),
  annotations: { readOnlyHint: true },
  handler: ({ input, context }) => jsonResult({ message: `${context.greeting}, ${input.name}` }),
});

const app = createMcpServer<AppContext>({
  identity: { name: 'greeting-server', version: '1.0.0' },
  plugins: [definePlugin({ name: 'greetings', version: '1.0.0', features: [hello] })],
  createContext: () => ({ greeting: 'Hello' }),
});

await app.start(stdioTransport());
```

[Getting started](docs/getting-started.md) turns this into a complete project with signal handling and a protocol test.

## Before you deploy

| Topic             | What to know                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol revision | `app.start` serves MCP revision `2025-11-25` and earlier supported revisions. Use `createServerFactory` to serve `2026-07-28` as well. See [protocol revisions](docs/transports.md#protocol-revisions).       |
| Connections       | One application serves one connection. HTTP servers create an application per request or per session. See [Serve HTTP](docs/transports.md#serve-http).                                                        |
| Shutdown          | The application stops when its connection closes. Call `app.stop()` on termination signals to dispose plugins and context.                                                                                    |
| Identity          | Your application verifies tokens. The principal ID is the OAuth client ID, which users of the same client share. See [Caller identity](docs/runtime.md#caller-identity) before caching user-specific results. |
| Authorization     | `requiredScopes` protects tools only, and always fails over stdio. Protect resources and prompts in [middleware](docs/runtime.md#middleware).                                                                 |
| Cache and limits  | State lives in one process. HTTP servers must share a `policyStore` for it to outlast a request. See [Capacity and scale](docs/runtime.md#capacity-and-scale).                                                |
| Errors            | Clients see messages from typed `McpHarnessError` failures. Other failures are hidden behind a request ID and written to your logger.                                                                         |

## Explore the package

- [Getting started](docs/getting-started.md) builds and tests a server, then adds resources and prompts.
- [Transports](docs/transports.md) covers stdio, HTTP, sessions, disconnects, and protocol revisions.
- [Runtime and policies](docs/runtime.md) covers progress, user input, identity, middleware, tool policies, output, errors, and logging.
- [Architecture](docs/architecture.md) explains the SDK boundary, feature compilation, and cleanup ownership.
- [Development](docs/development.md) covers verification, documentation builds, and releases.

The package root exports `createMcpServer`, feature and plugin builders, middleware helpers, result and error types, transport factories, `connectTestClient`, logging helpers, and their named contracts. The [public export file](src/index.ts) is the authoritative API list.

## Contribute

Read [AGENTS.md](AGENTS.md) for repository boundaries and review rules. Run `corepack yarn install --immutable` followed by `corepack yarn verify`; verification includes per-file coverage thresholds of 95% for statements, branches, functions, and lines. See the [development guide](docs/development.md) for the full check and release workflow.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
