# MCP Kernel

![MCP Kernel: modular teal K surrounding a golden core](assets/mcp-kernel-logo.png)

MCP Kernel is a TypeScript library for building Model Context Protocol (MCP) servers. You write the tools, resources, and prompts. The kernel starts and stops the server, checks input and output, and applies your limits. Your app still handles sign-in, passwords, and its own services.

![Tools, resources, and prompts are grouped into a plugin. The plugin and your context go into your app, which talks to an MCP client over stdio or HTTP.](assets/how-it-fits.svg)

You need Node.js 24.15 or newer, the MCP TypeScript SDK 2.1 or newer, and Zod 4.2 or newer. Before you upgrade, read the [changelog](https://github.com/Coderrob/mcp-kernel/blob/main/CHANGELOG.md).

## Choose your next step

| Goal                                                                                                                   | Guide                                 |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Create a server and test it through MCP                                                                                | [Getting started](getting-started.md) |
| Serve stdio or HTTP and check protocol compatibility                                                                   | [Transports](transports.md)           |
| Understand what the kernel owns                                                                                        | [Architecture](architecture.md)       |
| Report progress, ask for input, and configure identity, middleware, scopes, caching, rate limits, timeouts, and errors | [Runtime and policies](runtime.md)    |
| Verify, package, or release a change                                                                                   | [Development](development.md)         |

Import only from `@coderrob/mcp-kernel`. The package is an ES module and includes TypeScript types. Its license is [GPL-3.0-only](https://github.com/Coderrob/mcp-kernel/blob/main/LICENSE).
