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

/** Fraction of the map that must be inserted between routine scans, which keeps their average cost constant. */
const SCAN_INTERVAL_DIVISOR = 10;

/** A value that stops being usable at a known time. */
export interface Expiring {
  readonly expiresAt: number;
}

/** Bounded map that drops expired entries and, when still full, the oldest one. */
export class ExpiringMap<TValue extends Expiring> {
  private readonly entries = new Map<string, TValue>();
  private earliestExpiry = Infinity;
  private insertionsSinceScan = 0;

  /**
   * Creates an empty map.
   * @param capacity - Maximum number of retained entries.
   */
  constructor(private readonly capacity: number) {}

  /**
   * Reads an entry that has not expired.
   * @param key - Entry key.
   * @param now - Current time in epoch milliseconds.
   * @returns The live value, or undefined.
   */
  get(key: string, now: number): TValue | undefined {
    const value = this.entries.get(key);
    if (!value || value.expiresAt > now) return value;
    this.entries.delete(key);
    return undefined;
  }

  /**
   * Stores an entry as the newest one, removing expired entries periodically and whenever space is needed.
   * @param key - Entry key.
   * @param value - Value to store.
   * @param now - Current time in epoch milliseconds.
   */
  set(key: string, value: TValue, now: number): void {
    this.entries.delete(key);
    this.insertionsSinceScan += 1;
    if (this.insertionsSinceScan * SCAN_INTERVAL_DIVISOR >= this.entries.size) this.removeExpired(now);
    if (this.entries.size >= this.capacity) this.makeRoom(now);
    this.entries.set(key, value);
    this.earliestExpiry = Math.min(this.earliestExpiry, value.expiresAt);
  }

  /**
   * Removes every entry that matches a condition.
   * @param matches - Selects values to remove.
   */
  deleteWhere(matches: (value: TValue) => boolean): void {
    for (const [key, value] of this.entries) {
      if (matches(value)) this.entries.delete(key);
    }
  }

  /** Removes every entry. */
  clear(): void {
    this.entries.clear();
    this.earliestExpiry = Infinity;
  }

  /**
   * Removes expired entries and records when the next one expires.
   * @param now - Current time in epoch milliseconds.
   */
  private removeExpired(now: number): void {
    if (this.earliestExpiry > now) return;
    this.insertionsSinceScan = 0;
    this.earliestExpiry = Infinity;
    for (const [key, value] of this.entries) {
      if (value.expiresAt <= now) this.entries.delete(key);
      else this.earliestExpiry = Math.min(this.earliestExpiry, value.expiresAt);
    }
  }

  /**
   * Frees space in a full map, preferring expired entries over the one stored longest ago.
   * @param now - Current time in epoch milliseconds.
   */
  private makeRoom(now: number): void {
    const [[oldestKey, oldest]] = this.entries;
    if (oldest.expiresAt > now) this.removeExpired(now);
    if (this.entries.size >= this.capacity) this.entries.delete(oldestKey);
  }
}
