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
import type { McpRequestContext as ServingContext, McpServerFactory } from '@modelcontextprotocol/server';

import { McpTransportName } from '../shared/constants/mcp-protocol.js';
import type { MaybePromise } from '../types/mcp.js';
import type { McpApplication } from './application.js';

/**
 * Adapts applications to the SDK entry points `createMcpHandler` and `serveStdio`.
 *
 * Those entry points serve every protocol revision the SDK supports. They request one server for each HTTP request or
 * stdio connection, so the callback must return a new application each time. Each one stops when its server closes.
 * @param createApplication - Creates an unstarted application. Receives the protocol era and verified authentication.
 * @returns A factory to pass to an SDK entry point.
 */
export function createServerFactory<TContext>(
  createApplication: (serving: ServingContext) => MaybePromise<McpApplication<TContext>>
): McpServerFactory {
  return /** Starts an application for one serving unit. */ async (serving) => {
    const application = await createApplication(serving);
    return application.startServer(serving.requestInfo ? McpTransportName.HTTP : McpTransportName.STDIO);
  };
}
