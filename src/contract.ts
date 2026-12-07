import { z, type ZodType } from 'zod';
import { getPrefix, getRoutes, type ResponseMetadata, type RouteMetadata } from './metadata.js';
import { effectiveSecurity, withSecurityResponses, type DefaultSecurity } from './security.js';
import { isMultipart } from './multipart.js';
import { SchemaConverter } from './contract-convert.js';
import {
  toControllerSources,
  type ControllerSource,
  type OpenApiInfo,
  type StaticController,
} from './swagger.js';
import { resolveOperationNames } from './operation-id.js';

/**
 * The covenix **contract** — a high-fidelity, language-agnostic intermediate
 * representation of an API, produced from the same controller metadata that
 * drives `swagger()`. Unlike OpenAPI it is purpose-built for client codegen: a
 * flat operations list and a schema representation ({@link SchemaNode}) that
 * keeps the semantic kinds JSON Schema flattens.
 *
 * The IR is defined here **with Zod**, so it validates on write (the generator
 * parses its own output) and on read ({@link parseContract} for any generator),
 * and the TypeScript types are inferred from these schemas. The recursive
 * {@link SchemaNode} is the one hand-written type — Zod recursion needs the
 * annotation — and everything else is `z.infer`red.
 */

/** The contract IR version. Bumped on any breaking change to the shape below. */
export const CONTRACT_VERSION = '0.1';

/**
 * A node in the contract's schema tree (see {@link SchemaNodeSchema} for the
 * runtime validator). Intentionally not JSON Schema: `date`/`file` are real
 * kinds, discriminated unions are first-class, and object optionality is
 * per-property. Constructs the v1 set doesn't model become an `unsupported` node
 * that embeds JSON Schema, so nothing is silently lost.
 */
export type SchemaNode =
  | { kind: 'ref'; id: string }
  | {
      kind: 'string';
      format?: string | undefined;
      minLength?: number | undefined;
      maxLength?: number | undefined;
      pattern?: string | undefined;
    }
  | {
      kind: 'number';
      int?: boolean | undefined;
      minimum?: number | undefined;
      maximum?: number | undefined;
      exclusiveMinimum?: number | undefined;
      exclusiveMaximum?: number | undefined;
      multipleOf?: number | undefined;
    }
  | { kind: 'boolean' }
  | { kind: 'literal'; values: (string | number | boolean | null)[] }
  | { kind: 'enum'; values: (string | number)[] }
  | {
      kind: 'object';
      properties: Record<string, PropertyNode>;
      additionalProperties?: SchemaNode | false | undefined;
      description?: string | undefined;
    }
  | {
      kind: 'array';
      element: SchemaNode;
      minItems?: number | undefined;
      maxItems?: number | undefined;
    }
  | { kind: 'tuple'; items: SchemaNode[]; rest?: SchemaNode | undefined }
  | { kind: 'union'; variants: SchemaNode[] }
  | { kind: 'discriminatedUnion'; discriminator: string; variants: SchemaNode[] }
  | { kind: 'record'; key: SchemaNode; value: SchemaNode }
  | { kind: 'nullable'; inner: SchemaNode }
  | { kind: 'optional'; inner: SchemaNode }
  | { kind: 'default'; inner: SchemaNode; value: unknown }
  | { kind: 'date' }
  | { kind: 'file' }
  | { kind: 'null' }
  | { kind: 'unknown' }
  | { kind: 'any' }
  | { kind: 'unsupported'; jsonSchema: unknown };

/** One property of an object node: its schema plus optionality / default. */
export interface PropertyNode {
  schema: SchemaNode;
  optional?: boolean | undefined;
  default?: unknown;
  description?: string | undefined;
}

/** Validator for a single object property. */
const PropertyNodeSchema: z.ZodType<PropertyNode> = z.object({
  schema: z.lazy(() => SchemaNodeSchema),
  optional: z.boolean().optional(),
  default: z.unknown().optional(),
  description: z.string().optional(),
});

/** Runtime validator for {@link SchemaNode}. */
export const SchemaNodeSchema: z.ZodType<SchemaNode> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('ref'), id: z.string() }),
    z.object({
      kind: z.literal('string'),
      format: z.string().optional(),
      minLength: z.number().optional(),
      maxLength: z.number().optional(),
      pattern: z.string().optional(),
    }),
    z.object({
      kind: z.literal('number'),
      int: z.boolean().optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      exclusiveMinimum: z.number().optional(),
      exclusiveMaximum: z.number().optional(),
      multipleOf: z.number().optional(),
    }),
    z.object({ kind: z.literal('boolean') }),
    z.object({
      kind: z.literal('literal'),
      values: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
    }),
    z.object({ kind: z.literal('enum'), values: z.array(z.union([z.string(), z.number()])) }),
    z.object({
      kind: z.literal('object'),
      properties: z.record(z.string(), PropertyNodeSchema),
      additionalProperties: z.union([z.lazy(() => SchemaNodeSchema), z.literal(false)]).optional(),
      description: z.string().optional(),
    }),
    z.object({
      kind: z.literal('array'),
      element: z.lazy(() => SchemaNodeSchema),
      minItems: z.number().optional(),
      maxItems: z.number().optional(),
    }),
    z.object({
      kind: z.literal('tuple'),
      items: z.array(z.lazy(() => SchemaNodeSchema)),
      rest: z.lazy(() => SchemaNodeSchema).optional(),
    }),
    z.object({ kind: z.literal('union'), variants: z.array(z.lazy(() => SchemaNodeSchema)) }),
    z.object({
      kind: z.literal('discriminatedUnion'),
      discriminator: z.string(),
      variants: z.array(z.lazy(() => SchemaNodeSchema)),
    }),
    z.object({
      kind: z.literal('record'),
      key: z.lazy(() => SchemaNodeSchema),
      value: z.lazy(() => SchemaNodeSchema),
    }),
    z.object({ kind: z.literal('nullable'), inner: z.lazy(() => SchemaNodeSchema) }),
    z.object({ kind: z.literal('optional'), inner: z.lazy(() => SchemaNodeSchema) }),
    z.object({
      kind: z.literal('default'),
      inner: z.lazy(() => SchemaNodeSchema),
      value: z.unknown(),
    }),
    z.object({ kind: z.literal('date') }),
    z.object({ kind: z.literal('file') }),
    z.object({ kind: z.literal('null') }),
    z.object({ kind: z.literal('unknown') }),
    z.object({ kind: z.literal('any') }),
    z.object({ kind: z.literal('unsupported'), jsonSchema: z.unknown() }),
  ]),
);

/** HTTP methods a contract operation can use. */
const MethodSchema = z.enum(['get', 'post', 'put', 'patch', 'delete']);

/** A single `@Security` requirement on an operation. */
const SecurityRequirementSchema = z.object({
  scheme: z.string(),
  scopes: z.array(z.string()),
});

/** The request body of an operation: its media type and schema. */
export const ContractBodySchema = z.object({
  mediaType: z.string(),
  schema: SchemaNodeSchema,
});

/**
 * One declared response. Exactly one body kind is present (a JSON `schema`, a
 * `file`, or an `sse` stream); `headers` annotate it. A status with no body
 * (e.g. `204`) has none set. Policy — how a client surfaces success vs error —
 * is left to the generator; the contract only records the facts.
 */
export const ContractResponseSchema = z.object({
  schema: SchemaNodeSchema.optional(),
  /** Media type of the `schema` body; absent means `application/json`. */
  mediaType: z.string().optional(),
  file: z.object({ contentType: z.string() }).optional(),
  sse: z.object({ schema: SchemaNodeSchema.optional() }).optional(),
  headers: z.record(z.string(), SchemaNodeSchema).optional(),
});

/** A single API operation (one route), with its request/response schemas. */
export const ContractOperationSchema = z.object({
  operationId: z.string(),
  /**
   * The generated client's method name, when it differs from the operationId:
   * an operationId that names a tag group in front (`users_list`) because
   * another group has an operation of the same name. Unique within the group.
   */
  clientName: z.string().optional(),
  method: MethodSchema,
  path: z.string(),
  tags: z.array(z.string()).optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  deprecated: z.boolean().optional(),
  /** `@ReadOnly()`: a non-GET operation that only reads, so clients may cache it as a query. */
  readOnly: z.boolean().optional(),
  /**
   * `@Paginate()`: the operation is cursor-paged. `param` is the optional request
   * field carrying the cursor (in the `query` or `body` object, per `in`). `next`
   * is the property path in the success response body to the next page's cursor:
   * a missing or `null` value there, one of the `end` values, or a `false` at the
   * `more` path means no more pages. Without `next` the client computes the next
   * cursor itself (e.g. offset paging).
   */
  paginate: z
    .object({
      param: z.string(),
      in: z.enum(['query', 'body']),
      next: z.array(z.string()).min(1).optional(),
      end: z
        .array(z.union([z.string(), z.number(), z.boolean()]))
        .min(1)
        .optional(),
      more: z.array(z.string()).min(1).optional(),
    })
    .optional(),
  params: SchemaNodeSchema.optional(),
  query: SchemaNodeSchema.optional(),
  headers: SchemaNodeSchema.optional(),
  cookies: SchemaNodeSchema.optional(),
  body: ContractBodySchema.optional(),
  responses: z.record(z.string(), ContractResponseSchema),
  /** The security requirements that apply (alternatives, OR), defaults included. */
  security: z.array(SecurityRequirementSchema).optional(),
  /** `@AllowAnonymous()`: requests without credentials are let in too. */
  allowAnonymous: z.boolean().optional(),
});

/** The contract document: version, info, the flat operations list, and shared schemas. */
export const CovenixContractSchema = z.object({
  covenixContract: z.literal(CONTRACT_VERSION),
  info: z.object({ title: z.string(), version: z.string() }).loose(),
  operations: z.array(ContractOperationSchema),
  schemas: z.record(z.string(), SchemaNodeSchema),
});

/** A contract request body (`{ mediaType, schema }`). */
export type ContractBody = z.infer<typeof ContractBodySchema>;
/** A single declared response in the contract. */
export type ContractResponse = z.infer<typeof ContractResponseSchema>;
/** A single operation in the contract. */
export type ContractOperation = z.infer<typeof ContractOperationSchema>;
/** A complete covenix contract document. */
export type CovenixContract = z.infer<typeof CovenixContractSchema>;

/**
 * Validates an unknown value as a {@link CovenixContract} — use this when reading a
 * `contract.json` in a generator. Throws (with a version-mismatch error for an
 * unrecognised `covenixContract`) if it doesn't conform.
 *
 * @param value - The parsed JSON to validate.
 * @returns The validated contract.
 */
export function parseContract(value: unknown): CovenixContract {
  return CovenixContractSchema.parse(value);
}

/**
 * Joins a registration base path, the controller's `@Route` prefix, and the
 * route path into one path, collapsing duplicate slashes and keeping `{id}`
 * placeholders (the same form OpenAPI uses).
 */
function contractPath(prefix: string, path: string): string {
  const joined = `/${prefix}/${path}`.replace(/\/+/g, '/').replace(/\/$/, '');
  return joined === '' ? '/' : joined;
}

/** Builds a {@link ContractResponse} from a route's per-status metadata. */
function contractResponse(decl: ResponseMetadata, convert: SchemaConverter): ContractResponse {
  const response: ContractResponse = {};
  if (decl.file) {
    response.file = { contentType: decl.file.contentType };
  } else if (decl.sse) {
    response.sse = decl.sse.eventSchema ? { schema: convert.toNode(decl.sse.eventSchema) } : {};
  } else if (decl.schema) {
    response.schema = convert.toNode(decl.schema);
    if (decl.mediaType !== undefined && decl.mediaType !== 'application/json') {
      response.mediaType = decl.mediaType;
    }
  }
  if (decl.headers) {
    response.headers = Object.fromEntries(
      Object.entries(decl.headers).map(([name, schema]) => [name, convert.toNode(schema)]),
    );
  }
  return response;
}

/** Options for contract generation. */
export interface ContractOptions {
  /**
   * Route-less named schemas to add to `schemas`, beyond those referenced by
   * routes — e.g. WebSocket/event message shapes or shared DTOs not tied to any
   * HTTP route. Each must be named via `.meta({ id })`. Mirrors the `schemas`
   * option of `swagger()`.
   */
  schemas?: ZodType[] | undefined;
  /**
   * The security of every route without its own `@Security` or `@Public()`, as
   * the `Covenix` instance's `defaultSecurity`. Each operation's `security` then
   * lists what applies to it, defaults included.
   */
  defaultSecurity?: DefaultSecurity | undefined;
  /**
   * Whether operations list the `401` (and, for scoped requirements, `403`)
   * Problem Details responses their security can produce. Defaults to `true`.
   */
  securityResponses?: boolean | undefined;
}

/** An operation's security fields: what applies to the route, and whether anonymous may call it. */
function contractSecurity(
  route: RouteMetadata,
  defaults: DefaultSecurity | undefined,
): Pick<ContractOperation, 'security' | 'allowAnonymous'> {
  const { requirements, anonymous } = effectiveSecurity(route, defaults);
  return {
    ...(requirements.length > 0 ? { security: requirements } : {}),
    ...(anonymous ? { allowAnonymous: true } : {}),
  };
}

/** A Zod schema's object shape, looking through optional/nullable/default/lazy wrappers. */
function objectShape(schema: ZodType | undefined): Record<string, ZodType> | undefined {
  let current: ZodType | undefined = schema;
  for (let depth = 0; current && depth < 16; depth++) {
    const def = current.def as unknown as {
      type: string;
      innerType?: ZodType;
      getter?: () => ZodType;
      shape?: Record<string, ZodType>;
    };
    if (def.type === 'object') {
      return def.shape;
    }
    current =
      def.type === 'lazy'
        ? def.getter?.()
        : def.type === 'optional' || def.type === 'nullable' || def.type === 'default'
          ? def.innerType
          : undefined;
  }
  return undefined;
}

/**
 * Resolves and checks a route's `@Paginate` against its schemas: the cursor must
 * be an optional field of the query (or else the body) object, and the `next`
 * path must name fields of the first 2xx response's schema.
 */
function contractPaginate(
  route: RouteMetadata,
  operationId: string,
): NonNullable<ContractOperation['paginate']> {
  const { param, next, end, more } = route.paginate as NonNullable<RouteMetadata['paginate']>;
  const fail = (why: string): never => {
    throw new Error(`covenix: @Paginate() on ${operationId}: ${why}`);
  };
  const queryField = objectShape(route.query)?.[param];
  const bodyField = objectShape(route.body)?.[param];
  const where = queryField ? 'query' : bodyField ? 'body' : undefined;
  const field = queryField ?? bodyField;
  if (!where || !field) {
    return fail(`param '${param}' is not a field of the @Query or @Body object schema`);
  }
  if (!field.safeParse(undefined).success) {
    fail(`param '${param}' must be optional (the first page is fetched without a cursor)`);
  }
  const success = Object.entries(route.responses).find(
    ([status, decl]) => Number(status) >= 200 && Number(status) < 300 && decl.schema,
  )?.[1].schema;
  /** The success response field at a path, or a contract error naming `what`. */
  const responseField = (path: string[], what: string): ZodType => {
    let node: ZodType | undefined = success;
    for (const segment of path) {
      node = objectShape(node)?.[segment];
      if (!node) {
        return fail(
          `${what} path '${path.join('.')}' is not a field of the success response schema`,
        );
      }
    }
    return node as ZodType;
  };
  const nextField = next ? responseField(next, 'next') : undefined;
  for (const value of end ?? []) {
    if (nextField && !nextField.safeParse(value).success) {
      fail(`end value ${JSON.stringify(value)} is not a valid value of next '${next?.join('.')}'`);
    }
  }
  if (more && !responseField(more, 'more').safeParse(false).success) {
    fail(`more path '${more.join('.')}' must be a boolean field`);
  }
  return {
    param,
    in: where,
    ...(next ? { next } : {}),
    ...(end ? { end } : {}),
    ...(more ? { more } : {}),
  };
}

/**
 * Assembles a {@link CovenixContract} from controller sources (prototype + optional
 * registration `basePrefix`). All operations share one {@link SchemaConverter}, so
 * named schemas are hoisted once into `schemas`. The result is validated against
 * {@link CovenixContractSchema} before return (validate-on-write).
 */
export function generateContractDocument(
  sources: ControllerSource[],
  info: OpenApiInfo,
  options: ContractOptions = {},
): CovenixContract {
  const names = resolveOperationNames(sources);
  const convert = new SchemaConverter();
  const operations: ContractOperation[] = [];

  for (const [index, { prototype: proto, basePrefix }] of sources.entries()) {
    const prefix = basePrefix ? `${basePrefix}/${getPrefix(proto)}` : getPrefix(proto);
    for (const [routeIndex, route] of getRoutes(proto).entries()) {
      const { operationId, clientName } = names[index]?.[routeIndex] ?? {
        operationId: '',
        clientName: '',
      };
      const operation: ContractOperation = {
        operationId,
        ...(clientName !== operationId ? { clientName } : {}),
        method: route.method,
        path: contractPath(prefix, route.path),
        responses: Object.fromEntries(
          Object.entries(
            withSecurityResponses(route, {
              defaultSecurity: options.defaultSecurity,
              enabled: options.securityResponses,
            }),
          ).map(([status, decl]) => [status, contractResponse(decl, convert)]),
        ),
        ...(route.tags && route.tags.length > 0 ? { tags: route.tags } : {}),
        ...(route.summary !== undefined ? { summary: route.summary } : {}),
        ...(route.description !== undefined ? { description: route.description } : {}),
        ...(route.deprecated ? { deprecated: true } : {}),
        ...(route.readOnly && route.method !== 'get' ? { readOnly: true } : {}),
        ...(route.paginate ? { paginate: contractPaginate(route, operationId) } : {}),
        ...(route.params ? { params: convert.toNode(route.params) } : {}),
        ...(route.query ? { query: convert.toNode(route.query) } : {}),
        ...(route.headers ? { headers: convert.toNode(route.headers) } : {}),
        ...(route.cookies ? { cookies: convert.toNode(route.cookies) } : {}),
        ...(route.body
          ? {
              body: {
                mediaType: isMultipart(route.body) ? 'multipart/form-data' : 'application/json',
                schema: convert.toNode(route.body),
              },
            }
          : {}),
        ...contractSecurity(route, options.defaultSecurity),
      };
      operations.push(operation);
    }
  }

  // Route-less schemas → add to `schemas` (each must be named so it has a key).
  for (const schema of options.schemas ?? []) {
    if (typeof schema.meta()?.id !== 'string') {
      throw new Error(
        'covenix: schemas passed to generateContract must be named via .meta({ id })',
      );
    }
    convert.toNode(schema);
  }

  const contract: CovenixContract = {
    covenixContract: CONTRACT_VERSION,
    info,
    operations,
    schemas: convert.schemas,
  };
  // Validate on write — the generator's own output must satisfy the IR schema.
  return CovenixContractSchema.parse(contract);
}

/**
 * Standalone, instance-free contract generation: pass the controller **classes**
 * directly (or `{ controller, prefix }` to mirror grouped registration). The
 * contract is derived entirely from class-level metadata — no instances, no
 * dependency wiring — making this the path for build-time client codegen.
 *
 * @param controllers - The controller classes (constructors, not instances).
 * @param info - Contract `info` block. Defaults to `{ title: 'API', version: '1.0.0' }`.
 * @param options - Extra inputs, e.g. route-less `schemas`.
 * @returns The validated {@link CovenixContract}.
 *
 * @example
 * ```ts
 * const contract = generateContract([UsersController, HealthController]);
 * await writeFile('contract.json', JSON.stringify(contract, null, 2));
 * ```
 */
export function generateContract(
  controllers: StaticController[],
  info: OpenApiInfo = { title: 'API', version: '1.0.0' },
  options: ContractOptions = {},
): CovenixContract {
  return generateContractDocument(toControllerSources(controllers), info, options);
}
