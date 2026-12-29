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

import { ExpiringMap } from './expiring-map.js';

describe('ExpiringMap', () => {
  it('should evict expired entries before live ones and otherwise evict the oldest', () => {
    const map = new ExpiringMap<{ expiresAt: number }>(2);
    map.set('long', { expiresAt: 100 }, 0);
    map.set('short', { expiresAt: 10 }, 0);
    map.set('later', { expiresAt: 100 }, 10);

    expect(map.get('long', 10)).toBeDefined();
    expect(map.get('short', 0)).toBeUndefined();

    map.set('newest', { expiresAt: 100 }, 11);
    expect(map.get('long', 11)).toBeUndefined();
    expect(map.get('later', 11)).toBeDefined();
  });

  it('should hide expired entries, replace a key in place of evicting, and remove selected entries', () => {
    const map = new ExpiringMap<{ expiresAt: number }>(2);
    map.set('first', { expiresAt: 5 }, 0);
    map.set('second', { expiresAt: 50 }, 0);
    map.set('second', { expiresAt: 60 }, 0);

    expect(map.get('first', 4)).toEqual({ expiresAt: 5 });
    expect(map.get('first', 5)).toBeUndefined();
    map.deleteWhere(({ expiresAt }) => expiresAt === 60);
    expect(map.get('second', 0)).toBeUndefined();

    map.set('third', { expiresAt: 5 }, 0);
    map.clear();
    expect(map.get('third', 0)).toBeUndefined();
  });

  it('should stay within capacity while entries expire continuously', () => {
    const map = new ExpiringMap<{ expiresAt: number }>(50);
    for (let now = 0; now < 500; now += 1) {
      map.set(`entry-${String(now)}`, { expiresAt: now + 1 + ((now * 7) % 90) }, now);
    }
    let retained = 0;
    map.deleteWhere(() => {
      retained += 1;
      return false;
    });

    expect(retained).toBeLessThanOrEqual(50);
    expect(map.get('entry-499', 499)).toBeDefined();
  });

  it('should drop an expired entry rather than an older live one when full between scans', () => {
    const map = new ExpiringMap<{ expiresAt: number }>(30);
    for (let index = 0; index < 28; index += 1) map.set(`live-${String(index)}`, { expiresAt: 100 }, 0);
    map.set('expires-first', { expiresAt: 10 }, 0);
    map.set('expires-second', { expiresAt: 11 }, 0);
    map.set('triggers-scan', { expiresAt: 100 }, 10);
    map.set('needs-room', { expiresAt: 100 }, 11);

    expect(map.get('live-0', 11)).toBeDefined();
    expect(map.get('expires-second', 0)).toBeUndefined();
    expect(map.get('needs-room', 11)).toBeDefined();
  });

  it('should replace only the oldest entry when it is the one that expired', () => {
    const map = new ExpiringMap<{ expiresAt: number }>(30);
    for (let index = 0; index < 30; index += 1) map.set(`entry-${String(index)}`, { expiresAt: 10 + index }, 0);
    map.set('triggers-scan', { expiresAt: 100 }, 10);
    map.set('replaces-oldest', { expiresAt: 100 }, 11);

    expect(map.get('entry-1', 0)).toBeUndefined();
    expect(map.get('entry-2', 11)).toBeDefined();
    expect(map.get('replaces-oldest', 11)).toBeDefined();
  });
});
