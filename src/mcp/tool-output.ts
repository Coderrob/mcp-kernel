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
import type { CallToolResult, ContentBlock, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { z } from 'zod';

import { McpOutputError } from './errors.js';

/** Structured content that already has its declared form, which the schema might not accept a second time. */
const parsedOutputs = new WeakSet<object>();

/**
 * Records that a result was parsed by its tool's output schema, such as one read from the cache.
 * @param result - Result with schema-conforming structured content.
 * @returns The same result.
 */
export function markParsedOutput(result: Readonly<CallToolResult>): CallToolResult {
  const { structuredContent } = result;
  if (typeof structuredContent === 'object' && structuredContent !== null) parsedOutputs.add(structuredContent);
  return result;
}

/**
 * Replaces the text copy of structured content, such as the one `jsonResult` adds.
 * @param result - Handler result with structured content.
 * @param text - JSON text of the parsed content.
 * @returns The updated content blocks. A handler may omit them, and the SDK then adds a text copy.
 */
function updateTextCopy(result: Readonly<CallToolResult>, text: string): ContentBlock[] {
  if (!Array.isArray(result.content)) return result.content;
  const original = JSON.stringify(result.structuredContent);
  return result.content.map(
    /** Updates one block when it holds the original text. */ (block) =>
      'text' in block && block.text === original ? { ...block, text } : block
  );
}

/**
 * Checks successful structured output and reduces it to the declared schema. Error results are exempt.
 *
 * Clients reject undeclared properties and missing defaults, so the parsed value replaces the handler's, also in a
 * text copy such as the one `jsonResult` adds.
 * @param schema - Output schema of the tool, if any.
 * @param result - Handler result to check.
 * @returns The result with schema-conforming structured content.
 * @throws {McpOutputError} When structured content is missing or does not match the schema.
 */
export function parseToolOutput(
  schema: Readonly<z.ZodType> | undefined,
  result: Readonly<CallToolResult>
): CallToolResult {
  if (result.isError || !schema) return result;
  if (!result.structuredContent) throw new McpOutputError();
  const parsed = schema.safeParse(result.structuredContent);
  if (!parsed.success) throw new McpOutputError({ cause: parsed.error });
  const content = updateTextCopy(result, JSON.stringify(parsed.data));
  return markParsedOutput({ ...result, content, structuredContent: parsed.data });
}

/**
 * Adapts an output schema for the SDK, which validates every result again.
 *
 * Parsing twice fails for schemas whose output type differs from their input type. Results that middleware creates
 * have not been parsed, so the schema still checks those.
 * @param schema - Output schema of the tool.
 * @returns A schema with the same JSON Schema that accepts output the kernel has parsed.
 */
export function createSdkOutputSchema(schema: Readonly<z.ZodType>): StandardSchemaWithJSON {
  const standard = schema['~standard'];
  return {
    '~standard': {
      version: standard.version,
      vendor: standard.vendor,
      jsonSchema: standard.jsonSchema,
      /**
       * Checks structured content unless the kernel has already parsed it.
       * @param value - Structured content of a result.
       * @returns The unchanged value, or the outcome of validating it.
       */
      validate: (value) =>
        typeof value === 'object' && value !== null && parsedOutputs.has(value) ? { value } : standard.validate(value),
    },
  };
}
