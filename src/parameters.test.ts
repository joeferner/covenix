import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { Get, Params, Query, Returns, Route } from './decorators.js';
import { BodyParam, CookieParam, HeaderParam, Param, QueryParam, Req, Res } from './parameters.js';
import { getParams, getRoutes, type ParamMetadata } from './metadata.js';
import { Covenix } from './covenix.js';
import { toExpress } from './express.js';

function byIndex(params: ParamMetadata[]): ParamMetadata[] {
  return [...params].sort((a, b) => a.index - b.index);
}

describe('parameter metadata', () => {
  it('records source, index, and name for each parameter decorator', () => {
    class Controller {
      @Get('{id}')
      public handler(
        @Param('id') _id: string,
        @QueryParam('page') _page: number,
        @BodyParam() _body: unknown,
        @HeaderParam('authorization') _auth: string,
        @Req() _req: unknown,
        @Res() _res: unknown,
      ): void {}
    }

    const params = byIndex(getParams(Controller.prototype, 'handler'));
    expect(params).toEqual([
      { index: 0, source: 'param', name: 'id' },
      { index: 1, source: 'query', name: 'page' },
      { index: 2, source: 'body' },
      { index: 3, source: 'header', name: 'authorization' },
      { index: 4, source: 'req' },
      { index: 5, source: 'res' },
    ]);
  });

  it('keys parameters per method, not across the controller', () => {
    class Controller {
      @Get('a')
      public a(@Param('x') _x: string): void {}

      @Get('b')
      public b(@QueryParam('y') _y: string): void {}
    }

    expect(getParams(Controller.prototype, 'a')).toEqual([
      { index: 0, source: 'param', name: 'x' },
    ]);
    expect(getParams(Controller.prototype, 'b')).toEqual([
      { index: 0, source: 'query', name: 'y' },
    ]);
  });

  it('returns an empty list for a method with no parameter decorators', () => {
    class Controller {
      @Get()
      public none(): void {}
    }

    expect(getParams(Controller.prototype, 'none')).toEqual([]);
  });
});

describe('whole-object and schema forms (@Param / @QueryParam / @HeaderParam / @CookieParam)', () => {
  const KeyTreeQuery = z.object({
    prefix: z.string(),
    offset: z.coerce.number().int().default(0),
  });
  const ItemParams = z.object({ id: z.string() });

  it('records a name-less parameter, which injects the whole object', () => {
    class Controller {
      @Get('{id}')
      public handler(
        @Param() _p: unknown,
        @QueryParam() _q: unknown,
        @HeaderParam() _h: unknown,
        @CookieParam() _c: unknown,
      ): void {}
    }

    expect(byIndex(getParams(Controller.prototype, 'handler'))).toEqual([
      { index: 0, source: 'param' },
      { index: 1, source: 'query' },
      { index: 2, source: 'header' },
      { index: 3, source: 'cookie' },
    ]);
  });

  it('declares the request part schema from the schema form', () => {
    const Headers = z.object({ 'x-trace': z.string().optional() });
    const Cookies = z.object({ sid: z.string().optional() });
    class Controller {
      @Get('{id}')
      public handler(
        @Param(ItemParams) _p: unknown,
        @QueryParam(KeyTreeQuery) _q: unknown,
        @HeaderParam(Headers) _h: unknown,
        @CookieParam(Cookies) _c: unknown,
      ): void {}
    }

    const [route] = getRoutes(Controller.prototype);
    expect(route).toMatchObject({
      params: ItemParams,
      query: KeyTreeQuery,
      headers: Headers,
      cookies: Cookies,
    });
    expect(byIndex(getParams(Controller.prototype, 'handler'))).toEqual([
      { index: 0, source: 'param' },
      { index: 1, source: 'query' },
      { index: 2, source: 'header' },
      { index: 3, source: 'cookie' },
    ]);
  });

  it('allows the same schema on both @Query and @QueryParam', () => {
    expect(() => {
      class Controller {
        @Get()
        @Query(KeyTreeQuery)
        public handler(@QueryParam(KeyTreeQuery) _q: unknown): void {}
      }
      return Controller;
    }).not.toThrow();
  });

  it('throws when @Query and @QueryParam declare different schemas', () => {
    expect(() => {
      class Controller {
        @Get()
        @Query(z.object({ other: z.string() }))
        public handler(@QueryParam(KeyTreeQuery) _q: unknown): void {}
      }
      return Controller;
    }).toThrow(/declares its query schema more than once/);
  });

  it('throws when @Params and @Param declare different schemas', () => {
    expect(() => {
      class Controller {
        @Get('{id}')
        @Params(z.object({ id: z.uuid() }))
        public handler(@Param(ItemParams) _p: unknown): void {}
      }
      return Controller;
    }).toThrow(/declares its params schema more than once/);
  });

  describe('at runtime', () => {
    const Tree = z.object({ prefix: z.string(), offset: z.number(), id: z.string() });

    @Route('keys')
    class KeysController {
      @Get('{id}/tree')
      @Params(ItemParams)
      @Returns(200, Tree)
      public tree(
        @QueryParam(KeyTreeQuery) query: z.infer<typeof KeyTreeQuery>,
        @Param() params: z.infer<typeof ItemParams>,
      ): z.infer<typeof Tree> {
        return { ...query, id: params.id };
      }

      @Get('raw')
      @Returns(200, z.record(z.string(), z.unknown()))
      public raw(@QueryParam() query: Record<string, unknown>): Record<string, unknown> {
        return query;
      }
    }

    function app(): ReturnType<typeof toExpress> {
      const api = new Covenix({ info: { title: 'T', version: '1.0.0' } });
      api.register(new KeysController());
      return toExpress(api, { docs: false });
    }

    it('injects the whole parsed (coerced, defaulted) query and params', async () => {
      const res = await request(app()).get('/keys/k1/tree?prefix=a%3A&offset=20');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ prefix: 'a:', offset: 20, id: 'k1' });

      const defaulted = await request(app()).get('/keys/k1/tree?prefix=b');
      expect(defaulted.body).toEqual({ prefix: 'b', offset: 0, id: 'k1' });
    });

    it('validates the query declared by the schema form', async () => {
      const res = await request(app()).get('/keys/k1/tree?offset=x');
      expect(res.status).toBe(400);
    });

    it('injects the raw query when no @Query schema is declared', async () => {
      const res = await request(app()).get('/keys/raw?a=1&b=two');
      expect(res.body).toEqual({ a: '1', b: 'two' });
    });

    it('documents the schema form exactly like @Query', () => {
      @Route('keys')
      class MethodForm {
        @Get('{id}/tree')
        @Params(ItemParams)
        @Query(KeyTreeQuery)
        @Returns(200, Tree)
        public tree(): unknown {
          return null;
        }
      }
      const parametersOf = (controller: object): unknown => {
        const api = new Covenix({ info: { title: 'T', version: '1.0.0' } });
        api.register(controller);
        return api.swagger().paths?.['/keys/{id}/tree']?.get?.parameters;
      };
      expect(parametersOf(new KeysController())).toEqual(parametersOf(new MethodForm()));
      expect(parametersOf(new KeysController())).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'prefix', in: 'query' })]),
      );
    });
  });
});
