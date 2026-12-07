import type { ZodObject, ZodType } from 'zod';
import {
  addParam,
  setBodySchema,
  setCookiesSchema,
  setHeadersSchema,
  setParamsSchema,
  setQuerySchema,
  type ParamContext,
  type ParamMetadata,
} from './metadata.js';
import { parameterOnly } from './apply-decorators.js';

/**
 * Where the resolved `@Security` principal is stashed on the request (set by
 * covenix's security middleware, read by {@link Principal}). Exported for internal
 * use across modules.
 *
 * @internal
 */
export const COVENIX_PRINCIPAL = Symbol('covenix:principal');

/**
 * Builds a custom parameter decorator from a resolver. The resolver runs at
 * request time with the {@link ParamContext} (`{ req, res }`) plus any `data`
 * passed where the decorator is applied, and may be **sync or async** — its
 * resolved value is injected as the handler argument. This is the extension point
 * for injecting values the built-in decorators don't cover (a cookie, `req.ip`, a
 * tenant resolved from a header, an awaited per-request value). A resolver that
 * throws is routed through the normal error pipeline (so `throw createError.X()`
 * picks the status).
 *
 * Type safety note: TypeScript's legacy parameter decorators can't constrain the
 * annotated parameter type, so (as with `@Principal()`) the handler's parameter
 * type is developer-asserted — keep it in sync with the resolver's return type.
 *
 * @param resolve - Computes the value from `{ req, res }` and the decorator `data`.
 * @returns A decorator factory; call it (optionally with `data`) on a parameter.
 *
 * @example
 * ```ts
 * const ClientIp = createParamDecorator(({ req }) => req.ip);
 * const Cookie = createParamDecorator(({ req }, name: string) => req.cookies?.[name]);
 *
 * @Get()
 * handler(@ClientIp() ip: string | undefined, @Cookie('sid') sid: string | undefined) {}
 * ```
 */
export function createParamDecorator<T, D = undefined>(
  resolve: (ctx: ParamContext, data: D) => T | Promise<T>,
): (data?: D) => ParameterDecorator {
  const label = resolve.name
    ? `a createParamDecorator() decorator (${resolve.name})`
    : 'a createParamDecorator() decorator';
  return (data?: D) =>
    parameterOnly(label, (target, propertyKey, index) => {
      addParam(target, String(propertyKey), {
        index,
        source: 'custom',
        resolve: (ctx) => resolve(ctx, data as D),
      });
    });
}

/**
 * Builds a `@Param`/`@QueryParam`/`@HeaderParam`/`@CookieParam` decorator: a
 * name injects one value, a schema declares the request part's schema and
 * injects the whole parsed object, and no argument injects the whole object.
 */
function partParam(
  label: string,
  source: 'param' | 'query' | 'header' | 'cookie',
  setSchema: (target: object, handlerName: string, schema: ZodType) => void,
  arg: string | ZodObject | undefined,
): ParameterDecorator {
  return parameterOnly(label, (target, propertyKey, index) => {
    const handlerName = String(propertyKey);
    const param: ParamMetadata = { index, source };
    if (typeof arg === 'string') {
      param.name = arg;
    } else if (arg !== undefined) {
      setSchema(target, handlerName, arg);
    }
    addParam(target, handlerName, param);
  });
}

/**
 * Injects path parameters. Three forms, like {@link BodyParam}:
 *
 * - `@Param('id')` — one path parameter: the value parsed by `@Params` when
 *   present, otherwise the raw string from Express.
 * - `@Param()` — all path parameters as an object (parsed by `@Params` when
 *   present, otherwise the raw `req.params`).
 * - `@Param(schema)` — all path parameters, **declaring the `@Params` schema
 *   inline**. Don't combine it with a different `@Params` on the same handler.
 *
 * @param arg - A path parameter name (must match the `{name}` in the route
 *   path), a `@Params` object schema, or omitted for all path parameters.
 */
export function Param(arg?: string | ZodObject): ParameterDecorator {
  return partParam('@Param()', 'param', setParamsSchema, arg);
}

/**
 * Injects the query string. Three forms, like {@link BodyParam}:
 *
 * - `@QueryParam('page')` — one query value: parsed by `@Query` when present,
 *   otherwise the raw (uncoerced) value.
 * - `@QueryParam()` — the whole query as an object (parsed by `@Query` when
 *   present, otherwise the raw `req.query`).
 * - `@QueryParam(schema)` — the whole parsed query, **declaring the `@Query`
 *   schema inline**. Don't combine it with a different `@Query` on the same handler.
 *
 * Query values arrive as strings: use `z.coerce.number()` / `z.coerce.boolean()`
 * for non-string fields.
 *
 * @param arg - A query key, a `@Query` object schema, or omitted for the whole query.
 *
 * @example
 * ```ts
 * @Get('tree')
 * tree(@QueryParam(KeyTreeQuery) query: z.infer<typeof KeyTreeQuery>) {}
 * ```
 */
export function QueryParam(arg?: string | ZodObject): ParameterDecorator {
  return partParam('@QueryParam()', 'query', setQuerySchema, arg);
}

/**
 * Injects the request body. Three forms:
 *
 * - `@BodyParam()` — the whole body (the value parsed by `@Body` when present,
 *   otherwise the raw `req.body`).
 * - `@BodyParam('field')` — a single field of the parsed body.
 * - `@BodyParam(schema)` — the whole body, **declaring its `@Body` schema inline**.
 *   Sugar for a method-level `@Body(schema)` plus a name-less `@BodyParam()`,
 *   keeping the schema next to the parameter it feeds. Don't combine it with a
 *   separate `@Body` on the same handler (declaring the body twice throws).
 *
 * @param arg - A field name (`string`), a `@Body` schema (`ZodType`), or omitted
 *   for the whole body.
 *
 * @example
 * ```ts
 * @Post()
 * @Returns(201, UserSchema)
 * create(@BodyParam(CreateUserSchema) user: z.infer<typeof CreateUserSchema>) {}
 * ```
 */
export function BodyParam(arg?: string | ZodType): ParameterDecorator {
  return parameterOnly('@BodyParam()', (target, propertyKey, index) => {
    const handlerName = String(propertyKey);
    if (arg !== undefined && typeof arg !== 'string') {
      // Schema form: register the body schema and inject the whole parsed body.
      setBodySchema(target, handlerName, arg);
      addParam(target, handlerName, { index, source: 'body' });
      return;
    }
    addParam(target, handlerName, { index, source: 'body', name: arg });
  });
}

/**
 * Injects a single uploaded file from a `multipart/form-data` request as a
 * web-standard `File`. Pairs with a `z.file()` field in the `@Body` schema (its
 * presence is what makes the route multipart); the file is validated against
 * that schema's constraints before the handler runs.
 *
 * @param name - The form field name (an object key in the `@Body` schema).
 *
 * @example
 * ```ts
 * @Body(z.object({ avatar: z.file().max(2_000_000) }))
 * upload(@File('avatar') avatar: File) {}
 * ```
 */
export function File(name: string): ParameterDecorator {
  return parameterOnly('@File()', (target, propertyKey, index) => {
    addParam(target, String(propertyKey), { index, source: 'body', name, file: 'single' });
  });
}

/**
 * Injects multiple uploaded files from a `multipart/form-data` request as an
 * array of web-standard `File`s. Pairs with a `z.array(z.file())` field in the
 * `@Body` schema.
 *
 * @param name - The form field name (an object key in the `@Body` schema).
 */
export function Files(name: string): ParameterDecorator {
  return parameterOnly('@Files()', (target, propertyKey, index) => {
    addParam(target, String(propertyKey), { index, source: 'body', name, file: 'multiple' });
  });
}

/**
 * Injects request headers. Three forms, like {@link BodyParam}:
 *
 * - `@HeaderParam('x-request-id')` — one header (case-insensitive): parsed by
 *   `@Headers` when present, otherwise the raw header from Express.
 * - `@HeaderParam()` — all headers as an object (parsed by `@Headers` when
 *   present, otherwise the raw `req.headers`).
 * - `@HeaderParam(schema)` — the parsed headers, **declaring the `@Headers`
 *   schema inline** (lower-case keys). Don't combine it with a different
 *   `@Headers` on the same handler.
 *
 * @param arg - A header name, a `@Headers` object schema, or omitted for all headers.
 */
export function HeaderParam(arg?: string | ZodObject): ParameterDecorator {
  return partParam('@HeaderParam()', 'header', setHeadersSchema, arg);
}

/**
 * Injects request cookies. Three forms, like {@link BodyParam}:
 *
 * - `@CookieParam('sid')` — one cookie: parsed by `@Cookies` when present,
 *   otherwise the raw cookie.
 * - `@CookieParam()` — all cookies as an object (parsed by `@Cookies` when
 *   present, otherwise the raw `req.cookies`).
 * - `@CookieParam(schema)` — the parsed cookies, **declaring the `@Cookies`
 *   schema inline**. Don't combine it with a different `@Cookies` on the same handler.
 *
 * covenix reads `req.cookies`, so a cookie parser (e.g. `cookie-parser`) must run
 * as middleware ahead of the route.
 *
 * @param arg - A cookie name, a `@Cookies` object schema, or omitted for all cookies.
 */
export function CookieParam(arg?: string | ZodObject): ParameterDecorator {
  return partParam('@CookieParam()', 'cookie', setCookiesSchema, arg);
}

/**
 * Injects the principal returned by the route's `@Security` handler (e.g. the
 * authenticated user). Only meaningful on a route guarded by `@Security`; on an
 * unguarded route it resolves to `undefined`. Built on {@link createParamDecorator}
 * — it's the canonical example of a custom injected value.
 */
export const Principal = createParamDecorator(
  ({ req }) => (req as unknown as Record<symbol, unknown>)[COVENIX_PRINCIPAL],
);

/**
 * Escape hatch: injects the raw Express `Request` object as a handler argument.
 */
export function Req(): ParameterDecorator {
  return parameterOnly('@Req()', (target, propertyKey, index) => {
    addParam(target, String(propertyKey), { index, source: 'req' });
  });
}

/**
 * Escape hatch: injects the raw Express `Response` object. When a handler writes
 * to it, covenix skips its automatic JSON response.
 */
export function Res(): ParameterDecorator {
  return parameterOnly('@Res()', (target, propertyKey, index) => {
    addParam(target, String(propertyKey), { index, source: 'res' });
  });
}
