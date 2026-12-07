import { z, type ZodType } from 'zod';
import type { OpenAPIV3_1 } from 'openapi-types';
import { getPrefix, getRoutes, type ExampleMetadata, type RouteMetadata } from './metadata.js';
import { isMultipart } from './multipart.js';
import { downConvertToV30 } from './downconvert.js';
import { collectDiscriminators, type DiscriminatorInfo } from './discriminator.js';
import {
  defaultRequirements,
  effectiveSecurity,
  withSecurityResponses,
  type DefaultSecurity,
  type SecurityResponseDescriptions,
  type SecuritySchemes,
} from './security.js';
import { isJsonSchema, JSON_VALUE_ID } from './contract-convert.js';
import { resolveOperationNames } from './operation-id.js';

/**
 * OpenAPI specification version to emit. covenix produces **`'3.1'`** by default
 * (its native form — Zod 4's `z.toJSONSchema()` is JSON Schema draft 2020-12,
 * which 3.1 uses verbatim). Choose `'3.0'` when a consumer has only partial 3.1
 * support (e.g. `openapi-generator`'s `typescript-fetch`); covenix down-converts
 * the schemas (nullable, exclusive bounds, `const`, binary, …) accordingly.
 */
export type SpecVersion = '3.0' | '3.1';

/** Optional inputs for OpenAPI generation beyond the controllers themselves. */
export interface OpenApiOptions {
  /**
   * Security scheme definitions to emit under `components.securitySchemes`. The
   * `Covenix` instance derives these from its `security` config; pass them
   * explicitly to {@link generateSwagger} for instance-free generation.
   */
  securitySchemes?: SecuritySchemes | undefined;
  /**
   * The security of every route without its own `@Security` or `@Public()`,
   * emitted as the document-level `security`. The `Covenix` instance passes its
   * `defaultSecurity`; pass it explicitly to {@link generateSwagger}.
   */
  defaultSecurity?: DefaultSecurity | undefined;
  /**
   * Whether to document the `401` (and, for scoped requirements, `403`) Problem
   * Details responses of routes with security. Defaults to `true`; the
   * `Covenix` instance passes its `securityResponses`.
   */
  securityResponses?: boolean | undefined;
  /**
   * The schemes' `unauthorizedDescription`/`insufficientScopeDescription`, by
   * scheme name, for the documented `401`/`403`. The `Covenix` instance passes
   * them; for static generation, pass `securityResponseDescriptions(security)`.
   */
  securityResponseDescriptions?: SecurityResponseDescriptions | undefined;
  /** OpenAPI spec version to emit. Defaults to `'3.1'`. */
  specVersion?: SpecVersion | undefined;
  /** `servers` array for the document (base URLs). */
  servers?: OpenAPIV3_1.ServerObject[] | undefined;
  /** Top-level `externalDocs` for the document. */
  externalDocs?: OpenAPIV3_1.ExternalDocumentationObject | undefined;
  /**
   * Top-level `tags` array — tag definitions with descriptions. The tag *names*
   * on operations come from `@Tags`; this adds their descriptions/metadata.
   */
  tags?: OpenAPIV3_1.TagObject[] | undefined;
  /**
   * Standalone schemas to emit under `components.schemas`, in addition to those
   * referenced by routes. Each must be named via `.meta({ id })`. Useful for
   * types not tied to any HTTP route (e.g. WebSocket message shapes) so client
   * generators still produce them.
   */
  schemas?: ZodType[] | undefined;
}

/**
 * A controller to document: its prototype (where decorator metadata lives) plus
 * an optional registration-time `basePrefix` (e.g. a `/v1` version segment) that
 * is prepended to the controller's own `@Route` prefix.
 */
export interface ControllerSource {
  /** The controller prototype (where decorator metadata is stored). */
  prototype: object;
  /** Base path prepended to the controller's `@Route` prefix; defaults to none. */
  basePrefix?: string | undefined;
  /**
   * Prefix for the operationIds of this mount, joined with `_` (`'v2'` turns
   * `list` into `v2_list`). Keeps operationIds unique when a controller is
   * mounted more than once; defaults to none.
   */
  operationIdPrefix?: string | undefined;
}

/** Converts {@link StaticController}s to the {@link ControllerSource}s they describe. */
export function toControllerSources(controllers: StaticController[]): ControllerSource[] {
  return controllers.map((c) =>
    'controller' in c
      ? {
          prototype: c.controller.prototype,
          basePrefix: c.prefix,
          operationIdPrefix: c.operationIdPrefix,
        }
      : { prototype: c.prototype },
  );
}

/**
 * A JSON Schema document or fragment. Uses Zod's own JSON Schema type — it is
 * authoritative for what `z.toJSONSchema` emits (draft 2020-12) — so converting
 * schemas needs no extra conversion dependency.
 */
export type JsonSchema = z.core.JSONSchema.BaseSchema;

/** The assembled spec, typed with the authoritative `openapi-types` definitions. */
export type OpenApiDocument = OpenAPIV3_1.Document;

/**
 * Converts a single Zod schema to its JSON Schema representation. Nested schemas
 * named via `.meta({ id })` are emitted as `$ref`s into a `$defs` block; the doc
 * assembly step rewrites those references for OpenAPI components.
 *
 * @param schema - The Zod schema to convert.
 * @param options - `io: 'input'` converts what the schema accepts (a `.default()`
 *   field is optional) rather than what it produces (`'output'`, the default).
 * @returns The schema as JSON Schema (draft 2020-12).
 */
export function toJsonSchema(
  schema: ZodType,
  options: { io?: 'input' | 'output' } = {},
): JsonSchema {
  const json = z.toJSONSchema(schema, {
    io: options.io ?? 'output',
    // `z.date()` (and other types JSON Schema can't represent) would otherwise
    // throw; emit them as `any` and then give dates the conventional OpenAPI
    // representation. A JS `Date` travels as an ISO string over JSON.
    unrepresentable: 'any',
    override: (ctx) => {
      const def = (ctx.zodSchema as { _zod?: { def?: { type?: string } } })._zod?.def;
      if (def?.type === 'date') {
        ctx.jsonSchema.type = 'string';
        ctx.jsonSchema.format = 'date-time';
      }
    },
  });
  const rootName = schema.meta()?.id ?? (isJsonSchema(schema) ? JSON_VALUE_ID : undefined);
  return nameJsonDefs(inlineRootRef(nameRootCycle(json, rootName)));
}

/** Rewrites every `$ref` equal to `from` into `to`, in place. */
function replaceRefs(node: unknown, from: string, to: string): void {
  if (Array.isArray(node)) {
    node.forEach((child) => replaceRefs(child, from, to));
    return;
  }
  if (node !== null && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (obj['$ref'] === from) {
      obj['$ref'] = to;
    }
    for (const value of Object.values(obj)) {
      replaceRefs(value, from, to);
    }
  }
}

/**
 * Gives a root that refers to itself (`$ref: '#'`, how Zod spells recursion
 * through the root) a `$defs` entry under `name`, and points the references
 * there: once the schema is placed inside an OpenAPI document, `#` would mean
 * the document itself. Without a name the schema is returned as is.
 */
function nameRootCycle(json: JsonSchema, name: unknown): JsonSchema {
  if (typeof name !== 'string' || !JSON.stringify(json).includes('"$ref":"#"')) {
    return json;
  }
  const root = json as unknown as Record<string, unknown>;
  const { $schema: _schema, $defs: rootDefs, ...body } = root;
  const defs = {
    ...((rootDefs as Record<string, unknown> | undefined) ?? {}),
    [name]: structuredClone(body),
  };
  const named = { ...root, $defs: defs };
  replaceRefs(named, '#', `#/$defs/${name}`);
  return named as unknown as JsonSchema;
}

/**
 * Whether a JSON Schema is the conversion of `z.json()`: an `anyOf` of string,
 * number, boolean, null, an array of `self` and an object of `self`.
 */
function isJsonValueSchema(body: unknown, self: string): boolean {
  const branches = (body as Record<string, unknown> | null)?.['anyOf'];
  if (!Array.isArray(branches) || branches.length !== 6) {
    return false;
  }
  const items = branches as Record<string, unknown>[];
  const hasType = (type: string): boolean => items.some((b) => b['type'] === type);
  const refersToSelf = (value: unknown): boolean =>
    (value as Record<string, unknown> | undefined)?.['$ref'] === self;
  return (
    ['string', 'number', 'boolean', 'null'].every(hasType) &&
    items.some((b) => b['type'] === 'array' && refersToSelf(b['items'])) &&
    items.some((b) => b['type'] === 'object' && refersToSelf(b['additionalProperties']))
  );
}

/**
 * Renames the `__schemaN` definitions Zod invents for an unnamed `z.json()` to
 * {@link JSON_VALUE_ID}, so the OpenAPI component (and generated clients) get a
 * meaningful name.
 */
function nameJsonDefs(json: JsonSchema): JsonSchema {
  const defs = (json as unknown as Record<string, unknown>)['$defs'] as
    | Record<string, unknown>
    | undefined;
  if (!defs) {
    return json;
  }
  for (const [name, body] of Object.entries(defs)) {
    const ref = `#/$defs/${name}`;
    if (!/^__schema\d+$/.test(name) || !isJsonValueSchema(body, ref)) {
      continue;
    }
    delete defs[name];
    replaceRefs(body, ref, `#/$defs/${JSON_VALUE_ID}`);
    defs[JSON_VALUE_ID] = body;
    replaceRefs(json, ref, `#/$defs/${JSON_VALUE_ID}`);
  }
  return json;
}

/**
 * Normalizes the root of a converted named schema to the inlined form. Newer
 * Zod (seen in 4.6.7; 4.4.3 did not) emits a schema named via `.meta({ id })`
 * as a bare root `{ $ref: '#/$defs/<id>' }` with the body under `$defs`; earlier
 * versions inlined the body at the root. Callers read the root's `properties`
 * (parameter decomposition) and register the root as the `<id>` component, so
 * both need the body there. The `$defs` entry is kept only if something inside
 * still references it (a recursive schema).
 */
function inlineRootRef(json: JsonSchema): JsonSchema {
  const root = json as unknown as Record<string, unknown>;
  const ref = root['$ref'];
  const defs = root['$defs'] as Record<string, Record<string, unknown>> | undefined;
  if (typeof ref !== 'string' || !ref.startsWith('#/$defs/') || !defs) {
    return json;
  }
  const name = ref.slice('#/$defs/'.length);
  const body = defs[name];
  if (!body) {
    return json;
  }
  const { $ref: _ref, $defs: _defs, ...rest } = root;
  delete defs[name];
  const inlined: Record<string, unknown> = { ...rest, ...body };
  if (JSON.stringify([inlined, defs]).includes(JSON.stringify(ref))) {
    // Still referenced from within (recursion): keep the definition.
    defs[name] = body;
  }
  if (Object.keys(defs).length > 0) {
    inlined['$defs'] = defs;
  }
  return inlined;
}

/**
 * OpenAPI `info` block. `title` and `version` are required; the rest of the
 * OpenAPI Info Object (`description`, `summary`, `termsOfService`, `contact`,
 * `license`) is optional and emitted verbatim.
 */
export type OpenApiInfo = OpenAPIV3_1.InfoObject;

/** A mutable JSON object, used while rewriting converted schemas. */
type JsonObject = Record<string, unknown>;

/** Which side of the exchange a schema describes: what it accepts or produces. */
type Io = 'input' | 'output';

/** A converted root without its `$schema` and `$defs`. */
function rootBody(json: JsonObject): JsonObject {
  const { $schema: _schema, $defs: _defs, ...body } = json;
  return body;
}

/** A copy of a schema without `additionalProperties: false` (anywhere in it). */
function withoutClosedObjects(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(withoutClosedObjects);
  }
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key, value]) => !(key === 'additionalProperties' && value === false))
        .map(([key, value]) => [key, withoutClosedObjects(value)]),
    );
  }
  return node;
}

/**
 * Whether the input and output conversion of a schema have the same shape.
 * Zod omits `additionalProperties: false` on the input side; that alone is no
 * difference.
 */
function sameShape(input: unknown, output: unknown): boolean {
  return (
    JSON.stringify(withoutClosedObjects(input)) === JSON.stringify(withoutClosedObjects(output))
  );
}

/** Whether a schema refers to any of the given `$defs` entries. */
function refersToAny(node: unknown, ids: Set<string>): boolean {
  const text = JSON.stringify(node);
  return [...ids].some((id) => text.includes(JSON.stringify(`#/$defs/${id}`)));
}

/** Rewrites Zod's `#/$defs/X` references to OpenAPI's `#/components/schemas/X`. */
function rewriteRefs(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(rewriteRefs);
    return;
  }
  if (node !== null && typeof node === 'object') {
    const obj = node as JsonObject;
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
      obj['$ref'] = `#/components/schemas/${ref.slice('#/$defs/'.length)}`;
    }
    for (const key of Object.keys(obj)) {
      rewriteRefs(obj[key]);
    }
  }
}

/**
 * Joins controller prefix + route path for OpenAPI, keeping `{id}` placeholders
 * (OpenAPI uses the same curly-brace syntax covenix routes are written in).
 */
function toOpenApiPath(prefix: string, path: string): string {
  const joined = `/${prefix}/${path}`.replace(/\/+/g, '/').replace(/\/$/, '');
  return joined === '' ? '/' : joined;
}

/**
 * Our JSON Schema fragments are draft-2020-12 (what OpenAPI 3.1 uses), but the
 * nominal types differ — bridge them at these boundaries.
 */
function asSchemaObject(schema: JsonSchema): OpenAPIV3_1.SchemaObject {
  return schema as unknown as OpenAPIV3_1.SchemaObject;
}

/**
 * `ParameterObject` is aliased to the V3 shape in openapi-types, whose `schema`
 * field doesn't accept a V3.1 SchemaObject — bridge to exactly that field type.
 */
function asParameterSchema(schema: JsonSchema): NonNullable<OpenAPIV3_1.ParameterObject['schema']> {
  return schema as unknown as NonNullable<OpenAPIV3_1.ParameterObject['schema']>;
}

/**
 * Header names that must not be expressed as `in: header` parameters — OpenAPI
 * defines these elsewhere (content negotiation / security) and ignores them as
 * parameters. Compared case-insensitively.
 */
const RESERVED_HEADERS = new Set(['authorization', 'accept', 'content-type']);

/**
 * Walks controller metadata (read off each prototype) and hand-assembles an
 * OpenAPI 3.1 document. Named schemas accumulate in `components.schemas`.
 */
class DocumentBuilder {
  private readonly schemas: Record<string, OpenAPIV3_1.SchemaObject> = {};
  /** Named discriminated unions found while converting, keyed by component id. */
  private readonly discriminators = new Map<string, DiscriminatorInfo>();
  /** The `<id>Input` component names given to named schemas whose input differs. */
  private readonly inputNames = new Map<string, string>();
  /** The document's `defaultSecurity`, set by {@link DocumentBuilder.build}. */
  private defaultSecurity: DefaultSecurity | undefined;
  /** The document's `securityResponses`, set by {@link DocumentBuilder.build}. */
  private securityResponses = true;
  /** The document's `securityResponseDescriptions`, set by {@link DocumentBuilder.build}. */
  private securityResponseDescriptions: SecurityResponseDescriptions | undefined;

  public build(
    sources: ControllerSource[],
    info: OpenApiInfo,
    options: OpenApiOptions = {},
  ): OpenApiDocument {
    const names = resolveOperationNames(sources);
    this.defaultSecurity = options.defaultSecurity;
    this.securityResponses = options.securityResponses ?? true;
    this.securityResponseDescriptions = options.securityResponseDescriptions;
    const paths: OpenAPIV3_1.PathsObject = {};
    for (const [index, { prototype: proto, basePrefix }] of sources.entries()) {
      // The registration-time base path (e.g. `/v1`) sits in front of the
      // controller's own `@Route` prefix; the join collapses empty segments.
      const prefix = basePrefix ? `${basePrefix}/${getPrefix(proto)}` : getPrefix(proto);
      for (const [routeIndex, route] of getRoutes(proto).entries()) {
        const path = toOpenApiPath(prefix, route.path);
        const item: OpenAPIV3_1.PathItemObject = paths[path] ?? {};
        (item as Record<string, OpenAPIV3_1.OperationObject>)[route.method] = this.operation(
          route,
          names[index]?.[routeIndex]?.operationId ?? '',
        );
        paths[path] = item;
      }
    }
    // Standalone schemas (not referenced by any route) → components.schemas.
    for (const schema of options.schemas ?? []) {
      this.registerStandaloneSchema(schema);
    }
    // All components are registered now; attach `discriminator` to any that came
    // from a named `z.discriminatedUnion`.
    this.applyDiscriminators();
    const components: OpenAPIV3_1.ComponentsObject = { schemas: this.schemas };
    if (options.securitySchemes && Object.keys(options.securitySchemes).length > 0) {
      components.securitySchemes = options.securitySchemes;
    }
    const document: OpenApiDocument = {
      openapi: '3.1.0',
      info,
      paths,
      components,
    };
    // Top-level document metadata — emitted verbatim when provided.
    if (options.servers) {
      document.servers = options.servers;
    }
    if (options.externalDocs) {
      document.externalDocs = options.externalDocs;
    }
    if (options.tags) {
      document.tags = options.tags;
    }
    const defaults = defaultRequirements(options.defaultSecurity);
    if (defaults.length > 0) {
      document.security = defaults.map((req) => ({ [req.scheme]: req.scopes }));
    }
    return document;
  }

  private operation(route: RouteMetadata, operationId: string): OpenAPIV3_1.OperationObject {
    const examples = route.examples ?? [];
    const parameters: OpenAPIV3_1.ParameterObject[] = [
      ...(route.params ? this.parameters(route.params, 'path') : []),
      ...(route.query ? this.parameters(route.query, 'query') : []),
      ...(route.headers ? this.parameters(route.headers, 'header') : []),
      ...(route.cookies ? this.parameters(route.cookies, 'cookie') : []),
    ];
    const responses: Record<string, OpenAPIV3_1.ResponseObject> = {};
    const routeResponses = withSecurityResponses(route, {
      defaultSecurity: this.defaultSecurity,
      enabled: this.securityResponses,
      descriptions: this.securityResponseDescriptions,
    });
    for (const [status, decl] of Object.entries(routeResponses)) {
      // A file response wins the description fallback; otherwise the @Returns one.
      const response: OpenAPIV3_1.ResponseObject = {
        description: decl.file?.description ?? decl.description ?? '',
      };
      if (decl.file) {
        // Binary/file response (@ReturnsFile) advertises a binary body.
        response.content = {
          [decl.file.contentType]: { schema: { type: 'string', format: 'binary' } },
        };
      } else if (decl.sse) {
        // SSE (@Sse) — text/event-stream; document the per-event data shape.
        response.content = {
          'text/event-stream': decl.sse.eventSchema
            ? this.media(decl.sse.eventSchema)
            : { schema: { type: 'string' } },
        };
      } else if (decl.schema) {
        // A status declared with no schema (e.g. 204) has no response body.
        const example = examples.find((e) => e.status === Number(status));
        response.content = {
          [decl.mediaType ?? 'application/json']: this.media(decl.schema, example),
        };
      }
      if (decl.headers) {
        response.headers = Object.fromEntries(
          Object.entries(decl.headers).map(([name, schema]) => [
            name,
            { schema: asParameterSchema(this.toJson(schema)) },
          ]),
        );
      }
      responses[status] = response;
    }

    const operation: OpenAPIV3_1.OperationObject = { responses };
    if (route.tags && route.tags.length > 0) {
      operation.tags = route.tags;
    }
    if (route.summary) {
      operation.summary = route.summary;
    }
    if (route.description) {
      operation.description = route.description;
    }
    // Resolved in build(): the handler name or @OperationId, behind the mount's
    // operationIdPrefix, and the tag group in front when that name is shared.
    operation.operationId = operationId;
    if (route.deprecated) {
      operation.deprecated = true;
    }
    // Stacked @Security = OR → one security requirement object per requirement.
    // `@Public()` is `security: []`; `@AllowAnonymous()` adds the `{}` alternative.
    // A route on the defaults alone inherits the document-level `security`.
    const security = effectiveSecurity(route, this.defaultSecurity);
    if (security.source === 'public') {
      operation.security = [];
    } else if (security.source === 'route' || security.anonymous) {
      operation.security = [
        ...security.requirements.map((req) => ({ [req.scheme]: req.scopes })),
        ...(security.anonymous ? [{}] : []),
      ];
    }
    if (parameters.length > 0) {
      operation.parameters = parameters;
    }
    if (route.body) {
      const example = examples.find((e) => e.status === undefined);
      // A body with a file field is multipart/form-data; the schema conversion
      // already emits file props as `{ type: 'string', format: 'binary' }`.
      const mediaType = isMultipart(route.body) ? 'multipart/form-data' : 'application/json';
      operation.requestBody = {
        required: true,
        content: { [mediaType]: this.media(route.body, example, 'input') },
      };
    }
    return operation;
  }

  /** Converts a Zod schema to a JSON Schema fragment, hoisting named `$defs`. */
  private toJson(schema: ZodType): JsonSchema {
    const json = toJsonSchema(schema) as unknown as JsonObject;
    this.hoist(json);
    return json;
  }

  /** Builds a media type object: the converted schema plus an optional example. */
  private media(
    schema: ZodType,
    example?: ExampleMetadata,
    io: Io = 'output',
  ): OpenAPIV3_1.MediaTypeObject {
    const media: OpenAPIV3_1.MediaTypeObject = { schema: this.schema(schema, io) };
    if (example) {
      media.example = example.value;
    }
    return media;
  }

  /**
   * Converts a schema for one side of the exchange: responses use what it
   * produces (`'output'`), requests what it accepts (`'input'`, where a
   * `.default()` field is optional).
   *
   * On the input side, a named schema whose accepted shape differs from its
   * produced one (directly, or through a named child that differs) is emitted
   * as a separate `<id>Input` component, the same split the generated client
   * makes. A named schema that does not differ shares its output component; the
   * `additionalProperties: false` that Zod omits on the input side doesn't count
   * as a difference. An unnamed root keeps Zod's input form.
   *
   * @returns The converted root (with its `$defs`, not yet hoisted) and the
   *   component id to register it under, if it is named.
   */
  private convert(schema: ZodType, io: Io): { json: JsonObject; id?: string } {
    const named = schema.meta()?.id ?? (isJsonSchema(schema) ? JSON_VALUE_ID : undefined);
    const rootId = typeof named === 'string' ? named : undefined;
    const output = toJsonSchema(schema) as unknown as JsonObject;
    if (io === 'output') {
      return { json: output, ...(rootId !== undefined ? { id: rootId } : {}) };
    }
    const input = toJsonSchema(schema, { io: 'input' }) as unknown as JsonObject;
    const inDefs = (input['$defs'] ?? {}) as Record<string, JsonObject>;
    const outDefs = (output['$defs'] ?? {}) as Record<string, JsonObject>;

    // Named schemas whose input differs: directly, then through a child that does.
    const differing = new Set(
      Object.keys(inDefs).filter((id) => !sameShape(inDefs[id], outDefs[id])),
    );
    for (let changed = true; changed; ) {
      changed = false;
      for (const id of Object.keys(inDefs)) {
        if (!differing.has(id) && refersToAny(inDefs[id], differing)) {
          differing.add(id);
          changed = true;
        }
      }
    }
    const rootDiffers =
      !sameShape(rootBody(input), rootBody(output)) || refersToAny(rootBody(input), differing);

    const defs: Record<string, JsonObject> = {};
    for (const id of Object.keys(inDefs)) {
      if (differing.has(id)) {
        defs[this.inputName(id)] = inDefs[id] as JsonObject;
      } else {
        defs[id] = outDefs[id] ?? (inDefs[id] as JsonObject);
      }
    }
    const json: JsonObject = {
      ...(rootId !== undefined && !rootDiffers ? rootBody(output) : rootBody(input)),
    };
    if (Object.keys(defs).length > 0) {
      json['$defs'] = defs;
    }
    for (const id of differing) {
      replaceRefs(json, `#/$defs/${id}`, `#/$defs/${this.inputName(id)}`);
    }
    if (rootId === undefined) {
      return { json };
    }
    return { json, id: rootDiffers ? this.inputName(rootId) : rootId };
  }

  /**
   * The component name of a named schema's input variant: `<id>Input`, or with a
   * numeric suffix when another schema already has that name. Stable per id.
   */
  private inputName(id: string): string {
    let name = this.inputNames.get(id);
    if (name === undefined) {
      const taken = new Set([...Object.keys(this.schemas), ...this.inputNames.values()]);
      name = `${id}Input`;
      for (let n = 2; taken.has(name); n++) {
        name = `${id}Input${n}`;
      }
      this.inputNames.set(id, name);
    }
    return name;
  }

  /**
   * Converts a schema, hoisting nested named schemas into components. A schema
   * that is itself named becomes a component and is returned as a `$ref`.
   */
  private schema(schema: ZodType, io: Io = 'output'): OpenAPIV3_1.SchemaObject {
    const { json, id } = this.convert(schema, io);
    this.hoist(json);
    // Record any named discriminated unions reachable from here (incl. nested),
    // so `discriminator` can be attached once every component is registered.
    collectDiscriminators(schema, this.discriminators);
    if (typeof id === 'string') {
      this.schemas[id] = asSchemaObject(json);
      return { $ref: `#/components/schemas/${id}` } as OpenAPIV3_1.SchemaObject;
    }
    return asSchemaObject(json);
  }

  /**
   * Attaches `discriminator` to each registered component that came from a named
   * `z.discriminatedUnion`. Only applies to a component whose body is a `oneOf`
   * (the form `z.discriminatedUnion` produces); a `mapping` is set when every
   * variant is named.
   */
  private applyDiscriminators(): void {
    for (const [id, info] of this.discriminators) {
      this.applyDiscriminator(id, info.propertyName, info.mapping);
      // The input variant maps to the variants' own input components, if any.
      const inputId = this.inputNames.get(id);
      if (inputId !== undefined) {
        const mapping = info.mapping
          ? Object.fromEntries(
              Object.entries(info.mapping).map(([value, ref]) => {
                const variant = ref.slice('#/components/schemas/'.length);
                const variantInput = this.inputNames.get(variant);
                return [value, variantInput ? `#/components/schemas/${variantInput}` : ref];
              }),
            )
          : undefined;
        this.applyDiscriminator(inputId, info.propertyName, mapping);
      }
    }
  }

  /** Attaches a `discriminator` to a registered `oneOf` component. */
  private applyDiscriminator(
    id: string,
    propertyName: string,
    mapping: Record<string, string> | undefined,
  ): void {
    const target = this.schemas[id] as Record<string, unknown> | undefined;
    if (!target || !Array.isArray(target['oneOf'])) {
      return;
    }
    const discriminator: Record<string, unknown> = { propertyName };
    if (mapping) {
      discriminator['mapping'] = mapping;
    }
    target['discriminator'] = discriminator;
  }

  /**
   * Registers a standalone schema into `components.schemas`. It must be named via
   * `.meta({ id })` — an anonymous schema has no key to register under, so it's
   * rejected rather than silently dropped.
   */
  private registerStandaloneSchema(schema: ZodType): void {
    if (typeof schema.meta()?.id !== 'string') {
      throw new Error('covenix: schemas passed to registerSchemas must be named via .meta({ id })');
    }
    // `schema()` converts, hoists nested named schemas, and registers this one.
    this.schema(schema);
  }

  /**
   * Decomposes a `@Params`/`@Query`/`@Headers`/`@Cookies` object schema into
   * individual OpenAPI parameters — one per property. Path parameters are always
   * required. A property marked `.meta({ deprecated: true })` sets `deprecated`
   * on the parameter object itself (the canonical OpenAPI location, vs. the
   * nested schema). Reserved headers (`authorization`/`accept`/`content-type`)
   * are dropped from the `header` location: OpenAPI handles those elsewhere and
   * ignores them as parameters.
   */
  private parameters(
    schema: ZodType,
    location: 'path' | 'query' | 'header' | 'cookie',
  ): OpenAPIV3_1.ParameterObject[] {
    // Parameters are request input: a `.default()` field is not required.
    const { json } = this.convert(schema, 'input');
    this.hoist(json);
    const properties = (json['properties'] ?? {}) as Record<string, JsonSchema>;
    const required = new Set((json['required'] as string[] | undefined) ?? []);
    return Object.entries(properties)
      .filter(([name]) => !(location === 'header' && RESERVED_HEADERS.has(name.toLowerCase())))
      .map(([name, propSchema]) => {
        const parameter: OpenAPIV3_1.ParameterObject = {
          name,
          in: location,
          required: location === 'path' ? true : required.has(name),
          schema: asParameterSchema(propSchema),
        };
        // Hoist a property-level `deprecated` onto the parameter, dropping the
        // redundant nested copy so the output matches a hand-written spec.
        if (typeof propSchema === 'object' && propSchema['deprecated'] === true) {
          parameter.deprecated = true;
          delete propSchema['deprecated'];
        }
        return parameter;
      });
  }

  /** Moves nested `$defs` into components, strips `$schema`, and rewrites refs. */
  private hoist(json: JsonObject): void {
    if (JSON.stringify(json).includes('"$ref":"#"')) {
      // An unnamed schema recursing through its root: `#` would mean the OpenAPI
      // document itself, and there is no component name to point at instead.
      throw new Error(
        'covenix: recursive schema without a name; name it with .meta({ id }) so the document can refer to it',
      );
    }
    const defs = json['$defs'] as Record<string, JsonObject> | undefined;
    if (defs) {
      for (const [name, def] of Object.entries(defs)) {
        delete def['$schema'];
        rewriteRefs(def);
        this.schemas[name] = asSchemaObject(def);
      }
      delete json['$defs'];
    }
    delete json['$schema'];
    rewriteRefs(json);
  }
}

/**
 * Builds an OpenAPI 3.1 document from controller sources (prototype + optional
 * registration `basePrefix`). Independent of route mounting — only reads
 * class-level metadata.
 */
export function generateOpenApiDocument(
  sources: ControllerSource[],
  info: OpenApiInfo,
  options: OpenApiOptions = {},
): OpenApiDocument {
  const document = new DocumentBuilder().build(sources, info, options);
  // The builder always emits 3.1 (covenix's native form); down-convert if asked.
  return options.specVersion === '3.0' ? downConvertToV30(document) : document;
}

/**
 * One static controller for {@link generateSwagger}: either a controller class
 * directly, or a class wrapped with a registration-time `prefix` and/or
 * `operationIdPrefix` (the static analogue of `api.register(c, { prefix })` /
 * `api.group(prefix, …)`).
 */
export type StaticController =
  | { prototype: object }
  | {
      controller: { prototype: object };
      prefix?: string | undefined;
      operationIdPrefix?: string | undefined;
    };

/**
 * Standalone, instance-free OpenAPI generation: pass the controller classes
 * directly. Swagger is derived entirely from class-level metadata, so no
 * instances (and thus no dependency wiring) are needed — the lightest path for
 * CI spec checks and client codegen.
 *
 * @param controllers - The controller classes (constructors, not instances).
 *   To mirror grouped/prefixed registration, wrap a class as
 *   `{ controller, prefix }` to prepend a base path (e.g. `{ controller: UsersController, prefix: '/v1' }`).
 * @param info - OpenAPI `info` block. Defaults to `{ title: 'API', version: '1.0.0' }`.
 * @param options - Extra inputs: `securitySchemes` (needed when routes use
 *   `@Security`, since scheme definitions aren't carried on the classes) and
 *   `specVersion` (`'3.1'` by default; `'3.0'` to down-convert).
 * @returns The assembled OpenAPI document (3.1 by default).
 *
 * @example
 * ```ts
 * const doc = generateSwagger([UsersController, HealthController]);
 * const v1 = generateSwagger([{ controller: UsersController, prefix: '/v1' }]);
 * ```
 */
export function generateSwagger(
  controllers: StaticController[],
  info: OpenApiInfo = { title: 'API', version: '1.0.0' },
  options: OpenApiOptions = {},
): OpenApiDocument {
  return generateOpenApiDocument(toControllerSources(controllers), info, options);
}
