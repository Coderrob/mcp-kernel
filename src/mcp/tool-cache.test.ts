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

import { jsonResult } from './results.js';
import { createCacheKey, snapshotToolResult } from './tool-cache.js';

describe('createCacheKey', () => {
  it('should ignore property order at every depth', () => {
    expect(createCacheKey(['tool', { a: 1, b: { c: [1, 2], d: null } }])).toBe(
      createCacheKey(['tool', { b: { d: null, c: [1, 2] }, a: 1 }])
    );
  });

  it('should give distinct values distinct keys', () => {
    const values = [
      new Date('2020-01-01T00:00:00.000Z'),
      new Date('2026-06-06T00:00:00.000Z'),
      '2020-01-01T00:00:00.000Z',
      new URL('https://one.example/'),
      new URL('https://two.example/'),
      'https://one.example/',
      1,
      1n,
      '1',
      true,
      'true',
      null,
      undefined,
      'null',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      [],
      {},
      [1, 2],
      [2, 1],
    ];
    expect(new Set(values.map((value) => createCacheKey([{ value }]))).size).toBe(values.length);
  });

  it.each([
    ['map', new Map([['a', 1]])],
    ['set', new Set([1])],
    ['class instance', new AbortController()],
    ['function', String],
    ['symbol', Symbol('value')],
  ])('should decline to key a nested %s', (_kind: string, value: unknown) => {
    expect(createCacheKey(['tool', { nested: [value] }])).toBeUndefined();
  });

  it('should treat a record without a prototype like a plain record', () => {
    const record: unknown = Object.setPrototypeOf({ key: 1 }, null);
    expect(createCacheKey([record])).toBe(createCacheKey([{ key: 1 }]));
  });

  it('should propagate failures raised while reading a value', () => {
    const failure = new Error('getter failed');
    const value = {
      get broken(): never {
        throw failure;
      },
    };
    expect(() => createCacheKey([value])).toThrow(failure);
  });
});

describe('snapshotToolResult', () => {
  it('should copy a result in its JSON form', () => {
    const result = jsonResult({ when: new Date(0) });
    const snapshot = snapshotToolResult(result);
    expect(snapshot).toMatchObject({ structuredContent: { when: '1970-01-01T00:00:00.000Z' } });
    expect(snapshot?.content).not.toBe(result.content);
  });

  it('should decline results that JSON or the protocol cannot represent', () => {
    expect(snapshotToolResult(jsonResult({ count: 1n }))).toBeUndefined();
    expect(
      snapshotToolResult({ content: [{ type: 'text', text: 'invalid priority', annotations: { priority: 5 } }] })
    ).toBeUndefined();
  });
});
