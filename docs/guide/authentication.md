# Authentication

Protect a route with [`@Security`](/api/functions/Security). It names a scheme
you register on the `Covenix` instance; before the handler runs, covenix invokes that
scheme's handler, and the principal it returns is injected with
[`@Principal()`](/api/variables/Principal). The same registration drives the
OpenAPI `securitySchemes` + per-operation `security`, so the spec always matches
what's enforced.

```typescript
import { Covenix, Route, Get, Security, Principal, Returns, bearer, SecurityError } from 'covenix';

const api = new Covenix({
  info: { title: 'My API', version: '1.0.0' },
  security: {
    bearerAuth: bearer((req, scopes) => {
      const user = verifyJwt(req.headers.authorization);
      if (!user) {
        return null; // → 401
      }
      if (!scopes.every((s) => user.scopes.includes(s))) {
        throw new SecurityError(403, 'Forbidden'); // → 403
      }
      return user; // becomes the @Principal()
    }),
  },
});

@Route('users')
class UsersController {
  @Get('me')
  @Security('bearerAuth')
  @Returns(200, UserSchema)
  me(@Principal() user: User): User {
    return user;
  }
}
```

## The handler

A security handler is `(req, scopes) => principal`:

- **Returns a principal** (any value) — authentication succeeded; the value is
  injected via `@Principal()`.
- **Returns `null`/`undefined`** — covenix rejects with **`401`**.
- **Throws** — the thrown error propagates (e.g. `new SecurityError(403)` for
  authenticated-but-not-authorized). It can be `async`; covenix awaits it.

`scopes` is the array passed to `@Security(scheme, scopes)` for this route. **The
handler owns the scope check** — covenix doesn't prescribe a principal shape, so
whether a "scope" is an OAuth scope, a role, or a permission is up to you.

Authentication runs **before** request validation, so an unauthenticated request
gets `401` before any `400`/`422` body checks.

## Scheme builders

The `security` map pairs an OpenAPI scheme definition with a handler. Builders
produce both at once:

```typescript
import { bearer, basic, apiKey, oauth2 } from 'covenix';

security: {
  bearerAuth: bearer(handler, { bearerFormat: 'JWT', realm: 'api' }), // { type: 'http', scheme: 'bearer' }
  basicAuth: basic(handler, { realm: 'api' }),                      // { type: 'http', scheme: 'basic' }
  apiKey: apiKey({ in: 'header', name: 'X-API-Key' }, handler),
  oauth: oauth2({ authorizationCode: { /* ... */ } }, handler),
}
```

### The credential, already extracted

`bearer()` and `apiKey()` pass their handler a third argument: the credential
covenix read from the request, or `undefined` when there is none. For `bearer()`
it is the token without its `Bearer ` prefix; for `apiKey()` it is the key, read
from the header, query parameter or cookie the scheme names. A cookie comes from
`req.cookies` when a cookie parser ran, otherwise covenix parses the `Cookie`
header itself.

```typescript
security: {
  bearerAuth: bearer((_req, _scopes, token) => (token ? verifyJwt(token) : null)),
  session: apiKey({ in: 'cookie', name: 'session' }, async (_req, _scopes, key) =>
    key ? await sessions.lookup(key) : null,
  ),
}
```

The handler is called even when the credential is missing, so it decides what
that means: usually `return null` for a `401`.

Every builder takes a `description` option, emitted as the scheme's
`description` in `components.securitySchemes`:

```typescript
bearerAuth: bearer(handler, { bearerFormat: 'JWT', description: 'Session token from `POST /auth/login`.' }),
apiKey: apiKey({ in: 'header', name: 'X-API-Key' }, handler, { description: 'Key from the dashboard.' }),
```

For anything the builders don't cover, pass a raw `{ scheme, handler, challenge? }`
— `scheme` is any OpenAPI [Security Scheme Object](https://spec.openapis.org/oas/v3.1.0#security-scheme-object),
`challenge` its optional [`WWW-Authenticate`](#www-authenticate) challenge.

## Injecting the principal

`@Principal()` injects whatever the matching handler returned. Type it at the call
site:

```typescript
@Get('me')
@Security('bearerAuth')
me(@Principal() user: User): User {
  return user;
}
```

On an unguarded route `@Principal()` resolves to `undefined`. (covenix doesn't carry
runtime type info, so the annotation is yours to get right — same as `@Param`/
`@Body` injections.)

## Multiple schemes (OR)

Stack `@Security` decorators to accept **any** of several schemes — the request
passes if one succeeds (left to right). This is OpenAPI's array-of-requirements
(OR) semantics.

```typescript
@Get('data')
@Security('bearerAuth')
@Security('apiKey')   // a valid bearer token OR a valid API key gets in
getData(@Principal() who: Principal) { ... }
```

covenix runs each in order and injects the first success. If none succeed, the
first failure is reported (a `null` return → `401`; a thrown `403` is preserved).
A `401` lists the `WWW-Authenticate` challenges of all the schemes that failed
(see below).

## Class-wide and per-route

`@Security` on the controller class applies to every route; a method-level
`@Security` overrides it for that route:

```typescript
@Route('admin')
@Security('bearerAuth') // default for the whole controller
class AdminController {
  @Get('stats')
  stats() {} // inherits bearerAuth

  @Delete('{id}')
  @Security('bearerAuth', ['admin']) // overrides with a stricter scope
  remove(@Param('id') id: string) {}
}
```

You don't need to declare the `401` such a route can answer: covenix documents
it for you (see [Documented error responses](#documented-error-responses)). To
reuse a security requirement together with other responses or middleware,
bundle them into your own decorator with
[`applyDecorators`](/guide/route-handlers#composing-decorators):

```typescript
export const Authenticated = () => applyDecorators(Security('bearerAuth'), ReturnsProblem(429));
```

`@Authenticated()` then works on a controller class or a single route.

## Default security and `@Public()`

When nearly every route needs authentication, set `defaultSecurity` on the
instance instead of decorating each controller. It applies to every route that
has no `@Security` of its own (on the method or its class), so a forgotten
decorator no longer ships an open endpoint. Opt a route out with `@Public()`:

```typescript
const api = new Covenix({
  info,
  security: { session: apiKey({ in: 'cookie', name: 'session' }, lookupSession) },
  defaultSecurity: ['session'], // or [{ scheme: 'session', scopes: ['read'] }]
});

@Route('auth')
class AuthController {
  @Post('login')
  @Public() // no authentication at all
  login() {}

  @Get('me')
  me(@Principal() user: User) {} // session, from defaultSecurity
}
```

- A route's own `@Security` (method or class) replaces the default.
- `@Public()` works on a method or a class. A method's `@Security` overrides a
  class-level `@Public()`.
- In OpenAPI, the default is the document-level `security`, and a `@Public()`
  route has `security: []`.
- A `defaultSecurity` scheme missing from `security` throws when the routes are
  mounted. `@Public()` together with `@Security` on the same method (or class)
  throws as soon as the class is defined.

## Optional authentication: `@AllowAnonymous()`

Some routes behave differently for signed-in callers but stay open to everyone.
`@AllowAnonymous()` runs the route's security as usual (its own `@Security`, its
class's, or `defaultSecurity`) and injects the principal when a scheme accepts
the request. When every scheme returns `null`/`undefined`, the request goes
through anonymously and `@Principal()` is `undefined`:

```typescript
@Get('status')
@AllowAnonymous()
status(@Principal() user: User | undefined) {
  return { authenticated: user !== undefined };
}
```

A scheme that **throws** still rejects the request, so the handler decides what
an invalid credential means: `return null` to treat it as anonymous, or throw
(e.g. `new SecurityError(401, 'Invalid token')`) to reject it. A thrown `403`
is always a `403`.

In OpenAPI, the operation lists `{}` as an extra alternative
(`security: [{ session: [] }, {}]`), the standard way to mark authentication as
optional; the contract marks it `allowAnonymous: true`. Type the principal
parameter as `T | undefined` yourself: parameter decorators can't change it.
`@AllowAnonymous()` on a route with no security at all (no `@Security` and no
`defaultSecurity`) throws when the routes are mounted.

## Errors

covenix throws [`SecurityError`](/api/classes/SecurityError) (`401`, or `403` when
a handler throws it) through the normal error pipeline. The optional
[`covenixErrorHandler()`](/guide/validation) renders it as an RFC 9457
`application/problem+json` body (`{ type, title, status }`); handlers that throw
`http-errors` (or any error with a `status`) compose with your own Express error
middleware.

## WWW-Authenticate

A `401` response must name the authentication schemes the client can use in a
`WWW-Authenticate` header ([RFC 9110 §11.6.1](https://www.rfc-editor.org/rfc/rfc9110#section-11.6.1)).
covenix adds it for you when a route rejects a request with `401`:

| Builder                        | Default challenge                                                       |
| ------------------------------ | ----------------------------------------------------------------------- |
| `bearer(h)`                    | `Bearer` ([RFC 6750](https://www.rfc-editor.org/rfc/rfc6750#section-3)) |
| `bearer(h, { realm: 'api' })`  | `Bearer realm="api"`                                                    |
| `basic(h)`                     | `Basic realm="api"` (RFC 7617 requires a realm)                         |
| `basic(h, { realm: 'Admin' })` | `Basic realm="Admin"`                                                   |
| `apiKey(...)`                  | none — API keys have no standard scheme                                 |
| `oauth2(...)`                  | none                                                                    |

`bearer` and `basic` take `challenge` to replace the whole challenge (e.g.
`'Bearer realm="api", error="invalid_token"'`) or `challenge: false` to send none;
`apiKey` and `oauth2` take an optional `challenge` as a third argument.

The challenge is sent when the handler returns `null`/`undefined`, and also when
it throws a `401` (a `SecurityError` or an `http-errors` error) that doesn't carry
its own `WWW-Authenticate` header. To send a specific challenge, put it on the
error:

```typescript
throw new SecurityError(401, 'Token expired', {
  headers: { 'WWW-Authenticate': 'Bearer realm="api", error="invalid_token"' },
});
```

On a route that accepts several schemes, the `401` carries the challenges of every
scheme that failed with `401`, in `@Security` order, in one header (RFC 9110
allows a list of challenges), e.g. `WWW-Authenticate: Bearer realm="api", Basic realm="api"`.
A scheme without a challenge (an API key) is skipped, so a route that accepts a
bearer token or an API key still advertises `Bearer`. A `403` gets no challenge.

The header travels on the error's `headers`, which both
[`covenixErrorHandler()`](/guide/validation) and Express's default error handler
send.

## OpenAPI

The registered schemes are emitted under `components.securitySchemes`, and each
guarded operation gets a `security` requirement:

```jsonc
"/users/me": {
  "get": {
    "security": [{ "bearerAuth": [] }],
    // ...
  }
}
// components.securitySchemes.bearerAuth = { "type": "http", "scheme": "bearer" }
```

### Documented error responses {#documented-error-responses}

Every operation with security, whether its own `@Security`, its class's, or
`defaultSecurity`, also documents a `401` response. So does an
`@AllowAnonymous()` operation, since a scheme can still reject a bad
credential. An operation whose requirement has scopes documents a `403` as
well. Both are [Problem Details](/guide/validation#documenting-error-responses), the shape
`covenixErrorHandler` sends, so the generated client's `.raw()` result has a
`401` case too. `@Public()` operations get neither.

```jsonc
"/users/me": {
  "get": {
    "responses": {
      "200": { /* ... */ },
      "401": {
        "description": "Missing or invalid credentials",
        "content": {
          "application/problem+json": { "schema": { "$ref": "#/components/schemas/ProblemDetails" } }
        }
      }
    }
  }
}
```

To describe the `401` of every route a scheme protects, give the scheme an
`unauthorizedDescription`. Every builder takes it, along with an
`insufficientScopeDescription` for the `403`:

```typescript
security: {
  session: bearer(handler, {
    unauthorizedDescription: 'Missing, invalid or expired session token',
  }),
},
defaultSecurity: ['session'],
```

A route that accepts several schemes uses their text when they all give the
same one. Otherwise it uses the generic `Missing or invalid credentials` (or
`Insufficient scope`). For static generation, pass
`securityResponseDescriptions(security)` to `generateSwagger()`.

A status the route declares itself wins, e.g.
`@ReturnsProblem(401, { description: 'Session expired' })`; use that for a
route whose schemes need a combined text. To document none of them, set
`securityResponses: false` on the instance (or in the options of
`generateSwagger()` and `generateContract()`).

### Static generation

Per-operation `security` comes off the decorators, so it's available without an
instance. The scheme **definitions**, though, live in the instance's `security`
config — so the instance-free [`generateSwagger`](/guide/swagger) takes them as an
option:

```typescript
generateSwagger([UsersController], info, {
  securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
});
```

Sharing one `securitySchemes` constant between `new Covenix({ security })` and
`generateSwagger(...)` keeps the running server and the static spec identical.
