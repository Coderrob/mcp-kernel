import { createMcpServer, createPolicyStore, createServerFactory, definePlugin } from '@coderrob/mcp-kernel';

/** Verifies the CommonJS declarations under Node16 resolution, which rejects ESM-only types. */
export const application = createMcpServer({
  identity: { name: 'commonjs-mcp-server', version: '1.0.0' },
  plugins: [definePlugin({ name: 'example-plugin', version: '1.0.0', features: [] })],
  createContext: () => undefined,
  policyStore: createPolicyStore({ cacheCapacity: 10 }),
});

export const serverFactory = createServerFactory(() =>
  createMcpServer({
    identity: { name: 'commonjs-mcp-server', version: '1.0.0' },
    plugins: [],
    createContext: () => undefined,
    shutdownTimeoutMs: 1_000,
  })
);
