# Typed Client

covenix can generate a **standalone, fully-typed TypeScript client** for your API.
It's the modern replacement for a `tsoa → swagger → openapi-generator-cli`
pipeline: one accurate hop instead of two lossy ones, no Java, and a generated
file with **no runtime dependency** — a front end imports it and calls your API
with full types.

```typescript
import { createClient } from './api.gen'; // the generated file — no covenix import

const api = createClient({
  baseUrl: 'https://api.example.com',
  headers: { authorization: () => `Bearer ${getToken()}` }, // static or lazy
});

const user = await api.users.get({ params: { id } });
//    ^? User
```

## How it works: the contract

The client is generated from a **contract** — a high-fidelity, language-agnostic
intermediate representation of your API, built from the same controller metadata
that drives [`swagger()`](/guide/swagger). It's a sibling of `swagger.json`, but
purpose-built for code generation: a flat operations list and a schema
representation that keeps the semantic detail JSON Schema flattens (real
`date`/`file` kinds, first-class discriminated unions, per-property optionality).

```typescript
import { generateContract, generateTypeScriptClient } from 'covenix';

// 1. controllers → contract (validated on write; serialize to contract.json if you like)
const contract = generateContract([UsersController, AuthController]);

// 2. contract → standalone TypeScript client
const source = generateTypeScriptClient(contract);
await writeFile('api.gen.ts', source);
```

From a running instance the contract comes off the same object you already
configured (the sibling of `api.swagger()`):

```typescript
const contract = api.contract({ schemas: extraSchemas }); // route-less schemas too
```

The contract is the stable, public artifact — because it's plain data, anyone can
write their own generator on top of it (React Query hooks, another language, a
different client style) without re-deriving anything from OpenAPI.

::: tip Run it at build time
Generate `api.gen.ts` in your build (or commit it). The pipeline is
**controllers → `contract` → `api.gen.ts`** — re-run it whenever the API changes,
the same way you'd regenerate any codegen output.
:::

## Calling endpoints

Operations are **grouped by their first `@Tags` tag** (`api.users.get(...)`);
untagged operations sit at the client root. Each method takes a single typed
`{ params, query, body, headers }` object — and only the keys that operation
actually declares are present (required or optional per the contract). A
method is named after its handler or `@OperationId`, and names only need to be
unique within a group, so `api.users.list()` and `api.tags.list()` can sit side
by side (see [Operation names](/guide/route-handlers#operation-names)):

```typescript
// path param
const user = await api.users.get({ params: { id } }); //            → User

// optional query (defaults applied server-side)
const page = await api.users.list({ query: { page: 2, limit: 50 } }); // → UserList

// no inputs → no argument
const health = await api.health.check(); //                        → Health

// JSON body
const created = await api.users.create({ body: { username, email } }); // → User

// per-call header (e.g. an auth override or a Range request)
const slice = await api.users.getAvatar({ params: { id }, headers: { Range: 'bytes=0-1023' } });
```

Path params are interpolated, query is serialized, and a `File`/`File[]` body
switches the request to `multipart/form-data` automatically.

### Request inputs vs responses: defaults

Request inputs (`params`, `query`, `body`) are typed with the schema's **input**
type and responses with its **output** type, the same split as `z.input` /
`z.output`. A field with a `.default()` is therefore optional when you send it
and always present when the server returns it.

A named schema (`.meta({ id })`) that's used as a request input and has such a
field gets a second type with an `Input` suffix:

```typescript
const KeyRef = z
  .object({ key: z.string(), keyEncoding: z.enum(['utf8', 'base64']).default('utf8') })
  .meta({ id: 'KeyRef' });

// generated:
export interface KeyRef {
  key: string;
  keyEncoding: 'utf8' | 'base64'; // responses: always present
}
export interface KeyRefInput {
  key: string;
  keyEncoding?: 'utf8' | 'base64' | undefined; // requests: the server fills it in
}
```

The `Input` variant is only generated when the two shapes actually differ and
the schema appears in a request. Nested named schemas use their own `Input`
variants. If `KeyRefInput` is already taken, a numeric suffix is added
(`KeyRefInput2`).

## Responses: throw by default, `.raw()` for exhaustive handling

The default call form returns the **success body** and **throws** a
`CovenixClientError` (carrying the status and parsed error body) on any non-2xx —
mirroring covenix's server model, where non-2xx are thrown errors:

```typescript
import { CovenixClientError } from './api.gen';

try {
  const user = await api.users.get({ params: { id } }); // user: User
} catch (err) {
  if (err instanceof CovenixClientError) {
    err.status; // number
    err.body; // unknown
  }
}
```

The [TanStack Query bindings](/guide/react-query#typed-errors) type the thrown
error per operation: `CovenixClientError` takes a map of the declared error
statuses, and `error.is(404)` narrows `body` to that status's schema.

Every method also accepts an `AbortSignal` (`api.users.get({ params, signal })`),
which is passed through to `fetch`.

When you want to handle every status without `try/catch`, call `.raw()` — it
returns a **status-discriminated union** of `{ status, body, headers }` and never
throws on a declared status:

```typescript
const res = await api.users.get.raw({ params: { id } });
if (res.status === 200)
  res.body; // ^? User
else if (res.status === 404) res.body; // ^? Error
```

Each arm also carries the response `headers` as a standard
[`Headers`](https://developer.mozilla.org/docs/Web/API/Headers) object — so you can
read rate-limit, pagination, or other metadata without dropping to raw `fetch`:

```typescript
const res = await api.users.list.raw({ query: { page: 1 } });
const total = res.headers.get('x-total-count'); // string | null
```

Header _values_ aren't individually typed (a plain `Headers`, always correct);
the default call form stays body-only — headers are an opt-in via `.raw()`.
`CovenixClientError` likewise carries `.headers` for the thrown path.

## Response shapes

The client handles every response kind covenix can declare:

| Server declares                      | Client method returns                           |
| ------------------------------------ | ----------------------------------------------- |
| `@Returns(status, Schema)`           | the parsed JSON body, typed                     |
| `@ReturnsProblem(status)`            | the parsed `ProblemDetails` body, typed         |
| `@ReturnsFile` / `RangeFileResponse` | a `Blob` (pass a `Range` header for partials)   |
| `@Sse(EventSchema)`                  | `AsyncIterable<Event>` — `for await` the stream |
| no body (e.g. `204`)                 | `void`                                          |

```typescript
// File download (Blob); add a Range header for partial content
const blob = await api.users.getAvatar({ params: { id } });

// Server-Sent Events → a typed async iterable
for await (const event of await api.health.events()) {
  console.log(event); // ^? the @Sse event type
  // remember to `break` if the stream is open-ended — it cancels the connection
}
```

The client parses a body as JSON when its `Content-Type` is `application/json` or
any `+json` flavor (`application/problem+json`, `application/hal+json`, ...),
whether it's a success or an error body. Anything else is returned as text.

## Runtime validation (opt-in)

By default the client is **types-only** — it trusts the server and ships with no
dependencies. Pass `{ validate: 'zod' }` to generate a **validating** client that
parses requests and responses against schemas regenerated from the contract:

```typescript
const source = generateTypeScriptClient(contract, { validate: 'zod' });
```

The validating client:

- **`import`s `zod`** (a peer dependency) — install `zod` wherever the client runs.
- **Validates response bodies** against the matched status's schema and **request
  inputs** (`params` / `query` / `body`) before sending. A mismatch throws a
  `CovenixClientValidationError` — the underlying `ZodError` is on `.cause`, and
  `.phase` is `'request'` or `'response'`. It's the client-side analogue of
  covenix's always-on **server** response validation, so you catch drift instead of
  getting bad data typed as valid.
- **Revives `z.date()` responses into real `Date`s** (typed `Date`, parsed via
  `z.coerce.date()`) and applies defaults on the way through.

The default client is unchanged — validation is purely opt-in, and only the
validating build pulls in `zod`.

### What the regenerated schemas keep

The client's schemas are rebuilt from the contract, not copied from your source,
so they carry only what the contract can express: types, optionality, defaults,
string formats / lengths / patterns, number constraints (`.int()`, `.min()` /
`.max()`, `.gt()` / `.lt()`, `.multipleOf()`), and array lengths.

**Custom refinements can't be carried over.** `.refine()`, `.superRefine()`,
`.check()` with a custom function, and transforms are arbitrary code, so the
validating client doesn't run them. Keep such checks on the **server** (where
covenix always validates against your real schema); the client's validation is a
fast, structural pre-check, not a replacement for it.

## What it does and doesn't do

Being honest about the edges:

- **It's codegen, not zero-codegen inference.** Unlike ts-rest (whose contract is
  a value the client infers from directly), covenix's contract comes from decorators,
  so the client is a generated file you regenerate on change. In return it's
  standalone (no runtime dependency) and works for any contract consumer.
- **Types-only by default; validation is opt-in.** The default client trusts the
  server and ships dependency-free; `{ validate: 'zod' }` adds runtime
  request/response validation (above).
- **`z.date()` is `string` by default, `Date` when validating.** Dates travel as
  ISO strings over JSON, so the types-only client types them `string` (the honest
  wire type); the validating client revives them to real `Date`s.
- **It compiles under strict settings.** The generated file type-checks with
  `strict`, `exactOptionalPropertyTypes` and `erasableSyntaxOnly`, so it fits
  current Vite templates. It uses only erasable syntax, so Node's built-in type
  stripping can import the `.ts` file directly, e.g. from tests. Optional fields
  are typed `field?: T | undefined`, matching zod's types.
- **TanStack Query hooks are a separate file.** `generateReactQueryClient(contract)`
  emits query keys, option factories and hooks that import this client; see
  [TanStack Query (React)](/guide/react-query).

For non-TS or external consumers, keep emitting the
[OpenAPI document](/guide/swagger) and point any standard generator at it; the
typed client is the first-party TS path.
