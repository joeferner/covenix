import { describe, expect, it } from 'vitest';
import SwaggerParser from '@apidevtools/swagger-parser';
import { z } from 'zod';
import { generateSwagger, toJsonSchema } from './swagger.js';
import { apiKey as apiKeyScheme, basic, bearer, oauth2 } from './security.js';
import { Covenix } from './covenix.js';
import {
  Body,
  Deprecated,
  Description,
  Example,
  Get,
  OperationId,
  Params,
  Post,
  Query,
  Returns,
  ReturnsFile,
  Route,
  Security,
  Summary,
  Tags,
} from './decorators.js';

describe('toJsonSchema', () => {
  it('converts a Zod object to JSON Schema', () => {
    const schema = z.object({ id: z.string(), n: z.number().optional() });

    expect(toJsonSchema(schema)).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, n: { type: 'number' } },
      required: ['id'],
    });
  });

  it('reflects coercion and defaults', () => {
    const schema = z.object({ page: z.coerce.number().int().default(1) });
    const json = toJsonSchema(schema);

    expect(json.properties?.page).toMatchObject({ type: 'integer', default: 1 });
  });

  it('emits $ref/$defs for nested named (.meta({ id })) schemas', () => {
    const Inner = z.object({ x: z.string() }).meta({ id: 'Inner' });
    const Outer = z.object({ inner: Inner });
    const json = toJsonSchema(Outer);

    expect(json.properties?.inner).toMatchObject({ $ref: '#/$defs/Inner' });
    expect(json.$defs?.Inner).toMatchObject({ type: 'object' });
  });

  it('inlines the body of a named root schema rather than a bare $ref', () => {
    const Named = z.object({ x: z.string() }).meta({ id: 'Named' });
    const json = toJsonSchema(Named);

    expect(json).not.toHaveProperty('$ref');
    expect(json).not.toHaveProperty('$defs');
    expect(json).toMatchObject({ type: 'object', properties: { x: { type: 'string' } } });
  });

  it('keeps the $defs entry of a recursive named root schema', () => {
    const Node: z.ZodType = z
      .object({
        name: z.string(),
        get children() {
          return z.array(Node);
        },
      })
      .meta({ id: 'TreeNode' });
    const json = toJsonSchema(Node);

    expect(json).not.toHaveProperty('$ref');
    expect(json).toMatchObject({ type: 'object', properties: { name: { type: 'string' } } });
    // Every `#/$defs/X` reference left in the output still resolves.
    const refs = [...JSON.stringify(json).matchAll(/"#\/\$defs\/([^"]+)"/g)].map((m) => m[1]);
    for (const ref of refs) {
      expect(json.$defs).toHaveProperty(ref as string);
    }
  });
});

describe('api.swagger()', () => {
  const User = z.object({ id: z.string(), name: z.string() }).meta({ id: 'User' });
  const CreateUser = z.object({ name: z.string() }).meta({ id: 'CreateUser' });

  @Route('users')
  @Tags('Users')
  class UsersController {
    @Get('{id}')
    @Summary('Get a user')
    @Params(z.object({ id: z.string() }))
    @Query(z.object({ verbose: z.coerce.boolean().optional() }))
    @Returns(200, User)
    public get(): unknown {
      return null;
    }

    @Post()
    @Body(CreateUser)
    @Returns(201, User)
    public create(): unknown {
      return null;
    }
  }

  function buildDoc(): ReturnType<Covenix['swagger']> {
    const api = new Covenix({ info: { title: 'My API', version: '1.0.0' } });
    api.register(new UsersController());
    return api.swagger();
  }

  it('assembles document, paths, tags, summary, and parameters', () => {
    const doc = buildDoc();

    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info).toEqual({ title: 'My API', version: '1.0.0' });

    const get = doc.paths?.['/users/{id}']?.get;
    expect(get?.tags).toEqual(['Users']);
    expect(get?.summary).toBe('Get a user');

    const params = get?.parameters ?? [];
    expect(params).toContainEqual(
      expect.objectContaining({ name: 'id', in: 'path', required: true }),
    );
    expect(params).toContainEqual(
      expect.objectContaining({ name: 'verbose', in: 'query', required: false }),
    );
  });

  it('decomposes a named (.meta({ id })) parameter schema and keeps named bodies intact', () => {
    // Zod 4.6+ emits a named root as a bare `$ref` into `$defs`; covenix must
    // still find its properties, and must not register a self-referencing component.
    const ItemRef = z
      .object({ id: z.string(), verbose: z.coerce.boolean().optional() })
      .meta({ id: 'ItemRef' });

    @Route('items')
    class ItemsController {
      @Get()
      @Query(ItemRef)
      @Returns(200, z.object({ ok: z.boolean() }))
      public info(): unknown {
        return null;
      }

      @Post()
      @Body(ItemRef)
      @Returns(200, ItemRef)
      public save(): unknown {
        return null;
      }
    }
    const api = new Covenix({ info: { title: 'T', version: '1.0.0' } });
    api.register(new ItemsController());
    const doc = api.swagger();

    expect(doc.paths?.['/items']?.get?.parameters).toEqual([
      { name: 'id', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'verbose', in: 'query', required: false, schema: { type: 'boolean' } },
    ]);
    expect(doc.components?.schemas?.['ItemRef']).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, verbose: { type: 'boolean' } },
      required: ['id'],
      additionalProperties: false,
    });
  });

  it('hoists a property-level deprecated flag onto the parameter object', () => {
    @Route('reports')
    class ReportsController {
      @Get()
      @Query(
        z.object({
          sort: z.string().optional(),
          legacy: z.string().optional().meta({ deprecated: true }),
        }),
      )
      @Returns(200, z.object({ ok: z.boolean() }))
      public list(): unknown {
        return null;
      }
    }
    const api = new Covenix({ info: { title: 'T', version: '1.0.0' } });
    api.register(new ReportsController());
    const params = api.swagger().paths?.['/reports']?.get?.parameters ?? [];

    const legacy = params.find((p) => 'name' in p && p.name === 'legacy');
    expect(legacy).toMatchObject({ name: 'legacy', in: 'query', deprecated: true });
    // The redundant nested copy is dropped from the parameter's schema.
    expect((legacy as { schema?: Record<string, unknown> }).schema).not.toHaveProperty(
      'deprecated',
    );

    const sort = params.find((p) => 'name' in p && p.name === 'sort');
    expect(sort).not.toHaveProperty('deprecated');
  });

  it('refs named schemas into components for responses and bodies', () => {
    const doc = buildDoc();

    const okSchema = doc.paths?.['/users/{id}']?.get?.responses?.['200'];
    expect(okSchema).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } },
    });

    const post = doc.paths?.['/users']?.post;
    expect(post?.requestBody).toMatchObject({
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/CreateUser' } },
      },
    });

    expect(Object.keys(doc.components?.schemas ?? {})).toEqual(
      expect.arrayContaining(['User', 'CreateUser']),
    );
  });

  it('emits a binary media type for @ReturnsFile', () => {
    @Route('files')
    class FileController {
      @Get('default')
      @ReturnsFile(200)
      public a(): null {
        return null;
      }

      @Get('csv')
      @ReturnsFile(200, { contentType: 'text/csv', description: 'A CSV export' })
      public b(): null {
        return null;
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new FileController());
    const doc = api.swagger();

    // Default media type when none is given.
    expect(doc.paths?.['/files/default']?.get?.responses?.['200']).toMatchObject({
      content: {
        'application/octet-stream': {
          schema: { type: 'string', format: 'binary' },
        },
      },
    });
    // Explicit media type + description.
    expect(doc.paths?.['/files/csv']?.get?.responses?.['200']).toMatchObject({
      description: 'A CSV export',
      content: { 'text/csv': { schema: { type: 'string', format: 'binary' } } },
    });
  });

  it('attaches @Returns headers to the matching response', () => {
    @Route('widgets')
    class WidgetController {
      @Get()
      @Returns(200, z.object({ ok: z.boolean() }), {
        headers: { 'X-Total-Count': z.number().int(), 'X-Request-Id': z.string() },
      })
      public list(): unknown {
        return { ok: true };
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new WidgetController());
    const res200 = api.swagger().paths?.['/widgets']?.get?.responses?.['200'];

    expect(res200).toMatchObject({
      headers: {
        'X-Total-Count': { schema: { type: 'integer' } },
        'X-Request-Id': { schema: { type: 'string' } },
      },
    });
  });

  it('emits a multipart/form-data body when @Body has a file field', () => {
    @Route('uploads')
    class UploadController {
      @Post()
      @Body(
        z.object({
          avatar: z.file().max(2_000_000).mime(['image/png']),
          photos: z.array(z.file()).max(4),
          caption: z.string().optional(),
        }),
      )
      @Returns(200, z.object({ ok: z.boolean() }))
      public upload(): unknown {
        return { ok: true };
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new UploadController());
    const post = api.swagger().paths?.['/uploads']?.post;

    expect(post?.requestBody).toMatchObject({
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              avatar: { type: 'string', format: 'binary' },
              photos: { type: 'array', items: { type: 'string', format: 'binary' } },
              caption: { type: 'string' },
            },
          },
        },
      },
    });
    // Not the JSON media type.
    expect(post?.requestBody).not.toHaveProperty(['content', 'application/json']);
  });

  it('emits summary, description, explicit operationId, and deprecated', () => {
    @Route('widgets')
    class WidgetController {
      @Get('{id}')
      @Summary('Get a widget')
      @Description('Returns a single widget by its id.')
      @OperationId('getWidget')
      @Deprecated()
      @Returns(200, z.object({ id: z.string() }))
      public get(): unknown {
        return null;
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new WidgetController());
    const op = api.swagger().paths?.['/widgets/{id}']?.get;

    expect(op).toMatchObject({
      summary: 'Get a widget',
      description: 'Returns a single widget by its id.',
      operationId: 'getWidget',
      deprecated: true,
    });
  });

  it('defaults operationId to the handler method name when @OperationId is absent', () => {
    @Route('gadgets')
    class GadgetController {
      @Get()
      @Returns(200, z.object({ ok: z.boolean() }))
      public listGadgets(): unknown {
        return null;
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new GadgetController());
    const op = api.swagger().paths?.['/gadgets']?.get;

    expect(op?.operationId).toBe('listGadgets');
    expect(op).not.toHaveProperty('deprecated'); // only set when @Deprecated
  });

  it('emits extended info, servers, externalDocs, and top-level tags', () => {
    @Route('things')
    class ThingController {
      @Get()
      @Returns(200, z.object({ ok: z.boolean() }))
      public list(): unknown {
        return null;
      }
    }

    const api = new Covenix({
      info: { title: 'My API', version: '2.0.0', description: 'Does things.' },
      servers: [{ url: 'https://api.example.com/v1' }],
      externalDocs: { url: 'https://docs.example.com' },
      tags: [{ name: 'Things', description: 'Thing operations.' }],
    });
    api.register(new ThingController());
    const doc = api.swagger();

    expect(doc.info).toMatchObject({
      title: 'My API',
      version: '2.0.0',
      description: 'Does things.',
    });
    expect(doc.servers).toEqual([{ url: 'https://api.example.com/v1' }]);
    expect(doc.externalDocs).toEqual({ url: 'https://docs.example.com' });
    expect(doc.tags).toEqual([{ name: 'Things', description: 'Thing operations.' }]);
  });

  it('emits a @Returns description on the matching response', () => {
    @Route('orders')
    class OrderController {
      @Get('{id}')
      @Returns(200, z.object({ id: z.string() }), { description: 'The order' })
      @Returns(404, z.object({ error: z.string() }), { description: 'No such order' })
      public get(): unknown {
        return null;
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new OrderController());
    const responses = api.swagger().paths?.['/orders/{id}']?.get?.responses;

    expect(responses?.['200']).toMatchObject({ description: 'The order' });
    expect(responses?.['404']).toMatchObject({ description: 'No such order' });
  });

  it('emits a no-body response for @Returns(status) with no schema', () => {
    @Route('things')
    class ThingController {
      @Get('{id}')
      @Returns(204)
      public remove(): null {
        return null;
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new ThingController());
    const res204 = api.swagger().paths?.['/things/{id}']?.get?.responses?.['204'];

    expect(res204).toBeDefined();
    expect(res204).not.toHaveProperty('content');
  });

  it('surfaces @Example values on request and response media types', () => {
    const Created = z.object({ id: z.string() }).meta({ id: 'Created' });
    const CreateBody = z.object({ name: z.string() }).meta({ id: 'CreateBody' });

    @Route('widgets')
    class WidgetController {
      @Post()
      @Body(CreateBody)
      @Example({ name: 'gizmo' })
      @Returns(201, Created)
      @Example({ id: 'w_1' }, 201)
      public create(): unknown {
        return null;
      }
    }

    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new WidgetController());
    const doc = api.swagger();

    const post = doc.paths?.['/widgets']?.post;
    expect(post?.requestBody).toMatchObject({
      content: { 'application/json': { example: { name: 'gizmo' } } },
    });
    expect(post?.responses?.['201']).toMatchObject({
      content: { 'application/json': { example: { id: 'w_1' } } },
    });
  });

  it('emits per-operation security (stacked = OR) and components.securitySchemes', () => {
    @Route('admin')
    class AdminController {
      @Get('a')
      @Security('bearerAuth', ['admin'])
      @Returns(200, z.object({ ok: z.boolean() }))
      public a(): unknown {
        return { ok: true };
      }

      @Get('b')
      @Security('bearerAuth')
      @Security('apiKey')
      @Returns(200, z.object({ ok: z.boolean() }))
      public b(): unknown {
        return { ok: true };
      }
    }

    const api = new Covenix({
      info: { title: 'API', version: '1.0.0' },
      security: {
        bearerAuth: bearer(() => ({})),
        apiKey: apiKeyScheme({ in: 'header', name: 'X-API-Key' }, () => ({})),
      },
    });
    api.register(new AdminController());
    const doc = api.swagger();

    // Single requirement with scopes.
    expect(doc.paths?.['/admin/a']?.get?.security).toEqual([{ bearerAuth: ['admin'] }]);
    // Stacked decorators → two requirement objects (OR), in source order.
    expect(doc.paths?.['/admin/b']?.get?.security).toEqual([{ bearerAuth: [] }, { apiKey: [] }]);
    // Scheme definitions land in components.
    expect(doc.components?.securitySchemes).toMatchObject({
      bearerAuth: { type: 'http', scheme: 'bearer' },
      apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
    });
  });

  it('emits the description option of every scheme builder', async () => {
    @Route('secure')
    class SecureController {
      @Get()
      @Security('bearerAuth')
      @Security('basicAuth')
      @Security('apiKey')
      @Security('oauth')
      @Returns(200, z.object({ ok: z.boolean() }))
      public get(): unknown {
        return { ok: true };
      }
    }
    const flows = {
      clientCredentials: { tokenUrl: 'https://auth.test/token', scopes: { read: 'Read' } },
    };
    const api = new Covenix({
      info: { title: 'API', version: '1.0.0' },
      security: {
        bearerAuth: bearer(() => ({}), { bearerFormat: 'JWT', description: 'A **JWT**.' }),
        basicAuth: basic(() => ({}), { description: 'User and password.' }),
        apiKey: apiKeyScheme({ in: 'header', name: 'X-API-Key' }, () => ({}), {
          description: 'Key from the dashboard.',
        }),
        oauth: oauth2(flows, () => ({}), { description: 'Client credentials.' }),
        plain: bearer(() => ({})),
      },
    });
    api.register(new SecureController());
    const doc = api.swagger();

    expect(doc.components?.securitySchemes).toEqual({
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'A **JWT**.',
      },
      basicAuth: { type: 'http', scheme: 'basic', description: 'User and password.' },
      apiKey: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
        description: 'Key from the dashboard.',
      },
      oauth: { type: 'oauth2', flows, description: 'Client credentials.' },
      plain: { type: 'http', scheme: 'bearer' },
    });
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
    await expect(
      SwaggerParser.validate(api.swagger({ specVersion: '3.0' })),
    ).resolves.toBeDefined();
  });

  describe('specVersion', () => {
    const Thing = z
      .object({
        name: z.string().nullable(), // anyOf [string, null] → nullable
        count: z.number().gt(0).lt(10), // exclusive bounds (numeric → boolean)
        kind: z.literal('widget'), // const → enum
        avatar: z.file().mime(['image/png']).optional(), // contentEncoding/contentMediaType
      })
      .meta({ id: 'Thing' });

    @Route('things')
    class ThingsController {
      @Post()
      @Body(Thing)
      @Returns(200, Thing)
      public create(): unknown {
        return null;
      }
    }

    function doc(specVersion?: '3.0' | '3.1'): ReturnType<Covenix['swagger']> {
      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new ThingsController());
      return api.swagger(specVersion ? { specVersion } : {});
    }

    it('emits 3.1.0 by default', () => {
      expect(doc().openapi).toBe('3.1.0');
    });

    it('down-converts to 3.0.3 with 3.0-shaped schemas', () => {
      const d = doc('3.0');
      expect(d.openapi).toBe('3.0.3');
      expect(d.components?.schemas?.['Thing']).toMatchObject({
        properties: {
          name: { type: 'string', nullable: true }, // anyOf[..., null] collapsed
          count: { minimum: 0, maximum: 10, exclusiveMinimum: true, exclusiveMaximum: true },
          kind: { enum: ['widget'] }, // const → enum
          avatar: { type: 'string', format: 'binary' }, // 3.1 annotations dropped
        },
      });
      const props = (d.components?.schemas?.['Thing'] as { properties: Record<string, object> })
        .properties;
      expect(props['name']).not.toHaveProperty('anyOf');
      expect(props['kind']).not.toHaveProperty('const');
      expect(props['avatar']).not.toHaveProperty('contentEncoding');
    });
  });

  describe('registerSchemas (standalone components)', () => {
    const WsChatMessage = z
      .object({ kind: z.literal('chat'), text: z.string() })
      .meta({ id: 'WsChatMessage' });

    @Route('things')
    class ThingController {
      @Get()
      @Returns(200, z.object({ ok: z.boolean() }))
      public list(): unknown {
        return null;
      }
    }

    it('emits a standalone schema under components.schemas (via api.swagger({ schemas }))', () => {
      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new ThingController());
      const doc = api.swagger({ schemas: [WsChatMessage] });

      expect(doc.components?.schemas?.['WsChatMessage']).toMatchObject({
        type: 'object',
        properties: { kind: { const: 'chat' }, text: { type: 'string' } },
      });
    });

    it('emits a standalone schema via generateSwagger options (same shape)', () => {
      const doc = generateSwagger([ThingController], undefined, { schemas: [WsChatMessage] });
      expect(doc.components?.schemas).toHaveProperty('WsChatMessage');
    });

    it('throws when a standalone schema is not named via .meta({ id })', () => {
      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      expect(() => api.swagger({ schemas: [z.object({ x: z.string() })] })).toThrow(
        /named via \.meta/,
      );
    });
  });

  describe('discriminator (z.discriminatedUnion)', () => {
    const Message = z
      .object({ type: z.literal('message'), text: z.string() })
      .meta({ id: 'Message' });
    const Presence = z
      .object({ type: z.literal('presence'), online: z.boolean() })
      .meta({ id: 'Presence' });
    const Notification = z
      .discriminatedUnion('type', [Message, Presence])
      .meta({ id: 'Notification' });

    @Route('events')
    class EventController {
      @Get()
      @Returns(200, Notification)
      public list(): unknown {
        return null;
      }
    }

    function notificationSchema(specVersion?: '3.0' | '3.1'): Record<string, unknown> {
      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new EventController());
      const doc = api.swagger(specVersion ? { specVersion } : {});
      return doc.components?.schemas?.['Notification'] as Record<string, unknown>;
    }

    it('emits oneOf + discriminator with a $ref mapping for named variants', () => {
      const schema = notificationSchema();
      expect(schema['oneOf']).toEqual([
        { $ref: '#/components/schemas/Message' },
        { $ref: '#/components/schemas/Presence' },
      ]);
      expect(schema['discriminator']).toEqual({
        propertyName: 'type',
        mapping: {
          message: '#/components/schemas/Message',
          presence: '#/components/schemas/Presence',
        },
      });
    });

    it('survives the 3.0 down-convert', () => {
      const schema = notificationSchema('3.0');
      expect(schema['discriminator']).toEqual({
        propertyName: 'type',
        mapping: {
          message: '#/components/schemas/Message',
          presence: '#/components/schemas/Presence',
        },
      });
      // The discriminator property is still 3.0-shaped on the variant.
      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new EventController());
      const doc = api.swagger({ specVersion: '3.0' });
      expect(
        (doc.components?.schemas?.['Message'] as Record<string, unknown>)['properties'],
      ).toMatchObject({ type: { enum: ['message'] } });
    });

    it('detects a named union nested inside another schema', () => {
      const Envelope = z.object({ id: z.string(), payload: Notification }).meta({ id: 'Envelope' });

      @Route('envelopes')
      class EnvelopeController {
        @Get()
        @Returns(200, Envelope)
        public list(): unknown {
          return null;
        }
      }

      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new EnvelopeController());
      const schema = api.swagger().components?.schemas?.['Notification'] as Record<string, unknown>;
      expect(schema['discriminator']).toMatchObject({ propertyName: 'type' });
    });

    it('omits the mapping when a variant is anonymous, keeping propertyName', () => {
      const NamedVariant = z.object({ kind: z.literal('a'), x: z.number() }).meta({ id: 'VarA' });
      const AnonVariant = z.object({ kind: z.literal('b'), y: z.string() }); // no .meta({ id })
      const Mixed = z.discriminatedUnion('kind', [NamedVariant, AnonVariant]).meta({ id: 'Mixed' });

      @Route('mixed')
      class MixedController {
        @Get()
        @Returns(200, Mixed)
        public list(): unknown {
          return null;
        }
      }

      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new MixedController());
      const schema = api.swagger().components?.schemas?.['Mixed'] as Record<string, unknown>;
      expect(schema['discriminator']).toEqual({ propertyName: 'kind' });
      expect(schema['discriminator']).not.toHaveProperty('mapping');
    });

    it('leaves a plain z.union without a discriminator', () => {
      const A = z.object({ a: z.string() }).meta({ id: 'PlainA' });
      const B = z.object({ b: z.number() }).meta({ id: 'PlainB' });
      const Plain = z.union([A, B]).meta({ id: 'PlainUnion' });

      @Route('plain')
      class PlainController {
        @Get()
        @Returns(200, Plain)
        public list(): unknown {
          return null;
        }
      }

      const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
      api.register(new PlainController());
      const schema = api.swagger().components?.schemas?.['PlainUnion'] as Record<string, unknown>;
      expect(schema).not.toHaveProperty('discriminator');
      expect(schema).toHaveProperty('anyOf');
    });
  });

  it('generateSwagger(classes) matches api.swagger() for the same controllers', () => {
    const info = { title: 'My API', version: '1.0.0' };

    const api = new Covenix({ info });
    api.register(new UsersController());
    const fromInstance = api.swagger();

    const fromClasses = generateSwagger([UsersController], info);

    expect(fromClasses).toEqual(fromInstance);
  });
});

describe('request side: .default() fields are optional', () => {
  /** Swagger of one controller class (static generation). */
  function docOf(controller: { prototype: object }): ReturnType<typeof generateSwagger> {
    return generateSwagger([controller]);
  }

  it('documents a defaulted query parameter as not required', async () => {
    @Route('items')
    class Items {
      @Get('{id}')
      @Params(z.object({ id: z.string().default('x') }))
      @Query(z.object({ offset: z.coerce.number().int().default(0), q: z.string() }))
      @Returns(200, z.object({ ok: z.boolean() }))
      public list(): unknown {
        return null;
      }
    }
    const doc = docOf(Items);
    const params = doc.paths?.['/items/{id}']?.get?.parameters ?? [];

    expect(params.map((p) => ('name' in p ? [p.name, p.required] : []))).toEqual([
      ['id', true], // path parameters are always required
      ['offset', false],
      ['q', true],
    ]);
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
  });

  it('documents an inline request body in input form', () => {
    @Route('items')
    class Items {
      @Post()
      @Body(z.object({ name: z.string(), tags: z.array(z.string()).default([]) }))
      @Returns(200, z.object({ name: z.string(), tags: z.array(z.string()) }))
      public create(): unknown {
        return null;
      }
    }
    const post = docOf(Items).paths?.['/items']?.post;

    expect(post?.requestBody).toMatchObject({
      content: { 'application/json': { schema: { required: ['name'] } } },
    });
    // Unknown keys are stripped, not rejected: no `additionalProperties: false`.
    expect(JSON.stringify(post?.requestBody)).not.toContain('additionalProperties');
    // The response still describes what the handler produces.
    expect(post?.responses?.['200']).toMatchObject({
      content: {
        'application/json': {
          schema: { required: ['name', 'tags'], additionalProperties: false },
        },
      },
    });
  });

  it('splits a named schema whose input differs into an <id>Input component', async () => {
    const KeyRef = z
      .object({ key: z.string(), encoding: z.enum(['utf8', 'base64']).default('utf8') })
      .meta({ id: 'KeyRef' });
    const Tag = z.object({ tag: z.string() }).meta({ id: 'Tag' });

    @Route('keys')
    class Keys {
      @Post()
      @Body(z.object({ ref: KeyRef, tag: Tag }))
      @Returns(200, z.object({ ref: KeyRef, tag: Tag }))
      public save(): unknown {
        return null;
      }

      @Post('direct')
      @Body(KeyRef)
      @Returns(200, KeyRef)
      public direct(): unknown {
        return null;
      }
    }
    const doc = docOf(Keys);

    expect(doc.components?.schemas).toEqual({
      KeyRef: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          encoding: { default: 'utf8', type: 'string', enum: ['utf8', 'base64'] },
        },
        required: ['key', 'encoding'],
        additionalProperties: false,
      },
      KeyRefInput: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          encoding: { default: 'utf8', type: 'string', enum: ['utf8', 'base64'] },
        },
        required: ['key'],
      },
      // No defaults: one component, shared by requests and responses.
      Tag: {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['tag'],
        additionalProperties: false,
      },
    });
    expect(doc.paths?.['/keys']?.post?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: {
              ref: { $ref: '#/components/schemas/KeyRefInput' },
              tag: { $ref: '#/components/schemas/Tag' },
            },
          },
        },
      },
    });
    expect(doc.paths?.['/keys/direct']?.post?.requestBody).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/KeyRefInput' } } },
    });
    expect(doc.paths?.['/keys/direct']?.post?.responses?.['200']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/KeyRef' } } },
    });
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
    await expect(
      SwaggerParser.validate(generateSwagger([Keys], undefined, { specVersion: '3.0' })),
    ).resolves.toBeDefined();
  });

  it('gives a named parent of a differing child an input variant that refers to the child’s', () => {
    const Child = z.object({ n: z.number().default(1) }).meta({ id: 'Child' });
    const Parent = z.object({ child: Child }).meta({ id: 'Parent' });

    @Route('p')
    class P {
      @Post()
      @Body(Parent)
      @Returns(200, Parent)
      public save(): unknown {
        return null;
      }
    }
    const schemas = docOf(P).components?.schemas ?? {};

    expect(Object.keys(schemas).sort()).toEqual(['Child', 'ChildInput', 'Parent', 'ParentInput']);
    expect(schemas['ParentInput']).toMatchObject({
      properties: { child: { $ref: '#/components/schemas/ChildInput' } },
    });
    expect(schemas['Parent']).toMatchObject({
      properties: { child: { $ref: '#/components/schemas/Child' } },
    });
  });

  it('suffixes the input name when <id>Input is already taken', () => {
    const KeyRef = z.object({ n: z.number().default(1) }).meta({ id: 'KeyRef' });
    const Taken = z.object({ other: z.string() }).meta({ id: 'KeyRefInput' });

    @Route('k')
    class K {
      @Get()
      @Returns(200, Taken)
      public taken(): unknown {
        return null;
      }

      @Post()
      @Body(KeyRef)
      @Returns(200, KeyRef)
      public save(): unknown {
        return null;
      }
    }
    const doc = docOf(K);

    expect(doc.components?.schemas?.['KeyRefInput']).toMatchObject({
      properties: { other: { type: 'string' } },
    });
    expect(doc.paths?.['/k']?.post?.requestBody).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/KeyRefInput2' } } },
    });
  });

  it('maps the discriminator of an input variant to the variants’ input components', () => {
    const Message = z
      .object({ type: z.literal('message'), text: z.string().default('') })
      .meta({ id: 'Message' });
    const Presence = z
      .object({ type: z.literal('presence'), online: z.boolean() })
      .meta({ id: 'Presence' });
    const Event = z.discriminatedUnion('type', [Message, Presence]).meta({ id: 'Event' });

    @Route('events')
    class Events {
      @Post()
      @Body(Event)
      @Returns(200, Event)
      public send(): unknown {
        return null;
      }
    }
    const schemas = docOf(Events).components?.schemas ?? {};

    expect(schemas['Event']).toMatchObject({
      discriminator: {
        propertyName: 'type',
        mapping: {
          message: '#/components/schemas/Message',
          presence: '#/components/schemas/Presence',
        },
      },
    });
    expect(schemas['EventInput']).toMatchObject({
      discriminator: {
        propertyName: 'type',
        mapping: {
          message: '#/components/schemas/MessageInput',
          presence: '#/components/schemas/Presence',
        },
      },
    });
  });
});

describe('recursive schemas', () => {
  function docOf(
    body: z.ZodType,
    returns: z.ZodType,
    specVersion?: '3.0',
  ): ReturnType<typeof generateSwagger> {
    @Route('t')
    class C {
      @Post()
      @Body(body)
      @Returns(200, returns)
      public go(): unknown {
        return null;
      }
    }
    return generateSwagger([C], undefined, specVersion ? { specVersion } : {});
  }

  const jsonValue = {
    anyOf: [
      { type: 'string' },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'null' },
      { type: 'array', items: { $ref: '#/components/schemas/JsonValue' } },
      {
        type: 'object',
        propertyNames: { type: 'string' },
        additionalProperties: { $ref: '#/components/schemas/JsonValue' },
      },
    ],
  };

  it('names an unnamed z.json() component JsonValue, nested or at the root', async () => {
    const doc = docOf(z.object({ doc: z.json() }), z.json());
    const post = doc.paths?.['/t']?.post;

    expect(doc.components?.schemas).toEqual({ JsonValue: jsonValue });
    expect(post?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: { properties: { doc: { $ref: '#/components/schemas/JsonValue' } } },
        },
      },
    });
    expect(post?.responses?.['200']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/JsonValue' } } },
    });
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
    await expect(
      SwaggerParser.validate(docOf(z.object({ doc: z.json() }), z.json(), '3.0')),
    ).resolves.toBeDefined();
  });

  it('refers to a named recursive schema used at the root', async () => {
    const Node: z.ZodType = z
      .object({ name: z.string(), children: z.array(z.lazy(() => Node)) })
      .meta({ id: 'TreeNode' });
    const doc = docOf(z.object({ ok: z.boolean() }), Node);

    expect(JSON.stringify(doc)).not.toContain('"$ref":"#"');
    expect(doc.components?.schemas?.['TreeNode']).toMatchObject({
      properties: {
        children: { type: 'array', items: { $ref: '#/components/schemas/TreeNode' } },
      },
    });
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
  });

  it('throws a clear error for an unnamed schema recursing through its root', () => {
    const Node: z.ZodType = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    expect(() => docOf(z.object({ ok: z.boolean() }), Node)).toThrow(
      /recursive schema without a name/,
    );
  });
});

describe('shared (class-level) @Returns', () => {
  const ApiError = z.object({ message: z.string() }).meta({ id: 'ApiError' });
  const NotFound = z.object({ detail: z.string() }).meta({ id: 'NotFound' });

  @Route('widgets')
  @Returns(401, ApiError, { description: 'Unauthorized' })
  @Returns(422, ApiError)
  class WidgetController {
    @Get()
    @Returns(200, z.object({ ok: z.boolean() }))
    public list(): null {
      return null;
    }

    @Get('{id}')
    @Returns(200, z.object({ ok: z.boolean() }))
    @Returns(422, NotFound) // overrides the shared 422 for this route only
    public get(): null {
      return null;
    }
  }

  function doc(): ReturnType<Covenix['swagger']> {
    const api = new Covenix({ info: { title: 'API', version: '1.0.0' } });
    api.register(new WidgetController());
    return api.swagger();
  }

  it('merges shared responses into every route in the controller', () => {
    const responses = doc().paths?.['/widgets']?.get?.responses;
    expect(Object.keys(responses ?? {}).sort()).toEqual(['200', '401', '422']);
    expect(responses?.['401']).toMatchObject({
      description: 'Unauthorized',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    });
  });

  it("lets a route's own @Returns override the shared one for the same status", () => {
    const responses = doc().paths?.['/widgets/{id}']?.get?.responses;
    // 401 still shared; 422 is the route-specific NotFound, not the shared ApiError.
    expect(responses?.['401']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    });
    expect(responses?.['422']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/NotFound' } } },
    });
  });
});
