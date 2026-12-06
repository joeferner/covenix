# Validation & Errors

Each route gets validation middleware generated from its schemas:

| Source         | Validated against | Failure status |
| -------------- | ----------------- | -------------- |
| `req.params`   | `@Params` schema  | `400`          |
| `req.query`    | `@Query` schema   | `400`          |
| `req.body`     | `@Body` schema    | `422`          |
| handler return | `@Returns` schema | `500`          |

On success, the parsed (coerced, defaulted) output is what the matching
parameter decorators (`@Param`, `@QueryParam`, `@BodyParam`) inject — so handlers
always receive clean data. Responses are validated the same way: the handler's
return value is checked against the matching `@Returns` schema, and a mismatch
**always throws** a [`ResponseValidationError`](/api/classes/ResponseValidationError)
(a `ValidationError` subclass with status `500`) — in every environment.

### The response schema also serializes the response

covenix sends the **parsed** result, not the raw return value, so the `@Returns`
schema doubles as a response serializer:

- **Undeclared fields are stripped.** Return `{ id, passwordHash }` from a handler
  whose schema is `z.object({ id: z.string() })` and only `{ id }` goes out — a
  built-in guard against leaking internal fields.
- **Transforms and defaults apply** on the way out, exactly like request parsing.
- **Opt out with `.loose()`** (`z.object({ … }).loose()`) to pass extra keys
  through unchanged.

A route with no `@Returns` schema sends the value untouched.

## Errors flow through Express

covenix never sends an error response itself. A failed validation calls
`next(err)` with a `ValidationError` carrying the Zod issues and a status, so it
travels the **same** Express error pipeline as anything your handlers throw.
`ValidationError` and `SecurityError` both extend [`CovenixError`](/api/classes/CovenixError)
(which carries `.status`), so you can match on that in your own middleware:

```typescript
import { CovenixError } from 'covenix';

app.use((err, req, res, next) => {
  if (err instanceof CovenixError) {
    return res.status(err.status).json({ status: err.status, message: err.message });
  }
  next(err);
});
```

## Convenience handler

If you don't want to write that, covenix ships an optional
[`covenixErrorHandler`](/api/functions/covenixErrorHandler) that renders errors as
[RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) **Problem Details**
(`application/problem+json`) — the standard, interoperable error shape:

```typescript
import { covenixErrorHandler } from 'covenix';

app.use(covenixErrorHandler());
// 422 → application/problem+json
// {
//   "type": "about:blank",          // a doc URI when you have one
//   "title": "Unprocessable Entity", // the HTTP status reason phrase
//   "status": 422,
//   "errors": [{ "path": ["name"], "message": "Too short" }]
// }
```

`type` defaults to `about:blank` (meaning "the title is just the status phrase");
the `errors` array (RFC 9457 extension) is present for validation failures.
`SecurityError` renders the same way without `errors`.

### Documenting error responses

Document these responses with [`@ReturnsProblem`](/api/functions/ReturnsProblem), so
the OpenAPI document and the generated client agree with what the handler sends.
It declares the exported `ProblemDetailsSchema` (`#/components/schemas/ProblemDetails`)
with media type `application/problem+json`:

```typescript
import { ReturnsProblem } from 'covenix';

@Route('users')
@ReturnsProblem(422) // shared by every route
class UsersController {
  @Get('{id}')
  @Returns(200, UserSchema)
  @ReturnsProblem(404, { description: 'No user with that id' })
  get(@Param('id') id: string) {}
}
```

This is documentation only. Error responses are never checked against it at
runtime, because errors travel through `next(err)` to the error handler instead of
through response validation. (A handler that _returns_ an `HttpResponse` with an
error status is validated like any other response, and sent as
`application/problem+json`.) If you use `formatError`, the body is your own shape
and `application/json`: document it with `@Returns(status, YourSchema)`.

A `CovenixError` can carry response `headers`, which the handler sets on the
response (with or without `formatError`). A `401` `SecurityError` uses this for
its `WWW-Authenticate` challenge (see [Authentication](/guide/authentication#www-authenticate)):

```typescript
throw new CovenixError(429, 'Slow down', { headers: { 'Retry-After': '30' } });
```

### Server errors stay on the server

A `CovenixError` with a status `>= 500` — most often a `ResponseValidationError`,
i.e. a handler returned data that doesn't match its `@Returns` — is a server bug.
Its issues describe the server's own data (field names such as `passwordHash`), so
`covenixErrorHandler` never sends them. The client gets a plain body:

```json
{ "type": "about:blank", "title": "Internal Server Error", "status": 500 }
```

and the full error is reported on the server through `onServerError`, which
defaults to `console.error`:

```typescript
app.use(
  covenixErrorHandler({ onServerError: (err, req) => logger.error({ err, url: req.originalUrl }) }),
);
```

Override the body with `formatError` — which switches the response back to
`application/json`, since your shape isn't Problem Details:

```typescript
app.use(covenixErrorHandler({ formatError: (err) => ({ ok: false, message: err.message }) }));
```

`formatError` receives every `CovenixError`, 5xx included, so a custom shape is
responsible for leaving out the issues of a `ResponseValidationError` itself.

Handlers themselves should throw standard
[`http-errors`](https://www.npmjs.com/package/http-errors) (e.g.
`throw new createError.NotFound()`); by default those pass straight through to
Express.

### Problem Details for every error

By default `covenixErrorHandler` renders only `CovenixError`s. To answer **every**
API error as Problem Details — unknown routes, `express.json()` failures, errors
thrown by handlers — scope `covenixNotFound` and `covenixErrorHandler({ all: true })`
to the API prefix, after your routes:

```typescript
import { covenixErrorHandler, covenixNotFound } from 'covenix';

app.use(express.json());
api.mount(app, { methodNotAllowed: true }); // routes under /api
app.use('/api', covenixNotFound(), covenixErrorHandler({ all: true }));
```

With `all`, an error that isn't a `CovenixError` is rendered like this:

- An error with a numeric `status`/`statusCode` in `400`–`499` (the `http-errors`
  convention) keeps that status. Its message becomes `detail` only when `expose`
  is `true`, and its `headers` are set on the response. This covers body parser
  failures: invalid JSON is a `400`, a body over the limit a `413`.
- Anything else (a plain `throw new Error()`, a rejected promise, a `5xx`
  http-error) becomes a plain `500` body and is reported through `onServerError`.
  No message or stack trace reaches the client.

`formatError` still applies only to `CovenixError`s.

`covenixNotFound()` answers every request that reaches it with a `404` problem.
Because both are scoped to `/api`, the rest of the app (legacy routes, a SPA, its
own error pages) is left alone.

`mount(app, { methodNotAllowed: true })` answers a known path requested with an
unsupported method with a `405` and an `Allow` header (rendered by
`covenixErrorHandler`), and an `OPTIONS` request for it with a `204` and `Allow`.
Express matches the paths, so this also works for an API mounted on a router
below a prefix (`api.mount(router, { methodNotAllowed: true })`,
`app.use(urlPrefix, router)`). It's off by default because, once on, a route
registered on the same app or router _after_ `mount` for one of these paths (with
another method) is no longer reached: register such routes before `mount`.
`Allow` lists only the covenix routes' methods.

With [`toExpress`](/api/functions/toExpress), pass the handler options as
`errorHandler: { all: true }` and the mount options as
`mount: { methodNotAllowed: true }`.
