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
  McpPolicyStore,
  McpPolicyStoreOptions,
  McpToolCachePolicy,
  McpToolRateLimitPolicy,
} from '../types/mcp.js';
import { McpConfigurationError, McpRateLimitError } from './errors.js';
import { type Expiring, ExpiringMap } from './expiring-map.js';
import { snapshotToolResult } from './tool-cache.js';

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
  private readonly reads = new Map<string, Promise<void>>();
  private readonly tagRevisions = new Map<string, number>();
  private currentRevision = 0;
  private clearedRevision = 0;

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
   * Gets a marker to record before a read starts and pass to `storeResult` when it completes.
   * @returns The number of invalidations so far.
   */
  get revision(): number {
    return this.currentRevision;
  }

  /**
   * Reads an unexpired cached result.
   * @param key - Cache key.
   * @returns An independent copy of the result, or undefined on a miss.
   */
  readResult(key: string): CallToolResult | undefined {
    const entry = this.results.get(key, Date.now());
    return entry && globalThis.structuredClone(entry.result);
  }

  /**
   * Caches a result unless the store was cleared or one of its tags was invalidated after the read started.
   * @param key - Cache key.
   * @param policy - Cache policy of the tool that produced the result.
   * @param result - Successful, validated result.
   * @param revision - Value of `revision` before the handler ran.
   */
  storeResult(
    key: string,
    policy: Readonly<McpToolCachePolicy>,
    result: Readonly<CallToolResult>,
    revision: number
  ): void {
    if (revision < this.clearedRevision) return;
    const tags = policy.tags ?? [];
    const isStale = tags.some(
      /** Compares a tag's latest invalidation with the start of the read. */ (tag) =>
        (this.tagRevisions.get(tag) ?? 0) > revision
    );
    if (isStale) return;
    const snapshot = snapshotToolResult(result);
    if (!snapshot) return;
    const now = Date.now();
    this.results.set(key, { expiresAt: now + policy.ttlMs, result: snapshot, tags }, now);
  }

  /**
   * Removes cached results that share a tag and prevents reads already in progress from being cached.
   * @param tags - Tags declared by the tool that may have changed data.
   */
  invalidate(tags: readonly string[]): void {
    this.currentRevision += 1;
    for (const tag of tags) this.tagRevisions.set(tag, this.currentRevision);
    this.results.deleteWhere(
      /** Selects results that carry an invalidated tag. */ (entry) =>
        entry.tags.some(/** Matches one tag. */ (tag) => tags.includes(tag))
    );
  }

  /**
   * Finds another call that is reading the same key.
   * @param key - Cache key.
   * @returns A promise that settles, without rejecting, when that call finishes.
   */
  pendingRead(key: string): Promise<void> | undefined {
    return this.reads.get(key);
  }

  /**
   * Records a read in progress until it settles or a newer one replaces it.
   * @param key - Cache key.
   * @param read - Handler execution, including storage of its result.
   */
  trackRead(key: string, read: Readonly<Promise<unknown>>): void {
    /** Forgets this read unless a newer one took its place. */
    const finish = (): void => {
      if (this.reads.get(key) === settled) this.reads.delete(key);
    };
    const settled = read.then(finish, finish);
    this.reads.set(key, settled);
  }

  /**
   * Counts one call against a fixed window.
   * @param key - Identifies the tool and caller.
   * @param policy - Rate-limit policy of the tool.
   * @throws {McpRateLimitError} When the window's allowance is exhausted.
   */
  countCall(key: string, policy: Readonly<McpToolRateLimitPolicy>): void {
    const now = Date.now();
    const window = this.windows.get(key, now);
    if (!window) {
      this.windows.set(key, { count: 1, expiresAt: now + policy.windowMs }, now);
      return;
    }
    if (window.count >= policy.maxRequests) throw new McpRateLimitError(window.expiresAt - now);
    window.count += 1;
  }

  /** Discards every cached result and rate-limit window, and prevents reads already in progress from being cached. */
  clear(): void {
    this.currentRevision += 1;
    this.clearedRevision = this.currentRevision;
    this.tagRevisions.clear();
    this.results.clear();
    this.windows.clear();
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
