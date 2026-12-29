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
import { describe, expect, it } from 'vitest';

import { pendingReadsFor } from './pending-reads.js';
import { createPolicyStore } from './policy-store.js';

describe('pending reads', () => {
  it('should be shared per store and forget only the read that settled', async () => {
    const store = createPolicyStore();
    const reads = pendingReadsFor(store);
    expect(pendingReadsFor(store)).toBe(reads);
    expect(pendingReadsFor(createPolicyStore())).not.toBe(reads);

    const older = Promise.withResolvers<undefined>();
    const newer = Promise.withResolvers<undefined>();
    reads.track('key', older.promise);
    const olderRead = reads.get('key');
    reads.track('key', newer.promise);
    const newerRead = reads.get('key');
    older.reject(new Error('failed'));
    await olderRead;
    expect(reads.get('key')).toBe(newerRead);
    newer.resolve(undefined);
    await newerRead;
    expect(reads.get('key')).toBeUndefined();
  });
});
