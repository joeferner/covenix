import type { ZodObject, ZodType } from 'zod';
import type { RequestHandler } from 'express';
import type { Options as MultipartOptions } from 'multer';
import {
  addExample,
  addFileResponse,
  addMiddleware,
  addResponseHeaders,
  addResponseDescription,
  addResponseMediaType,
  addReturnSchema,
  addSecurity,
  addSseResponse,
  setBodySchema,
  setCookiesSchema,
  setDeprecated,
  setDescription,
  setHeadersSchema,
  setHttpMethod,
  setMultipartOptions,
  setAllowAnonymous,
  setOperationId,
  setPaginate,
  setParamsSchema,
  setPrefix,
  setPublic,
  setQuerySchema,
  setReadOnly,
  setSummary,
  setTags,
  type HttpMethod,
  type PaginateEndValue,
} from './metadata.js';
import { classOnly, methodOnly } from './apply-decorators.js';
import { PROBLEM_MEDIA_TYPE, ProblemDetailsSchema } from './errors.js';

/** Options for {@link Returns}. */
export interface ReturnsOptions {
  /**
   * Response headers, keyed by header name → Zod schema. Documented in the
   * OpenAPI `responses[status].headers` (not validated at runtime).
   */
  headers?: Record<string, ZodType>;
  /** Response description for the OpenAPI `responses[status].description`. */
  description?: string;
  /**
   * Media type of the body, used in the OpenAPI document and the contract, and
   * sent as the `Content-Type` when the handler returns a body for this status.
   * Defaults to `application/json`. The body is always serialized as JSON, so
   * use a JSON flavor, e.g. `application/problem+json` or `application/hal+json`.
   */
  mediaType?: string;
}

/** Options for {@link ReturnsProblem}: those of {@link Returns}, minus `mediaType`. */
export type ReturnsProblemOptions = Omit<ReturnsOptions, 'mediaType'>;

/** Options for {@link ReturnsFile}. */
export interface ReturnsFileOptions {
  /**
   * Media type advertised in the OpenAPI document. Defaults to
   * `application/octet-stream`; the runtime `Content-Type` (from the returned
   * `FileResponse`) can differ.
   */
  contentType?: string;
  /** Response description for the OpenAPI document. */
  description?: string;
}

function httpMethodDecorator(method: HttpMethod, path = ''): MethodDecorator {
  const name = method.charAt(0).toUpperCase() + method.slice(1);
  return methodOnly(`@${name}()`, (target, propertyKey) => {
    setHttpMethod(target, String(propertyKey), method, path);
  });
}

/**
 * Class decorator that sets the path prefix prepended to every route in the
 * controller.
 *
 * @param prefix - Path segment for the controller, e.g. `'users'`.
 *
 * @example
 * ```ts
 * @Route('users')
 * class UsersController {}
 * ```
 */
export function Route(prefix: string): ClassDecorator {
  return classOnly('@Route()', (target) => {
    setPrefix(target.prototype as object, prefix);
  });
}

/**
 * Class decorator that assigns OpenAPI tags to every operation in the
 * controller.
 *
 * @param tags - One or more tag names for grouping operations in swagger.
 */
export function Tags(...tags: string[]): ClassDecorator {
  return classOnly('@Tags()', (target) => {
    setTags(target.prototype as object, tags);
  });
}

/**
 * Maps the decorated method to an HTTP `GET` route.
 *
 * @param path - Sub-path appended to the controller prefix. Use `{name}` for
 *   path parameters (e.g. `'{id}'`). Defaults to the prefix itself.
 */
export const Get = (path = ''): MethodDecorator => httpMethodDecorator('get', path);
/** Maps the decorated method to an HTTP `POST` route. See {@link Get}. */
export const Post = (path = ''): MethodDecorator => httpMethodDecorator('post', path);
/** Maps the decorated method to an HTTP `PUT` route. See {@link Get}. */
export const Put = (path = ''): MethodDecorator => httpMethodDecorator('put', path);
/** Maps the decorated method to an HTTP `PATCH` route. See {@link Get}. */
export const Patch = (path = ''): MethodDecorator => httpMethodDecorator('patch', path);
/** Maps the decorated method to an HTTP `DELETE` route. See {@link Get}. */
export const Delete = (path = ''): MethodDecorator => httpMethodDecorator('delete', path);

/**
 * Validates `req.params` against the given Zod object before the handler runs.
 * Parsed (coerced) values are what `@Param` injects. A failure responds `400`.
 *
 * @param schema - Zod object schema describing the path parameters.
 */
export function Params(schema: ZodObject): MethodDecorator {
  return methodOnly('@Params()', (target, propertyKey) => {
    setParamsSchema(target, String(propertyKey), schema);
  });
}

/**
 * Validates `req.query` against the given Zod object before the handler runs.
 * Parsed (coerced) values are what `@QueryParam` injects. A failure responds `400`.
 *
 * @param schema - Zod object schema describing the query string.
 */
export function Query(schema: ZodObject): MethodDecorator {
  return methodOnly('@Query()', (target, propertyKey) => {
    setQuerySchema(target, String(propertyKey), schema);
  });
}

/**
 * Validates `req.headers` against the given Zod object before the handler runs,
 * and documents each property as an `in: header` OpenAPI parameter. The parsed
 * (coerced) values are what `@HeaderParam` injects. A failure responds `400`.
 *
 * Header names are case-insensitive and Node lower-cases them, so the schema's
 * keys must be lower-case (e.g. `'x-request-id'`). The reserved `authorization`,
 * `accept`, and `content-type` headers are still validated but omitted from the
 * generated OpenAPI parameters (the spec handles those elsewhere).
 *
 * @param schema - Zod object schema describing the request headers.
 */
export function Headers(schema: ZodObject): MethodDecorator {
  return methodOnly('@Headers()', (target, propertyKey) => {
    setHeadersSchema(target, String(propertyKey), schema);
  });
}

/**
 * Validates `req.cookies` against the given Zod object before the handler runs,
 * and documents each property as an `in: cookie` OpenAPI parameter. The parsed
 * (coerced) values are what `@CookieParam` injects. A failure responds `400`.
 *
 * covenix reads `req.cookies`, so a cookie parser (e.g. `cookie-parser`) must be
 * installed as middleware ahead of the route; without it `req.cookies` is empty
 * and validation sees no cookies.
 *
 * @param schema - Zod object schema describing the request cookies.
 */
export function Cookies(schema: ZodObject): MethodDecorator {
  return methodOnly('@Cookies()', (target, propertyKey) => {
    setCookiesSchema(target, String(propertyKey), schema);
  });
}

/**
 * Validates `req.body` against the given Zod schema before the handler runs.
 * The parsed value is what `@BodyParam` injects. A failure responds `422`.
 *
 * @param schema - Zod schema describing the request body.
 */
export function Body(schema: ZodType): MethodDecorator {
  return methodOnly('@Body()', (target, propertyKey) => {
    setBodySchema(target, String(propertyKey), schema);
  });
}

/**
 * Declares a response for a status code. Stackable — apply once per status. The
 * handler's return value is validated against the matching schema (a mismatch
 * responds `500`), and the schema is emitted in the generated OpenAPI document.
 * Omit `schema` for a no-body response (e.g. `@Returns(204)`).
 *
 * Usable on a method or on the **controller class**, where it declares a *shared*
 * response merged into every route in the class (e.g. a common `401`/`422` error
 * shape) — a route's own `@Returns` for the same status overrides the shared one.
 *
 * @param status - HTTP status code, e.g. `200`.
 * @param schema - Zod schema for the response body; omit for no body.
 * @param options - Extra response metadata, e.g. `headers`, `description` or
 *   `mediaType`. For the error shape {@link covenixErrorHandler} sends, see
 *   {@link ReturnsProblem}.
 *
 * @example
 * ```ts
 * @Route('users')
 * @Returns(401, ErrorSchema)   // shared by every route in the controller
 * @Returns(422, ErrorSchema)
 * class UsersController {
 *   @Get('{id}')
 *   @Returns(200, UserSchema)
 *   @Returns(404, NotFoundSchema) // route-specific, on top of the shared ones
 *   get() {}
 * }
 * ```
 */
export function Returns(
  status: number,
  schema?: ZodType,
  options?: ReturnsOptions,
): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol): void => {
    // Class-level (no propertyKey) writes to the controller's shared responses;
    // the metadata setters branch on a `undefined` handler name.
    const handlerName = propertyKey === undefined ? undefined : String(propertyKey);
    const proto = propertyKey === undefined ? (target as { prototype: object }).prototype : target;
    addReturnSchema(proto, handlerName, status, schema);
    if (options?.headers) {
      addResponseHeaders(proto, handlerName, status, options.headers);
    }
    if (options?.description !== undefined) {
      addResponseDescription(proto, handlerName, status, options.description);
    }
    if (options?.mediaType !== undefined) {
      addResponseMediaType(proto, handlerName, status, options.mediaType);
    }
  };
}

/**
 * Declares an error response in the shape {@link covenixErrorHandler} sends: the
 * {@link ProblemDetailsSchema} (`#/components/schemas/ProblemDetails`) as
 * `application/problem+json`. Shorthand for
 * `@Returns(status, ProblemDetailsSchema, { mediaType: 'application/problem+json' })`.
 * Like `@Returns`, usable on a method or the controller class.
 *
 * Only documents the response: errors reach the client through `next(err)` and
 * the error handler, never through response validation.
 *
 * @param status - HTTP status code, e.g. `404`.
 * @param options - Extra response metadata, e.g. `description` or `headers`.
 *
 * @example
 * ```ts
 * @Route('users')
 * @ReturnsProblem(401)
 * class UsersController {
 *   @Get('{id}')
 *   @Returns(200, UserSchema)
 *   @ReturnsProblem(404, { description: 'No user with that id' })
 *   get() {}
 * }
 * ```
 */
export function ReturnsProblem(
  status: number,
  options: ReturnsProblemOptions = {},
): ClassDecorator & MethodDecorator {
  return Returns(status, ProblemDetailsSchema, { ...options, mediaType: PROBLEM_MEDIA_TYPE });
}

/**
 * Declares a binary/file response for a status code. Stackable. The handler
 * should return a `FileResponse` for this status (covenix streams it); this
 * decorator only advertises the binary body in the generated OpenAPI document
 * (`{ type: 'string', format: 'binary' }`).
 *
 * @param status - HTTP status code, e.g. `200`.
 * @param options - Media type / description for the OpenAPI document.
 */
export function ReturnsFile(status: number, options: ReturnsFileOptions = {}): MethodDecorator {
  return methodOnly('@ReturnsFile()', (target, propertyKey) => {
    addFileResponse(target, String(propertyKey), status, {
      contentType: options.contentType ?? 'application/octet-stream',
      description: options.description,
    });
  });
}

/** Options for {@link Sse}. */
export interface SseOptions {
  /** HTTP status for the stream response. Defaults to `200`. */
  status?: number;
  /**
   * Heartbeat interval in milliseconds. When set, covenix sends a comment frame
   * (`: \n\n`) this often to keep idle connections alive through proxies.
   */
  keepAlive?: number;
}

/**
 * Declares the route as a **Server-Sent Events** (`text/event-stream`) stream.
 * The handler returns an `AsyncIterable` of events (typically an async
 * generator); covenix sets the SSE headers, frames each yielded value as an event,
 * and on client disconnect calls the iterator's `return()` so the generator's
 * `finally` runs (cleanup/abort). Yield a plain value to emit a `data:` frame, or
 * a {@link import('./sse.js').SseEvent} to set `event`/`id`/`retry`.
 *
 * @param schema - Zod schema each event's data is validated against (and emitted
 *   in the OpenAPI `text/event-stream` response); omit for raw/string events.
 * @param options - Stream options (`status`, `keepAlive`).
 *
 * @example
 * ```ts
 * @Get('chat/{id}/stream')
 * @Sse(TokenSchema, { keepAlive: 15000 })
 * async *stream(@Param('id') id: string): AsyncGenerator<Token> {
 *   try { for await (const t of llm.stream(id)) yield t; }
 *   finally { /* runs on disconnect *\/ }
 * }
 * ```
 */
export function Sse(schema?: ZodType, options: SseOptions = {}): MethodDecorator {
  return methodOnly('@Sse()', (target, propertyKey) => {
    addSseResponse(target, String(propertyKey), options.status ?? 200, {
      eventSchema: schema,
      keepAlive: options.keepAlive,
    });
  });
}

/**
 * Declares a security requirement for the operation, matching a named scheme in
 * the `Covenix` instance's `security` map. Before the handler runs, covenix invokes
 * that scheme's handler; on success the principal is available via `@Principal()`.
 *
 * Usable on a method or on the controller class (applies to every route that
 * doesn't declare its own). **Stackable** — multiple `@Security` decorators are
 * alternatives (OR): the request is allowed if any one is satisfied.
 *
 * @param scheme - The security scheme name (a key in `new Covenix({ security })`).
 * @param scopes - Scopes the route requires for this scheme (passed to the handler).
 *
 * @example
 * ```ts
 * @Security('bearerAuth', ['users:write'])
 * @Security('apiKey')            // OR: either satisfies the route
 * deleteUser() {}
 * ```
 */
export function Security(scheme: string, scopes: string[] = []): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol): void => {
    if (propertyKey === undefined) {
      // Class decorator: store on the prototype, where getRoutes reads it.
      addSecurity((target as { prototype: object }).prototype, undefined, { scheme, scopes });
    } else {
      addSecurity(target, String(propertyKey), { scheme, scopes });
    }
  };
}

/**
 * Marks a route as needing no authentication. Usable on a method or on the
 * controller class (every route that doesn't declare its own `@Security`). With
 * `defaultSecurity` set on the `Covenix` instance, this is how a route opts out;
 * the OpenAPI operation gets `security: []`.
 *
 * Combining it with `@Security` or `@AllowAnonymous` on the same method (or the
 * same class) throws.
 *
 * @example
 * ```ts
 * new Covenix({ info, security: { session }, defaultSecurity: ['session'] });
 *
 * @Get('health')
 * @Public()
 * health() {}
 * ```
 */
export function Public(): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol): void => {
    if (propertyKey === undefined) {
      setPublic((target as { prototype: object }).prototype, undefined);
    } else {
      setPublic(target, String(propertyKey));
    }
  };
}

/**
 * Makes authentication optional: the route's security requirements (its own
 * `@Security`, its class's, or the instance's `defaultSecurity`) still run, and
 * a principal they return is injected with `@Principal()`; when every scheme
 * returns `null`/`undefined`, the request goes through anonymously and
 * `@Principal()` is `undefined`. A scheme that **throws** still rejects the
 * request, so a handler can `return null` for a missing credential and `throw`
 * for an invalid one. The OpenAPI operation lists `{}` as an alternative.
 *
 * Usable on a method or on the controller class. Combining it with `@Public` on
 * the same method (or class) throws; on a route with no requirements at all,
 * mounting the routes throws.
 *
 * @example
 * ```ts
 * @Get('status')
 * @AllowAnonymous()
 * status(@Principal() user: User | undefined) {}
 * ```
 */
export function AllowAnonymous(): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol): void => {
    if (propertyKey === undefined) {
      setAllowAnonymous((target as { prototype: object }).prototype, undefined);
    } else {
      setAllowAnonymous(target, String(propertyKey));
    }
  };
}

/**
 * Attaches Express middleware to run before the handler — auth beyond
 * `@Security`, rate limiting, caching, logging, etc. Plain `RequestHandler`s, so
 * the whole Express ecosystem composes.
 *
 * Usable on a method or on the controller class (applies to every route).
 * Class-level runs first, then method-level, in source order. In the full chain
 * covenix builds, `@Use` runs **after** `@Security` and **before** multipart parsing
 * (`security → @Use → multipart → handler`). Middleware that sends a response
 * (or doesn't call `next`) short-circuits — the handler won't run.
 *
 * @param middleware - One or more Express `RequestHandler`s.
 *
 * @example
 * ```ts
 * @Route('admin')
 * @Use(rateLimit({ max: 100 }))   // every route in the controller
 * class AdminController {
 *   @Delete('{id}')
 *   @Use(auditLog())              // just this route
 *   remove() {}
 * }
 * ```
 */
export function Use(...middleware: RequestHandler[]): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol): void => {
    if (propertyKey === undefined) {
      addMiddleware((target as { prototype: object }).prototype, undefined, middleware);
    } else {
      addMiddleware(target, String(propertyKey), middleware);
    }
  };
}

/**
 * Sets the operation's `summary` in the generated OpenAPI document.
 *
 * @param text - Human-readable one-line summary of the operation.
 */
export function Summary(text: string): MethodDecorator {
  return methodOnly('@Summary()', (target, propertyKey) => {
    setSummary(target, String(propertyKey), text);
  });
}

/**
 * Sets the operation's `description` in the generated OpenAPI document — the
 * longer prose shown beneath the summary (CommonMark is allowed).
 *
 * @param text - Description of the operation.
 */
export function Description(text: string): MethodDecorator {
  return methodOnly('@Description()', (target, propertyKey) => {
    setDescription(target, String(propertyKey), text);
  });
}

/**
 * Sets multer options for this route's `multipart/form-data` parsing, on top of
 * the instance's `multipart` option. Use it when one upload route needs its own
 * limits or storage. Without it, covenix already limits each route by its
 * `@Body` schema: `limits.fileSize` from the largest `z.file().max()` (capped by
 * the instance's `limits.fileSize`), and each `z.array(z.file()).max(n)` field
 * to `n` files. Options given here win over both, and `limits` merge key by key.
 *
 * Only for a route whose `@Body` has a `z.file()` field; anywhere else, mounting
 * the routes throws.
 *
 * @param options - multer options, e.g. `{ limits: { fileSize: 20_000_000 } }`.
 *
 * @example
 * ```ts
 * @Post('import')
 * @Multipart({ limits: { fileSize: 20_000_000, fields: 5 } })
 * @Body(z.object({ file: z.file() }))
 * import(@File('file') file: File) {}
 * ```
 */
export function Multipart(options: MultipartOptions): MethodDecorator {
  return methodOnly('@Multipart()', (target, propertyKey) => {
    setMultipartOptions(target, String(propertyKey), options);
  });
}

/**
 * Sets the operation's `operationId` — a unique identifier used by client/code
 * generators to name the generated method.
 *
 * @param id - Unique operation id (must be unique across the whole document).
 */
export function OperationId(id: string): MethodDecorator {
  return methodOnly('@OperationId()', (target, propertyKey) => {
    setOperationId(target, String(propertyKey), id);
  });
}

/**
 * Marks the operation as `deprecated` in the generated OpenAPI document. The
 * route still works; tools render it struck through.
 */
export function Deprecated(): MethodDecorator {
  return methodOnly('@Deprecated()', (target, propertyKey) => {
    setDeprecated(target, String(propertyKey));
  });
}

/**
 * Marks a non-GET operation as **read-only**: it reads data and changes nothing,
 * like a search that takes its filter in a request body. It doesn't change how
 * the server runs the route; the contract records it so a generated client can
 * treat the operation as a cacheable query (e.g. a TanStack `useQuery` hook
 * instead of `useMutation`). GET operations are read-only already.
 *
 * @example
 * ```ts
 * @Post('search')
 * @ReadOnly()
 * @Body(SearchSchema)
 * @Returns(200, ResultsSchema)
 * search() {}
 * ```
 */
export function ReadOnly(): MethodDecorator {
  return methodOnly('@ReadOnly()', (target, propertyKey) => {
    setReadOnly(target, String(propertyKey));
  });
}

/** Options for {@link Paginate}. */
export interface PaginateOptions {
  /**
   * The request field that carries the cursor: an **optional** property of the
   * `@Query` schema (or, for a read-only POST without that query field, of the
   * `@Body` schema). The first page is fetched without it.
   */
  param: string;
  /**
   * Where the next page's cursor is in the success response body: a property
   * name, a dot path (`'page.next'`), or an array of property names. A missing,
   * `null` or `undefined` value means there are no more pages (see also `end`
   * and `more`). Omit it when the client has to compute the next cursor, e.g.
   * offset paging (`start + items.length` while it is below `total`): the
   * generated infinite query then requires a `getNextPageParam` option.
   */
  next?: string | string[];
  /**
   * Values of `next` that also mean "no more pages", for APIs that end with a
   * sentinel instead of `null`, e.g. `'0'` for Redis `SCAN`. Each must be a
   * valid value of the `next` field. Needs `next`.
   */
  end?: PaginateEndValue | PaginateEndValue[];
  /**
   * A boolean in the success response body that says whether more pages follow
   * (e.g. `'hasMore'`, `'pageInfo.hasNextPage'`): unless it is `true` there are
   * no more pages, whatever `next` holds. Needs `next`.
   */
  more?: string | string[];
}

/** A property path given as a dot path or an array of names. */
function toPath(path: string | string[]): string[] {
  return Array.isArray(path) ? [...path] : path.split('.');
}

/**
 * Marks the operation as **cursor-paged**. The contract records which request
 * field carries the cursor and where the response holds the next one, so a
 * generated client can page through results (e.g. TanStack `useInfiniteQuery`).
 * A paged non-GET operation counts as read-only. Generating the contract throws
 * if `param` isn't an optional field of the query (or body) schema, if `next`
 * or `more` isn't a field of the success response schema, or if an `end` value
 * isn't a valid `next` value.
 *
 * @param options - The cursor field, and how a response says where the next page starts.
 *
 * @example
 * ```ts
 * @Get('scan')
 * @Query(z.object({ cursor: z.string().optional(), count: z.number().optional() }))
 * @Returns(200, z.object({ items: z.array(Key), cursor: z.string() }))
 * @Paginate({ param: 'cursor', next: 'cursor', end: '0' }) // Redis SCAN ends at '0'
 * scan() {}
 * ```
 */
export function Paginate(options: PaginateOptions): MethodDecorator {
  const next = options.next === undefined ? undefined : toPath(options.next);
  const more = options.more === undefined ? undefined : toPath(options.more);
  const end =
    options.end === undefined
      ? undefined
      : Array.isArray(options.end)
        ? [...options.end]
        : [options.end];
  const emptyPath = (path: string[] | undefined): boolean =>
    path !== undefined && (path.length === 0 || path.some((segment) => segment === ''));
  if (options.param === '' || emptyPath(next) || emptyPath(more)) {
    throw new Error('covenix: @Paginate() needs a non-empty param, and non-empty next/more paths');
  }
  if (!next && (end || more)) {
    throw new Error('covenix: @Paginate() end and more need a next path');
  }
  return methodOnly('@Paginate()', (target, propertyKey) => {
    setPaginate(target, String(propertyKey), {
      param: options.param,
      ...(next ? { next } : {}),
      ...(end ? { end } : {}),
      ...(more ? { more } : {}),
    });
  });
}

/**
 * Attaches an example value to the operation's OpenAPI media type. Stackable.
 * With no `status` the example illustrates the request body (pairs with
 * `@Body`); with a `status` it illustrates that response (pairs with
 * `@Returns`).
 *
 * @param value - The example value (not validated against the schema).
 * @param status - Response status to attach to; omit for the request body.
 *
 * @example
 * ```ts
 * @Body(CreateUserSchema)
 * @Example({ username: 'ada' })
 * @Returns(201, UserSchema)
 * @Example({ id: '...', username: 'ada' }, 201)
 * createUser() {}
 * ```
 */
export function Example(value: unknown, status?: number): MethodDecorator {
  return methodOnly('@Example()', (target, propertyKey) => {
    addExample(target, String(propertyKey), status === undefined ? { value } : { status, value });
  });
}
