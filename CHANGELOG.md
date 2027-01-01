# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.1] - 2027-01-01

### Fixed

- Limited each entry in the logged `causes` field to 1,000 characters, and schema problems to the first 20, so that an error that holds a whole response body cannot flood the log.

## [0.3.0] - 2026-12-29

### Added

- Added `createServerFactory`, which serves protocol revision `2026-07-28` through the SDK's `createMcpHandler` and `serveStdio`, and `app.startServer`, on which it is built.
- Added `request.reportProgress`, which sends progress updates when the client asks for them.
- Handlers can return the SDK's `inputRequired` result to ask the user for input, and read the answers from `request.inputResponses` and `request.requestState`.
- Added `shutdownTimeoutMs`, the time shutdown waits for running handlers, and exported its default as `DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS`.
- Added the `McpTransportName.HTTP` transport name, reported for HTTP requests served through `createServerFactory`.
- Added a transports guide covering stdio shutdown, HTTP with and without sessions, and supported protocol revisions.
- Exported `MAX_MCP_TIMEOUT_MS`, the longest supported timeout, and `UNEXPECTED_ERROR_MESSAGE`, the text returned for sanitized failures.
- Added a Dependabot configuration that combines all ecosystems in one pull request, with a 12-day cooldown.
- Added `createMcpKit`, which binds the definition helpers and `createMcpServer` to one context type.
- Added a `principal` option to `connectTestClient`, which tests an application as an authenticated caller.
- Added `createPolicyStore` and the `policyStore` option, which keep caching and rate limits working when a server creates one application per HTTP request or session. Implement the `McpPolicyStore` interface, whose methods may be asynchronous, to share that state between processes. Each store operation is limited to two seconds, and cached results are separated by server version.
- Log the underlying causes of a failure, including the properties that did not match an output schema, in a `causes` field that clients never receive.

### Changed

- Require version 2.1 or newer of the MCP SDK server and client packages. Version 2.0 does not close a stdio server when its client disconnects.
- The application stops itself when its connection closes.
- `stop` waits up to 5 seconds for running handlers before disposing plugins and context. Set `shutdownTimeoutMs: 0` for the previous behavior.
- `request.signal.reason` is now an `McpTimeoutError`, `McpCancellationError`, or `McpLifecycleError` instead of an `AbortError`. Update handlers that check for `AbortError`.
- Middleware can replace a handler's input by assigning `invocation.input`, which previously had no effect.
- Simultaneous identical calls to a cached tool run the handler once.
- The `invokeTool`, `invokeResource`, `invokeResourceTemplate`, and `invokePrompt` methods may return an `InputRequiredResult`. Hand-written `McpRequestContext` values must include `reportProgress`.
- Reject malformed, duplicate, or equivalent resource URIs, and tool schemas that JSON Schema cannot represent, when the application is created instead of at startup or during `tools/list`.
- Send structured output as parsed by `outputSchema`, removing undeclared properties and filling defaults that clients would otherwise reject.
- `jsonResult` and `errorResult` write compact JSON text.
- `app.invokePrompt` throws `McpInputError` instead of `ZodError` for invalid arguments, and accepts `inputValidated` as `app.invokeTool` does.
- Rewrote the README as a short guide with a quick start, common tasks, and diagrams.
- Rewrote the runtime guide and expanded the getting-started, architecture, and source documentation to cover caller identity, middleware, error responses, disconnects, and testing scoped tools.
- `invalidates` now clears tagged results whenever the handler settles, including after an error, cancellation, or timeout.
- Resource and prompt failures reach clients as sanitized JSON-RPC errors and are logged. Typed errors keep their message and details; a not-found resource read uses the protocol's resource-not-found error.
- Reject `timeoutMs` and `defaultTimeoutMs` values above `MAX_MCP_TIMEOUT_MS`, which previously timed out immediately.
- `SdkRequestExtra` now lists only the request fields the kernel reads. SDK request contexts still satisfy it.
- Updated dependencies, GitHub Actions, and Yarn to current compatible releases.

### Removed

- Remove the CommonJS build; the package is now ESM-only. Node.js can still load it with `require()`. TypeScript projects that compile to CommonJS need `NodeNext` or `Node20` module settings.
- Remove the obsolete `module` package field; `exports` selects the ES module build.
- Remove the outdated September 2026 audit from the documentation.

### Fixed

- Keep distinct dates, URLs, bigints, and non-finite numbers separate in cache keys. Calls with inputs that have no canonical form skip the cache.
- Keep error class names in the published build; errors previously reported minified names such as `y`.
- Parse prompt arguments once instead of twice.
- `redact` keeps errors, dates, URLs, maps, and sets readable, no longer reports repeated objects as circular, and covers credentials, passphrases, and private and access keys.
- Adding a rate-limit window or cached result no longer copies the whole store, so its average cost stays constant as the store grows.
- Do not cache a read that overlapped an invalidating write or a call to `policyStore.clear()`.
- Send undeclared output properties in neither the structured result nor its JSON text copy.
- Accept output schemas whose parsed value has another type, such as a codec, instead of failing every call.
- Keep logging fast when objects refer to each other many times, and log maps with object keys without failing or losing entries.
- Store cached results as independent copies so later changes cannot alter them.
- Generate manifest input schemas from the values clients send, so defaults are optional, `additionalProperties: false` appears only for strict objects, and transforms no longer throw. Regenerate any checked-in manifest.
- Return `CANCELLED` instead of `INTERNAL_ERROR` when a call is cancelled while its handler runs.
- Accept SHA-suffixed release tags when verifying the package version and tagged commit before npm publishing, and allow a manual retry of an existing published release after a workflow fix.

## [0.2.0] - 2026-09-19

### Added

- Added an architecture guide and lifecycle visual that document package ownership, feature compilation, registration, invocation, and protocol boundaries.

### Changed

- Rework the README and getting-started guide around a runnable application factory, consumer ownership, and the 0.1.x-to-0.2.0 migration path.
- Move documentation asset maintenance guidance into the development guide.
- Upgrade to version 2 of the MCP TypeScript SDK, including its split server and client packages, nested request context, Standard Schema registration, and Zod 4.2 requirement. This is a breaking peer-dependency change from 0.1.x.
- Generate deterministic manifests with Zod 4's built-in JSON Schema converter.

### Removed

- Remove the unused logo-generation prompt from the documentation assets.
- Remove the v1 `@modelcontextprotocol/sdk` peer and the obsolete `zod-to-json-schema` runtime dependency.

### Fixed

- Correct the protocol-test example to create a fresh application instance instead of reusing the already-started stdio server.
- Remove the npm publish dry run from CI so pull requests and main-branch verification succeed when the current package version is already published; retain package validation through `yarn verify`.
- Connect the publishing workflow's `NPM_TOKEN` secret to npm authentication and document the required publishing setup.

## [0.1.1] - 2026-09-18

### Changed

- Refreshed dependency resolution against the npm registry, retaining compatible TypeScript 5 and Zod 3 versions and Yarn's release-age gate.
- Updated checkout, Node setup, and Python setup GitHub Actions to their current v7 releases, pinned by commit.
- Run the build before coverage tests during verification so coverage reports remain available.

### Removed

- Removed forwarding type exports from implementation modules and redundant internal barrel modules; the package root exports directly from defining modules.
- Removed application-specific migration material, fixture data, and obsolete ignore rules.
- Removed the unused operational logging contract, global logger, and operation-scoping helpers; logging is created explicitly through the kernel logger factory.

### Added

- Added a manual release-PR workflow with major, minor, and revision choices, versioned changelog entries, and a fresh Unreleased section.
- Added release preparation tests and an explicit `release:publish` command shared by the publishing workflow.
- Added MkDocs user and contributor documentation with a strict CI build.
- Added Windows CI verification alongside Linux.

### Fixed

- Preserve LF line endings on every checkout so formatting checks also pass on Windows CI.
- Preserve strict tool schemas and apply SDK input transforms only once.
- Isolate anonymous cache and rate-limit state from authenticated principal IDs.
- Support undefined application contexts throughout invocation and disposal.
- Release test applications when SDK client connection or cleanup fails.
- Enable Corepack before invoking Yarn in CI and avoid duplicate CI verification.

## [0.1.0] - 2026-09-17

### Added

- Added the MCP application kernel.
- Added typed definitions for tools, prompts, resources, resource templates, and plugins.
- Added middleware, lifecycle management, execution policies, deterministic manifests, stdio transport support, and an in-memory test client.
- Added ESM, CommonJS, and bundled declaration outputs with npm package and downstream-consumer verification.

[Unreleased]: https://github.com/Coderrob/mcp-kernel/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/Coderrob/mcp-kernel/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Coderrob/mcp-kernel/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Coderrob/mcp-kernel/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Coderrob/mcp-kernel/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Coderrob/mcp-kernel/releases/tag/v0.1.0
