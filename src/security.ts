import type { Request } from 'express';
import type { OpenAPIV3_1 } from 'openapi-types';
import { PROBLEM_MEDIA_TYPE, ProblemDetailsSchema } from './errors.js';
import type { ResponseMetadata, RouteMetadata, SecurityRequirement } from './metadata.js';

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

/**
 * The handler of {@link bearer} and {@link apiKey}: a {@link SecurityHandler} that
 * also receives the credential covenix extracted from the request (the bearer
 * token without its `Bearer ` prefix, or the API key), or `undefined` when the
 * request carries none. It is called either way, so it decides what a missing
 * credential means (usually `return null` → `401`).
 */
export type CredentialHandler = (
  req: Request,
  scopes: string[],
  credential: string | undefined,
) => unknown | Promise<unknown>; // eslint-disable-line @typescript-eslint/no-redundant-type-constituents -- as SecurityHandler: async handlers are supported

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
  /** The description of the `401` documented for routes this scheme protects. */
  unauthorizedDescription?: string;
  /** The description of the `403` documented for routes requiring scopes of this scheme. */
  insufficientScopeDescription?: string;
}

/** The `security` map passed to `new Covenix({ security })`, keyed by scheme name. */
export type SecurityConfig = Record<string, SecurityScheme>;

/**
 * The security every route gets unless it declares its own `@Security` (method
 * or class) or is `@Public()`: alternatives (OR), each a scheme name or a scheme
 * with the scopes it requires.
 *
 * @example
 * ```ts
 * new Covenix({ info, security: { session }, defaultSecurity: ['session'] });
 * ```
 */
export type DefaultSecurity = (string | { scheme: string; scopes?: string[] })[];

/** The security that applies to one route, once defaults are folded in. */
export interface EffectiveSecurity {
  /** The requirements to run (alternatives, OR); empty when the route is open. */
  requirements: SecurityRequirement[];
  /** Whether anonymous requests are let in when no requirement is satisfied. */
  anonymous: boolean;
  /**
   * Where the requirements come from: the route (its own or its class's
   * `@Security`), the instance's `defaultSecurity`, `@Public()`, or nowhere.
   */
  source: 'route' | 'default' | 'public' | 'none';
}

/** Normalizes a {@link DefaultSecurity} to requirements. */
export function defaultRequirements(defaults: DefaultSecurity | undefined): SecurityRequirement[] {
  return (defaults ?? []).map((entry) =>
    typeof entry === 'string'
      ? { scheme: entry, scopes: [] }
      : { scheme: entry.scheme, scopes: entry.scopes ?? [] },
  );
}

/**
 * Resolves the security of a route: its own (or its class's) `@Security`, else
 * the `defaultSecurity`, unless it is `@Public()`; `@AllowAnonymous()` adds the
 * anonymous alternative.
 */
export function effectiveSecurity(
  route: Pick<RouteMetadata, 'security' | 'public' | 'allowAnonymous'>,
  defaults: DefaultSecurity | undefined,
): EffectiveSecurity {
  if (route.public) {
    return { requirements: [], anonymous: false, source: 'public' };
  }
  const anonymous = route.allowAnonymous === true;
  if (route.security && route.security.length > 0) {
    return { requirements: route.security, anonymous, source: 'route' };
  }
  const requirements = defaultRequirements(defaults);
  if (requirements.length > 0) {
    return { requirements, anonymous, source: 'default' };
  }
  return { requirements: [], anonymous, source: 'none' };
}

/** The descriptions of the `401` and `403` documented for one scheme. */
export interface SecurityResponseDescription {
  /** For the `401` (the scheme's `unauthorizedDescription`). */
  unauthorized?: string | undefined;
  /** For the `403` (the scheme's `insufficientScopeDescription`). */
  insufficientScope?: string | undefined;
}

/** {@link SecurityResponseDescription}s by scheme name. */
export type SecurityResponseDescriptions = Record<string, SecurityResponseDescription>;

/**
 * The documented `401`/`403` descriptions of a `security` config, by scheme
 * name. The `Covenix` instance passes them to its OpenAPI document; pass them to
 * `generateSwagger()` for static generation.
 */
export function securityResponseDescriptions(config: SecurityConfig): SecurityResponseDescriptions {
  const out: SecurityResponseDescriptions = {};
  for (const [name, s] of Object.entries(config)) {
    if (s.unauthorizedDescription !== undefined || s.insufficientScopeDescription !== undefined) {
      out[name] = {
        ...(s.unauthorizedDescription !== undefined
          ? { unauthorized: s.unauthorizedDescription }
          : {}),
        ...(s.insufficientScopeDescription !== undefined
          ? { insufficientScope: s.insufficientScopeDescription }
          : {}),
      };
    }
  }
  return out;
}

const UNAUTHORIZED = 'Missing or invalid credentials';
const INSUFFICIENT_SCOPE = 'Insufficient scope';

/**
 * The scheme description shared by every requirement, or `fallback` when one
 * has none or two differ: a route accepting alternative schemes gets their text
 * only when they agree.
 */
function sharedDescription(
  requirements: SecurityRequirement[],
  descriptions: SecurityResponseDescriptions | undefined,
  key: keyof SecurityResponseDescription,
  fallback: string,
): string {
  const texts = new Set(requirements.map((r) => descriptions?.[r.scheme]?.[key]));
  const [only] = texts;
  return texts.size === 1 && only !== undefined ? only : fallback;
}

/** Options of {@link withSecurityResponses}. */
export interface SecurityResponsesOptions {
  /** The `defaultSecurity` routes without their own `@Security` get. */
  defaultSecurity?: DefaultSecurity | undefined;
  /** `false` (the `securityResponses` option) returns the route's own responses. */
  enabled?: boolean | undefined;
  /** The schemes' own descriptions (OpenAPI only), from {@link securityResponseDescriptions}. */
  descriptions?: SecurityResponseDescriptions | undefined;
}

/**
 * A route's responses for OpenAPI and the contract, with the responses its
 * security can produce: `401` for every route with security (its own, its
 * class's or the default, `@AllowAnonymous()` included, since a scheme may
 * still reject a bad credential), and `403` when a requirement has scopes. Both
 * are Problem Details, as `covenixErrorHandler` sends them. Their description is
 * the schemes' `unauthorizedDescription`/`insufficientScopeDescription` when
 * every scheme involved gives the same one, else a generic text. A status the
 * route declares itself is kept as declared. `@Public()` routes get neither.
 */
export function withSecurityResponses(
  route: Pick<RouteMetadata, 'security' | 'public' | 'allowAnonymous' | 'responses'>,
  options: SecurityResponsesOptions = {},
): Record<number, ResponseMetadata> {
  const { requirements } = effectiveSecurity(route, options.defaultSecurity);
  if (options.enabled === false || requirements.length === 0) {
    return route.responses;
  }
  const problem = (description: string): ResponseMetadata => ({
    schema: ProblemDetailsSchema,
    mediaType: PROBLEM_MEDIA_TYPE,
    description,
  });
  const responses = { ...route.responses };
  responses[401] ??= problem(
    sharedDescription(requirements, options.descriptions, 'unauthorized', UNAUTHORIZED),
  );
  const scoped = requirements.filter((r) => r.scopes.length > 0);
  if (scoped.length > 0) {
    responses[403] ??= problem(
      sharedDescription(scoped, options.descriptions, 'insufficientScope', INSUFFICIENT_SCOPE),
    );
  }
  return responses;
}

/** The OpenAPI options shared by every scheme builder. */
export interface SchemeOptions {
  /**
   * A description of the scheme, emitted as the `description` of its
   * `components.securitySchemes` entry (CommonMark is allowed).
   */
  description?: string;
  /**
   * The description of the `401` documented for routes this scheme protects,
   * e.g. `'Missing, invalid or expired session token'`. Used when it is the
   * route's only scheme, or all its alternatives give the same text; otherwise
   * the generic `'Missing or invalid credentials'`.
   */
  unauthorizedDescription?: string;
  /**
   * The description of the `403` documented for routes requiring scopes of this
   * scheme; the generic `'Insufficient scope'` by default. Combined like
   * `unauthorizedDescription`.
   */
  insufficientScopeDescription?: string;
}

/** The `WWW-Authenticate` options shared by the {@link bearer} and {@link basic} builders. */
export interface HttpChallengeOptions extends SchemeOptions {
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
export interface ChallengeOptions extends SchemeOptions {
  /** The `WWW-Authenticate` challenge to send on a `401`; none by default. */
  challenge?: string;
}

/** The `description` of a scheme object, when the options give one. */
function description(options: SchemeOptions): { description?: string } {
  return options.description !== undefined ? { description: options.description } : {};
}

/** The documented-response descriptions of a scheme, when the options give them. */
function responseDescriptions(
  options: SchemeOptions,
): Pick<SecurityScheme, 'unauthorizedDescription' | 'insufficientScopeDescription'> {
  return {
    ...(options.unauthorizedDescription !== undefined
      ? { unauthorizedDescription: options.unauthorizedDescription }
      : {}),
    ...(options.insufficientScopeDescription !== undefined
      ? { insufficientScopeDescription: options.insufficientScopeDescription }
      : {}),
  };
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

/** The token of an `Authorization: Bearer <token>` header (scheme case-insensitive). */
function bearerToken(req: Request): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  return match?.[1]?.trim() || undefined;
}

/** A non-empty string, or `undefined`; the first string of an array. */
function firstString(value: unknown): string | undefined {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first !== '' ? first : undefined;
}

/**
 * A cookie's value: from `req.cookies` when a cookie parser populated it,
 * otherwise parsed from the `Cookie` header (surrounding quotes stripped and
 * the value URI-decoded, as `cookie-parser` does).
 */
function cookieValue(req: Request, name: string): string | undefined {
  const parsed = req.cookies as Record<string, unknown> | undefined;
  if (parsed && typeof parsed === 'object') {
    return firstString(parsed[name]);
  }
  for (const pair of (req.headers.cookie ?? '').split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq).trim() !== name) {
      continue;
    }
    let value = pair.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // Not valid percent-encoding: keep the raw value.
    }
    return value || undefined;
  }
  return undefined;
}

/** Reads an API key from where {@link apiKey} says it is sent. */
function apiKeyValue(
  req: Request,
  location: { in: 'header' | 'query' | 'cookie'; name: string },
): string | undefined {
  switch (location.in) {
    case 'header':
      return firstString(req.headers[location.name.toLowerCase()]);
    case 'query':
      return firstString((req.query as Record<string, unknown>)[location.name]);
    case 'cookie':
      return cookieValue(req, location.name);
  }
}

/**
 * Builds an HTTP **bearer** security scheme (`Authorization: Bearer <token>`).
 *
 * A `401` from this scheme carries `WWW-Authenticate: Bearer` (RFC 6750 §3), or
 * `Bearer realm="<realm>"` with the `realm` option.
 *
 * @param handler - Resolves the request to a principal, or `null` for `401`. Its
 *   third argument is the token (without the `Bearer ` prefix), or `undefined`
 *   when the request sends none.
 * @param options - Optional `bearerFormat` hint and `description` for the OpenAPI
 *   document, and the `realm` (or a whole `challenge`, or `false` for none) for
 *   `WWW-Authenticate`.
 *
 * @example
 * ```ts
 * bearer((_req, _scopes, token) => (token ? verifyJwt(token) : null), { realm: 'api' });
 * ```
 */
export function bearer(handler: CredentialHandler, options: BearerOptions = {}): SecurityScheme {
  return {
    scheme: {
      type: 'http',
      scheme: 'bearer',
      ...(options.bearerFormat ? { bearerFormat: options.bearerFormat } : {}),
      ...description(options),
    },
    handler: (req, scopes) => handler(req, scopes, bearerToken(req)),
    ...httpChallenge('Bearer', options),
    ...responseDescriptions(options),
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
 *   `WWW-Authenticate`, and a `description` for the OpenAPI document.
 */
export function basic(handler: SecurityHandler, options: BasicOptions = {}): SecurityScheme {
  return {
    scheme: { type: 'http', scheme: 'basic', ...description(options) },
    handler,
    ...httpChallenge('Basic', options, 'api'),
    ...responseDescriptions(options),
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
 * The handler's third argument is the key, read from where `location` says (a
 * header, a query parameter, or a cookie), or `undefined` when the request sends
 * none. For a cookie, covenix reads `req.cookies` when a cookie parser ran, and
 * otherwise parses the `Cookie` header itself.
 *
 * @param location - Where the key is sent (`in`) and under what `name`.
 * @param handler - Resolves the request to a principal, or `null` for `401`.
 * @param options - An optional `WWW-Authenticate` `challenge`, and a `description`
 *   for the OpenAPI document.
 *
 * @example
 * ```ts
 * apiKey({ in: 'cookie', name: 'session' }, (_req, _scopes, key) => (key ? lookupSession(key) : null));
 * ```
 */
export function apiKey(
  location: { in: 'header' | 'query' | 'cookie'; name: string },
  handler: CredentialHandler,
  options: ChallengeOptions = {},
): SecurityScheme {
  return {
    scheme: { type: 'apiKey', in: location.in, name: location.name, ...description(options) },
    handler: (req, scopes) => handler(req, scopes, apiKeyValue(req, location)),
    ...(options.challenge !== undefined ? { challenge: options.challenge } : {}),
    ...responseDescriptions(options),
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
 * @param options - An optional `WWW-Authenticate` `challenge`, and a `description`
 *   for the OpenAPI document.
 */
export function oauth2(
  flows: OpenAPIV3_1.OAuth2SecurityScheme['flows'],
  handler: SecurityHandler,
  options: ChallengeOptions = {},
): SecurityScheme {
  return {
    scheme: { type: 'oauth2', flows, ...description(options) },
    handler,
    ...(options.challenge !== undefined ? { challenge: options.challenge } : {}),
    ...responseDescriptions(options),
  };
}
