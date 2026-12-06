import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import createError from 'http-errors';
import { z } from 'zod';
import { Body, Delete, Get, Params, Post, Returns, Route } from './decorators.js';
import { BodyParam, Param } from './parameters.js';
import { Covenix } from './covenix.js';
import { covenixErrorHandler, covenixNotFound, type CovenixErrorHandlerOptions } from './errors.js';
import { toExpress } from './express.js';

const Item = z.object({ id: z.string(), name: z.string() });
const IdParams = z.object({ id: z.string() });

@Route('items')
class ItemsController {
  @Get()
  @Returns(200, z.array(Item))
  public list(): unknown {
    return [];
  }

  @Post()
  @Body(z.object({ name: z.string() }))
  @Returns(201, Item)
  public create(@BodyParam('name') name: string): unknown {
    return { id: '1', name };
  }

  @Get('{id}')
  @Params(IdParams)
  @Returns(200, Item)
  public get(@Param('id') id: string): unknown {
    switch (id) {
      case 'boom':
        throw new Error('db password is hunter2');
      case 'hidden':
        throw createError(409, 'internal conflict detail', { expose: false });
      case 'gone':
        throw new createError.Gone('item was deleted');
      case 'unavailable':
        throw new createError.ServiceUnavailable('db host 10.0.0.5 unreachable');
      default:
        return { id, name: 'found' };
    }
  }

  @Delete('{id}')
  @Params(IdParams)
  @Returns(204, z.null())
  public remove(): null {
    return null;
  }
}

function makeApi(): Covenix {
  const api = new Covenix({ info: { title: 'Items', version: '1.0.0' } });
  api.group('/api', (group) => group.register(new ItemsController()));
  return api;
}

/** An existing app with legacy routes, plus covenix scoped to `/api`. */
function makeApp(
  options: CovenixErrorHandlerOptions = {},
  notFound = covenixNotFound(),
): express.Express {
  const app = express();
  app.use(express.json({ limit: '100b' }));
  app.get('/legacy', (_req, res) => {
    res.send('legacy');
  });
  app.get('/legacy/boom', () => {
    throw new Error('legacy failure');
  });
  makeApi().mount(app);
  app.use(
    '/api',
    notFound,
    covenixErrorHandler({ all: true, onServerError: () => {}, ...options }),
  );
  return app;
}

describe('covenixErrorHandler({ all: true })', () => {
  it('renders invalid JSON as a 400 problem', async () => {
    const res = await request(makeApp())
      .post('/api/items')
      .set('Content-Type', 'application/json')
      .send('{"name":');

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });

  it('renders a body over the limit as a 413 problem', async () => {
    const res = await request(makeApp())
      .post('/api/items')
      .send({ name: 'x'.repeat(200) });

    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ title: 'Payload Too Large', status: 413 });
  });

  it('sends a plain 500 for a thrown Error and reports it', async () => {
    const reported: unknown[] = [];
    const res = await request(makeApp({ onServerError: (error) => reported.push(error) })).get(
      '/api/items/boom',
    );

    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toEqual({ type: 'about:blank', title: 'Internal Server Error', status: 500 });
    expect(res.text).not.toContain('hunter2');
    expect(res.text).not.toContain('at ');
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toBe('db password is hunter2');
  });

  it('logs a thrown Error to console.error by default', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const app = express();
      makeApi().mount(app);
      app.use(covenixErrorHandler({ all: true }));

      const res = await request(app).get('/api/items/boom');

      expect(res.status).toBe(500);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBeInstanceOf(Error);
    } finally {
      spy.mockRestore();
    }
  });

  it('turns a non-4xx http-error into a plain, reported 500', async () => {
    const reported: unknown[] = [];
    const res = await request(makeApp({ onServerError: (error) => reported.push(error) })).get(
      '/api/items/unavailable',
    );

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ type: 'about:blank', title: 'Internal Server Error', status: 500 });
    expect(reported).toHaveLength(1);
  });

  it('leaves out the message of an http-error with expose false', async () => {
    const reported: unknown[] = [];
    const res = await request(makeApp({ onServerError: (error) => reported.push(error) })).get(
      '/api/items/hidden',
    );

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ type: 'about:blank', title: 'Conflict', status: 409 });
    expect(reported).toHaveLength(0);
  });

  it('uses the message of an exposed http-error as detail', async () => {
    const res = await request(makeApp()).get('/api/items/gone');

    expect(res.status).toBe(410);
    expect(res.body).toEqual({
      type: 'about:blank',
      title: 'Gone',
      status: 410,
      detail: 'item was deleted',
    });
  });

  it('still renders CovenixErrors as before', async () => {
    const res = await request(makeApp()).post('/api/items').send({});

    expect(res.status).toBe(422);
    expect((res.body as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
  });

  it('passes non-CovenixErrors on without all', async () => {
    const app = express();
    makeApi().mount(app);
    app.use(covenixErrorHandler());

    const res = await request(app).get('/api/items/gone');

    expect(res.status).toBe(410);
    expect(res.headers['content-type']).toContain('text/html');
  });
});

describe('covenixNotFound', () => {
  it('answers an unknown route under the prefix with a 404 problem', async () => {
    const res = await request(makeApp()).get('/api/nope');

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toEqual({ type: 'about:blank', title: 'Not Found', status: 404 });
  });

  it('answers an unsupported method with a 404 without api', async () => {
    const res = await request(makeApp()).put('/api/items');

    expect(res.status).toBe(404);
  });

  it('answers an unsupported method on a known path with a 405 and Allow when given api', async () => {
    const api = makeApi();
    const app = makeApp({}, covenixNotFound({ api }));

    const collection = await request(app).put('/api/items');
    expect(collection.status).toBe(405);
    expect(collection.headers.allow).toBe('GET, HEAD, POST');
    expect(collection.headers['content-type']).toContain('application/problem+json');
    expect(collection.body).toEqual({
      type: 'about:blank',
      title: 'Method Not Allowed',
      status: 405,
    });

    const item = await request(app).post('/api/items/abc/');
    expect(item.status).toBe(405);
    expect(item.headers.allow).toBe('DELETE, GET, HEAD');

    const options = await request(app).options('/api/items/abc');
    expect(options.status).toBe(204);
    expect(options.headers.allow).toBe('DELETE, GET, HEAD');

    const unknown = await request(app).get('/api/items/abc/more');
    expect(unknown.status).toBe(404);
  });

  it('leaves routes outside the prefix untouched', async () => {
    const app = makeApp();

    const legacy = await request(app).get('/legacy');
    expect(legacy.status).toBe(200);
    expect(legacy.text).toBe('legacy');

    const missing = await request(app).get('/nope');
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toContain('text/html');

    const failing = await request(app).get('/legacy/boom');
    expect(failing.status).toBe(500);
    expect(failing.headers['content-type']).toContain('text/html');

    const ok = await request(app).get('/api/items/abc');
    expect(ok.status).toBe(200);
  });
});

describe('toExpress errorHandler options', () => {
  it('passes an options object to covenixErrorHandler', async () => {
    const app = toExpress(makeApi(), { docs: false, errorHandler: { all: true } });

    const res = await request(app)
      .post('/api/items')
      .set('Content-Type', 'application/json')
      .send('not json');

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
  });
});
