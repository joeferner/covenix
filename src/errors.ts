import { STATUS_CODES } from 'node:http';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import { z, type ZodError } from 'zod';
import type { Covenix } from './covenix.js';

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
   * Response headers to send with the error, e.g. `WWW-Authenticate` on a `401`.
   * {@link covenixErrorHandler} sets them on the response; so does Express's
   * default error handler, which reads the same `headers` property (the
   * [`http-errors`](https://www.npmjs.com/package/http-errors) convention).
   */
  public headers?: Record<string, string>;

  /**
   * @param status - HTTP status to associate with the failure.
   * @param message - Human-readable message.
   * @param options - Optional `headers` to send with the error response.
   */
  public constructor(status: number, message: string, options: CovenixErrorOptions = {}) {
    super(message);
    this.name = 'CovenixError';
    this.status = status;
    if (options.headers) {
      this.headers = { ...options.headers };
    }
  }
}

/** Options for {@link CovenixError} (and {@link SecurityError}). */
export interface CovenixErrorOptions {
  /**
   * Response headers to send with the error, e.g.
   * `{ 'WWW-Authenticate': 'Bearer realm="api"' }`.
   */
  headers?: Record<string, string>;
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
 *
 * On a `401`, covenix fills in a `WWW-Authenticate` header from the route's
 * security schemes (each scheme's `challenge`) unless the error
 * already carries one in `headers`.
 */
export class SecurityError extends CovenixError {
  /**
   * @param status - HTTP status to associate with the failure (defaults to `401`).
   * @param message - Human-readable message (defaults to `'Unauthorized'`).
   * @param options - Optional `headers` to send with the error response.
   */
  public constructor(status = 401, message = 'Unauthorized', options: CovenixErrorOptions = {}) {
    super(status, message, options);
    this.name = 'SecurityError';
  }
}

/**
 * An [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) Problem Details
 * object — the default error body covenix emits (`application/problem+json`).
 * {@link ProblemDetailsSchema} is its Zod schema.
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

/** The media type of a Problem Details body. */
export const PROBLEM_MEDIA_TYPE = 'application/problem+json';

/**
 * Zod schema of the {@link ProblemDetails} body {@link covenixErrorHandler} sends,
 * named `ProblemDetails` (`#/components/schemas/ProblemDetails`). Document error
 * responses with it through {@link ReturnsProblem}.
 */
export const ProblemDetailsSchema = z
  .object({
    type: z
      .string()
      .describe('A URI identifying the problem type; `about:blank` means "see `title`".'),
    title: z.string().describe('Short, human-readable summary of the problem type.'),
    status: z.number().int().describe('HTTP status code.'),
    detail: z
      .string()
      .optional()
      .describe('Human-readable explanation specific to this occurrence of the problem.'),
    errors: z
      .array(
        z.object({
          path: z.array(z.union([z.string(), z.number()])),
          message: z.string(),
        }),
      )
      .optional()
      .describe('Field-level validation errors.'),
  })
  .meta({
    id: 'ProblemDetails',
    description: 'An RFC 9457 Problem Details object.',
  });

/** Options for {@link covenixErrorHandler}. */
export interface CovenixErrorHandlerOptions {
  /**
   * Also render errors that are not a {@link CovenixError} (default `false`, which
   * passes them on to the next error handler). An error with a numeric `status`
   * or `statusCode` in `400`–`499` keeps that status, its message becomes
   * `detail` only when its `expose` is `true`, and its `headers`, if any, are set
   * on the response — the [`http-errors`](https://www.npmjs.com/package/http-errors)
   * convention, which covers `express.json()` failures (invalid JSON is a `400`, a
   * body over the limit a `413`). Anything else becomes a plain `500` and is
   * reported through `onServerError`. `formatError` is not applied to these errors.
   */
  all?: boolean;
  /**
   * Overrides the response body for a {@link CovenixError}. When provided, the
   * response is sent as `application/json` (rather than the default
   * `application/problem+json`), since the body is no longer Problem-shaped.
   */
  formatError?: (error: CovenixError) => unknown;
  /**
   * Called before the response is sent with every server error: a
   * {@link CovenixError} whose status is `>= 500` (for example a
   * {@link ResponseValidationError}) and, with `all`, any other error that isn't a
   * `4xx`. The client only gets a plain body, so this is where they surface. The
   * error is typed `unknown` because with `all` it is whatever a handler threw.
   * Defaults to `console.error`.
   */
  onServerError?: (error: unknown, req: Request) => void;
}

/** A plain Problem Details body: `type`, `title` (the reason phrase) and `status`. */
function plainProblem(status: number): ProblemDetails {
  return { type: 'about:blank', title: STATUS_CODES[status] ?? 'Error', status };
}

/** Builds the default RFC 9457 Problem Details body for a {@link CovenixError}. */
function defaultProblem(error: CovenixError): ProblemDetails {
  const problem = plainProblem(error.status);
  if (error.status >= 500) {
    // A server error: its message/issues describe internals, so none of it is sent.
    return problem;
  }
  if (error instanceof ValidationError) {
    problem.errors = error.issues.map((issue) => ({ path: issue.path, message: issue.message }));
  } else if (error.message && error.message !== problem.title) {
    problem.detail = error.message;
  }
  return problem;
}

/** The fields of an `http-errors`-style error that covenix reads. */
interface HttpErrorLike {
  status?: unknown;
  statusCode?: unknown;
  expose?: unknown;
  message?: unknown;
  headers?: unknown;
}

/** Views any thrown value as a (possibly empty) {@link HttpErrorLike}. */
function toHttpErrorLike(error: unknown): HttpErrorLike {
  return typeof error === 'object' && error !== null ? error : {};
}

/** The `4xx` status of an `http-errors`-style error, or `undefined`. */
function clientErrorStatus(error: HttpErrorLike): number | undefined {
  const status = typeof error.status === 'number' ? error.status : error.statusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500
    ? status
    : undefined;
}

/**
 * Builds the Problem Details body for an error that is not a {@link CovenixError}
 * (see {@link CovenixErrorHandlerOptions.all}) and sets its headers on a `4xx`.
 */
function foreignProblem(error: HttpErrorLike, status: number, res: Response): ProblemDetails {
  const problem = plainProblem(status);
  if (status >= 500) {
    return problem;
  }
  if (
    error.expose === true &&
    typeof error.message === 'string' &&
    error.message !== problem.title
  ) {
    problem.detail = error.message;
  }
  if (typeof error.headers === 'object' && error.headers !== null) {
    res.set(error.headers as Record<string, string>);
  }
  return problem;
}

/** Sends a Problem Details body with `Content-Type: application/problem+json`. */
function sendProblem(res: Response, problem: ProblemDetails): void {
  res.status(problem.status).type(PROBLEM_MEDIA_TYPE).json(problem);
}

/** Default {@link CovenixErrorHandlerOptions.onServerError}: log to stderr. */
function logServerError(error: unknown, req: Request): void {
  console.error(`covenix: ${req.method} ${req.originalUrl} failed`, error);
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
 * A `CovenixError`'s `headers` (such as the `WWW-Authenticate` challenge on a
 * `401` {@link SecurityError}) are set on the response, also when `formatError`
 * shapes the body.
 *
 * With `{ all: true }` it renders every error, so an API answers only with Problem
 * Details: `4xx` errors from `http-errors` (including `express.json()` failures)
 * keep their status, and anything else becomes a plain, reported `500`. Scope it
 * to the API prefix, together with {@link covenixNotFound}, to leave the rest of
 * an app alone.
 *
 * @example
 * ```ts
 * api.mount(app);
 * app.use('/api', covenixNotFound({ api }), covenixErrorHandler({ all: true }));
 * ```
 *
 * @param options - `all` to render every error, a `formatError` override
 *   (switches the body to `application/json`) and an `onServerError` reporter.
 * @returns An Express error-handling middleware.
 */
export function covenixErrorHandler(options: CovenixErrorHandlerOptions = {}): ErrorRequestHandler {
  const { all = false, formatError, onServerError = logServerError } = options;
  return (err: unknown, req, res, next) => {
    const isCovenix = err instanceof CovenixError;
    if (!isCovenix && !all) {
      next(err);
      return;
    }
    const like = toHttpErrorLike(err);
    const status = isCovenix ? err.status : (clientErrorStatus(like) ?? 500);
    if (status >= 500) {
      onServerError(err, req);
    }
    if (res.headersSent) {
      // E.g. an SSE event failed mid-stream: no body can be sent any more, so let
      // Express close the connection.
      next(err);
      return;
    }
    if (!isCovenix) {
      sendProblem(res, foreignProblem(like, status, res));
      return;
    }
    if (err.headers) {
      res.set(err.headers);
    }
    if (formatError) {
      // Caller-defined shape — not necessarily Problem-shaped, so plain JSON.
      res.status(err.status).json(formatError(err));
    } else {
      sendProblem(res, defaultProblem(err));
    }
  };
}

/** Options for {@link covenixNotFound}. */
export interface CovenixNotFoundOptions {
  /**
   * The {@link Covenix} instance whose routes are mounted. When given, a request
   * for a known path with a method that path doesn't support gets a `405` with an
   * `Allow` header instead of a `404` (and an `OPTIONS` request for it a `204`
   * with `Allow`). The full request path (`req.originalUrl`) is compared with the
   * paths `mount` registered, so this assumes `mount` was called on the app that
   * receives the request rather than on a sub-app mounted under a path.
   */
  api?: Covenix;
}

/** A registered path as a matcher, with the methods it answers. */
interface PathEntry {
  pattern: RegExp;
  methods: Set<string>;
}

/** Compiles an Express path from `mount` (`/users/:id`) into a matcher. */
function pathPattern(path: string): RegExp {
  const source = path
    .replace(/\/$/, '')
    .split(/(:[A-Za-z_$][\w$]*)/)
    .map((part, i) => (i % 2 === 1 ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  // Like Express: case-insensitive, with an optional trailing slash.
  return new RegExp(`^${source}/?$`, 'i');
}

/** Groups the routes of a {@link Covenix} by path. */
function buildPathTable(api: Covenix): PathEntry[] {
  const byPath = new Map<string, Set<string>>();
  for (const { method, path } of api.listRoutes()) {
    const methods = byPath.get(path) ?? new Set<string>();
    methods.add(method.toUpperCase());
    if (method === 'get') {
      // Express answers HEAD with the GET route.
      methods.add('HEAD');
    }
    byPath.set(path, methods);
  }
  return [...byPath].map(([path, methods]) => ({ pattern: pathPattern(path), methods }));
}

/**
 * Optional convenience middleware that answers every request reaching it with a
 * `404` Problem Details response (`application/problem+json`). Mount it after
 * your routes, scoped to the API prefix, so unknown API paths don't fall through
 * to Express's HTML page while the rest of the app is left alone.
 *
 * Pass `api` to answer a known path requested with an unsupported method with a
 * `405` and an `Allow` header.
 *
 * @example
 * ```ts
 * api.mount(app);
 * app.use('/api', covenixNotFound({ api }), covenixErrorHandler({ all: true }));
 * ```
 *
 * @param options - Optional `api`, to tell unknown paths from unsupported methods.
 * @returns An Express middleware.
 */
export function covenixNotFound(options: CovenixNotFoundOptions = {}): RequestHandler {
  const { api } = options;
  let table: PathEntry[] | undefined;
  return (req, res) => {
    if (api) {
      // Built on first use, so routes registered after this call still count.
      table ??= buildPathTable(api);
      const path = req.originalUrl.split('?')[0] ?? '';
      const allowed = new Set<string>();
      for (const entry of table) {
        if (entry.pattern.test(path)) {
          entry.methods.forEach((method) => allowed.add(method));
        }
      }
      if (allowed.size > 0) {
        res.set('Allow', [...allowed].sort().join(', '));
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
        sendProblem(res, plainProblem(405));
        return;
      }
    }
    sendProblem(res, plainProblem(404));
  };
}
