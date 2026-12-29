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
import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpConfigurationError, McpRateLimitError } from './errors.js';
import { createPolicyStore } from './policy-store.js';
import { jsonResult } from './results.js';

const CACHE_POLICY = { ttlMs: 1_000, tags: ['records'] };

describe('createPolicyStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should reject capacities that are not positive integers', () => {
    expect(() => createPolicyStore({ cacheCapacity: 0 })).toThrow(McpConfigurationError);
    expect(() => createPolicyStore({ rateLimitCapacity: 1.5 })).toThrow(McpConfigurationError);
  });

  it('should expire results and refuse reads that overlapped an invalidation', () => {
    vi.useFakeTimers();
    const store = createPolicyStore();
    const revision = store.revision;
    store.storeResult('key', CACHE_POLICY, jsonResult({ value: 1 }), revision);
    expect(store.readResult('key')).toMatchObject({ structuredContent: { value: 1 } });

    vi.advanceTimersByTime(1_000);
    expect(store.readResult('key')).toBeUndefined();

    store.invalidate(['records']);
    store.storeResult('key', CACHE_POLICY, jsonResult({ value: 1 }), revision);
    expect(store.readResult('key')).toBeUndefined();
  });

  it('should limit calls within a window and restart after it ends or the store is cleared', () => {
    vi.useFakeTimers();
    const store = createPolicyStore();
    const policy = { maxRequests: 2, windowMs: 1_000 };
    store.countCall('caller', policy);
    store.countCall('caller', policy);
    expect(() => {
      store.countCall('caller', policy);
    }).toThrow(McpRateLimitError);

    vi.advanceTimersByTime(1_000);
    expect(() => {
      store.countCall('caller', { ...policy, maxRequests: 1 });
    }).not.toThrow();
    store.clear();
    expect(() => {
      store.countCall('caller', { ...policy, maxRequests: 1 });
    }).not.toThrow();
  });

  it('should not cache a read that was running when the store was cleared', () => {
    const store = createPolicyStore();
    const { revision } = store;
    store.clear();
    store.storeResult('key', { ttlMs: 1_000 }, jsonResult({ value: 1 }), revision);
    expect(store.readResult('key')).toBeUndefined();
    store.storeResult('key', { ttlMs: 1_000 }, jsonResult({ value: 2 }), store.revision);
    expect(store.readResult('key')).toMatchObject({ structuredContent: { value: 2 } });
  });
});
