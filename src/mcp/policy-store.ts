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

import { DEFAULT_MCP_CACHE_CAPACITY, DEFAULT_MCP_RATE_LIMIT_CAPACITY } from '../shared/constants/mcp-protocol.js';
import type {
  McpCacheEntry,
  McpCacheLookup,
  McpPolicyStore,
  McpPolicyStoreOptions,
  McpToolRateLimitPolicy,
} from '../types/mcp.js';
import { McpConfigurationError } from './errors.js';
import { type Expiring, ExpiringMap } from './expiring-map.js';

interface CacheEntry extends Expiring {
  readonly result: CallToolResult;
  readonly tags: readonly string[];
}

interface RateLimitWindow extends Expiring {
  count: number;
}

/**
 * Validates a configurable in-memory state capacity.
 * @param value - Configured capacity.
 * @param optionName - Option name used in the diagnostic.
 * @returns The valid capacity.
 * @throws {McpConfigurationError} When the capacity is not a positive integer.
 */
function validCapacity(value: number, optionName: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new McpConfigurationError(`${optionName} must be a positive integer`);
  }
  return value;
}

/** Holds cached tool results and rate-limit windows in the memory of this process. */
class InMemoryPolicyStore implements McpPolicyStore {
  private readonly results: ExpiringMap<CacheEntry>;
  private readonly windows: ExpiringMap<RateLimitWindow>;
  private readonly tagRevisions = new Map<string, number>();
  private clears = 0;

  /**
   * Creates an empty store.
   * @param options - Capacities for cached results and rate-limit windows.
   */
  constructor(options: Readonly<McpPolicyStoreOptions>) {
    this.results = new ExpiringMap(validCapacity(options.cacheCapacity ?? DEFAULT_MCP_CACHE_CAPACITY, 'cacheCapacity'));
    this.windows = new ExpiringMap(
      validCapacity(options.rateLimitCapacity ?? DEFAULT_MCP_RATE_LIMIT_CAPACITY, 'rateLimitCapacity')
    );
  }

  /**
   * Looks up an unexpired cached result.
   * @param key - Cache key.
   * @param tags - Tags of the tool that produces the result.
   * @returns An independent copy of the result, if any, and the current state of the tags.
   */
  readResult(key: string, tags: readonly string[]): McpCacheLookup {
    const entry = this.results.get(key, Date.now());
    return { result: entry && globalThis.structuredClone(entry.result), revision: this.revisionOf(tags) };
  }

  /**
   * Caches a result unless the store was cleared or one of its tags was invalidated after the preceding lookup.
   * @param key - Cache key.
   * @param entry - Result, lifetime, tags, and the marker returned by that lookup.
   */
  storeResult(key: string, entry: Readonly<McpCacheEntry>): void {
    const { result, tags, ttlMs, revision } = entry;
    if (this.revisionOf(tags) !== revision) return;
    const now = Date.now();
    this.results.set(key, { expiresAt: now + ttlMs, result, tags }, now);
  }

  /**
   * Removes cached results that share a tag and prevents reads already in progress from being cached.
   * @param tags - Tags declared by the tool that may have changed data.
   */
  invalidate(tags: readonly string[]): void {
    for (const tag of tags) this.tagRevisions.set(tag, (this.tagRevisions.get(tag) ?? 0) + 1);
    this.results.deleteWhere(
      /** Selects results that carry an invalidated tag. */ (entry) =>
        entry.tags.some(/** Matches one tag. */ (tag) => tags.includes(tag))
    );
  }

  /**
   * Counts one call against a fixed window.
   * @param key - Identifies the tool and caller.
   * @param policy - Rate-limit policy of the tool.
   * @returns Milliseconds until the window ends when its allowance is exhausted, or undefined when the call may run.
   */
  countCall(key: string, policy: Readonly<McpToolRateLimitPolicy>): number | undefined {
    const now = Date.now();
    const window = this.windows.get(key, now);
    if (!window) {
      this.windows.set(key, { count: 1, expiresAt: now + policy.windowMs }, now);
      return undefined;
    }
    if (window.count >= policy.maxRequests) return window.expiresAt - now;
    window.count += 1;
    return undefined;
  }

  /** Discards every cached result and rate-limit window, and prevents reads already in progress from being cached. */
  clear(): void {
    this.clears += 1;
    this.tagRevisions.clear();
    this.results.clear();
    this.windows.clear();
  }

  /**
   * Describes how often the store has been cleared and each tag invalidated.
   * @param tags - Tags to describe.
   * @returns Text that changes whenever the store is cleared or one of the tags is invalidated.
   */
  private revisionOf(tags: readonly string[]): string {
    const counts = tags.map(/** Counts one tag's invalidations. */ (tag) => this.tagRevisions.get(tag) ?? 0);
    return [this.clears, ...counts].join();
  }
}

/**
 * Creates policy state that several applications can share, such as one application per HTTP request.
 *
 * Share a store only between applications built from the same identity, plugins, and equivalent context.
 * @param options - Capacities for cached results and rate-limit windows.
 * @returns A store to pass to `createMcpServer` as `policyStore`.
 */
export function createPolicyStore(options: Readonly<McpPolicyStoreOptions> = {}): McpPolicyStore {
  return new InMemoryPolicyStore(options);
}
