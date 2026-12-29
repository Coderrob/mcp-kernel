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

import { McpConfigurationError } from './errors.js';
import { createPolicyStore } from './policy-store.js';
import { jsonResult } from './results.js';

const TAGS = ['records'];

describe('createPolicyStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should reject capacities that are not positive integers', () => {
    expect(() => createPolicyStore({ cacheCapacity: 0 })).toThrow(McpConfigurationError);
    expect(() => createPolicyStore({ rateLimitCapacity: 1.5 })).toThrow(McpConfigurationError);
  });

  it('should expire results and refuse reads that overlapped an invalidation', async () => {
    vi.useFakeTimers();
    const store = createPolicyStore();
    const { revision } = await store.readResult('key', TAGS);
    const entry = { result: jsonResult({ value: 1 }), ttlMs: 1_000, tags: TAGS, revision };
    await store.storeResult('key', entry);
    expect(await store.readResult('key', TAGS)).toMatchObject({ result: { structuredContent: { value: 1 } } });

    vi.advanceTimersByTime(1_000);
    expect(await store.readResult('key', TAGS)).toEqual({ result: undefined, revision });

    await store.invalidate(['unrelated']);
    await store.storeResult('key', entry);
    expect(await store.readResult('key', TAGS)).toMatchObject({ result: { structuredContent: { value: 1 } } });

    await store.invalidate(TAGS);
    await store.storeResult('key', entry);
    expect((await store.readResult('key', TAGS)).result).toBeUndefined();
  });

  it('should limit calls within a window and restart after it ends or the store is cleared', async () => {
    vi.useFakeTimers();
    const store = createPolicyStore();
    const policy = { maxRequests: 2, windowMs: 1_000 };
    expect(await store.countCall('caller', policy)).toBeUndefined();
    expect(await store.countCall('caller', policy)).toBeUndefined();
    vi.advanceTimersByTime(400);
    expect(await store.countCall('caller', policy)).toBe(600);

    vi.advanceTimersByTime(600);
    const single = { ...policy, maxRequests: 1 };
    expect(await store.countCall('caller', single)).toBeUndefined();
    await store.clear();
    expect(await store.countCall('caller', single)).toBeUndefined();
  });

  it('should not cache a read that was running when the store was cleared', async () => {
    const store = createPolicyStore();
    const entry = { result: jsonResult({ value: 1 }), ttlMs: 1_000, tags: [] };
    const { revision } = await store.readResult('key', []);
    await store.clear();
    await store.storeResult('key', { ...entry, revision });
    const after = await store.readResult('key', []);
    expect(after.result).toBeUndefined();
    await store.storeResult('key', { ...entry, revision: after.revision });
    expect((await store.readResult('key', [])).result).toMatchObject({ structuredContent: { value: 1 } });
  });
});
