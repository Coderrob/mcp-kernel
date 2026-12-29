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
import { ZodError } from 'zod';

const MAX_CAUSE_DEPTH = 5;
const ERROR_CODE_PROPERTY = 'code';

/**
 * Describes one error, using its system code when it has no message.
 * @param error - Cause to describe.
 * @returns Error name and message.
 */
function describeError(error: Readonly<Error>): string {
  const detail = error.message || String(Reflect.get(error, ERROR_CODE_PROPERTY) ?? '');
  return detail ? `${error.name}: ${detail}` : error.name;
}

/**
 * Describes each schema violation by property path without including the rejected value.
 * @param error - Schema validation failure.
 * @returns One description per violation.
 */
function describeIssues(error: Readonly<ZodError>): string[] {
  return error.issues.map(
    /** Joins the property path and the reason. */ ({ path, message }) =>
      `${path.map(String).join('.') || '(root)'}: ${message}`
  );
}

/**
 * Lists the underlying causes of a failure for server-side logs. Never send these to a client.
 * @param error - Failure whose `cause` chain is followed.
 * @returns Descriptions from the nearest cause to the deepest, limited in depth.
 */
export function describeCauses(error: unknown): string[] {
  const causes: string[] = [];
  let cause = error instanceof Error ? error.cause : undefined;
  while (cause !== undefined && causes.length < MAX_CAUSE_DEPTH) {
    if (cause instanceof ZodError) return [...causes, ...describeIssues(cause)];
    if (!(cause instanceof Error)) return [...causes, typeof cause === 'string' ? cause : typeof cause];
    causes.push(describeError(cause));
    cause = cause.cause;
  }
  return causes;
}
