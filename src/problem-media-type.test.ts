import { describe, expect, expectTypeOf, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import createError from 'http-errors';
import { z } from 'zod';
import { Body, Get, Params, Post, Returns, ReturnsProblem, Route } from './decorators.js';
import { BodyParam, Param } from './parameters.js';
import { Covenix } from './covenix.js';
import { HttpResponse } from './http-response.js';
import { generateContract } from './contract.js';
import { generateSwagger } from './swagger.js';
import {
  ProblemDetailsSchema,
  ResponseValidationError,
  covenixErrorHandler,
  type ProblemDetails,
} from './errors.js';

const Thing = z.object({ id: z.string() }).meta({ id: 'Thing' });

@Route('things')
@ReturnsProblem(401, { description: 'Not signed in' })
class ThingsController {
  @Get('{id}')
  @Params(z.object({ id: z.string() }))
  @Returns(200, Thing, { mediaType: 'application/hal+json' })
  @ReturnsProblem(404, { description: 'No such thing' })
  public get(@Param('id') id: string): unknown {
    switch (id) {
      case 'missing':
        throw new createError.NotFound('no thing');
      case 'explicit':
        return new HttpResponse(
          { type: 'about:blank', title: 'Not Found', status: 404, extra: 'stripped' },
          { status: 404 },
        );
      case 'custom-type':
        return new HttpResponse({ id }, { headers: { 'Content-Type': 'application/json' } });
      case 'broken':
        throw new ResponseValidationError([]);
      default:
        return { id };
    }
  }

  @Post()
  @Body(z.object({ name: z.string().min(3) }))
  @Returns(201, Thing)
  @ReturnsProblem(422)
  public create(@BodyParam('name') name: string): unknown {
    return { id: name };
  }
}

const info = { title: 'Things', version: '1.0.0' };

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  const api = new Covenix({ info });
  api.register(new ThingsController());
  api.mount(app);
  app.use(covenixErrorHandler({ all: true, onServerError: () => {} }));
  return app;
}

describe('ProblemDetailsSchema', () => {
  it('matches the ProblemDetails interface', () => {
    expectTypeOf<keyof z.infer<typeof ProblemDetailsSchema>>().toEqualTypeOf<
      keyof ProblemDetails
    >();
    // Every field but `errors`, whose `path` may hold symbols in a zod issue but
    // not in JSON, so the schema says `(string | number)[]`.
    expectTypeOf<Omit<ProblemDetails, 'errors'>>().toExtend<
      Omit<z.infer<typeof ProblemDetailsSchema>, 'errors'>
    >();
  });

  it('accepts every body covenixErrorHandler sends', async () => {
    const app = makeApp();
    const responses = await Promise.all([
      request(app).get('/things/missing'), // http-errors 404 with detail
      request(app).post('/things').send({ name: 'x' }), // 422 with errors
      request(app).get('/things/broken'), // plain 500
      request(app).get('/things/x/nope'), // Express's 404 passes through, not Problem
    ]);
    for (const res of responses.slice(0, 3)) {
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(ProblemDetailsSchema.strict().safeParse(res.body).success).toBe(true);
    }
    expect(responses[1]?.body).toMatchObject({ status: 422, errors: [{ path: ['name'] }] });
  });
});

describe('@Returns mediaType and @ReturnsProblem in OpenAPI', () => {
  const doc = generateSwagger([ThingsController], info);
  const get = doc.paths?.['/things/{id}']?.get;

  it('documents the declared media type, defaulting to application/json', () => {
    expect(Object.keys(get?.responses?.['200'] as object)).toContain('content');
    expect(get?.responses?.['200']).toMatchObject({
      content: { 'application/hal+json': { schema: { $ref: '#/components/schemas/Thing' } } },
    });
    expect(doc.paths?.['/things']?.post?.responses?.['201']).toMatchObject({
      content: { 'application/json': {} },
    });
  });

  it('documents ReturnsProblem as application/problem+json with the ProblemDetails component', () => {
    expect(get?.responses?.['404']).toEqual({
      description: 'No such thing',
      content: {
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      },
    });
    // Class-level ReturnsProblem is shared by every route.
    expect(doc.paths?.['/things']?.post?.responses?.['401']).toMatchObject({
      description: 'Not signed in',
      content: { 'application/problem+json': {} },
    });
    expect(doc.components?.schemas?.['ProblemDetails']).toMatchObject({
      type: 'object',
      required: ['type', 'title', 'status'],
      properties: { errors: { type: 'array' } },
    });
  });

  it('keeps the media type in the 3.0 down-convert', () => {
    const doc30 = generateSwagger([ThingsController], info, { specVersion: '3.0' });
    const responses = doc30.paths?.['/things/{id}']?.get?.responses;
    expect(responses?.['200']).toHaveProperty(['content', 'application/hal+json']);
    expect(responses?.['404']).toHaveProperty(['content', 'application/problem+json']);
  });
});

describe('@Returns mediaType in the contract', () => {
  const contract = generateContract([ThingsController], info);
  const get = contract.operations.find((op) => op.method === 'get');
  const create = contract.operations.find((op) => op.method === 'post');

  it('records a non-default media type and omits application/json', () => {
    expect(get?.responses['200']?.mediaType).toBe('application/hal+json');
    expect(get?.responses['404']?.mediaType).toBe('application/problem+json');
    expect(create?.responses['201']).not.toHaveProperty('mediaType');
  });
});

describe('@Returns mediaType at runtime', () => {
  it('sends a success body with the declared media type', async () => {
    const res = await request(makeApp()).get('/things/a');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/hal+json; charset=utf-8');
    expect(JSON.parse(res.text)).toEqual({ id: 'a' });
  });

  it('validates and types an HttpResponse sent for a ReturnsProblem status', async () => {
    const res = await request(makeApp()).get('/things/explicit');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toEqual({ type: 'about:blank', title: 'Not Found', status: 404 });
  });

  it('lets a Content-Type set by the handler win', async () => {
    const res = await request(makeApp()).get('/things/custom-type');
    expect(res.headers['content-type']).toContain('application/json');
  });

  it('sends thrown errors through the error handler, not response validation', async () => {
    const res = await request(makeApp()).get('/things/missing');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: 'no thing',
    });
  });
});
