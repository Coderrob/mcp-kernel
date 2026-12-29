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
import type { McpPolicyStore } from '../types/mcp.js';

/** Cached reads running in this process, so identical calls can wait for one result. */
export class PendingReads {
  private readonly reads = new Map<string, Promise<void>>();

  /**
   * Finds a running read.
   * @param key - Cache key.
   * @returns A promise that settles, without rejecting, when the read finishes.
   */
  get(key: string): Promise<void> | undefined {
    return this.reads.get(key);
  }

  /**
   * Records a read until it settles or a newer one replaces it.
   * @param key - Cache key.
   * @param read - Lookup and, on a miss, handler execution and storage.
   */
  track(key: string, read: Readonly<Promise<unknown>>): void {
    /** Forgets this read unless a newer one took its place. */
    const finish = (): void => {
      if (this.reads.get(key) === settled) this.reads.delete(key);
    };
    const settled = read.then(finish, finish);
    this.reads.set(key, settled);
  }
}

const readsByStore = new WeakMap<McpPolicyStore, PendingReads>();

/**
 * Gets the running reads shared by every application in this process that uses a store.
 * @param store - Policy store that holds the results.
 * @returns The reads associated with that store.
 */
export function pendingReadsFor(store: Readonly<McpPolicyStore>): PendingReads {
  const existing = readsByStore.get(store);
  if (existing) return existing;
  const created = new PendingReads();
  readsByStore.set(store, created);
  return created;
}
