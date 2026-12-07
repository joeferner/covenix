import 'reflect-metadata';
import type { ZodType } from 'zod';
import type { Request, RequestHandler, Response } from 'express';
import type { Options as MultipartOptions } from 'multer';

/** HTTP methods covenix routes can be mapped to. */
export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/**
 * Everything declared for a single response status. Exactly one of `schema`
 * (a JSON body from `@Returns`, possibly `undefined` for a no-content status like
 * `204`), `file` (a binary body from `@ReturnsFile`), or `sse` (a `text/event-stream`
 * from `@Sse`) describes the body — declaring more than one for a status is an
 * error. `description`/`headers` annotate it.
 */
export interface ResponseMetadata {
  /** `@Returns` body schema; `undefined` means the status has no body. */
  schema?: ZodType | undefined;
  /** `@ReturnsFile` binary body declaration. */
  file?: FileResponseDecl | undefined;
  /** `@Sse` server-sent-events stream declaration. */
  sse?: SseResponseDecl | undefined;
  /** Response description (`@Returns(..., { description })`). */
  description?: string | undefined;
  /** Response headers (`@Returns(..., { headers })`), name → Zod schema. */
  headers?: Record<string, ZodType> | undefined;
  /**
   * Media type of the `@Returns` body (`@Returns(..., { mediaType })`);
   * `undefined` means `application/json`.
   */
  mediaType?: string | undefined;
}

/** A `text/event-stream` response declaration recorded by `@Sse`. */
export interface SseResponseDecl {
  /** Zod schema each event's data is validated/serialized against, if any. */
  eventSchema?: ZodType | undefined;
  /** Heartbeat interval (ms): send a comment frame this often to keep alive. */
  keepAlive?: number | undefined;
}

/** Assembled metadata for a single route, as returned by {@link getRoutes}. */
export interface RouteMetadata {
  /** HTTP method. */
  method: HttpMethod;
  /** Route sub-path (controller prefix is applied separately). */
  path: string;
  /** Name of the controller method that handles the route. */
  handlerName: string;
  /** `@Params` schema, if any. */
  params?: ZodType | undefined;
  /** `@Query` schema, if any. */
  query?: ZodType | undefined;
  /** `@Headers` schema (validates `req.headers`), if any. */
  headers?: ZodType | undefined;
  /** `@Cookies` schema (validates `req.cookies`), if any. */
  cookies?: ZodType | undefined;
  /** `@Body` schema, if any. */
  body?: ZodType | undefined;
  /** `@Multipart` options for a multipart route, if any. */
  multipart?: MultipartOptions | undefined;
  /** Declared responses, keyed by status code. One entry per declared status. */
  responses: Record<number, ResponseMetadata>;
  /** Class-level `@Tags`, folded onto each route. */
  tags?: string[] | undefined;
  /** `@Summary` text, if any. */
  summary?: string | undefined;
  /** `@Description` text (the operation's long description), if any. */
  description?: string | undefined;
  /** `@OperationId` value (unique operation identifier), if any. */
  operationId?: string | undefined;
  /** Whether the operation is marked `@Deprecated`. */
  deprecated?: boolean | undefined;
  /** `@ReadOnly()`: a non-GET operation that only reads (clients may cache it as a query). */
  readOnly?: true | undefined;
  /** `@Paginate()`: how the operation pages through results with a cursor. */
  paginate?: PaginateMetadata | undefined;
  /** Example values (from `@Example`) for the request body and/or responses. */
  examples?: ExampleMetadata[] | undefined;
  /**
   * Security requirements (from `@Security`), each a scheme name + required
   * scopes. Stacked `@Security` decorators are alternatives (OR); the route is
   * allowed if any one is satisfied. Absent means the route falls back to the
   * instance's `defaultSecurity` (if any), unless it is {@link RouteMetadata.public}.
   */
  security?: SecurityRequirement[] | undefined;
  /** `@Public()`: the route needs no authentication, even under `defaultSecurity`. */
  public?: true | undefined;
  /**
   * `@AllowAnonymous()`: the route's requirements (its own, its class's, or the
   * `defaultSecurity`) run when they can, and anonymous requests are let in.
   */
  allowAnonymous?: true | undefined;
  /**
   * Express middleware (from `@Use`) to run before the handler — class-level
   * first, then method-level, in source order.
   */
  middleware?: RequestHandler[] | undefined;
}

/** How a cursor-paged operation pages (from `@Paginate`). */
export interface PaginateMetadata {
  /** The optional query (or body) field that carries the cursor. */
  param: string;
  /** Path into the success response body to the next page's cursor; absent when the client computes it. */
  next?: string[] | undefined;
  /** Values of `next` that mean "no more pages" (besides `null`/`undefined`), e.g. Redis SCAN's `'0'`. */
  end?: PaginateEndValue[] | undefined;
  /** Path into the success response body to a boolean that is `false` on the last page. */
  more?: string[] | undefined;
}

/** A value of a `@Paginate` `next` cursor that marks the last page. */
export type PaginateEndValue = string | number | boolean;

/** A single `@Security` requirement: a scheme name and the scopes it requires. */
export interface SecurityRequirement {
  /** The security scheme name (a key in the `Covenix` instance's `security` map). */
  scheme: string;
  /** Scopes the route requires for this scheme; `[]` when none. */
  scopes: string[];
}

/** A binary/file response declaration recorded by `@ReturnsFile`. */
export interface FileResponseDecl {
  /**
   * Media type for the binary body in the OpenAPI document. Defaults to
   * `application/octet-stream` when not specified — the runtime `Content-Type`
   * (from the returned `FileResponse`) can differ.
   */
  contentType: string;
  /** Optional response description for the OpenAPI document. */
  description?: string | undefined;
}

/** An example value attached to a route by `@Example`. */
export interface ExampleMetadata {
  /** Response status the example illustrates; omitted means the request body. */
  status?: number | undefined;
  /** The example value, surfaced on the OpenAPI media type. */
  value: unknown;
}

/** Where an injected handler parameter is sourced from. */
export type ParamSource =
  | 'param'
  | 'query'
  | 'body'
  | 'header'
  | 'cookie'
  | 'req'
  | 'res'
  | 'custom';

/**
 * The per-request context passed to a {@link ParamResolver} (the function behind
 * a `createParamDecorator`). A single object so new fields can be added later
 * without breaking existing resolvers.
 */
export interface ParamContext {
  /** The raw Express request. */
  req: Request;
  /** The raw Express response. */
  res: Response;
}

/**
 * Resolves the value for a `custom` parameter (built with `createParamDecorator`).
 * Runs at request time with the {@link ParamContext}; may be sync or async.
 */
// `unknown | Promise<unknown>` collapses to `unknown`, but the explicit Promise arm
// documents that resolvers may be async (the value is awaited before injection).
// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
export type ParamResolver = (ctx: ParamContext) => unknown | Promise<unknown>;

/** Metadata for one injected handler parameter, as returned by {@link getParams}. */
export interface ParamMetadata {
  /** Zero-based position in the handler's parameter list. */
  index: number;
  /** Request location the value is read from. */
  source: ParamSource;
  /** Key name for `param`/`query`/`header`/`cookie`/`body` sources; absent injects the whole object. */
  name?: string | undefined;
  /**
   * For `body`-sourced file injectors: `'single'` (from `@File`, expects a
   * `z.file()` field) or `'multiple'` (from `@Files`, expects a
   * `z.array(z.file())` field). Absent for `@BodyParam`. Lets registration-time
   * validation check the injector against the `@Body` schema's shape.
   */
  file?: 'single' | 'multiple' | undefined;
  /** Resolver for a `custom` source (from `createParamDecorator`); absent otherwise. */
  resolve?: ParamResolver | undefined;
}

/**
 * Metadata is stored as one mutable record per scope, rather than one symbol per
 * concern: {@link ROUTE_KEY} holds a method's whole route entry, {@link CONTROLLER_KEY}
 * holds the class-level entry. Decorators get-or-create their record and set
 * their own field on it (synchronously, in decorator-evaluation order), so the
 * shape is assembled in one place — {@link getRoutes} — instead of stitched back
 * together from many keys. {@link HANDLER_NAMES_KEY} is the registry of which
 * methods are routes (reflect-metadata can't enumerate decorated members).
 */
const ROUTE_KEY = Symbol('covenix:route');
const CONTROLLER_KEY = Symbol('covenix:controller');
const HANDLER_NAMES_KEY = Symbol('covenix:handlerNames');

/** Mutable per-method storage, accumulated by the method/parameter decorators. */
interface RouteEntry {
  method?: HttpMethod;
  path?: string;
  params?: ZodType;
  query?: ZodType;
  headers?: ZodType;
  cookies?: ZodType;
  body?: ZodType;
  multipart?: MultipartOptions;
  responses?: Record<number, ResponseMetadata>;
  summary?: string;
  description?: string;
  operationId?: string;
  deprecated?: boolean;
  readOnly?: true;
  paginate?: PaginateMetadata;
  examples?: ExampleMetadata[];
  security?: SecurityRequirement[];
  public?: true;
  allowAnonymous?: true;
  middleware?: RequestHandler[];
  paramInjections?: ParamMetadata[];
}

/** Mutable class-level storage, accumulated by the class decorators. */
interface ControllerEntry {
  prefix?: string;
  tags?: string[];
  security?: SecurityRequirement[];
  public?: true;
  allowAnonymous?: true;
  middleware?: RequestHandler[];
  /** Shared responses (class-level `@Returns`) merged into every route in the class. */
  commonResponses?: Record<number, ResponseMetadata>;
}

/** Reads a method's route entry without creating one. */
function readRoute(target: object, handlerName: string): RouteEntry | undefined {
  return Reflect.getOwnMetadata(ROUTE_KEY, target, handlerName) as RouteEntry | undefined;
}

/** Gets (creating + storing if needed) a method's mutable route entry. */
function routeEntry(target: object, handlerName: string): RouteEntry {
  const existing = readRoute(target, handlerName);
  if (existing) {
    return existing;
  }
  const created: RouteEntry = {};
  Reflect.defineMetadata(ROUTE_KEY, created, target, handlerName);
  return created;
}

/** Gets (creating + storing if needed) the per-status entry within a responses map. */
function responseEntry(
  responses: Record<number, ResponseMetadata>,
  status: number,
): ResponseMetadata {
  return (responses[status] ??= {});
}

/**
 * The responses map a `@Returns` writes to: a method's own (`handlerName` set) or
 * the controller's shared `commonResponses` (class-level, `handlerName` omitted).
 */
function responsesFor(
  target: object,
  handlerName: string | undefined,
): Record<number, ResponseMetadata> {
  if (handlerName === undefined) {
    return (controllerEntry(target).commonResponses ??= {});
  }
  const entry = routeEntry(target, handlerName);
  return (entry.responses ??= {});
}

/** Reads the controller entry without creating one. */
function readController(target: object): ControllerEntry | undefined {
  return Reflect.getOwnMetadata(CONTROLLER_KEY, target) as ControllerEntry | undefined;
}

/** Gets (creating + storing if needed) the controller's mutable entry. */
function controllerEntry(target: object): ControllerEntry {
  const existing = readController(target);
  if (existing) {
    return existing;
  }
  const created: ControllerEntry = {};
  Reflect.defineMetadata(CONTROLLER_KEY, created, target);
  return created;
}

const STATUS_CONFLICT = (handlerName: string, status: number): Error =>
  new Error(
    `covenix: status ${status} on "${handlerName}" has more than one body kind — only one of @Returns / @ReturnsFile / @Sse is allowed per status`,
  );

/**
 * Records a handler's HTTP method + path and registers its name in the route
 * list. Called by the `@Get`/`@Post`/... decorators.
 */
export function setHttpMethod(
  target: object,
  handlerName: string,
  method: HttpMethod,
  path: string,
): void {
  const entry = routeEntry(target, handlerName);
  entry.method = method;
  entry.path = path;
  const names = (Reflect.getOwnMetadata(HANDLER_NAMES_KEY, target) ?? []) as string[];
  if (!names.includes(handlerName)) {
    names.push(handlerName);
    Reflect.defineMetadata(HANDLER_NAMES_KEY, names, target);
  }
}

/**
 * Adds a response for a status code. Called by `@Returns`. A `schema` of
 * `undefined` declares the status with no body (e.g. `204`).
 */
export function addReturnSchema(
  target: object,
  handlerName: string | undefined,
  status: number,
  schema?: ZodType,
): void {
  const response = responseEntry(responsesFor(target, handlerName), status);
  if (response.file || response.sse) {
    throw STATUS_CONFLICT(handlerName ?? '<class>', status);
  }
  response.schema = schema;
}

/**
 * Stores a request-part schema for a handler, refusing a second, different one:
 * the method decorator (`@Query(schema)`) and the parameter sugar
 * (`@QueryParam(schema)`) both declare it, and only one can apply.
 */
function setPartSchema(
  target: object,
  handlerName: string,
  part: 'params' | 'query' | 'headers' | 'cookies',
  schema: ZodType,
  decorators: string,
): void {
  const entry = routeEntry(target, handlerName);
  const existing = entry[part];
  if (existing && existing !== schema) {
    throw new Error(
      `covenix: "${handlerName}" declares its ${part} schema more than once — use either ${decorators}, not both`,
    );
  }
  entry[part] = schema;
}

/** Stores the `req.params` schema for a handler. Called by `@Params` and `@Param(schema)`. */
export function setParamsSchema(target: object, handlerName: string, schema: ZodType): void {
  setPartSchema(target, handlerName, 'params', schema, '@Params(schema) or @Param(schema)');
}

/** Stores the `req.query` schema for a handler. Called by `@Query` and `@QueryParam(schema)`. */
export function setQuerySchema(target: object, handlerName: string, schema: ZodType): void {
  setPartSchema(target, handlerName, 'query', schema, '@Query(schema) or @QueryParam(schema)');
}

/** Stores the `req.headers` schema for a handler. Called by `@Headers` and `@HeaderParam(schema)`. */
export function setHeadersSchema(target: object, handlerName: string, schema: ZodType): void {
  setPartSchema(target, handlerName, 'headers', schema, '@Headers(schema) or @HeaderParam(schema)');
}

/** Stores the `req.cookies` schema for a handler. Called by `@Cookies` and `@CookieParam(schema)`. */
export function setCookiesSchema(target: object, handlerName: string, schema: ZodType): void {
  setPartSchema(target, handlerName, 'cookies', schema, '@Cookies(schema) or @CookieParam(schema)');
}

/**
 * Stores the `req.body` schema for a handler. Called by `@Body` and by the
 * schema form of `@BodyParam(schema)`. Declaring the body twice (e.g. both a
 * method-level `@Body` and a `@BodyParam(schema)`) with different schemas is an
 * error — there's only one request body.
 */
export function setBodySchema(target: object, handlerName: string, schema: ZodType): void {
  const entry = routeEntry(target, handlerName);
  if (entry.body && entry.body !== schema) {
    throw new Error(
      `covenix: "${handlerName}" declares its request body more than once — use either @Body(schema) or @BodyParam(schema), not both`,
    );
  }
  entry.body = schema;
}

/** Records response headers for a status code. Called by `@Returns`. */
export function addResponseHeaders(
  target: object,
  handlerName: string | undefined,
  status: number,
  headers: Record<string, ZodType>,
): void {
  const response = responseEntry(responsesFor(target, handlerName), status);
  response.headers = { ...response.headers, ...headers };
}

/** Records a response description for a status code. Called by `@Returns`. */
export function addResponseDescription(
  target: object,
  handlerName: string | undefined,
  status: number,
  description: string,
): void {
  responseEntry(responsesFor(target, handlerName), status).description = description;
}

/** Records the media type of a `@Returns` body for a status code. Called by `@Returns`. */
export function addResponseMediaType(
  target: object,
  handlerName: string | undefined,
  status: number,
  mediaType: string,
): void {
  responseEntry(responsesFor(target, handlerName), status).mediaType = mediaType;
}

/** Records a binary/file response for a status code. Called by `@ReturnsFile`. */
export function addFileResponse(
  target: object,
  handlerName: string,
  status: number,
  decl: FileResponseDecl,
): void {
  const response = responseEntry(responsesFor(target, handlerName), status);
  if ('schema' in response || response.sse) {
    throw STATUS_CONFLICT(handlerName, status);
  }
  response.file = decl;
}

/** Records a `text/event-stream` response for a status code. Called by `@Sse`. */
export function addSseResponse(
  target: object,
  handlerName: string,
  status: number,
  decl: SseResponseDecl,
): void {
  const response = responseEntry(responsesFor(target, handlerName), status);
  if ('schema' in response || response.file) {
    throw STATUS_CONFLICT(handlerName, status);
  }
  response.sse = decl;
}

/** Appends an example value for a handler. Called by `@Example`. */
export function addExample(target: object, handlerName: string, example: ExampleMetadata): void {
  const entry = routeEntry(target, handlerName);
  (entry.examples ??= []).push(example);
}

/** Stores the operation summary for a handler. Called by `@Summary`. */
export function setSummary(target: object, handlerName: string, text: string): void {
  routeEntry(target, handlerName).summary = text;
}

/** Stores the operation description for a handler. Called by `@Description`. */
export function setDescription(target: object, handlerName: string, text: string): void {
  routeEntry(target, handlerName).description = text;
}

/** Stores the operation id for a handler. Called by `@OperationId`. */
/** Stores a handler's multer options. Called by `@Multipart`. */
export function setMultipartOptions(
  target: object,
  handlerName: string,
  options: MultipartOptions,
): void {
  routeEntry(target, handlerName).multipart = options;
}

export function setOperationId(target: object, handlerName: string, id: string): void {
  routeEntry(target, handlerName).operationId = id;
}

/** Marks a handler's operation as read-only. Called by `@ReadOnly`. */
export function setReadOnly(target: object, handlerName: string): void {
  routeEntry(target, handlerName).readOnly = true;
}

/** Stores a handler's cursor pagination. Called by `@Paginate`. */
export function setPaginate(target: object, handlerName: string, paginate: PaginateMetadata): void {
  routeEntry(target, handlerName).paginate = paginate;
}

/** Marks a handler's operation as deprecated. Called by `@Deprecated`. */
export function setDeprecated(target: object, handlerName: string): void {
  routeEntry(target, handlerName).deprecated = true;
}

/**
 * Adds a security requirement. Called by `@Security`. When `handlerName` is
 * omitted the requirement is class-level (applies to every route that doesn't
 * declare its own). Stacked decorators accumulate as alternatives (OR), kept in
 * source order (decorators evaluate bottom-up, so we `unshift`).
 */
export function addSecurity(
  target: object,
  handlerName: string | undefined,
  requirement: SecurityRequirement,
): void {
  const entry =
    handlerName === undefined ? controllerEntry(target) : routeEntry(target, handlerName);
  if (entry.public) {
    throw conflict(target, handlerName, '@Security', '@Public');
  }
  (entry.security ??= []).unshift(requirement);
}

/** The error for two security decorators that contradict each other on one target. */
function conflict(target: object, handlerName: string | undefined, a: string, b: string): Error {
  const name =
    handlerName ?? (target.constructor as { name?: string } | undefined)?.name ?? 'controller';
  return new Error(`covenix: "${name}" has both ${a} and ${b}; they contradict each other`);
}

/**
 * Marks a route (or, with `handlerName` omitted, every route of a class) as
 * needing no authentication. Called by `@Public`.
 */
export function setPublic(target: object, handlerName: string | undefined): void {
  const entry =
    handlerName === undefined ? controllerEntry(target) : routeEntry(target, handlerName);
  if (entry.security) {
    throw conflict(target, handlerName, '@Public', '@Security');
  }
  if (entry.allowAnonymous) {
    throw conflict(target, handlerName, '@Public', '@AllowAnonymous');
  }
  entry.public = true;
}

/**
 * Lets anonymous requests into a route (or every route of a class) whose
 * security requirements otherwise apply. Called by `@AllowAnonymous`.
 */
export function setAllowAnonymous(target: object, handlerName: string | undefined): void {
  const entry =
    handlerName === undefined ? controllerEntry(target) : routeEntry(target, handlerName);
  if (entry.public) {
    throw conflict(target, handlerName, '@AllowAnonymous', '@Public');
  }
  entry.allowAnonymous = true;
}

/**
 * Adds middleware to run before the handler. Called by `@Use`. Class-level
 * (`handlerName` omitted) applies to every route; method-level adds to it. Kept
 * in source order (decorators evaluate bottom-up, so each call prepends).
 */
export function addMiddleware(
  target: object,
  handlerName: string | undefined,
  middleware: RequestHandler[],
): void {
  const entry =
    handlerName === undefined ? controllerEntry(target) : routeEntry(target, handlerName);
  entry.middleware = [...middleware, ...(entry.middleware ?? [])];
}

/**
 * Reads the class-level `@Security` requirements from a prototype.
 *
 * @param target - The controller prototype.
 * @returns The requirements, or `[]` if none were set.
 */
export function getClassSecurity(target: object): SecurityRequirement[] {
  return readController(target)?.security ?? [];
}

/** Stores the controller path prefix on a prototype. Called by `@Route`. */
export function setPrefix(target: object, prefix: string): void {
  controllerEntry(target).prefix = prefix;
}

/**
 * Reads the controller `@Route` prefix from a prototype.
 *
 * @param target - The controller prototype.
 * @returns The prefix, or `''` if none was set.
 */
export function getPrefix(target: object): string {
  return readController(target)?.prefix ?? '';
}

/** Stores the controller tags on a prototype. Called by `@Tags`. */
export function setTags(target: object, tags: string[]): void {
  controllerEntry(target).tags = tags;
}

/**
 * Reads the controller `@Tags` from a prototype.
 *
 * @param target - The controller prototype.
 * @returns The tags, or `[]` if none were set.
 */
export function getTags(target: object): string[] {
  return readController(target)?.tags ?? [];
}

/**
 * Appends parameter-injection metadata for a handler. Called by the parameter
 * decorators (`@Param`, `@QueryParam`, etc.).
 */
export function addParam(target: object, handlerName: string, param: ParamMetadata): void {
  const entry = routeEntry(target, handlerName);
  (entry.paramInjections ??= []).push(param);
}

/**
 * Reads the injected-parameter metadata for a handler. Parameter decorators run
 * right-to-left, so this list is not in declaration order; each entry carries
 * its own `index` for the caller to place by.
 *
 * @param target - The controller prototype.
 * @param handlerName - The method name to read parameters for.
 * @returns The parameter metadata entries (possibly empty).
 */
export function getParams(target: object, handlerName: string): ParamMetadata[] {
  return readRoute(target, handlerName)?.paramInjections ?? [];
}

/**
 * Folds class-level security onto a route. The method wins: its own `@Security`
 * or `@Public` overrides the class's. A class-level `@Public` therefore yields to
 * a method's `@Security`, and a method's `@Public` to nothing. `@AllowAnonymous`
 * applies from either level, unless the route ends up public.
 */
function routeSecurity(
  entry: RouteEntry,
  controller: ControllerEntry,
): Pick<RouteMetadata, 'security' | 'public' | 'allowAnonymous'> {
  const isPublic = entry.public === true || (!entry.security && controller.public === true);
  if (isPublic) {
    return { public: true };
  }
  const security = entry.security ?? controller.security;
  const allowAnonymous = entry.allowAnonymous === true || controller.allowAnonymous === true;
  return {
    ...(security ? { security } : {}),
    ...(allowAnonymous ? { allowAnonymous: true } : {}),
  };
}

/**
 * Assembles {@link RouteMetadata}[] at read time from each route's stored entry.
 * The handler-name list is the source of truth for which methods are routes;
 * class-level tags/security are folded onto every route so each result is
 * self-contained for downstream consumers (e.g. swagger).
 *
 * @param target - The controller prototype.
 * @returns One entry per route declared on the controller.
 */
export function getRoutes(target: object): RouteMetadata[] {
  const names = (Reflect.getOwnMetadata(HANDLER_NAMES_KEY, target) ?? []) as string[];
  const controller = readController(target) ?? {};
  const tags = controller.tags && controller.tags.length > 0 ? controller.tags : undefined;
  const classMiddleware = controller.middleware ?? [];
  const commonResponses = controller.commonResponses ?? {};
  return names.map((handlerName) => {
    const entry = readRoute(target, handlerName) ?? {};
    // Class-level @Use runs before the route's own.
    const middleware = [...classMiddleware, ...(entry.middleware ?? [])];
    return {
      method: entry.method as HttpMethod,
      path: entry.path ?? '',
      handlerName,
      params: entry.params,
      query: entry.query,
      headers: entry.headers,
      cookies: entry.cookies,
      body: entry.body,
      multipart: entry.multipart,
      // Class-level shared responses, with the route's own taking precedence per status.
      responses: { ...commonResponses, ...(entry.responses ?? {}) },
      tags,
      summary: entry.summary,
      description: entry.description,
      operationId: entry.operationId,
      deprecated: entry.deprecated,
      readOnly: entry.readOnly,
      paginate: entry.paginate,
      examples: entry.examples,
      ...routeSecurity(entry, controller),
      middleware: middleware.length > 0 ? middleware : undefined,
    } satisfies RouteMetadata;
  });
}
