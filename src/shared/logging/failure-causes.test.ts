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
import { z } from 'zod';

import { describeCauses } from './failure-causes.js';

describe('describeCauses', () => {
  it('should list nested causes and fall back to a system code', () => {
    const refused = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
    const fetchFailure = new TypeError('fetch failed', { cause: refused });

    expect(describeCauses(new Error('safe', { cause: fetchFailure }))).toEqual([
      'TypeError: fetch failed',
      'Error: ECONNREFUSED',
    ]);
    expect(describeCauses(new Error('safe', { cause: new Error('') }))).toEqual(['Error']);
  });

  it('should name invalid properties without their values', () => {
    const { error } = z.object({ user: z.object({ age: z.number() }) }).safeParse({ user: { age: 'private' } });
    const [description] = describeCauses(new Error('invalid', { cause: error }));

    expect(description).toMatch(/^user\.age: /);
    expect(description).not.toContain('private');
    expect(describeCauses(new Error('invalid', { cause: z.string().safeParse(1).error }))[0]).toMatch(/^\(root\): /);
  });

  it('should shorten long messages and long issue lists', () => {
    const body = 'x'.repeat(5000);
    const values = Array.from({ length: 25 }, () => 'text');
    const { error } = z.array(z.number()).safeParse(values);
    const issues = describeCauses(new Error('invalid', { cause: error }));

    expect(describeCauses(new Error('safe', { cause: new Error(body) }))).toEqual([`Error: ${'x'.repeat(993)}…`]);
    expect(describeCauses(new Error('safe', { cause: body }))).toEqual([`${'x'.repeat(1000)}…`]);
    expect(describeCauses(new Error('safe', { cause: 'x'.repeat(1000) }))).toEqual(['x'.repeat(1000)]);
    expect(issues).toHaveLength(21);
    expect(issues.at(-1)).toBe('5 more issues');
  });

  it('should tolerate missing, non-error, and circular causes', () => {
    const circular = new Error('loop');
    circular.cause = circular;

    expect(describeCauses('text')).toEqual([]);
    expect(describeCauses(new Error('plain'))).toEqual([]);
    expect(describeCauses(new Error('text', { cause: 'reason' }))).toEqual(['reason']);
    expect(describeCauses(new Error('object', { cause: { secret: 'x' } }))).toEqual(['object']);
    expect(describeCauses(circular)).toHaveLength(5);
  });
});
