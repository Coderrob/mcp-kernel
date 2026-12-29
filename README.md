# MCP Kernel

[![npm version](https://img.shields.io/npm/v/%40coderrob%2Fmcp-kernel)](https://www.npmjs.com/package/@coderrob/mcp-kernel)
[![Code coverage threshold: at least 95% per file](https://img.shields.io/badge/coverage_threshold-%E2%89%A595%25-brightgreen)](https://github.com/Coderrob/mcp-kernel/blob/main/vitest.config.mjs)

<p align="center">
  <img src="https://raw.githubusercontent.com/Coderrob/mcp-kernel/main/docs/assets/mcp-kernel-logo.png" alt="MCP Kernel: modular teal K surrounding a golden core" width="680" />
</p>

MCP Kernel is a TypeScript library for building [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers. An MCP server gives AI assistants a safe way to use your code and data.

You write the parts that make your server useful. The kernel handles the parts that every server needs:

| You write                                | The kernel handles                                       |
| ---------------------------------------- | -------------------------------------------------------- |
| What each tool, resource, or prompt does | Checking input and output                                |
| Connections to your own services         | Starting up, shutting down, and cleaning up              |
| How users sign in                        | Permission checks, rate limits, caching, and time limits |

## Quick start

You need [Node.js](https://nodejs.org) 24.15 or newer.

**1. Create a project.**

```bash
mkdir greeting-server
cd greeting-server
npm init -y
npm pkg set type=module
npm install @coderrob/mcp-kernel @modelcontextprotocol/server@^2.1.0 @modelcontextprotocol/client@^2.1.0 zod@^4.2.0
```

**2. Add your server.** Save this as `server.ts`:

```typescript
import { createMcpKit, jsonResult, stdioTransport } from '@coderrob/mcp-kernel';
import { z } from 'zod';

interface AppContext {
  greeting: string;
}

// The kit tells every tool and plugin which context it will receive.
const mcp = createMcpKit<AppContext>();

// A tool is something an AI assistant can ask your server to do.
const hello = mcp.tool({
  name: 'hello_user',
  description: 'Greet someone by name.',
  inputSchema: z.object({ name: z.string().min(1) }),
  outputSchema: z.object({ message: z.string() }),
  handler: ({ input, context }) => jsonResult({ message: `${context.greeting}, ${input.name}` }),
});

const app = mcp.server({
  identity: { name: 'greeting-server', version: '1.0.0' },
  plugins: [mcp.plugin({ name: 'greetings', version: '1.0.0', features: [hello] })],
  createContext: () => ({ greeting: 'Hello' }),
});

await app.start(stdioTransport());
```

**3. Try it.** The MCP Inspector starts your server and calls the tool:

```bash
npx @modelcontextprotocol/inspector --cli node server.ts --method tools/call --tool-name hello_user --tool-arg name=Ada
```

The result includes `"message": "Hello, Ada"`. Node.js runs the TypeScript file directly, so there is no build step.

**4. Connect an AI assistant.** Many MCP clients use a settings file like this one. Use the full path to your file:

```json
{
  "mcpServers": {
    "greeting-server": {
      "command": "node",
      "args": ["/full/path/to/greeting-server/server.ts"]
    }
  }
}
```

## How the pieces fit

![Tools, resources, and prompts are grouped into a plugin. The plugin and your context go into your app, which talks to an MCP client over stdio or HTTP.](docs/assets/how-it-fits.svg)

| Piece         | What it is                                                            | Create it with                            |
| ------------- | --------------------------------------------------------------------- | ----------------------------------------- |
| **Tool**      | An action, such as "create a ticket"                                  | `mcp.tool`                                |
| **Resource**  | Data to read, such as a file or a record                              | `mcp.resource` or `mcp.resourceTemplate`  |
| **Prompt**    | A reusable message with blanks to fill in                             | `mcp.prompt`                              |
| **Plugin**    | A group of related tools, resources, and prompts                      | `mcp.plugin`                              |
| **Context**   | Things your handlers share, such as a database client                 | `createContext`                           |
| **Transport** | How clients connect: stdio for local use, HTTP for use over a network | `stdioTransport` or `createServerFactory` |

`createMcpKit` saves you from repeating your context type. The separate functions `defineTool`, `definePlugin`, and `createMcpServer` do the same work.

## What happens during a tool call

Each call goes through the same steps, in order. Any step can end the call early.

![A tool call passes through seven steps: input check, middleware, scopes, rate limit, cache, handler, and output check. Each step can end the call early with an error, or with a saved result from the cache.](docs/assets/tool-call.svg)

Scopes, rate limits, and caching are off until you turn them on. Resources and prompts skip those three steps, so protect them in middleware or in their handlers.

## Common tasks

### Set limits on a tool

Add a `policy` to the tool. Use only the settings you need:

```typescript
annotations: { readOnlyHint: true }, // required for caching
policy: {
  requiredScopes: ['records:read'], // who may call it
  timeoutMs: 5_000, // stop waiting after 5 seconds
  rateLimit: { maxRequests: 30, windowMs: 60_000 }, // 30 calls a minute for each caller
  cache: { ttlMs: 30_000 }, // reuse a result for 30 seconds
},
```

### Tell the caller what went wrong

Throw one of the kernel's error types when the caller should see the reason:

```typescript
throw new McpNotFoundError('Record', input.id);
```

The kernel hides the message of any other error, so private details don't leak. Pass a `logger` to `createMcpServer` to see the full error yourself.

### Report progress or ask a question

Handlers can call `request.reportProgress` during long work. They can also pause to ask the user something, such as "Delete this record?". See [progress](docs/runtime.md#report-progress) and [asking for input](docs/runtime.md#ask-the-user-for-input).

### Test your server

`connectTestClient` connects a real MCP client to your app in memory:

```typescript
const connection = await connectTestClient(app);
const result = await connection.client.callTool({ name: 'hello_user', arguments: { name: 'Ada' } });
await connection.close();
```

To test a tool that needs permission, sign the test client in:

```typescript
const connection = await connectTestClient(app, { principal: { id: 'ada', scopes: ['records:read'] } });
```

Create a new app for each test. An app can't restart after it stops. [Getting started](docs/getting-started.md#test-through-the-protocol) has a full test file.

## Choose how to run it

| Your server runs                                 | Use                                        | Example                                                     |
| ------------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------- |
| On the user's own computer                       | `app.start(stdioTransport())`              | [Serve stdio](docs/transports.md#serve-stdio)               |
| On a network, for many users                     | `createServerFactory` + `createMcpHandler` | [Serve HTTP](docs/transports.md#serve-http)                 |
| For clients that only use the newest MCP version | `createServerFactory`                      | [Protocol revisions](docs/transports.md#protocol-revisions) |

## Before you go live

- **Check sign-ins yourself.** The kernel trusts the identity your app gives it. It does not check tokens.
- **Know who the caller is.** By default, the caller is the client app, not the person using it. Read [caller identity](docs/runtime.md#caller-identity) before you cache results that belong to one person.
- **Share limits over HTTP.** Each HTTP request gets a new app. Share one `createPolicyStore()` between them, or rate limits and caching will have no effect. To share limits between several servers, [write your own store](docs/runtime.md#share-state-between-processes).
- **Stop cleanly.** The app stops when its client disconnects. Also call `app.stop()` when your process is told to quit.
- **Keep stdout clear.** With stdio, stdout carries MCP messages, so `console.log` breaks the connection. Use `createStderrLogger` instead.

## Learn more

| Guide                                      | Read it to                                              |
| ------------------------------------------ | ------------------------------------------------------- |
| [Getting started](docs/getting-started.md) | Build a full project with tests, resources, and prompts |
| [Transports](docs/transports.md)           | Run over stdio or HTTP                                  |
| [Runtime and policies](docs/runtime.md)    | Set up identity, middleware, limits, errors, and logs   |
| [Architecture](docs/architecture.md)       | See how the kernel works inside                         |
| [Changelog](CHANGELOG.md)                  | See what changed before you upgrade                     |

Until version `1.0.0`, a minor release can contain breaking changes. If you are moving from `0.1.x`, replace `@modelcontextprotocol/sdk` with the server and client packages above, and move from Zod 3 to Zod 4.

The package is an ES module. CommonJS projects can still load it with `require()`. Import only from `@coderrob/mcp-kernel`; [`src/index.ts`](src/index.ts) lists everything it exports.

## Contribute

```bash
corepack enable
yarn install --immutable
yarn verify
```

| Command       | What it does                                                             |
| ------------- | ------------------------------------------------------------------------ |
| `yarn format` | Fixes code formatting                                                    |
| `yarn test`   | Runs the tests; each file needs at least 95% coverage                    |
| `yarn build`  | Builds the package into `dist/`                                          |
| `yarn verify` | Runs every check that a pull request must pass, including the ones above |

If `yarn` isn't found, use `corepack yarn`. The [development guide](docs/development.md) covers the other commands and how to release. [AGENTS.md](AGENTS.md) has the project rules.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
