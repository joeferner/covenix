# TanStack Query (React)

`generateReactQueryClient(contract)` generates **TanStack Query bindings** on top
of the [typed client](/guide/typed-client): hierarchical query keys, `queryOptions` /
`infiniteQueryOptions` / `mutationOptions` factories, and `useX` hooks. They are
the same kind of bindings `@ts-rest/react-query` gives you.

```typescript
import { writeFile } from 'node:fs/promises';
import { generateReactQueryClient, generateTypeScriptClient } from 'covenix';

const contract = api.contract();
await writeFile('src/api.gen.ts', generateTypeScriptClient(contract));
await writeFile('src/api.hooks.gen.ts', generateReactQueryClient(contract));
```

The hooks file is a layer over the client, not a second copy of it: it
`import`s `Client` from `api.gen.ts`, so generate both files from the same contract.
It needs `@tanstack/react-query` v5 and `react` in your app, and never `covenix`.
Pass `{ clientImport: './client.js' }` if the client is somewhere other than
`./api.gen.js`. It works on top of the [validating client](/guide/typed-client#runtime-validation-opt-in)
too.

## Setup: provide the client

The hooks don't create a client. You create one with whatever runtime options
your app needs (a base URL with a path prefix, a header that renews a session
token) and provide it inside the `QueryClientProvider`:

```tsx
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient } from './api.gen';
import { CovenixClientProvider } from './api.hooks.gen';

const queryClient = new QueryClient();
const client = createClient({
  baseUrl: `${location.origin}/admin/api`,
  headers: { authorization: async () => `Bearer ${await session.token()}` },
});

root.render(
  <QueryClientProvider client={queryClient}>
    <CovenixClientProvider client={client}>
      <App />
    </CovenixClientProvider>
  </QueryClientProvider>,
);
```

`useCovenixClient()` returns that client inside components. Without a
provider, the hooks throw.

## Queries and mutations

GET operations become **queries**. Every other method becomes a **mutation**,
unless you mark it [`@ReadOnly()`](#read-only-posts).

```tsx
import { useUsersGet, useUsersCreate, queryKeys } from './api.hooks.gen';

function UserCard({ id }: { id: string }) {
  const { data: user, error } = useUsersGet({ params: { id } }); // useQuery
  const queryClient = useQueryClient();
  const create = useUsersCreate({
    // A mutation can't know what it makes stale, so invalidate by key prefix.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.users.all }),
  });
  // …
  create.mutate({ body: { username: 'ada', email: 'ada@example.com' } });
}
```

A hook's second argument (the first, for mutations) takes the usual TanStack
options, such as `enabled`, `staleTime`, `select` or `onSuccess`, without the key and
fetcher, which the bindings set.

### Option factories

Hooks only cover the simple case. Each operation also gets a factory that returns
plain TanStack options. Factories take the client explicitly, so they also work
outside React:

```typescript
import { usersGetQueryOptions, usersCreateMutationOptions } from './api.hooks.gen';

useSuspenseQuery(usersGetQueryOptions(client, { params: { id } }));
await queryClient.prefetchQuery(usersGetQueryOptions(client, { params: { id } }));
const user = await queryClient.ensureQueryData(usersGetQueryOptions(client, { params: { id } })); // e.g. a router loader
useMutation(usersCreateMutationOptions(client, { onSuccess }));
```

| Operation                  | Factory                                  | Hook                             |
| -------------------------- | ---------------------------------------- | -------------------------------- |
| query (GET, `@ReadOnly`)   | `usersGetQueryOptions(client, args, o?)` | `useUsersGet(args, o?)`          |
| `@Paginate` (also a query) | `usersScanInfiniteQueryOptions(…)`       | `useUsersScanInfinite(args, o?)` |
| mutation (everything else) | `usersCreateMutationOptions(client, o?)` | `useUsersCreate(o?)`             |

Each operation also exports its `UsersGetArgs`, `UsersGetData` and `UsersGetError`
types. Untagged operations drop the group prefix (`pingQueryOptions`, `usePing`).
**SSE and file-download operations get no bindings**, because they don't fit query or
mutation caching. Call them on the client directly.

## Query keys

Keys are hierarchical: `[group, operation, args]`. The exported `queryKeys`
object builds them:

```typescript
queryKeys.users.all; // ['users']
queryKeys.users.get({ params: { id } }); // ['users', 'get', { params: { id } }]

queryClient.invalidateQueries({ queryKey: queryKeys.users.all }); // every users query
queryClient.invalidateQueries({ queryKey: ['users', 'list', { query: { owner } }] }); // partial match
const user = queryClient.getQueryData(queryKeys.users.get({ params: { id } })); // typed User | undefined
```

The args in a key leave out `headers` and `signal`: these are transport concerns, and
including them would split the cache. They also drop `undefined` values, so
`{ page: 1, limit: undefined }` and `{ page: 1 }` give the same key. Keys are
tagged with the operation's data and error types, so `getQueryData` and
`getQueryState` come back typed.

Queries pass TanStack's `signal` through to `fetch`, so a cancelled or unmounted
query aborts its request. Every client method accepts `signal` as well.

## Typed errors

A failed query or mutation's `error` is `UsersGetError`, i.e.
`ClientError<{ 404: ProblemDetails }>`. That is everything the call can actually
reject with: a `CovenixClientError` for a non-2xx status, a `TypeError` from `fetch`
when the network fails, or, with the validating client, a
`CovenixClientValidationError`. Narrow with `instanceof`, then use `is(status)` to
type the body by the statuses the operation declares:

```typescript
import { CovenixClientError } from './api.gen';

const { error } = useUsersGet({ params: { id } });
if (error instanceof CovenixClientError) {
  if (error.is(404)) return <NotFound title={error.body.title} />; // body: ProblemDetails
  error.status; // number: a proxy's 502 is possible too
  // error.is(418) — compile error: users.get declares no 418
}
```

This is the honest typing. An undeclared status, such as a `500` from a proxy,
keeps `status: number` and `body: unknown` instead of pretending to be one of the
declared statuses. `is()` checks the status only, not the body; to validate bodies,
use the [validating client](/guide/typed-client#runtime-validation-opt-in).

## Read-only POSTs

Some POSTs only read: a search with a filter body, or a command console that runs a
query. Mark them `@ReadOnly()` and they bind as queries (cached, keyed by their
body) instead of mutations:

```typescript
@Post('search')
@ReadOnly()
@Body(UserSearchSchema)
@Returns(200, UserPageSchema)
search(@BodyParam('text') text: string) {}
```

`@ReadOnly()` doesn't change how the server runs the route. It is a fact about the
operation, recorded in the contract (`readOnly: true`), so every generated
consumer treats it the same way. It has no effect on a GET.

## Cursor paging

The generator can't guess which field is a cursor, so declare it with
`@Paginate`. `param` is the **optional** query field that carries the cursor (or
a body field, for a read-only POST). `next` is the path in the success body to the
next page's cursor. If that value is missing or `null`, there are no more pages.

```typescript
@Get('scan')
@Query(z.object({ cursor: z.string().optional(), count: z.coerce.number().optional() }))
@Returns(200, z.object({ items: z.array(User), nextCursor: z.string().nullable() }))
@Paginate({ param: 'cursor', next: 'nextCursor' }) // or a dot path: 'page.next'
scan() {}
```

The operation then also gets an infinite query, with `initialPageParam` and
`getNextPageParam` wired up. Its args leave out the cursor, because the pages supply it:

```tsx
const { data, fetchNextPage, hasNextPage } = useUsersScanInfinite({ query: { count: 50 } });
const users = data?.pages.flatMap((page) => page.items);
```

`usersScanInfiniteQueryOptions(client, args)` works with
`useSuspenseInfiniteQuery` and `prefetchInfiniteQuery`. Infinite keys add an
`'infinite'` suffix (`queryKeys.users.scan.infinite(args)`), so the same args never
share a cache entry with the single-page query. The group prefix still invalidates
both. A paged non-GET operation is a query even without `@ReadOnly()`.

### When the last page isn't `null`

Some APIs mark the last page another way. Declare it, or the infinite query
keeps fetching. Redis `SCAN`, for example, returns `"0"` at the end, so without
`end` paging would start over from the first page.

```typescript
@Paginate({ param: 'cursor', next: 'cursor', end: '0' }) // end: a value or an array of values
@Paginate({ param: 'after', next: 'last', more: 'hasMore' }) // stop unless hasMore is true
```

`end` lists values of `next` that mean "no more pages", in addition to a missing or
`null` value. `more` is a path to a boolean in the response; unless it is `true`,
there are no more pages.

### Paging the app computes

For offset or page-number paging, the next page comes from the response rather
than from a field of it (for example `page + 1` while `page * limit < total`). Leave
out `next`: the infinite query then requires a `getNextPageParam` option, and usually
an `initialPageParam`:

```typescript
@Get()
@Query(z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().default(20) }))
@Returns(200, UserListSchema) // { items, page, limit, total }
@Paginate({ param: 'page' })
list() {}
```

```tsx
useUsersListInfinite(
  { query: { limit: 50 } },
  {
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page * last.limit < last.total ? last.page + 1 : undefined),
  },
);
```

With a `next` path you can still pass `getNextPageParam` and `initialPageParam` in
`options`. They override the generated paging, which covers any shape `@Paginate`
can't describe.

Generating the contract throws if `param` isn't an optional field of the query or
body schema, if `next` or `more` isn't a field of the success response (`more`
must be a boolean), or if an `end` value isn't a valid value of `next`.
