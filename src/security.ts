import type { Request } from 'express';
import type { OpenAPIV3_1 } from 'openapi-types';

/** An OpenAPI security scheme definition (the `components.securitySchemes` value). */
export type SecuritySchemeObject = OpenAPIV3_1.SecuritySchemeObject;

/** A map of named OpenAPI security scheme definitions. */
export type SecuritySchemes = Record<string, SecuritySchemeObject>;

/**
 * Runtime authentication for a scheme. Receives the request and the scopes the
 * route requires for this scheme, and resolves to the **principal** (any value —
 * injected via `@Principal()`). Returning `null`/`undefined` rejects the request
 * as `401`; throwing rejects with that error (e.g. a `403` for insufficient
 * scope). The handler owns the scope check.
 */
export type SecurityHandler = (req: Request, scopes: string[]) => unknown | Promise<unknown>; // eslint-disable-line @typescript-eslint/no-redundant-type-constituents -- keep `Promise<unknown>` visible to document that async handlers are supported (covenix awaits the result)

/** A named security scheme: its OpenAPI definition plus the runtime handler. */
export interface SecurityScheme {
  /** The OpenAPI scheme definition, emitted under `components.securitySchemes`. */
  scheme: SecuritySchemeObject;
  /** The runtime authentication handler. */
  handler: SecurityHandler;
  /**
   * The `WWW-Authenticate` challenge for this scheme (e.g. `Bearer realm="api"`).
   * When the route rejects a request with `401`, covenix sends the challenges of
   * every scheme the route accepts that failed with `401`, in `@Security` order,
   * comma-separated in one header (RFC 9110 §11.6.1). {@link bearer} and
   * {@link basic} set it by default; omit it for no challenge.
   */
  challenge?: string;
}

/** The `security` map passed to `new Covenix({ security })`, keyed by scheme name. */
export type SecurityConfig = Record<string, SecurityScheme>;

/** The `WWW-Authenticate` options shared by the {@link bearer} and {@link basic} builders. */
export interface HttpChallengeOptions {
  /** The `realm` parameter of the `WWW-Authenticate` challenge (e.g. `'api'`). */
  realm?: string;
  /**
   * Overrides the whole `WWW-Authenticate` challenge sent on a `401`, or `false`
   * to send none. Defaults to the scheme name plus `realm`.
   */
  challenge?: string | false;
}

/** Options for the {@link bearer} builder. */
export interface BearerOptions extends HttpChallengeOptions {
  /** OpenAPI `bearerFormat` hint (e.g. `'JWT'`). */
  bearerFormat?: string;
}

/** Options for the {@link basic} builder. */
export type BasicOptions = HttpChallengeOptions;

/** Options for the {@link apiKey} and {@link oauth2} builders. */
export interface ChallengeOptions {
  /** The `WWW-Authenticate` challenge to send on a `401`; none by default. */
  challenge?: string;
}

/** Formats `value` as an HTTP `quoted-string` (RFC 9110 §5.6.4). */
function quote(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

/** Resolves the challenge of an HTTP scheme from its options. */
function httpChallenge(
  authScheme: string,
  options: HttpChallengeOptions,
  defaultRealm?: string,
): { challenge?: string } {
  if (options.challenge === false) {
    return {};
  }
  if (options.challenge !== undefined) {
    return { challenge: options.challenge };
  }
  const realm = options.realm ?? defaultRealm;
  return { challenge: realm === undefined ? authScheme : `${authScheme} realm=${quote(realm)}` };
}

/**
 * Builds an HTTP **bearer** security scheme (`Authorization: Bearer <token>`).
 *
 * A `401` from this scheme carries `WWW-Authenticate: Bearer` (RFC 6750 §3), or
 * `Bearer realm="<realm>"` with the `realm` option.
 *
 * @param handler - Resolves the request to a principal, or `null` for `401`.
 * @param options - Optional `bearerFormat` hint for the OpenAPI document, and the
 *   `realm` (or a whole `challenge`, or `false` for none) for `WWW-Authenticate`.
 *
 * @example
 * ```ts
 * new Covenix({ info, security: { bearerAuth: bearer((req) => verifyJwt(req), { realm: 'api' }) } });
 * ```
 */
export function bearer(handler: SecurityHandler, options: BearerOptions = {}): SecurityScheme {
  return {
    scheme: {
      type: 'http',
      scheme: 'bearer',
      ...(options.bearerFormat ? { bearerFormat: options.bearerFormat } : {}),
    },
    handler,
    ...httpChallenge('Bearer', options),
  };
}

/**
 * Builds an HTTP **basic** security scheme (`Authorization: Basic <base64>`).
 *
 * A `401` from this scheme carries `WWW-Authenticate: Basic realm="<realm>"`
 * (RFC 7617 §2). `realm` is required by that RFC, so it defaults to `'api'`.
 * Browsers answer this challenge with their login dialog.
 *
 * @param handler - Resolves the request to a principal, or `null` for `401`.
 * @param options - The `realm` (or a whole `challenge`, or `false` for none) for
 *   `WWW-Authenticate`.
 */
export function basic(handler: SecurityHandler, options: BasicOptions = {}): SecurityScheme {
  return {
    scheme: { type: 'http', scheme: 'basic' },
    handler,
    ...httpChallenge('Basic', options, 'api'),
  };
}

/**
 * Builds an **API key** security scheme read from a header, query param, or cookie.
 *
 * API keys have no standard `WWW-Authenticate` scheme, so a `401` from this
 * scheme alone carries no challenge unless you pass one with `challenge`. On a
 * route that also accepts {@link bearer} or {@link basic}, their challenges are
 * still sent.
 *
 * @param location - Where the key is sent (`in`) and under what `name`.
 * @param handler - Resolves the request to a principal, or `null` for `401`.
 * @param options - An optional `WWW-Authenticate` `challenge`.
 *
 * @example
 * ```ts
 * apiKey({ in: 'header', name: 'X-API-Key' }, (req) => lookupKey(req));
 * ```
 */
export function apiKey(
  location: { in: 'header' | 'query' | 'cookie'; name: string },
  handler: SecurityHandler,
  options: ChallengeOptions = {},
): SecurityScheme {
  return {
    scheme: { type: 'apiKey', in: location.in, name: location.name },
    handler,
    ...(options.challenge !== undefined ? { challenge: options.challenge } : {}),
  };
}

/**
 * Builds an **OAuth2** security scheme.
 *
 * No `WWW-Authenticate` challenge is sent by default; pass one with `challenge`
 * (OAuth2 access tokens are usually bearer tokens: `'Bearer realm="api"'`).
 *
 * @param flows - The OAuth2 flows object (implicit/password/clientCredentials/authorizationCode).
 * @param handler - Resolves the request to a principal, or `null` for `401`.
 * @param options - An optional `WWW-Authenticate` `challenge`.
 */
export function oauth2(
  flows: OpenAPIV3_1.OAuth2SecurityScheme['flows'],
  handler: SecurityHandler,
  options: ChallengeOptions = {},
): SecurityScheme {
  return {
    scheme: { type: 'oauth2', flows },
    handler,
    ...(options.challenge !== undefined ? { challenge: options.challenge } : {}),
  };
}
