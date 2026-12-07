import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import {
  InfiniteQueryObserver,
  MutationObserver,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
// The generated client + its TanStack Query bindings (written by `npm run client`
// and `npm run hooks`).
import { createClient, CovenixClientError } from './api.gen.js';
import {
  CovenixClientProvider,
  queryKeys,
  useUsersCreate,
  useUsersGet,
  usersCreateMutationOptions,
  usersGetQueryOptions,
  usersListInfiniteQueryOptions,
  usersScanInfiniteQueryOptions,
  usersSearchInfiniteQueryOptions,
  usersSearchQueryOptions,
  type UsersGetError,
} from './api.hooks.gen.js';

// Exercises the generated TanStack Query bindings against the running server:
// the option factories through a real QueryClient (queries, a mutation, cursor
// paging, invalidation, typed errors, abort signals), then the hooks + provider in
// a server render. This file is also type-checked by verify.sh, so the
// `@ts-expect-error` lines prove the error typing rejects undeclared statuses.
const baseUrl = process.argv[2] ?? 'http://localhost:3111';
const ok = (msg: string): void => console.log(`✓ ${msg}`);

async function main(): Promise<void> {
  // Record the signal each request carries, to prove queryFn passes TanStack's through.
  const signals: (AbortSignal | null | undefined)[] = [];
  const client = createClient({
    baseUrl,
    fetch: (input, init) => {
      signals.push(init?.signal);
      return fetch(input, init);
    },
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  // Mutation factory through a MutationObserver (what useMutation uses).
  const prefix = `hk${Date.now().toString(36)}`;
  const create = new MutationObserver(queryClient, usersCreateMutationOptions(client));
  const created = [];
  for (const n of [1, 2, 3, 4, 5]) {
    created.push(
      await create.mutate({
        body: { username: `${prefix}${n}`, email: `${prefix}${n}@example.com` },
      }),
    );
  }
  const first = created[0];
  assert.ok(first);
  ok(`usersCreateMutationOptions → MutationObserver.mutate created ${created.length} users`);

  // Query factory: fetchQuery fills the cache under the factory's key.
  const user = await queryClient.fetchQuery(
    usersGetQueryOptions(client, { params: { id: first.id } }),
  );
  assert.equal(user.username, `${prefix}1`);
  const cached = queryClient.getQueryData(queryKeys.users.get({ params: { id: first.id } }));
  assert.equal(cached?.id, first.id); // typed User via the key's DataTag
  ok('usersGetQueryOptions → fetchQuery; queryKeys.users.get reads it back typed');

  const signal = signals.at(-1);
  assert.ok(signal instanceof AbortSignal);
  ok('queryFn passes the TanStack AbortSignal through to fetch');

  // Undefined args are dropped from keys, so these name the same query.
  assert.deepEqual(
    queryKeys.users.list({ query: { page: 1, limit: undefined } }),
    queryKeys.users.list({ query: { page: 1 } }),
  );
  ok('query keys omit undefined args (stable keys)');

  // Typed errors: a 404 rejects with CovenixClientError; is(404) types the body.
  const missing = { params: { id: '00000000-0000-4000-8000-000000000000' } };
  await assert.rejects(queryClient.fetchQuery(usersGetQueryOptions(client, missing)));
  const error: UsersGetError | null | undefined = queryClient.getQueryState(
    queryKeys.users.get(missing),
  )?.error;
  assert.ok(error instanceof CovenixClientError);
  if (!error.is(404)) {
    assert.fail(`expected a 404, got ${error.status}`);
  }
  const title: string = error.body.title; // ProblemDetails, no cast
  assert.equal(error.body.status, 404);
  // @ts-expect-error users.get declares no 418, so is() rejects it
  assert.equal(error.is(418), false);
  ok(`404 → CovenixClientError; error.is(404) types body as ProblemDetails ("${title}")`);

  // Cursor paging (cursor in the query), Redis-style: the last page's cursor is
  // '0', which `end: '0'` turns into "no more pages" (not a restart from page 1).
  // Capped, so a regression fails instead of looping forever.
  const scan = new InfiniteQueryObserver(
    queryClient,
    usersScanInfiniteQueryOptions(client, { query: { count: 2 } }),
  );
  await scan.refetch();
  let result = scan.getCurrentResult();
  while (result.hasNextPage && (result.data?.pages.length ?? 0) < 100) {
    result = await scan.fetchNextPage();
  }
  const pages = result.data?.pages ?? [];
  const scanned = pages.flatMap((p) => p.items);
  assert.equal(result.hasNextPage, false);
  assert.equal(pages.at(-1)?.cursor, '0');
  assert.equal(new Set(scanned.map((u) => u.id)).size, scanned.length, 'no page repeated');
  assert.ok(created.every((u) => scanned.some((s) => s.id === u.id)));
  ok(`usersScanInfiniteQueryOptions paged ${pages.length} pages and stopped at the '0' end cursor`);

  // Page-number paging: @Paginate({ param: 'page' }) has no `next`, so the app
  // passes getNextPageParam (required) and initialPageParam.
  const list = new InfiniteQueryObserver(
    queryClient,
    usersListInfiniteQueryOptions(
      client,
      { query: { limit: 2 } },
      {
        initialPageParam: 1,
        getNextPageParam: (last) =>
          last.page * last.limit < last.total ? last.page + 1 : undefined,
      },
    ),
  );
  await list.refetch();
  let listed = list.getCurrentResult();
  while (listed.hasNextPage && (listed.data?.pages.length ?? 0) < 100) {
    listed = await list.fetchNextPage();
  }
  const listPages = listed.data?.pages ?? [];
  assert.deepEqual(
    listPages.map((p) => p.page),
    listPages.map((_, i) => i + 1),
  );
  assert.equal(listPages.flatMap((p) => p.items).length, listPages[0]?.total);
  ok(`usersListInfiniteQueryOptions paged ${listPages.length} pages with an app getNextPageParam`);

  // The generated paging can be overridden: stop after the first page.
  const firstOnly = await queryClient.fetchInfiniteQuery(
    usersScanInfiniteQueryOptions(
      client,
      { query: { count: 1 } },
      { getNextPageParam: () => undefined },
    ),
  );
  assert.equal(firstOnly.pages.length, 1);
  ok('getNextPageParam in options overrides the generated paging');
  list.destroy();

  // Read-only POST: a query (not a mutation), paging with the cursor in the body.
  const hits = await queryClient.fetchQuery(
    usersSearchQueryOptions(client, { body: { text: prefix, count: 10 } }),
  );
  assert.equal(hits.items.length, 5);
  const search = new InfiniteQueryObserver(
    queryClient,
    usersSearchInfiniteQueryOptions(client, { body: { text: prefix, count: 2 } }),
  );
  await search.refetch();
  let found = search.getCurrentResult();
  while (found.hasNextPage) {
    found = await search.fetchNextPage();
  }
  assert.deepEqual(
    found.data?.pages.map((p) => p.items.length),
    [2, 2, 1],
  );
  ok('@ReadOnly POST users.search is a query; its infinite query pages by body cursor');

  // Hierarchical keys: invalidating the group prefix hits every users query.
  await queryClient.invalidateQueries({ queryKey: queryKeys.users.all, refetchType: 'none' });
  const states = queryClient.getQueryCache().findAll({ queryKey: queryKeys.users.all });
  assert.ok(states.length >= 4 && states.every((q) => q.state.isInvalidated));
  ok(`invalidateQueries(queryKeys.users.all) invalidated ${states.length} users queries`);
  scan.destroy();
  search.destroy();

  // Hooks + provider: render on the server with the user already cached, so
  // useUsersGet reads it synchronously (the same key as the factory).
  await queryClient.fetchQuery(usersGetQueryOptions(client, { params: { id: first.id } }));
  function UserName(props: { id: string }): ReactNode {
    const { data } = useUsersGet({ params: { id: props.id } }, { select: (u) => u.username });
    const { isIdle } = useUsersCreate();
    return createElement('span', null, `${data ?? 'loading'}:${isIdle ? 'idle' : 'busy'}`);
  }
  const html = renderToString(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(CovenixClientProvider, { client }, createElement(UserName, { id: first.id })),
    ),
  );
  assert.ok(html.includes(`${prefix}1:idle`), html);
  ok('useUsersGet (with select) + useUsersCreate render under CovenixClientProvider');

  assert.throws(
    () =>
      renderToString(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(UserName, { id: first.id }),
        ),
      ),
    /CovenixClientProvider/,
  );
  ok('hooks without a CovenixClientProvider throw');

  queryClient.clear();
  console.log('hooks exercised the live server successfully');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exit(1);
});
