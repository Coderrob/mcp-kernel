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
import type { CreateMcpServerOptions, PluginDefinition } from '../types/mcp.js';
import { createMcpServer, type McpApplication } from './application.js';
import {
  definePlugin,
  definePrompt,
  defineResource,
  defineResourceTemplate,
  defineTool,
  type PromptFactory,
  type ToolFactory,
} from './definitions.js';

/** Definition helpers bound to one application context type. */
export interface McpKit<TContext> {
  /** Defines a tool and infers its handler input from `inputSchema`. */
  readonly tool: ToolFactory<TContext>;
  /** Defines a prompt and infers its handler input from `argsSchema`. */
  readonly prompt: PromptFactory<TContext>;
  /** Defines a resource with a fixed URI. */
  readonly resource: typeof defineResource<TContext>;
  /** Defines a resource whose URI contains variables. */
  readonly resourceTemplate: typeof defineResourceTemplate<TContext>;
  /** Groups features with optional setup and disposal hooks. */
  plugin(definition: Readonly<PluginDefinition<TContext>>): PluginDefinition<TContext>;
  /** Creates an application whose `createContext` must return this context type. */
  server(options: Readonly<CreateMcpServerOptions<TContext>>): McpApplication<TContext>;
}

/**
 * Creates definition helpers that share one context type, so it is written only once.
 * @returns Helpers equivalent to the `define*` functions and `createMcpServer`.
 */
export function createMcpKit<TContext>(): McpKit<TContext> {
  return Object.freeze({
    tool: defineTool<TContext>(),
    prompt: definePrompt<TContext>(),
    resource: defineResource<TContext>,
    resourceTemplate: defineResourceTemplate<TContext>,
    plugin: definePlugin<TContext>,
    server: createMcpServer<TContext>,
  });
}
