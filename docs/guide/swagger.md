# OpenAPI / Swagger

Name your top-level schemas with Zod 4's native `.meta({ id })` so they become
reusable components:

```typescript
const UserSchema = z
  .object({
    /* ... */
  })
  .meta({ id: 'User' });
//   → referenced as #/components/schemas/User in swagger
```

Anonymous inline schemas are allowed but produce inlined swagger (no `$ref`).

## From a running instance

The same [`Covenix`](/api/classes/Covenix) instance you registered controllers on
generates the spec — no need to list controllers a second time:

```typescript
app.get('/swagger.json', (_req, res) => res.json(api.swagger()));
```

[`api.swagger()`](/api/classes/Covenix#swagger) builds the OpenAPI 3.1 document
from the registered controllers' metadata. It doesn't depend on routes being
mounted.

## Browsable docs UI

`api.serveDocs(app, path?)` mounts a documentation UI plus the spec it renders —
the UI HTML at `path` (default `/docs`), the spec at `${path}/openapi.json`:

```typescript
api.serveDocs(app); // Scalar at /docs
api.serveDocs(app, '/docs', { ui: 'swagger-ui' }); // or 'redoc'
```

The UI assets are **self-hosted from `node_modules`** by default (works offline /
under strict CSP), so install the one you use — it's an optional peer dependency:
`@scalar/api-reference` (Scalar, the default), `swagger-ui-dist` (Swagger UI), or
`redoc`. If it isn't installed, `serveDocs` throws a message telling you which to
install — or pass `{ cdn: true }` to load the bundle from a CDN with no install:

```typescript
api.serveDocs(app, '/docs', { ui: 'scalar', cdn: true }); // no peer dep needed
```

`specVersion` is honored too (`{ specVersion: '3.0' }`), so the browsable spec
matches whatever your clients consume.

### Under a base path known at runtime

`mount()` and `serveDocs()` accept an `express.Router()` as well as an app. Use
one when the API sits below a prefix that only the deployment knows, such as an
app behind a reverse proxy at `/redis/`. Putting the prefix into `@Route` paths
would also put it into the OpenAPI paths and the generated client. With a
Router, the spec keeps its paths (`/api/v3/...`), and `servers` tells clients
where the API lives:

```typescript
const api = new Covenix({ info, servers: [{ url: urlPrefix }] });
api.register(new UsersController());

const router = express.Router();
api.mount(router);
api.serveDocs(router); // page at `${urlPrefix}/docs`
app.use(urlPrefix, router);
```

The docs page refers to the spec and its assets by URLs relative to the page
(for example `./docs/openapi.json`), so it works wherever the router is
mounted, at both `/docs` and `/docs/`, and also behind a proxy that strips the
prefix before the request reaches Express.

### Content Security Policy

The docs page has no inline scripts. Swagger UI and Redoc start from a small
`init.js` served next to the page, which reads the spec URL from its
`data-url` attribute. Scalar reads its settings from an empty
`<script id="api-reference" data-url="...">` element that runs no code. So
self-hosted docs work with `script-src 'self'`.

For a nonce-based policy (`script-src 'nonce-...' 'strict-dynamic'`, where
browsers ignore `'self'`), pass the request's nonce:

```typescript
api.serveDocs(app, '/docs', { nonce: (_req, res) => res.locals.cspNonce as string });
```

The nonce goes on every `<script>` and `<link rel="stylesheet">` tag of the
page. Scalar also gets it through `<meta property="csp-nonce">`, and Redoc
through its `nonce` option. Both put it on the `<style>` elements they inject.

The UIs themselves need more than `script-src`. The table below lists what we
found by reading the bundled packages (`@scalar/api-reference` 1.60,
`swagger-ui-dist` 5.32, `redoc` 2.5). It was **not** tested in a browser
against a live policy, so check your browser console for violations:

| UI         | Directive                                | Why                                                                                                                                                                                                                                                                 |
| ---------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| all        | `connect-src 'self'`                     | The UI fetches `openapi.json`. "Try it" requests also need the origins of your `servers`.                                                                                                                                                                           |
| scalar     | `style-src 'unsafe-inline'` or the nonce | Injects a `<style id="scalar-style">` element. It takes its nonce from `<meta property="csp-nonce">`.                                                                                                                                                               |
| scalar     | `img-src data:`                          | Its CSS uses `data:image/svg+xml` URLs for icons (`mask-image`).                                                                                                                                                                                                    |
| scalar     | `worker-src blob:`                       | The bundle creates a module Worker from a `blob:` URL. We didn't trace which feature uses it.                                                                                                                                                                       |
| scalar     | `font-src https://fonts.scalar.com`      | With `withDefaultFonts` on (Scalar's default), it loads Inter and a mono font from there.                                                                                                                                                                           |
| scalar     | `connect-src` for `*.scalar.com`         | The bundle's defaults point at `proxy.scalar.com` (proxy for "Try it" requests to non-local URLs), `api.scalar.com`, `registry.scalar.com` and `dashboard.scalar.com`, and it has a `telemetry` option that defaults to on. We didn't trace when each is contacted. |
| swagger-ui | `img-src data:`                          | `swagger-ui.css` uses `data:` SVG, PNG and JPEG images.                                                                                                                                                                                                             |
| redoc      | `style-src 'unsafe-inline'` or the nonce | styled-components injects `<style>` elements. They carry Redoc's `nonce` option, which covenix passes.                                                                                                                                                              |
| redoc      | `worker-src blob:`                       | The search index runs in a Worker created from a `blob:` URL.                                                                                                                                                                                                       |

We found no `eval` in the Scalar bundle. Swagger UI and Redoc contain
`Function("return this")()` only as a fallback for finding the global object,
inside a `try`. A blocked call is caught, but it can still log a CSP violation.
Redoc also bundles Ajv, which compiles JSON schemas with `new Function`. We
couldn't tell from the bundle whether that code runs while rendering a spec.
If your console shows `unsafe-eval` violations from Redoc, that is the likely
source. We didn't check whether Swagger UI's markdown rendering produces
`style` attributes that `style-src` would block.

`{ cdn: true }` additionally needs `https://cdn.jsdelivr.net` in `script-src`
(and in `style-src` for Swagger UI's CSS).

## Static generation — no instances required

Swagger is derived entirely from class-level metadata, so if you only need the
spec you don't have to construct controllers (or their dependencies) at all.
[`generateSwagger`](/api/functions/generateSwagger) takes the controller
**classes** directly:

```typescript
import { writeFile } from 'node:fs/promises';
import { generateSwagger } from 'covenix';

const swagger = generateSwagger([UsersController, HealthController]);
await writeFile('swagger.json', JSON.stringify(swagger, null, 2));
```

This is the lightest path for CI spec checks and client codegen: no `Covenix`
instance, no service wiring, no Express — just the classes and their decorators.

## Schemas not tied to a route

Schemas reach `components.schemas` because a route references them. To document a
type that **no route uses** — a WebSocket/event message shape, a shared DTO, a
polymorphic variant — pass it via the `schemas` option so client generators still
emit a type for it. Each must be named with `.meta({ id })` (an anonymous schema
has no component key, so it's rejected):

```typescript
const Notification = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('message'), text: z.string() }),
    z.object({ type: z.literal('presence'), userId: z.string(), online: z.boolean() }),
  ])
  .meta({ id: 'Notification' });

api.swagger({ schemas: [Notification] }); // → components.schemas.Notification
```

`generateSwagger` takes the **same** option, so share one list across both paths
to keep instance and static output identical:

```typescript
export const extraSchemas = [Notification];

api.swagger({ schemas: extraSchemas });
generateSwagger([UsersController], info, { schemas: extraSchemas });
```

::: tip
Most generators (including `openapi-generator`'s `typescript-fetch`) emit a model
per `components/schemas` entry even when no operation references it — though
pruning of unreferenced schemas varies by tool. This documents the type's
**shape** only; for channels/direction of an event API, AsyncAPI is the right
tool.
:::

## Discriminated unions

A `z.discriminatedUnion` is emitted as `oneOf`, and covenix also adds an OpenAPI
**`discriminator`** read straight from the union (no guessing the key back out of
the JSON). When every variant is named with `.meta({ id })`, the `discriminator`
includes a `mapping` from each discriminator value to that variant's component
`$ref`:

```typescript
const Message = z.object({ type: z.literal('message'), text: z.string() }).meta({ id: 'Message' });
const Presence = z
  .object({ type: z.literal('presence'), online: z.boolean() })
  .meta({ id: 'Presence' });

const Notification = z.discriminatedUnion('type', [Message, Presence]).meta({ id: 'Notification' });
```

```jsonc
"Notification": {
  "oneOf": [
    { "$ref": "#/components/schemas/Message" },
    { "$ref": "#/components/schemas/Presence" }
  ],
  "discriminator": {
    "propertyName": "type",
    "mapping": {
      "message": "#/components/schemas/Message",
      "presence": "#/components/schemas/Presence"
    }
  }
}
```

This is what lets generators like `openapi-generator`'s `typescript-fetch` emit a
proper discriminated **union** type with correct deserialization, rather than a
flattened interface. Name the variants for the full `mapping`; an anonymous
variant drops the `mapping` (the `propertyName` is still emitted). The
`discriminator` is preserved through the 3.0 down-convert below, and a plain
`z.union` (no discriminator) stays `anyOf`.

## Spec version: 3.1 (default) or 3.0

covenix emits **OpenAPI 3.1.0 by default**. This is its native form: Zod 4's
`z.toJSONSchema()` produces JSON Schema draft 2020-12, which OpenAPI 3.1 uses
verbatim — so the spec is a faithful, lossless view of your schemas.

Some tooling only partially supports 3.1. The most common case is
[`openapi-generator`](https://openapi-generator.tech)'s `typescript-fetch`
template, which misreads 3.1 constructs like `type: [..., 'null']` nullables and
numeric `exclusiveMinimum`/`exclusiveMaximum`. For those consumers, pass
`specVersion: '3.0'` and covenix down-converts the document:

```typescript
app.get('/swagger.json', (_req, res) => res.json(api.swagger({ specVersion: '3.0' })));

// or statically:
const swagger = generateSwagger([UsersController], info, { specVersion: '3.0' });
```

The down-conversion rewrites the 3.1-only constructs covenix emits into their 3.0
equivalents:

| 3.1 (default)                                        | 3.0 (`specVersion: '3.0'`)                          |
| ---------------------------------------------------- | --------------------------------------------------- |
| `anyOf: [T, { type: 'null' }]` / `type: [T, 'null']` | `T` + `nullable: true` (a `$ref` → `allOf: [$ref]`) |
| numeric `exclusiveMinimum` / `exclusiveMaximum`      | `minimum`/`maximum` + boolean `exclusive*`          |
| `const: v`                                           | `enum: [v]`                                         |
| schema-level `examples: [...]`                       | singular `example`                                  |
| binary `contentEncoding` / `contentMediaType`        | dropped (`type: string, format: binary` kept)       |

Prefer the default `'3.1'` unless a downstream consumer forces `'3.0'` — 3.1 is
the more accurate representation, and the down-convert is necessarily lossy for
unions (3.0 has no union types).
