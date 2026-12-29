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

/** Stable machine-readable error codes emitted by the MCP kernel. */
export enum McpErrorCode {
  INVALID_INPUT = 'INVALID_INPUT',
  AUTHENTICATION_REQUIRED = 'AUTHENTICATION_REQUIRED',
  INSUFFICIENT_PERMISSIONS = 'INSUFFICIENT_PERMISSIONS',
  NOT_FOUND = 'NOT_FOUND',
  CONFLICT = 'CONFLICT',
  RATE_LIMITED = 'RATE_LIMITED',
  CANCELLED = 'CANCELLED',
  TIMEOUT = 'TIMEOUT',
  UPSTREAM_ERROR = 'UPSTREAM_ERROR',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
  INVALID_CONFIGURATION = 'INVALID_CONFIGURATION',
  INVALID_LIFECYCLE = 'INVALID_LIFECYCLE',
}

/** Base error carrying a stable kernel error code and safe details. */
export class McpHarnessError extends Error {
  /**
   * Creates an error raised by the kernel.
   * @param code - Stable machine-readable failure code.
   * @param message - Caller-safe failure description.
   * @param details - Caller-safe structured details. Tool and protocol errors return these to the client.
   * @param options - Standard JavaScript error construction options.
   */
  constructor(
    readonly code: Readonly<McpErrorCode>,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
    options?: Readonly<ErrorOptions>
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Reports that an invocation was cancelled before it completed. */
export class McpCancellationError extends McpHarnessError {
  /** Creates a stable cancellation error. */
  constructor() {
    super(McpErrorCode.CANCELLED, 'Operation was cancelled');
  }
}

/** Reports invalid input received by an MCP feature. */
export class McpInputError extends McpHarnessError {
  /**
   * Creates an invalid-input error.
   * @param message - Caller-safe explanation.
   * @param details - Caller-safe details, such as validation issues.
   */
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(McpErrorCode.INVALID_INPUT, message, details);
  }
}

/** Reports output that does not satisfy a feature's declared schema. */
export class McpOutputError extends McpHarnessError {
  /**
   * Creates an output error whose message hides the schema mismatch from callers.
   * @param options - Error options; `cause` holds the validation failure for server-side inspection.
   */
  constructor(options?: Readonly<ErrorOptions>) {
    super(McpErrorCode.INTERNAL_ERROR, 'Tool returned invalid structured output', undefined, options);
  }
}

/** Reports that a request requires an authenticated principal. */
export class McpAuthenticationError extends McpHarnessError {
  /**
   * Creates an error for an unauthenticated request.
   * @param message - Caller-safe explanation.
   */
  constructor(message = 'Authentication is required') {
    super(McpErrorCode.AUTHENTICATION_REQUIRED, message);
  }
}

/** Reports that a principal lacks one or more required scopes. */
export class McpAuthorizationError extends McpHarnessError {
  /**
   * Creates an error for a caller without sufficient scopes.
   * @param requiredScopes - Every scope the operation requires; returned to the caller.
   */
  constructor(requiredScopes: readonly string[]) {
    super(McpErrorCode.INSUFFICIENT_PERMISSIONS, 'The caller does not have the required scopes', { requiredScopes });
  }
}

/** Reports that a requested MCP or upstream resource does not exist. */
export class McpNotFoundError extends McpHarnessError {
  /**
   * Creates a not-found error.
   * @param resource - Caller-safe name of the missing kind of item, used in the message.
   * @param reference - Caller-safe identifier returned in the details.
   */
  constructor(resource: string, reference?: string) {
    super(McpErrorCode.NOT_FOUND, `${resource} was not found`, reference ? { reference } : undefined);
  }
}

/** Reports that an invocation exceeded its configured request allowance. */
export class McpRateLimitError extends McpHarnessError {
  /**
   * Creates a rate-limit error.
   * @param retryAfterMs - Milliseconds until the window resets; returned to the caller.
   */
  constructor(retryAfterMs: number) {
    super(McpErrorCode.RATE_LIMITED, 'Rate limit exceeded', { retryAfterMs });
  }
}

/** Reports that an invocation exceeded its configured timeout. */
export class McpTimeoutError extends McpHarnessError {
  /**
   * Creates a timeout error.
   * @param timeoutMs - Timeout that elapsed, in milliseconds.
   */
  constructor(timeoutMs: number) {
    super(McpErrorCode.TIMEOUT, `Operation timed out after ${String(timeoutMs)}ms`, { timeoutMs });
  }
}

/** Reports a sanitized failure returned by an upstream service. */
export class McpUpstreamError extends McpHarnessError {
  /**
   * Creates an upstream error.
   * @param message - Caller-safe explanation without upstream response details.
   * @param options - Error options; `cause` keeps the original failure on the server.
   */
  constructor(message: string, options?: Readonly<ErrorOptions>) {
    super(McpErrorCode.UPSTREAM_ERROR, message, undefined, options);
  }
}

/** Reports invalid server, plugin, or feature configuration. */
export class McpConfigurationError extends McpHarnessError {
  /**
   * Creates a configuration error.
   * @param message - Explanation of the invalid setting.
   * @param details - Structured context for the invalid setting.
   */
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(McpErrorCode.INVALID_CONFIGURATION, message, details);
  }
}

/** Reports an operation that is invalid for the application's current state. */
export class McpLifecycleError extends McpHarnessError {
  /**
   * Creates a lifecycle error.
   * @param message - Explanation of the invalid operation.
   */
  constructor(message: string) {
    super(McpErrorCode.INVALID_LIFECYCLE, message);
  }
}
