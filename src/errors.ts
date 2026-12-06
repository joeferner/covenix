import { STATUS_CODES } from 'node:http';
import type { ErrorRequestHandler, Request } from 'express';
import type { ZodError } from 'zod';

/**
 * Base class for the errors covenix raises. Carries the HTTP `status`; subclasses
 * add detail. covenix never sends a response itself — it calls `next(err)`, so
 * these travel the normal Express error pipeline (Express's default handler
 * honors `status`, and callers can match on `CovenixError` in their own middleware).
 */
export class CovenixError extends Error {
  /** HTTP status to associate with the failure. */
  public readonly status: number;

  /**
   * @param status - HTTP status to associate with the failure.
   * @param message - Human-readable message.
   */
  public constructor(status: number, message: string) {
    super(message);
    this.name = 'CovenixError';
    this.status = status;
  }
}

/**
 * Raised when a request fails its Zod schema: `400` for params/query, `422` for
 * body. A response that violates its `@Returns` schema raises the
 * {@link ResponseValidationError} subclass (`500`).
 */
export class ValidationError extends CovenixError {
  /** The Zod issues describing what failed validation. */
  public readonly issues: ZodError['issues'];

  /**
   * @param status - HTTP status to associate with the failure.
   * @param issues - The Zod issues from the failed `safeParse`.
   */
  public constructor(status: number, issues: ZodError['issues']) {
    super(status, 'Validation failed');
    this.name = 'ValidationError';
    this.issues = issues;
  }
}

/**
 * Raised when a handler's response (body, declared header or SSE event) fails its
 * `@Returns` schema. Always `500`: the mismatch is a server bug, and the issues
 * describe the server's own data, so {@link covenixErrorHandler} reports them on
 * the server and never sends them to the client. Extends {@link ValidationError},
 * so `instanceof ValidationError` still matches; check for this class first to
 * tell the two cases apart.
 */
export class ResponseValidationError extends ValidationError {
  /**
   * @param issues - The Zod issues from the failed `safeParse`.
   */
  public constructor(issues: ZodError['issues']) {
    super(500, issues);
    this.name = 'ResponseValidationError';
    this.message = 'Response validation failed';
  }
}

/**
 * Raised when a request fails authentication/authorization (`@Security`). covenix
 * throws this with `401` when a security handler returns `null`/`undefined`; a
 * handler can throw it directly (e.g. `new SecurityError(403, 'Forbidden')`) for
 * authenticated-but-not-authorized.
 */
export class SecurityError extends CovenixError {
  /**
   * @param status - HTTP status to associate with the failure (defaults to `401`).
   * @param message - Human-readable message (defaults to `'Unauthorized'`).
   */
  public constructor(status = 401, message = 'Unauthorized') {
    super(status, message);
    this.name = 'SecurityError';
  }
}

/**
 * An [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) Problem Details
 * object — the default error body covenix emits (`application/problem+json`).
 */
export interface ProblemDetails {
  /** A URI identifying the problem type; `'about:blank'` means "see `title`". */
  type: string;
  /** Short, human-readable summary — the HTTP status reason phrase by default. */
  title: string;
  /** HTTP status code. */
  status: number;
  /** Human-readable explanation, when it adds information beyond `title`. */
  detail?: string;
  /**
   * Field-level validation errors (an RFC 9457 extension member). Present for
   * {@link ValidationError}.
   */
  errors?: { path: PropertyKey[]; message: string }[];
}

/** Options for {@link covenixErrorHandler}. */
export interface CovenixErrorHandlerOptions {
  /**
   * Overrides the response body for a {@link CovenixError}. When provided, the
   * response is sent as `application/json` (rather than the default
   * `application/problem+json`), since the body is no longer Problem-shaped.
   */
  formatError?: (error: CovenixError) => unknown;
  /**
   * Called with every {@link CovenixError} whose status is `>= 500` (for example a
   * {@link ResponseValidationError}) before the response is sent. These are server
   * bugs: the client only gets a plain `500` body, so this is where they surface.
   * Defaults to `console.error`.
   */
  onServerError?: (error: CovenixError, req: Request) => void;
}

/** Builds the default RFC 9457 Problem Details body for a {@link CovenixError}. */
function defaultProblem(error: CovenixError): ProblemDetails {
  const title = STATUS_CODES[error.status] ?? 'Error';
  const problem: ProblemDetails = { type: 'about:blank', title, status: error.status };
  if (error.status >= 500) {
    // A server error: its message/issues describe internals, so none of it is sent.
    return problem;
  }
  if (error instanceof ValidationError) {
    problem.errors = error.issues.map((issue) => ({ path: issue.path, message: issue.message }));
  } else if (error.message && error.message !== title) {
    problem.detail = error.message;
  }
  return problem;
}

/** Default {@link CovenixErrorHandlerOptions.onServerError}: log to stderr. */
function logServerError(error: CovenixError, req: Request): void {
  console.error(`covenix: ${req.method} ${req.originalUrl} failed with ${error.status}`, error);
}

/**
 * Optional convenience Express error middleware. Renders a {@link CovenixError}
 * (`ValidationError`/`SecurityError`) as an [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457)
 * Problem Details object with `Content-Type: application/problem+json`, and
 * passes every other error through untouched so it composes with a caller's own
 * handlers. You are never required to use it — match on `CovenixError` yourself for
 * full control.
 *
 * A `CovenixError` with a status `>= 500` (such as a {@link ResponseValidationError})
 * is a server bug: it is reported through `onServerError` (default `console.error`)
 * and the default body is a plain `{ type, title, status }`, without `errors` or
 * `detail`.
 *
 * @param options - Optional `formatError` override (switches the body to
 *   `application/json`) and `onServerError` reporter.
 * @returns An Express error-handling middleware.
 */
export function covenixErrorHandler(options: CovenixErrorHandlerOptions = {}): ErrorRequestHandler {
  const { formatError, onServerError = logServerError } = options;
  return (err, req, res, next) => {
    if (!(err instanceof CovenixError)) {
      next(err);
      return;
    }
    if (err.status >= 500) {
      onServerError(err, req);
    }
    if (res.headersSent) {
      // E.g. an SSE event failed mid-stream: no body can be sent any more, so let
      // Express close the connection.
      next(err);
      return;
    }
    if (formatError) {
      // Caller-defined shape — not necessarily Problem-shaped, so plain JSON.
      res.status(err.status).json(formatError(err));
      return;
    }
    res.status(err.status).type('application/problem+json').json(defaultProblem(err));
  };
}
