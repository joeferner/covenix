import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ts from 'typescript';
import {
  Body,
  Deprecated,
  Description,
  Get,
  Params,
  Post,
  Query,
  Returns,
  ReturnsFile,
  ReturnsProblem,
  Route,
  Sse,
  Summary,
  Tags,
} from '../decorators.js';
import { BodyParam } from '../parameters.js';
import { generateContract } from '../contract.js';
import { generateTypeScriptClient } from './contract-client.js';

const User = z.object({ id: z.uuid(), name: z.string() }).meta({ id: 'User' });
const CreateUser = z.object({ name: z.string() }).meta({ id: 'CreateUser' });
const ApiError = z.object({ message: z.string() }).meta({ id: 'ApiError' });

@Route('users')
@Tags('Users')
class UsersController {
  @Get('{id}')
  @Params(z.object({ id: z.uuid() }))
  @Returns(200, User)
  @Returns(404, ApiError)
  public get(): unknown {
    return null;
  }

  @Post()
  @Body(CreateUser)
  @Returns(201, User)
  public create(): unknown {
    return null;
  }

  @Post('{id}/avatar')
  @Params(z.object({ id: z.uuid() }))
  @Body(z.object({ avatar: z.file(), caption: z.string().optional() }))
  @Returns(200, z.object({ ok: z.boolean() }))
  public upload(): unknown {
    return null;
  }

  @Get('events')
  @Sse(z.object({ tick: z.number() }))
  public async *events(): AsyncGenerator<never> {
    // empty stream
  }

  @Get('{id}/file')
  @Params(z.object({ id: z.uuid() }))
  @ReturnsFile(200, { contentType: 'application/octet-stream' })
  @Returns(404, ApiError)
  public download(): unknown {
    return null;
  }
}

const contract = generateContract([UsersController], { title: 'Test', version: '1.0.0' });
const client = generateTypeScriptClient(contract);

describe('generateTypeScriptClient — output', () => {
  it('reconstructs named schemas as interfaces', () => {
    expect(client).toContain('export interface User {\n  id: string;\n  name: string;\n}');
    expect(client).toContain('export interface CreateUser {\n  name: string;\n}');
  });

  it('groups operations by tag', () => {
    expect(client).toMatch(/export interface Client \{[\s\S]*users: \{/);
  });

  it('emits a throwing call signature plus a .raw discriminated union', () => {
    // Default form returns the success body…
    expect(client).toContain(
      '(args: { params: { id: string }; headers?: Record<string, string> | undefined; signal?: AbortSignal | undefined }): Promise<User>;',
    );
    // …and .raw returns the per-status union, each arm exposing response headers.
    expect(client).toContain(
      'Promise<{ status: 200; body: User; headers: Headers } | { status: 404; body: ApiError; headers: Headers }>',
    );
  });

  it('types multipart bodies with File | Blob', () => {
    expect(client).toContain('body: { avatar: File | Blob; caption?: string | undefined }');
  });

  it('types SSE responses as an async iterable and marks the spec as a stream', () => {
    expect(client).toContain('Promise<AsyncIterable<{ tick: number }>>');
    expect(client).toContain('stream: true');
  });

  it('renders z.date() as string in the default client (revival is opt-in via validate)', () => {
    @Route('cal')
    class CalController {
      @Post('events')
      @Body(z.object({ when: z.date() }))
      @Returns(200, z.object({ id: z.string(), when: z.date() }))
      public make(): unknown {
        return null;
      }
    }
    const generated = generateTypeScriptClient(generateContract([CalController]));
    expect(generated).toContain('id: string; when: string'); // response body
    expect(generated).toContain('body: { when: string }'); // request body
    expect(generated).not.toContain(': Date'); // never typed as a real Date
  });

  it('inlines the runtime so the module has no imports', () => {
    expect(client).not.toMatch(/^\s*import\s/m);
    expect(client).toContain('export class CovenixClientError');
    expect(client).toContain('export function createClient');
  });

  it('starts with lint-disable pragmas (it is generated, not hand-edited)', () => {
    expect(client.startsWith('/* tslint:disable */\n/* eslint-disable */\n')).toBe(true);
  });
});

describe('generateTypeScriptClient — JSDoc from descriptions', () => {
  it('documents interfaces, fields, and methods', () => {
    const Widget = z
      .object({
        id: z.string(),
        label: z.string().describe('Human-readable label.'),
      })
      .meta({ id: 'Widget', description: 'A widget.' });

    @Route('widgets')
    @Tags('Widgets')
    class WidgetsController {
      @Get('{id}')
      @Summary('Fetch a widget')
      @Description('Returns a single widget by id.')
      @Deprecated()
      @Params(z.object({ id: z.string() }))
      @Returns(200, Widget)
      public get(): unknown {
        return null;
      }
    }
    const generated = generateTypeScriptClient(generateContract([WidgetsController]));
    // Interface-level JSDoc (from .meta({ description })).
    expect(generated).toContain('/** A widget. */\nexport interface Widget');
    // Field-level JSDoc (from .describe()).
    expect(generated).toContain('/** Human-readable label. */');
    // Method JSDoc combines summary + description + @deprecated.
    expect(generated).toMatch(
      /\/\*\*\n\s+\* Fetch a widget\n\s+\*\n\s+\* Returns a single widget by id\.\n\s+\*\n\s+\* @deprecated\n\s+\*\/\n\s+get:/,
    );
  });
});

/**
 * The strictest settings a consumer may compile the client with:
 * `exactOptionalPropertyTypes` (#83) and `erasableSyntaxOnly` (#84) on top of `strict`.
 */
const STRICT_OPTIONS: ts.CompilerOptions = {
  strict: true,
  exactOptionalPropertyTypes: true,
  erasableSyntaxOnly: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  noEmit: true,
  skipLibCheck: true,
};

describe('generateTypeScriptClient — type-checks under strict mode', () => {
  it('produces a client module with zero compiler diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'covenix-client-'));
    const file = join(dir, 'api.gen.ts');
    writeFileSync(file, client);
    try {
      const program = ts.createProgram([file], STRICT_OPTIONS);
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(diagnostics).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Runtime behavior: transpile the generated module to JS, import it, and
// exercise it with a fake fetch (the standalone client has no imports to resolve).
interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface TestClient {
  users: {
    get: {
      (args: { params: { id: string } }): Promise<{ id: string; name: string }>;
      raw(args: {
        params: { id: string };
      }): Promise<{ status: number; body: unknown; headers: Headers }>;
    };
    create(args: { body: { name: string } }): Promise<{ id: string; name: string }>;
    upload(args: { params: { id: string }; body: { avatar: Blob } }): Promise<{ ok: boolean }>;
    events(): Promise<AsyncIterable<{ tick: number }>>;
    download(args: { params: { id: string }; headers?: Record<string, string> }): Promise<Blob>;
  };
}

const tmpDirs: string[] = [];
afterAll(() => tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Transpiles the generated client, imports it, and wires the given fake fetch. */
async function instantiate(
  fakeFetch: (url: string, init: RequestInit) => Promise<Response>,
): Promise<TestClient> {
  const js = ts.transpileModule(client, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const dir = mkdtempSync(join(tmpdir(), 'covenix-client-rt-'));
  tmpDirs.push(dir);
  const file = join(dir, `client-${tmpDirs.length}.mjs`);
  writeFileSync(file, js);
  const mod = (await import(pathToFileURL(file).href)) as {
    createClient: (opts: unknown) => TestClient;
  };
  return mod.createClient({ baseUrl: 'https://api.test', fetch: fakeFetch });
}

async function loadClient(
  responder: (call: FetchCall) => { status: number; body: unknown },
): Promise<{ api: TestClient; calls: FetchCall[] }> {
  const calls: FetchCall[] = [];
  const api = await instantiate((url, init) => {
    const headers = init.headers as Record<string, string>;
    const call: FetchCall = { url, method: init.method ?? 'GET', headers, body: init.body };
    calls.push(call);
    const { status, body } = responder(call);
    return Promise.resolve(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
  return { api, calls };
}

/** A fake `text/event-stream` response that emits the given SSE frames then ends. */
function sseResponse(frames: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      const encoder = new TextEncoder();
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('generated client — runtime behavior', () => {
  it('builds the URL with path params and returns the parsed success body', async () => {
    const { api, calls } = await loadClient(() => ({
      status: 200,
      body: { id: 'abc', name: 'Ada' },
    }));
    const user = await api.users.get({ params: { id: 'abc' } });
    expect(user).toEqual({ id: 'abc', name: 'Ada' });
    expect(calls[0]?.url).toBe('https://api.test/users/abc');
    expect(calls[0]?.method).toBe('GET');
  });

  it('sends a JSON body for non-multipart mutations', async () => {
    const { api, calls } = await loadClient(() => ({ status: 201, body: { id: '1', name: 'Bo' } }));
    await api.users.create({ body: { name: 'Bo' } });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['content-type']).toBe('application/json');
    expect(calls[0]?.body).toBe(JSON.stringify({ name: 'Bo' }));
  });

  it('sends FormData (not JSON) for a multipart body', async () => {
    const { api, calls } = await loadClient(() => ({ status: 200, body: { ok: true } }));
    await api.users.upload({
      params: { id: 'x' },
      body: { avatar: new Blob(['hi'], { type: 'text/plain' }) },
    });
    expect(calls[0]?.body).toBeInstanceOf(FormData);
    expect(calls[0]?.headers['content-type']).toBeUndefined(); // boundary set by runtime
  });

  it('throws CovenixClientError carrying status + parsed body on non-2xx', async () => {
    const { api } = await loadClient(() => ({ status: 404, body: { message: 'nope' } }));
    await expect(api.users.get({ params: { id: 'missing' } })).rejects.toMatchObject({
      name: 'CovenixClientError',
      status: 404,
      body: { message: 'nope' },
    });
  });

  it('returns a Blob for a binary/file response (and forwards a Range header)', async () => {
    const calls: FetchCall[] = [];
    const api = await instantiate((url, init) => {
      const headers = init.headers as Record<string, string>;
      calls.push({ url, method: init.method ?? 'GET', headers, body: init.body });
      return Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 206,
          headers: { 'content-type': 'application/octet-stream' },
        }),
      );
    });
    const blob = await api.users.download({ params: { id: 'x' }, headers: { Range: 'bytes=0-2' } });
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBe(3);
    expect(calls[0]?.headers['Range']).toBe('bytes=0-2');
  });

  it('consumes an SSE response as an async iterable of parsed events', async () => {
    const api = await instantiate(() =>
      Promise.resolve(
        sseResponse([': keep-alive\n\n', 'data: {"tick":1}\n\n', 'data: {"tick":2}\n\n']),
      ),
    );
    const ticks: { tick: number }[] = [];
    for await (const event of await api.users.events()) {
      ticks.push(event);
    }
    expect(ticks).toEqual([{ tick: 1 }, { tick: 2 }]); // comment frame skipped
  });

  it('.raw returns the { status, body, headers } envelope instead of throwing', async () => {
    const { api } = await loadClient(() => ({ status: 404, body: { message: 'nope' } }));
    const res = await api.users.get.raw({ params: { id: 'missing' } });
    expect(res).toMatchObject({ status: 404, body: { message: 'nope' } });
    // `.raw()` surfaces response headers as a standard Headers object.
    expect(res.headers).toBeInstanceOf(Headers);
    expect(res.headers.get('content-type')).toContain('json');
  });
});

// ---------------------------------------------------------------------------
// Validating client ({ validate: 'zod' })
// ---------------------------------------------------------------------------

const Visit = z.object({ id: z.string(), at: z.date() }).meta({ id: 'Visit' });

@Route('visits')
@Tags('Visits')
class VisitsController {
  @Get('{id}')
  @Params(z.object({ id: z.string() }))
  @Returns(200, Visit)
  public get(): unknown {
    return null;
  }

  @Post()
  @Body(z.object({ name: z.string().min(3) }))
  @Returns(201, Visit)
  public create(): unknown {
    return null;
  }
}

const vContract = generateContract([VisitsController], { title: 'Test', version: '1.0.0' });
const vClient = generateTypeScriptClient(vContract, { validate: 'zod' });

describe("generateTypeScriptClient — validating ({ validate: 'zod' }) output", () => {
  it('imports zod and emits a validator const per named schema', () => {
    expect(vClient).toContain("import { z } from 'zod';");
    expect(vClient).toContain('const Visit$schema: z.ZodType<Visit> = z.object({');
  });

  it('revives z.date() as a real Date (typed Date, parsed with z.coerce.date)', () => {
    expect(vClient).toContain('at: Date'); // interface field
    expect(vClient).toContain('z.coerce.date()'); // validator
    expect(vClient).not.toContain('at: string');
  });

  it('wires request-input and response validators into the operation specs', () => {
    expect(vClient).toContain('responses: { 200: z.lazy(() => Visit$schema) }'); // response
    expect(vClient).toContain('body: z.object({ name: z.string().min(3) })'); // request body
    expect(vClient).toContain('export class CovenixClientValidationError');
  });
});

/** A validating client typed loosely for the runtime tests. */
interface VClient {
  visits: {
    get(args: { params: { id: string } }): Promise<{ id: string; at: Date }>;
    create(args: { body: { name: string } }): Promise<{ id: string; at: Date }>;
  };
}

/**
 * Transpiles + imports the validating client. Written inside the repo so its
 * `import { z } from 'zod'` resolves to the project's node_modules.
 */
async function instantiateValidating<T = VClient>(
  fakeFetch: (url: string, init: RequestInit) => Promise<Response>,
  source: string = vClient,
): Promise<T> {
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const dir = mkdtempSync(join(process.cwd(), 'covenix-vclient-'));
  tmpDirs.push(dir);
  const file = join(dir, 'client.mjs');
  writeFileSync(file, js);
  const mod = (await import(pathToFileURL(file).href)) as {
    createClient: (opts: unknown) => T;
  };
  return mod.createClient({ baseUrl: 'https://api.test', fetch: fakeFetch });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe("generateTypeScriptClient — validating ({ validate: 'zod' }) runtime", () => {
  it('parses a valid response and revives z.date() into a real Date', async () => {
    const api = await instantiateValidating(() =>
      Promise.resolve(jsonResponse(200, { id: 'v1', at: '2020-01-02T03:04:05.000Z' })),
    );
    const visit = await api.visits.get({ params: { id: 'v1' } });
    expect(visit.at).toBeInstanceOf(Date);
    expect(visit.at.toISOString()).toBe('2020-01-02T03:04:05.000Z');
  });

  it('throws CovenixClientValidationError when a response violates its schema', async () => {
    const api = await instantiateValidating(() => Promise.resolve(jsonResponse(200, { id: 'v1' }))); // missing `at`
    await expect(api.visits.get({ params: { id: 'v1' } })).rejects.toMatchObject({
      name: 'CovenixClientValidationError',
      phase: 'response',
    });
  });

  it('validates request inputs before sending (no fetch on failure)', async () => {
    let fetched = false;
    const api = await instantiateValidating(() => {
      fetched = true;
      return Promise.resolve(jsonResponse(201, { id: 'v1', at: '2020-01-02T03:04:05.000Z' }));
    });
    await expect(api.visits.create({ body: { name: 'ab' } })).rejects.toMatchObject({
      name: 'CovenixClientValidationError',
      phase: 'request',
    });
    expect(fetched).toBe(false);
  });
});

@Route('pages')
class PagesController {
  @Get()
  @Query(z.object({ start: z.coerce.number().int().min(0) }))
  @Returns(
    200,
    z
      .object({ total: z.int(), step: z.number().multipleOf(0.5).gt(0).lt(10) })
      .meta({ id: 'Page' }),
  )
  public list(): unknown {
    return null;
  }
}

describe('validating client — integer / multipleOf / exclusive-bound constraints', () => {
  const source = generateTypeScriptClient(generateContract([PagesController]), { validate: 'zod' });

  interface PagesClient {
    list(args: { query: { start: number } }): Promise<unknown>;
  }

  it('emits .int(), .multipleOf(), .gt() and .lt()', () => {
    expect(source).toContain('query: z.object({ start: z.number().int().min(0) })');
    expect(source).toContain('total: z.number().int()');
    expect(source).toContain('step: z.number().gt(0).lt(10).multipleOf(0.5)');
  });

  it('rejects a non-integer request input before sending', async () => {
    let fetched = false;
    const api = await instantiateValidating<PagesClient>(() => {
      fetched = true;
      return Promise.resolve(jsonResponse(200, { total: 1, step: 0.5 }));
    }, source);
    await expect(api.list({ query: { start: 1.5 } })).rejects.toMatchObject({
      name: 'CovenixClientValidationError',
      phase: 'request',
    });
    expect(fetched).toBe(false);
  });

  it('rejects a non-integer response value', async () => {
    const api = await instantiateValidating<PagesClient>(
      () => Promise.resolve(jsonResponse(200, { total: 1.5, step: 0.5 })),
      source,
    );
    await expect(api.list({ query: { start: 0 } })).rejects.toMatchObject({
      name: 'CovenixClientValidationError',
      phase: 'response',
    });
  });

  it('accepts valid integers and multiples', async () => {
    const api = await instantiateValidating<PagesClient>(
      () => Promise.resolve(jsonResponse(200, { total: 3, step: 2.5 })),
      source,
    );
    await expect(api.list({ query: { start: 0 } })).resolves.toEqual({ total: 3, step: 2.5 });
  });
});

// --- Request inputs use input types (#39): a field with a .default() is
// optional for the caller; responses keep the output type.

/** Strict-mode diagnostics for a generated (types-only) client plus usage code. */
function strictDiagnostics(source: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'covenix-client-io-'));
  tmpDirs.push(dir);
  const file = join(dir, 'api.gen.ts');
  writeFileSync(file, source);
  const program = ts.createProgram([file], STRICT_OPTIONS);
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

describe('generateTypeScriptClient — input types for request defaults', () => {
  // The example from the issue, verbatim.
  const KeyRef = z
    .object({
      connectionId: z.string(),
      key: z.string(),
      keyEncoding: z.enum(['utf8', 'base64']).default('utf8'),
    })
    .meta({ id: 'KeyRef' });

  class ValueController {
    @Post('read')
    @Body(KeyRef)
    @Returns(200, z.string())
    public read(@BodyParam() body: z.infer<typeof KeyRef>): string {
      return body.key;
    }
  }

  const contract = generateContract([ValueController]);
  const source = generateTypeScriptClient(contract);

  it('keeps the default in the contract', () => {
    expect(contract.schemas['KeyRef']).toMatchObject({
      kind: 'object',
      properties: {
        keyEncoding: { schema: { kind: 'enum', values: ['utf8', 'base64'] }, default: 'utf8' },
      },
    });
  });

  it('emits a KeyRefInput where the defaulted field is optional, and uses it for the body', () => {
    expect(source).toContain(
      'export interface KeyRef {\n  connectionId: string;\n  key: string;\n  keyEncoding: "utf8" | "base64";\n}',
    );
    expect(source).toContain(
      'export interface KeyRefInput {\n  connectionId: string;\n  key: string;\n  keyEncoding?: "utf8" | "base64" | undefined;\n}',
    );
    expect(source).toContain('read: { (args: { body: KeyRefInput; headers?');
  });

  it('type-checks a call that omits the defaulted field', () => {
    const usage = `
declare const api: Client;
void api.read({ body: { connectionId: 'c', key: 'k' } });
void api.read({ body: { connectionId: 'c', key: 'k', keyEncoding: 'base64' } });
`;
    expect(strictDiagnostics(source + usage)).toEqual([]);
  });

  it('the validating client accepts a body without the field and applies the default', async () => {
    const vSource = generateTypeScriptClient(contract, { validate: 'zod' });
    let sent: unknown;
    const api = await instantiateValidating<{ read(args: { body: unknown }): Promise<string> }>(
      (_url, init) => {
        sent = JSON.parse(init.body as string);
        return Promise.resolve(jsonResponse(200, 'value'));
      },
      vSource,
    );
    await expect(api.read({ body: { connectionId: 'c', key: 'k' } })).resolves.toBe('value');
    expect(sent).toEqual({ connectionId: 'c', key: 'k', keyEncoding: 'utf8' });
  });
});

describe('generateTypeScriptClient — a schema used in both request and response', () => {
  const Encoding = z.enum(['utf8', 'base64']).meta({ id: 'Encoding' });
  const KeyRef = z
    .object({ key: z.string(), keyEncoding: Encoding.default('utf8') })
    .meta({ id: 'KeyRef' });
  const KeyRefList = z.object({ items: z.array(KeyRef) }).meta({ id: 'KeyRefList' });
  // Has a default but only ever appears in responses: no input variant.
  const Stats = z.object({ count: z.number().default(0) }).meta({ id: 'Stats' });

  class KeysController {
    @Post('echo')
    @Body(KeyRef)
    @Returns(200, KeyRef)
    public echo(): unknown {
      return null;
    }

    @Post('bulk')
    @Body(KeyRefList)
    @Returns(200, KeyRefList)
    public bulk(): unknown {
      return null;
    }

    @Get('stats')
    @Returns(200, Stats)
    public stats(): unknown {
      return null;
    }
  }

  const source = generateTypeScriptClient(generateContract([KeysController]));

  it('uses the input variant for the body and the output type for the response', () => {
    expect(source).toContain(
      'echo: { (args: { body: KeyRefInput; headers?: Record<string, string> | undefined; signal?: AbortSignal | undefined }): Promise<KeyRef>;',
    );
    expect(source).toContain('keyEncoding: Encoding;');
    expect(source).toContain('keyEncoding?: Encoding | undefined;');
  });

  it('makes a nested input variant reference the input variants of its children', () => {
    expect(source).toContain('export interface KeyRefList {\n  items: Array<KeyRef>;\n}');
    expect(source).toContain('export interface KeyRefListInput {\n  items: Array<KeyRefInput>;\n}');
    expect(source).toContain('(args: { body: KeyRefListInput; headers?');
    expect(source).toContain('Promise<KeyRefList>');
  });

  it('adds no input variant when nothing differs or the schema is never an input', () => {
    expect(source).not.toContain('EncodingInput');
    expect(source).not.toContain('StatsInput');
    expect(source).toContain('export interface Stats {\n  count: number;\n}');
  });

  it('type-checks; the response field is required, the request field optional', () => {
    const usage = `
declare const api: Client;
async function use(): Promise<Encoding> {
  const out = await api.echo({ body: { key: 'k' } });
  await api.bulk({ body: { items: [{ key: 'a' }, { key: 'b', keyEncoding: 'base64' }] } });
  return out.keyEncoding;
}
void use;
`;
    expect(strictDiagnostics(source + usage)).toEqual([]);
  });

  it('suffixes the input name when <Id>Input is already taken', () => {
    const KeyRefInput = z.object({ other: z.string() }).meta({ id: 'KeyRefInput' });
    class TakenController {
      @Post()
      @Body(KeyRef)
      @Returns(200, KeyRefInput)
      public go(): unknown {
        return null;
      }
    }
    const taken = generateTypeScriptClient(generateContract([TakenController]));
    expect(taken).toContain('export interface KeyRefInput2 {');
    expect(taken).toContain('(args: { body: KeyRefInput2; headers?');
    expect(strictDiagnostics(taken)).toEqual([]);
  });
});

describe('generated clients — JSON media types', () => {
  /** A fake response with the given body text and Content-Type. */
  function typed(status: number, body: string, contentType: string): Response {
    return new Response(body, { status, headers: { 'content-type': contentType } });
  }

  it('parses an application/problem+json error body as JSON', async () => {
    const problem = { type: 'about:blank', title: 'Not Found', status: 404 };
    const api = await instantiate(() =>
      Promise.resolve(typed(404, JSON.stringify(problem), 'application/problem+json')),
    );
    await expect(api.users.get({ params: { id: 'missing' } })).rejects.toMatchObject({
      status: 404,
      body: problem,
    });
    expect((await api.users.get.raw({ params: { id: 'missing' } })).body).toEqual(problem);
  });

  it('parses a success body with a +json media type (and parameters) as JSON', async () => {
    const api = await instantiate(() =>
      Promise.resolve(typed(200, '{"id":"a","name":"Ada"}', 'application/hal+json; charset=utf-8')),
    );
    expect(await api.users.get({ params: { id: 'a' } })).toEqual({ id: 'a', name: 'Ada' });
  });

  it('keeps non-JSON media types (even ones containing "json") as text', async () => {
    const api = await instantiate(() =>
      Promise.resolve(typed(200, '{"a":1}\n{"a":2}', 'application/x-ndjson')),
    );
    expect(await api.users.get({ params: { id: 'a' } })).toBe('{"a":1}\n{"a":2}');
  });

  it('the validating client validates a problem+json error against ReturnsProblem', async () => {
    @Route('things')
    class ThingsController {
      @Get('{id}')
      @Params(z.object({ id: z.string() }))
      @Returns(200, z.object({ id: z.string() }), { mediaType: 'application/hal+json' })
      @ReturnsProblem(404)
      public get(): unknown {
        return null;
      }
    }
    const source = generateTypeScriptClient(
      generateContract([ThingsController], { title: 'T', version: '1.0.0' }),
      { validate: 'zod' },
    );
    interface ThingsClient {
      get: {
        (args: { params: { id: string } }): Promise<{ id: string }>;
        raw(args: { params: { id: string } }): Promise<{ status: number; body: unknown }>;
      };
    }
    const problem = { type: 'about:blank', title: 'Not Found', status: 404, detail: 'gone' };
    let next = typed(404, JSON.stringify(problem), 'application/problem+json');
    const api = await instantiateValidating<ThingsClient>(() => Promise.resolve(next), source);
    expect(await api.get.raw({ params: { id: 'x' } })).toMatchObject({
      status: 404,
      body: problem,
    });

    // An invalid problem body fails validation: the error schema is enforced.
    next = typed(404, JSON.stringify({ title: 'Not Found' }), 'application/problem+json');
    await expect(api.get.raw({ params: { id: 'x' } })).rejects.toMatchObject({
      name: 'CovenixClientValidationError',
    });

    next = typed(200, '{"id":"x"}', 'application/hal+json');
    expect(await api.get({ params: { id: 'x' } })).toEqual({ id: 'x' });
  });
});

describe('generated clients — recursive z.json() (JsonValue)', () => {
  @Route('docs')
  class DocsController {
    @Post()
    @Body(z.object({ doc: z.json() }))
    @Returns(200, z.object({ doc: z.json() }))
    public save(@BodyParam() body: unknown): unknown {
      return body;
    }
  }
  const contract = generateContract([DocsController], { title: 'T', version: '1.0.0' });

  it('emits a JsonValue type alias that type-checks under strict mode', () => {
    const source = generateTypeScriptClient(contract);
    expect(source).toContain(
      'export type JsonValue = (string | number | boolean | null | Array<JsonValue> | { [key: string]: JsonValue });',
    );
    expect(strictDiagnostics(source)).toEqual([]);
  });

  it('type-checks the validating client too', () => {
    // Written inside the repo so `import { z } from 'zod'` resolves.
    const dir = mkdtempSync(join(process.cwd(), 'covenix-vclient-'));
    tmpDirs.push(dir);
    const file = join(dir, 'api.gen.ts');
    writeFileSync(file, generateTypeScriptClient(contract, { validate: 'zod' }));
    const program = ts.createProgram([file], STRICT_OPTIONS);
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(diagnostics).toEqual([]);
  });

  it('validates nested JSON at runtime', async () => {
    interface DocsClient {
      save(args: { body: { doc: unknown } }): Promise<{ doc: unknown }>;
    }
    const doc = { a: [1, 'x', null, { b: true }] };
    const api = await instantiateValidating<DocsClient>(
      () => Promise.resolve(jsonResponse(200, { doc })),
      generateTypeScriptClient(contract, { validate: 'zod' }),
    );
    await expect(api.save({ body: { doc } })).resolves.toEqual({ doc });
  });
});

describe('generated clients — strict consumer settings (#83, #84)', () => {
  const Item = z
    .object({ name: z.string(), label: z.string().optional(), size: z.number().default(1) })
    .meta({ id: 'StrictItem' });

  @Route('items')
  class ItemsController {
    @Get()
    @Query(z.object({ q: z.string().optional() }))
    @Returns(200, Item)
    public get(): unknown {
      return { name: 'a', size: 1 };
    }

    @Post()
    @Body(Item)
    @Returns(200, Item)
    public create(): unknown {
      return { name: 'a', size: 1 };
    }
  }
  const contract = generateContract([ItemsController], { title: 'T', version: '1.0.0' });

  /** Diagnostics for a client plus usage code, written inside the repo so zod resolves. */
  function diagnostics(source: string): string[] {
    const dir = mkdtempSync(join(process.cwd(), 'covenix-strict-'));
    tmpDirs.push(dir);
    const file = join(dir, 'api.gen.ts');
    writeFileSync(file, source);
    return ts
      .getPreEmitDiagnostics(ts.createProgram([file], STRICT_OPTIONS))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  }

  /** Calls that pass an explicit undefined where a field may be omitted. */
  const usage = `
const api = createClient({ baseUrl: '', headers: undefined, fetch: undefined });
export async function use(): Promise<void> {
  const item = await api.get({ query: { q: undefined }, headers: undefined });
  const label: string | undefined = item.label;
  await api.create({ body: { name: label ?? 'x', label: undefined, size: undefined } });
}
`;

  it.each(['types', 'zod'] as const)(
    'compiles the %s client with exactOptionalPropertyTypes and erasableSyntaxOnly',
    (validate) => {
      const source = generateTypeScriptClient(contract, validate === 'zod' ? { validate } : {});
      expect(source).toContain('label?: string | undefined;');
      expect(diagnostics(source + usage)).toEqual([]);
    },
  );

  it.each(['types', 'zod'] as const)(
    'emits the %s client in erasable syntax, so Node type stripping can run it',
    (validate) => {
      const source = generateTypeScriptClient(contract, validate === 'zod' ? { validate } : {});
      expect(() => stripTypeScriptTypes(source)).not.toThrow();
    },
  );
});

describe('generated clients — named @Query schemas (#94)', () => {
  @Route('items')
  @Tags('Items')
  class ItemsController {
    @Get('unnamed')
    @Query(z.object({ id: z.string() }))
    @Returns(200, z.object({}))
    public unnamed(): unknown {
      return null;
    }

    @Get('named')
    @Query(z.object({ id: z.string() }).meta({ id: 'ItemQuery' }))
    @Returns(200, z.object({}))
    public named(): unknown {
      return null;
    }

    @Get('optional')
    @Query(z.object({ id: z.string().optional() }).meta({ id: 'OptionalQuery' }))
    @Returns(200, z.object({}))
    public optional(): unknown {
      return null;
    }

    @Get('defaulted')
    @Query(z.object({ page: z.number().default(1) }).meta({ id: 'DefaultedQuery' }))
    @Returns(200, z.object({}))
    public defaulted(): unknown {
      return null;
    }
  }

  const source = generateTypeScriptClient(generateContract([ItemsController]));
  const signature = (name: string): string =>
    source.split('\n').find((line) => line.trim().startsWith(`${name}: { (args`)) ?? '';

  it('makes args and query required when a named query schema has a required field', () => {
    expect(signature('unnamed')).toContain('(args: { query: { id: string };');
    expect(signature('named')).toContain('(args: { query: ItemQuery;');
  });

  it('keeps a named query optional when every field is optional or defaulted', () => {
    expect(signature('optional')).toContain('(args?: { query?: OptionalQuery | undefined;');
    expect(signature('defaulted')).toContain('(args?: { query?: DefaultedQueryInput | undefined;');
  });
});
