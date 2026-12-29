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

import { destination, type Logger as PinoLoggerInstance, type LoggerOptions, pino, stdTimeFunctions } from 'pino';

import type { Logger, LoggerFields } from '../../types/logging.js';

const STDERR_FILE_DESCRIPTOR = 2;
const SENSITIVE_KEY =
  /(authorization|cookie|credential|pass(word|wd|phrase)|secret|token|(access|api|private)[-_]?key)/i;
const CIRCULAR_VALUE = '[Circular]';
const REPEATED_VALUE = '[Repeated]';

/** Copies of already logged objects allowed in one record. */
const MAX_REPEATED_OBJECTS = 100;
const REDACTED_VALUE = '[REDACTED]';

/** Supported severity levels for repository logging. */
export enum LogLevel {
  DEBUG = 'debug',
  INFO = 'info',
  WARN = 'warn',
  ERROR = 'error',
}

/** Logger that intentionally discards every record. */
export const noopLogger: Logger = Object.freeze({
  /**
   * Discards a debug record.
   * @returns No value.
   */
  debug: () => undefined,
  /**
   * Discards an informational record.
   * @returns No value.
   */
  info: () => undefined,
  /**
   * Discards a warning record.
   * @returns No value.
   */
  warn: () => undefined,
  /**
   * Discards an error record.
   * @returns No value.
   */
  error: () => undefined,
});

/** Pino-backed implementation of the kernel logger contract. */
class StructuredLogger implements Logger {
  private readonly instance: PinoLoggerInstance;

  /**
   * Creates a structured logger whose destination is always stderr.
   * @param options - Pino configuration, including the minimum severity.
   */
  constructor(options: Readonly<LoggerOptions>) {
    this.instance = pino(
      {
        level: LogLevel.INFO,
        formatters: {
          /**
           * Emits readable severity names instead of numeric Pino levels.
           * @param label - Pino severity label.
           * @returns A structured severity field.
           */
          level: (label: string): { level: string } => ({ level: label }),
        },
        timestamp: stdTimeFunctions.isoTime,
        ...options,
      },
      destination({ dest: STDERR_FILE_DESCRIPTOR, sync: false })
    );
  }

  /**
   * Writes a debug record.
   * @param message - Human-readable event description.
   * @param fields - Optional structured context.
   */
  debug(message: string, fields?: Readonly<LoggerFields>): void {
    this.instance.debug(sanitizeFields(fields), message);
  }

  /**
   * Writes an informational record.
   * @param message - Human-readable event description.
   * @param fields - Optional structured context.
   */
  info(message: string, fields?: Readonly<LoggerFields>): void {
    this.instance.info(sanitizeFields(fields), message);
  }

  /**
   * Writes a warning record.
   * @param message - Human-readable event description.
   * @param fields - Optional structured context.
   */
  warn(message: string, fields?: Readonly<LoggerFields>): void {
    this.instance.warn(sanitizeFields(fields), message);
  }

  /**
   * Writes an error record.
   * @param message - Human-readable event description.
   * @param fields - Optional structured context.
   */
  error(message: string, fields?: Readonly<LoggerFields>): void {
    this.instance.error(sanitizeFields(fields), message);
  }
}

/**
 * Creates the default protocol-safe structured logger.
 * @param minimumLevel - Minimum severity written to stderr.
 * @returns A redacting logger that never writes to the stdio protocol channel.
 */
export function createStderrLogger(minimumLevel: Readonly<LogLevel> = LogLevel.INFO): Logger {
  return new StructuredLogger({ level: minimumLevel });
}

/**
 * Lists the loggable fields of an error, whose name, message, and cause are not enumerable.
 * @param error - Error to describe.
 * @returns Field names and values.
 */
function errorEntries(error: Readonly<Error>): [string, unknown][] {
  const cause: [string, unknown][] = error.cause === undefined ? [] : [['cause', error.cause]];
  return [['name', error.name], ['message', error.message], ...cause, ...Object.entries(error)];
}

/**
 * Renders built-in values that have no enumerable fields.
 * @param value - Object to render.
 * @returns Text for dates and URLs, or undefined for other objects. URL credentials and queries are omitted.
 */
function renderScalarObject(value: object): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (value instanceof URL) return `${value.protocol}//${value.host}${value.pathname}`;
  return undefined;
}

/** Objects met while redacting one value. */
class RedactionState {
  readonly ancestors = new WeakSet<object>();
  private readonly seen = new WeakSet<object>();
  private repeats = 0;

  /**
   * Decides how to log an object. Limiting repeats keeps the cost linear when objects refer to each other often.
   * @param value - Object about to be copied.
   * @returns Text that replaces the object, or undefined when it may be copied.
   */
  placeholderFor(value: object): string | undefined {
    if (this.ancestors.has(value)) return CIRCULAR_VALUE;
    if (this.seen.has(value)) {
      this.repeats += 1;
      if (this.repeats > MAX_REPEATED_OBJECTS) return REPEATED_VALUE;
    }
    this.seen.add(value);
    return undefined;
  }
}

/**
 * Redacts a field value according to its name.
 * @param key - Field name or map key.
 * @param value - Field value.
 * @param state - Objects already met.
 * @returns A safe copy of the value.
 */
function redactField(key: unknown, value: unknown, state: Readonly<RedactionState>): unknown {
  return typeof key === 'string' && SENSITIVE_KEY.test(key) ? REDACTED_VALUE : redactValue(value, state);
}

/**
 * Redacts the fields of one object. Maps with keys other than text become lists of key and value pairs.
 * @param value - Object to copy.
 * @param state - Objects already met.
 * @returns A safe copy.
 */
function redactFields(value: object, state: Readonly<RedactionState>): unknown {
  if (Array.isArray(value) || value instanceof Set) {
    return Array.from(value, /** Redacts one item. */ (item: unknown) => redactValue(item, state));
  }
  if (value instanceof Map) {
    const pairs = Array.from(
      value,
      /** Redacts one map entry. */ ([key, nested]: [unknown, unknown]): [unknown, unknown] => [
        typeof key === 'string' ? key : redactValue(key, state),
        redactField(key, nested, state),
      ]
    );
    const hasTextKeys = Array.from(value.keys()).every(
      /** Reports whether a key can name a field. */ (key) => typeof key === 'string'
    );
    return hasTextKeys ? Object.fromEntries(pairs) : pairs;
  }
  const entries = value instanceof Error ? errorEntries(value) : Object.entries(value);
  return Object.fromEntries(
    entries.map(/** Redacts one structured field. */ ([key, nested]) => [key, redactField(key, nested, state)])
  );
}

/**
 * Redacts a value nested anywhere in the logged structure.
 * @param value - Value to copy.
 * @param state - Objects already met.
 * @returns A safe copy.
 */
function redactValue(value: unknown, state: Readonly<RedactionState>): unknown {
  if (value === null || typeof value !== 'object') return value;
  const text = renderScalarObject(value) ?? state.placeholderFor(value);
  if (text !== undefined) return text;
  state.ancestors.add(value);
  try {
    return redactFields(value, state);
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * Recursively redacts credentials and replaces circular references. An object that appears many times is copied for
 * its first appearances and then replaced with a marker.
 * @param value - Value to sanitize before logging.
 * @returns A safe copy suitable for structured logging.
 */
export function redact(value: unknown): unknown {
  return redactValue(value, new RedactionState());
}

/**
 * Converts optional fields into the plain object expected by Pino.
 * @param fields - Structured context supplied by a caller.
 * @returns Redacted structured fields.
 */
function sanitizeFields(fields?: Readonly<LoggerFields>): Record<string, unknown> {
  if (!fields) return {};
  const sanitized = redact(fields);
  return typeof sanitized === 'object' && sanitized !== null && !Array.isArray(sanitized)
    ? Object.fromEntries(Object.entries(sanitized))
    : {};
}
