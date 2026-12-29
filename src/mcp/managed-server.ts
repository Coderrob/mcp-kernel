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
import type { Implementation, ServerOptions } from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';

/**
 * Creates an SDK server that reports when its use ends.
 *
 * SDK entry points may close a server they never connected, which raises no connection event, so closing reports too.
 * @param identity - Public server name and version.
 * @param options - SDK server options.
 * @param onClosed - Called when the connection ends or the server is closed; may be called more than once.
 * @returns The unconnected SDK server.
 */
export function createManagedServer(
  identity: Readonly<Implementation>,
  options: Readonly<ServerOptions>,
  onClosed: () => void
): McpServer {
  const mcpServer = new McpServer(identity, options);
  const { server } = mcpServer;
  const close = server.close.bind(server);
  server.onclose = onClosed;
  server.close =
    /** Closes the connection, if any, and reports the end of the server's use. */ async (): Promise<void> => {
      try {
        await close();
      } finally {
        onClosed();
      }
    };
  return mcpServer;
}
