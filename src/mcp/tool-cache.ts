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
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isCallToolResult } from '@modelcontextprotocol/server';

/** Signals that a value has no canonical form and therefore cannot identify a cache entry. */
class UncacheableValueError extends Error {}

/**
 * Reports whether a value is a plain record whose entries fully describe it.
 * @param value - Object to inspect.
 * @returns Whether the object has no behavior or hidden state from a custom prototype.
 */
function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Encodes an object without collapsing distinct values into the same text.
 * @param value - Array, date, URL, or plain record to encode.
 * @returns Canonical text for the object.
 * @throws {UncacheableValueError} When the object's identity cannot be derived from its entries.
 */
function encodeObject(value: object): string {
  if (Array.isArray(value)) return `[${value.map(encodeValue).join(',')}]`;
  if (value instanceof Date) return `Date(${String(value.getTime())})`;
  if (value instanceof URL) return `URL(${JSON.stringify(value.href)})`;
  if (!isPlainObject(value)) throw new UncacheableValueError();
  const entries = Object.entries(value)
    .map(/** Encodes one named entry. */ ([key, nested]): string => `${JSON.stringify(key)}:${encodeValue(nested)}`)
    .sort();
  return `{${entries.join(',')}}`;
}

/**
 * Encodes one parsed input value with its type preserved.
 * @param value - Value produced by a tool input schema.
 * @returns Canonical text that differs whenever the values differ.
 * @throws {UncacheableValueError} When the value has no canonical form.
 */
function encodeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'function' || typeof value === 'symbol') throw new UncacheableValueError();
  if (typeof value === 'object' && value !== null) return encodeObject(value);
  return String(value);
}

/**
 * Derives a cache key from parsed values, ignoring property order.
 *
 * Schemas may transform JSON input into richer values, so the key covers dates, URLs, bigints, and non-finite numbers.
 * Values such as maps, sets, and class instances have no reliable canonical form and disable caching for that call.
 * @param parts - Server name and version, tool name, principal component, and parsed input.
 * @returns A collision-free key, or undefined when the call must not be cached.
 * @throws {unknown} A failure raised by a property getter on the input.
 */
export function createCacheKey(parts: readonly unknown[]): string | undefined {
  try {
    return parts.map(encodeValue).join('|');
  } catch (error) {
    if (error instanceof UncacheableValueError) return undefined;
    throw error;
  }
}

/**
 * Copies a tool result in the JSON form a client would receive.
 * @param result - Successful handler result.
 * @returns An independent copy, or undefined when the result cannot be represented as a JSON tool result.
 */
export function snapshotToolResult(result: Readonly<CallToolResult>): CallToolResult | undefined {
  try {
    const snapshot: unknown = JSON.parse(JSON.stringify(result));
    return isCallToolResult(snapshot) ? snapshot : undefined;
  } catch {
    return undefined;
  }
}
