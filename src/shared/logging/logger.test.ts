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

import { createStderrLogger, LogLevel, noopLogger, redact } from './logger.js';

const REDACTED = '[REDACTED]';

describe('shared logger', () => {
  it('should recursively redact credentials and represent cycles safely', () => {
    const cyclic: Record<string, unknown> = { name: 'request' };
    cyclic['self'] = cyclic;

    expect(
      redact({
        authorization: 'Bearer secret',
        nested: [{ apiKey: 'secret-key', safe: 'visible' }],
        cyclic,
      })
    ).toEqual({
      authorization: REDACTED,
      nested: [{ apiKey: REDACTED, safe: 'visible' }],
      cyclic: { name: 'request', self: '[Circular]' },
    });
  });

  it('should keep errors, dates, collections, and repeated objects readable', () => {
    const shared = { id: 1 };
    const url = new URL('https://example.com/path?key=hidden');
    url.username = 'hidden';

    expect(
      redact({
        first: shared,
        second: shared,
        at: new Date(0),
        never: new Date(Number.NaN),
        url,
        failure: new Error('failed', { cause: new Error('reason') }),
        map: new Map([['clientSecret', 'hidden']]),
        set: new Set([1]),
      })
    ).toEqual({
      first: { id: 1 },
      second: { id: 1 },
      at: '1970-01-01T00:00:00.000Z',
      never: 'Invalid Date',
      url: 'https://example.com/path',
      failure: { name: 'Error', message: 'failed', cause: { name: 'Error', message: 'reason' } },
      map: { clientSecret: REDACTED },
      set: [1],
    });
  });

  it.each(['credentials', 'passphrase', 'passwd', 'private_key', 'accessKey'])('should redact %s', (name) => {
    expect(redact({ [name]: 'hidden' })).toEqual({ [name]: REDACTED });
  });

  it('should expose interchangeable injected and stderr logger contracts', () => {
    const stderrLogger = createStderrLogger(LogLevel.ERROR);

    expect(typeof stderrLogger.debug).toBe('function');
    expect(typeof stderrLogger.info).toBe('function');
    expect(typeof stderrLogger.warn).toBe('function');
    expect(typeof stderrLogger.error).toBe('function');
    expect(typeof noopLogger.debug).toBe('function');
    expect(typeof noopLogger.info).toBe('function');
    expect(typeof noopLogger.warn).toBe('function');
    expect(typeof noopLogger.error).toBe('function');
    noopLogger.debug('debug');
    noopLogger.info('info');
    noopLogger.warn('warn');
    noopLogger.error('error');
    stderrLogger.debug('filtered');
  });

  it('should write the kernel logging severities', () => {
    const logger = createStderrLogger(LogLevel.DEBUG);
    logger.debug('debug', { token: 'hidden' });
    logger.info('info');
    logger.warn('warn', { value: 1 });
    logger.error('error', { value: 2 });
    expect(() => {
      Reflect.apply(logger.info.bind(logger), undefined, ['invalid fields', ['ignored']]);
    }).not.toThrow();
    expect(redact('plain')).toBe('plain');
    expect(redact(null)).toBeNull();
  });

  it('should bound the copies of objects that appear many times', () => {
    let linked: Record<string, unknown> = { id: 0 };
    for (let level = 0; level < 40; level += 1) linked = { left: linked, right: linked };
    const text = JSON.stringify(redact(linked));
    expect(text).toContain('[Repeated]');
    expect(text.length).toBeLessThan(20_000);

    const rows = Array.from({ length: 5_000 }, (_value, id) => ({ id }));
    expect(redact(rows)).toEqual(rows);
  });

  it('should log maps whose keys are not text without losing entries', () => {
    const bare: unknown = Object.create(null);
    const map = new Map<unknown, unknown>([
      [bare, 1],
      [{ id: 2, token: 'hidden' }, 2],
      ['password', 'hidden'],
    ]);
    expect(redact(map)).toEqual([
      [{}, 1],
      [{ id: 2, token: REDACTED }, 2],
      ['password', REDACTED],
    ]);
  });
});
