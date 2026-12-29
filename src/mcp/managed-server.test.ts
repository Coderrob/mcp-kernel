/**
 * Copyright (C) 2025 Robert Lindley
 *
 * This file is part of the project and is licensed under the GNU General Public License v3.0.
 * You may redistribute it and/or modify it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { createManagedServer } from './managed-server.js';

const identity = { name: 'managed', version: '1.0.0' };

describe('managed MCP server', () => {
  it('should report closing a server that never connected', async () => {
    const onClosed = vi.fn();
    await createManagedServer(identity, {}, onClosed).server.close();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('should report when the client disconnects', async () => {
    const onClosed = vi.fn();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createManagedServer(identity, {}, onClosed).connect(serverTransport);
    expect(onClosed).not.toHaveBeenCalled();
    await clientTransport.close();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('should report and propagate a failed close', async () => {
    const onClosed = vi.fn();
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createManagedServer(identity, {}, onClosed);
    await server.connect(serverTransport);
    serverTransport.close = (): Promise<never> => Promise.reject(new Error('close failed'));
    await expect(server.close()).rejects.toThrow('close failed');
    expect(onClosed).toHaveBeenCalledTimes(1);
  });
});
