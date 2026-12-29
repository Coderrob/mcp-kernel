/** Verifies the published ES module through package self-reference, with both `import` and `require`. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import * as kernel from '@coderrob/mcp-kernel';

const require = createRequire(import.meta.url);

assert.equal(typeof kernel.createMcpServer, 'function');
assert.equal(typeof kernel.defineTool, 'function');
assert.equal(typeof kernel.jsonResult, 'function');
assert.equal(typeof kernel.stdioTransport, 'function');
assert.equal(typeof kernel.createPolicyStore, 'function');
assert.equal(typeof kernel.createServerFactory, 'function');
assert.equal(new kernel.McpTimeoutError(1).name, 'McpTimeoutError');
assert.equal(new kernel.McpNotFoundError('record').name, 'McpNotFoundError');
assert.equal(require('@coderrob/mcp-kernel').createMcpServer, kernel.createMcpServer);

process.stdout.write('The ES module package entry point is loadable\n');
