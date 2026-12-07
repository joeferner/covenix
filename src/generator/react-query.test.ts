import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ts from 'typescript';
import {
  Body,
  Get,
  Paginate,
  Params,
  Post,
  Query,
  ReadOnly,
  Returns,
  ReturnsFile,
  ReturnsProblem,
  Route,
  Sse,
  Tags,
} from '../decorators.js';
import { generateContract, type ContractOperation } from '../contract.js';
import { generateTypeScriptClient } from './contract-client.js';
import { generateReactQueryClient } from './react-query.js';

const Item = z.object({ id: z.string(), name: z.string() }).meta({ id: 'Item' });
const Page = z
  .object({ items: z.array(Item), meta: z.object({ next: z.string().nullable() }) })
  .meta({ id: 'ItemPage' });

@Route('items')
@Tags('Items')
class ItemsController {
  @Get('scan')
  @Query(z.object({ cursor: z.string().optional(), owner: z.string() }))
  @Returns(200, Page)
  @Paginate({ param: 'cursor', next: 'meta.next' })
  public scan(): unknown {
    return null;
  }

  @Post('search')
  @ReadOnly()
  @Body(z.object({ text: z.string(), after: z.string().optional() }))
  @Returns(200, Page)
  @Paginate({ param: 'after', next: ['meta', 'next'] })
  public search(): unknown {
    return null;
  }

  @Get('sscan')
  @Query(z.object({ cursor: z.string().optional() }))
  @Returns(200, z.object({ items: z.array(Item), cursor: z.string() }))
  @Paginate({ param: 'cursor', next: 'cursor', end: ['0', ''] })
  public sscan(): unknown {
    return null;
  }

  @Get('feed')
  @Query(z.object({ after: z.string().optional() }))
  @Returns(200, z.object({ items: z.array(Item), last: z.string(), hasMore: z.boolean() }))
  @Paginate({ param: 'after', next: 'last', more: 'hasMore' })
  public feed(): unknown {
    return null;
  }

  @Get('offset')
  @Query(z.object({ start: z.coerce.number().optional() }))
  @Returns(200, z.object({ items: z.array(Item), total: z.number() }))
  @Paginate({ param: 'start' })
  public offset(): unknown {
    return null;
  }

  @Get('{id}')
  @Params(z.object({ id: z.string() }))
  @Returns(200, Item)
  @ReturnsProblem(404)
  public get(): unknown {
    return null;
  }

  @Get()
  @Returns(200, z.array(Item))
  public list(): unknown {
    return null;
  }

  @Post()
  @Body(z.object({ name: z.string() }))
  @Returns(201, Item)
  @ReturnsProblem(422)
  public create(): unknown {
    return null;
  }

  @Post('reindex')
  @Returns(204)
  public reindex(): unknown {
    return null;
  }

  @Get('events')
  @Sse(z.object({ tick: z.number() }))
  public events(): unknown {
    return null;
  }

  @Get('{id}/export')
  @Params(z.object({ id: z.string() }))
  @ReturnsFile(200, { contentType: 'text/csv' })
  public download(): unknown {
    return null;
  }
}

/** An untagged controller: its operations sit at the client root. */
@Route('ping')
class PingController {
  @Get()
  @Returns(200, z.object({ pong: z.boolean() }))
  public ping(): unknown {
    return null;
  }
}

const contract = generateContract([ItemsController, PingController]);
const hooks = generateReactQueryClient(contract);

describe('contract — @ReadOnly and @Paginate', () => {
  const op = (id: string): ContractOperation | undefined =>
    contract.operations.find((o) => o.operationId === id);

  it('records a read-only POST and a query/body cursor with its next path', () => {
    expect(op('search')).toMatchObject({
      readOnly: true,
      paginate: { param: 'after', in: 'body', next: ['meta', 'next'] },
    });
    expect(op('scan')?.paginate).toEqual({ param: 'cursor', in: 'query', next: ['meta', 'next'] });
    expect(op('scan')?.readOnly).toBeUndefined();
    expect(op('create')?.readOnly).toBeUndefined();
  });

  it('omits readOnly on a GET (already read-only)', () => {
    @Route('r')
    class C {
      @Get()
      @ReadOnly()
      @Returns(200, z.string())
      public a(): unknown {
        return null;
      }
    }
    expect(generateContract([C]).operations[0]?.readOnly).toBeUndefined();
  });

  const paged = (query: z.ZodObject, next: string): (() => unknown) => {
    @Route('p')
    class C {
      @Get()
      @Query(query)
      @Returns(200, z.object({ next: z.string().nullable() }))
      @Paginate({ param: 'cursor', next })
      public a(): unknown {
        return null;
      }
    }
    return () => generateContract([C]);
  };

  it('throws when the cursor is not a query/body field', () => {
    expect(paged(z.object({ page: z.string().optional() }), 'next')).toThrow(
      /param 'cursor' is not a field/,
    );
  });

  it('throws when the cursor is required', () => {
    expect(paged(z.object({ cursor: z.string() }), 'next')).toThrow(/must be optional/);
  });

  it('throws when the next path is not in the success response', () => {
    expect(paged(z.object({ cursor: z.string().optional() }), 'nope')).toThrow(
      /next path 'nope' is not a field/,
    );
  });

  it('records end values, a more flag, and paging without next', () => {
    expect(op('sscan')?.paginate).toEqual({
      param: 'cursor',
      in: 'query',
      next: ['cursor'],
      end: ['0', ''],
    });
    expect(op('feed')?.paginate).toMatchObject({ next: ['last'], more: ['hasMore'] });
    expect(op('offset')?.paginate).toEqual({ param: 'start', in: 'query' });
  });

  const withResponse = (
    response: z.ZodObject,
    options: Parameters<typeof Paginate>[0],
  ): (() => unknown) => {
    @Route('p')
    class C {
      @Get()
      @Query(z.object({ cursor: z.string().optional() }))
      @Returns(200, response)
      @Paginate(options)
      public a(): unknown {
        return null;
      }
    }
    return () => generateContract([C]);
  };

  it('throws when an end value is not a valid next value', () => {
    expect(
      withResponse(z.object({ next: z.string() }), { param: 'cursor', next: 'next', end: 0 }),
    ).toThrow(/end value 0 is not a valid value of next 'next'/);
  });

  it('throws when the more path is missing or not a boolean', () => {
    const response = z.object({ next: z.string(), more: z.string() });
    expect(withResponse(response, { param: 'cursor', next: 'next', more: 'nope' })).toThrow(
      /more path 'nope' is not a field/,
    );
    expect(withResponse(response, { param: 'cursor', next: 'next', more: 'more' })).toThrow(
      /must be a boolean field/,
    );
  });

  it('rejects end or more without next at decoration time', () => {
    expect(() => Paginate({ param: 'cursor', end: '0' })).toThrow(/need a next path/);
    expect(() => Paginate({ param: 'cursor', more: 'hasMore' })).toThrow(/need a next path/);
  });

  it('rejects an empty next path at decoration time', () => {
    expect(() => Paginate({ param: 'cursor', next: '' })).toThrow(/non-empty/);
  });
});

describe('generateReactQueryClient — named @Query schemas (#94)', () => {
  @Route('values')
  @Tags('Values')
  class ValuesController {
    @Get('set')
    @Query(z.object({ key: z.string(), cursor: z.string().optional() }).meta({ id: 'KeyRef' }))
    @Returns(200, z.object({ members: z.array(z.string()), cursor: z.string() }))
    @Paginate({ param: 'cursor', next: 'cursor', end: '0' })
    public getSet(): unknown {
      return null;
    }
  }
  const named = generateReactQueryClient(generateContract([ValuesController]));

  it('requires args (and the page args query) for a named query with a required field', () => {
    expect(named).toContain(
      'export function useValuesGetSet<TData = ValuesGetSetData>(args: ValuesGetSetArgs,',
    );
    expect(named).toContain('  args: ValuesGetSetPageArgs,\n');
    expect(named).toContain('  query: Omit<NonNullable<ValuesGetSetArgs["query"]>, "cursor">;');
  });
});

describe('generateReactQueryClient — output', () => {
  it('imports the base client and @tanstack/react-query, never covenix', () => {
    expect(hooks).toContain(`import type { Client, ClientError } from "./api.gen.js";`);
    expect(hooks).toContain(`} from '@tanstack/react-query';`);
    expect(hooks).not.toMatch(/from ['"]covenix['"]/);
    expect(generateReactQueryClient(contract, { clientImport: '../client.js' })).toContain(
      `from "../client.js";`,
    );
  });

  it('binds GET and @ReadOnly operations as queries, the rest as mutations', () => {
    expect(hooks).toContain('export function itemsGetQueryOptions<');
    expect(hooks).toContain('export function useItemsGet<');
    expect(hooks).toContain('export function itemsSearchQueryOptions<');
    expect(hooks).toContain('export function itemsCreateMutationOptions<');
    expect(hooks).toContain('export function useItemsCreate<');
    expect(hooks).not.toContain('itemsSearchMutationOptions');
    expect(hooks).not.toContain('itemsCreateQueryOptions');
  });

  it('emits infinite queries only for @Paginate operations', () => {
    expect(hooks).toContain('export function itemsScanInfiniteQueryOptions<');
    expect(hooks).toContain('export function useItemsSearchInfinite<');
    expect(hooks).not.toContain('itemsGetInfiniteQueryOptions');
    expect(hooks).toContain('getNextPageParam: (lastPage) => lastPage.meta?.next ?? undefined,');
  });

  it('stops paging at end values and when the more flag is not true', () => {
    expect(hooks).toContain(
      'return next === undefined || next === null || next === "0" || next === "" ? undefined : next;',
    );
    expect(hooks).toContain('if (lastPage.hasMore !== true) return undefined;');
  });

  it('applies options after the generated paging, so apps can override it', () => {
    const body = hooks.slice(hooks.indexOf('export function itemsSscanInfiniteQueryOptions'));
    const order = ['initialPageParam: undefined', 'getNextPageParam:', '...options', 'queryKey:'];
    const at = order.map((text) => body.indexOf(text));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('requires getNextPageParam when @Paginate has no next', () => {
    expect(hooks).toContain(
      '  args: ItemsOffsetPageArgs | undefined,\n  options: InfiniteQueryHookOptionsWithNext<',
    );
    const body = hooks.slice(
      hooks.indexOf('export function itemsOffsetInfiniteQueryOptions'),
      hooks.indexOf('export function useItemsOffsetInfinite'),
    );
    expect(body).not.toContain('getNextPageParam:');
  });

  it('skips SSE and file-download operations', () => {
    expect(hooks).not.toMatch(/itemsEvents|itemsDownload/);
  });

  it('emits hierarchical query keys, root operations at the top level', () => {
    expect(hooks).toContain('all: ["items"] as const,');
    expect(hooks).toContain('["items", "get", keyArgs(args)] as const');
    expect(hooks).toContain('["items", "scan", keyArgs(args), "infinite"] as const');
    expect(hooks).toMatch(/^ {2}ping: \(args\?: PingArgs\) =>/m);
    // Mutations get no query key factory.
    expect(hooks).not.toMatch(/^ {4}create: /m);
  });
});

// Writes files to a scratch dir inside the repo (tmp/ is git-ignored), so the
// generated modules resolve `react` and `@tanstack/react-query` from node_modules.
const tmpRoot = join(process.cwd(), 'tmp');
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function scratch(files: Record<string, string>): string {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(join(tmpRoot, 'covenix-rq-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const STRICT_OPTIONS: ts.CompilerOptions = {
  strict: true,
  exactOptionalPropertyTypes: true,
  erasableSyntaxOnly: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  types: [],
  noEmit: true,
  // Library .d.ts files aren't ours to check, and skipping them keeps this fast.
  skipLibCheck: true,
};

/** A full type-check of react-query's types takes a few seconds on slow CI runners. */
const COMPILE_TIMEOUT = 60_000;

/** Consumer code: compiles only if the bindings are typed as intended. */
const CONSUMER = `import { QueryClient } from '@tanstack/react-query';
import { createClient, CovenixClientError } from './api.gen.js';
import { itemsGetQueryOptions, itemsOffsetInfiniteQueryOptions, itemsScanInfiniteQueryOptions, itemsSscanInfiniteQueryOptions, queryKeys, type ItemsGetError } from './api.hooks.gen.js';

const client = createClient({ baseUrl: 'http://x' });
const qc = new QueryClient();
export async function run(): Promise<string> {
  const item = await qc.fetchQuery(itemsGetQueryOptions(client, { params: { id: '1' } }));
  const cached = qc.getQueryData(queryKeys.items.get({ params: { id: '1' } }));
  const pages = await qc.fetchInfiniteQuery(itemsScanInfiniteQueryOptions(client, { query: { owner: 'o' } }));
  const next: string | null = pages.pages[0]!.meta.next;
  // @ts-expect-error owner is required in the scan query
  itemsScanInfiniteQueryOptions(client, {});
  const offset = await qc.fetchInfiniteQuery(
    itemsOffsetInfiniteQueryOptions(client, undefined, {
      initialPageParam: 0,
      getNextPageParam: (last, all) => {
        const seen = all.reduce((n, p) => n + p.items.length, 0);
        return seen < last.total ? seen : undefined;
      },
    }),
  );
  // @ts-expect-error getNextPageParam is required without a next path
  itemsOffsetInfiniteQueryOptions(client, undefined, {});
  itemsSscanInfiniteQueryOptions(client, undefined, { getNextPageParam: () => undefined });
  return item.name + (cached?.name ?? '') + next + offset.pages.length;
}
export function describeError(error: ItemsGetError): string {
  if (error instanceof CovenixClientError) {
    if (error.is(404)) return error.body.title;
    // @ts-expect-error 500 is not a declared status of items.get
    error.is(500);
    return String(error.status);
  }
  return error.message;
}
`;

describe('generateReactQueryClient — type-checks under strict mode', () => {
  it(
    'compiles with the base client, react-query and consumer code with zero diagnostics',
    () => {
      const dir = scratch({
        'api.gen.ts': generateTypeScriptClient(contract),
        'api.hooks.gen.ts': hooks,
        'consumer.ts': CONSUMER,
      });
      const program = ts.createProgram([join(dir, 'consumer.ts')], STRICT_OPTIONS);
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(diagnostics).toEqual([]);
    },
    COMPILE_TIMEOUT,
  );

  it(
    'also compiles on top of the validating client',
    () => {
      const dir = scratch({
        'api.gen.ts': generateTypeScriptClient(contract, { validate: 'zod' }),
        'api.hooks.gen.ts': hooks,
      });
      const program = ts.createProgram([join(dir, 'api.hooks.gen.ts')], STRICT_OPTIONS);
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(diagnostics).toEqual([]);
    },
    COMPILE_TIMEOUT,
  );
});

describe('base client runtime — error.is() and per-call signal', () => {
  it('narrows by status at runtime and forwards the AbortSignal to fetch', async () => {
    const js = ts.transpileModule(generateTypeScriptClient(contract), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    const dir = scratch({ 'client.mjs': js });
    const mod = (await import(pathToFileURL(join(dir, 'client.mjs')).href)) as {
      createClient: (opts: unknown) => {
        items: { get: (args: unknown) => Promise<unknown> };
      };
      CovenixClientError: new (...a: unknown[]) => Error & { is(s: number): boolean };
    };
    const seen: (AbortSignal | null | undefined)[] = [];
    const api = mod.createClient({
      baseUrl: 'http://x',
      fetch: (_url: string, init: RequestInit) => {
        seen.push(init.signal);
        return Promise.resolve(
          new Response(JSON.stringify({ title: 'Not Found', status: 404 }), {
            status: 404,
            headers: { 'content-type': 'application/problem+json' },
          }),
        );
      },
    });
    const controller = new AbortController();
    const err = await api.items
      .get({ params: { id: '1' }, signal: controller.signal })
      .catch((e: unknown) => e);
    expect(seen[0]).toBe(controller.signal);
    expect(err).toBeInstanceOf(mod.CovenixClientError);
    const error = err as InstanceType<typeof mod.CovenixClientError>;
    expect(error.is(404)).toBe(true);
    expect(error.is(422)).toBe(false);
  });
});
