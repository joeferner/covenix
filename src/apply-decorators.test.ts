import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { applyDecorators } from './apply-decorators.js';
import { Get, Returns, Route, Security, Summary, Tags, Use } from './decorators.js';
import { Param, Principal } from './parameters.js';
import { getPrefix, getRoutes, getTags } from './metadata.js';
import { Covenix } from './covenix.js';
import { bearer } from './security.js';
import { covenixErrorHandler } from './errors.js';

const ProblemDetailsSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number(),
});
const Me = z.object({ id: z.string() });

// The issue's example: one app decorator bundling a security requirement and
// the 401 response it can produce.
const Authenticated = (): ClassDecorator & MethodDecorator =>
  applyDecorators(
    Security('session'),
    Returns(401, ProblemDetailsSchema, { description: 'Missing or invalid session token' }),
  );

@Route('admin')
@Authenticated()
class AdminController {
  @Get('stats')
  @Returns(200, z.object({ count: z.number() }))
  public stats(): { count: number } {
    return { count: 1 };
  }
}

@Route('users')
class UsersController {
  @Get('me')
  @Authenticated()
  @Returns(200, Me)
  public me(@Principal() user: { id: string }): { id: string } {
    return user;
  }

  @Get('public')
  @Returns(200, Me)
  public open(): { id: string } {
    return { id: 'anon' };
  }
}

function makeApi(): Covenix {
  return new Covenix({
    info: { title: 'T', version: '1.0.0' },
    security: {
      session: bearer((req) => (req.headers.authorization === 'Bearer good' ? { id: 'u1' } : null)),
    },
  })
    .register(new AdminController())
    .register(new UsersController());
}

function makeApp(): express.Express {
  const app = express();
  makeApi().mount(app);
  app.use(covenixErrorHandler());
  return app;
}

describe('applyDecorators: Authenticated() example', () => {
  it('documents security and the 401 on a class and on a method', () => {
    const doc = makeApi().swagger() as unknown as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    const stats = doc.paths['/admin/stats']?.['get'];
    const me = doc.paths['/users/me']?.['get'];
    const open = doc.paths['/users/public']?.['get'];
    for (const op of [stats, me]) {
      expect(op?.['security']).toEqual([{ session: [] }]);
      const responses = op?.['responses'] as Record<string, { description?: string }>;
      expect(Object.keys(responses).sort()).toEqual(['200', '401']);
      expect(responses['401']?.description).toBe('Missing or invalid session token');
    }
    expect(open?.['security']).toBeUndefined();
    expect(Object.keys(open?.['responses'] as object)).toEqual(['200']);
  });

  it('enforces the security requirement at runtime', async () => {
    const app = makeApp();
    for (const path of ['/admin/stats', '/users/me']) {
      const denied = await request(app).get(path);
      expect(denied.status).toBe(401);
      expect(denied.body).toMatchObject({ status: 401 });
      const allowed = await request(app).get(path).set('authorization', 'Bearer good');
      expect(allowed.status).toBe(200);
    }
    const me = await request(app).get('/users/me').set('authorization', 'Bearer good');
    expect(me.body).toEqual({ id: 'u1' });
    expect((await request(app).get('/users/public')).status).toBe(200);
  });
});

describe('applyDecorators: composition', () => {
  it('composes method-only decorators into a method decorator', () => {
    const ListRoute = (): MethodDecorator => applyDecorators(Get('list'), Summary('List'));
    @Route('things')
    class ThingController {
      @ListRoute()
      @Returns(200, Me)
      public list(): unknown {
        return {};
      }
    }
    const [route] = getRoutes(ThingController.prototype);
    expect(route).toMatchObject({ method: 'get', path: 'list', summary: 'List' });
  });

  it('composes class-only decorators into a class decorator', () => {
    const Controller = (name: string): ClassDecorator => applyDecorators(Route(name), Tags(name));
    @Controller('things')
    class ThingController {}
    expect(getPrefix(ThingController.prototype)).toBe('things');
    expect(getTags(ThingController.prototype)).toEqual(['things']);
  });

  it('applyDecorators(A, B) behaves like @A @B (stacked metadata order)', async () => {
    const order: string[] = [];
    const tag =
      (name: string): express.RequestHandler =>
      (_req, _res, next) => {
        order.push(name);
        next();
      };
    const Both = (): ClassDecorator & MethodDecorator =>
      applyDecorators(Use(tag('a')), Use(tag('b')));

    @Route('order')
    class OrderController {
      @Get('composed')
      @Both()
      @Returns(204)
      public composed(): void {}

      @Get('stacked')
      @Use(tag('a'))
      @Use(tag('b'))
      @Returns(204)
      public stacked(): void {}
    }
    const app = express();
    new Covenix({ info: { title: 'T', version: '1.0.0' } })
      .register(new OrderController())
      .mount(app);

    await request(app).get('/order/stacked');
    const stacked = order.splice(0);
    await request(app).get('/order/composed');
    expect(order).toEqual(stacked);
    expect(order).toEqual(['a', 'b']);
  });

  it('invokes decorators bottom-up and threads returned descriptors and constructors', () => {
    const calls: string[] = [];
    const wrap =
      (name: string): MethodDecorator =>
      (_target, _key, descriptor) => {
        calls.push(name);
        const inner = descriptor.value as unknown as () => string;
        return { ...descriptor, value: (() => `${name}(${inner()})`) as never };
      };
    const extend =
      (name: string): ClassDecorator =>
      (target) => {
        calls.push(name);
        return class extends (target as unknown as new () => object) {
          public readonly marks = [...((this as { marks?: string[] }).marks ?? []), name];
        } as never;
      };

    class Wrapped {
      @applyDecorators(wrap('A'), wrap('B'))
      public run(): string {
        return 'x';
      }
    }
    expect(calls).toEqual(['B', 'A']);
    // Same result as `@A @B`: A wraps B wraps the original.
    expect(new Wrapped().run()).toBe('A(B(x))');

    calls.length = 0;
    @applyDecorators(extend('A'), extend('B'))
    class Extended {}
    expect(calls).toEqual(['B', 'A']);
    expect((new Extended() as { marks?: string[] }).marks).toEqual(['B', 'A']);
  });

  it('accepts no decorators', () => {
    @applyDecorators()
    class Empty {
      @applyDecorators()
      public m(): void {}
    }
    expect(new Empty()).toBeInstanceOf(Empty);
  });
});

describe('applyDecorators: misuse', () => {
  it('rejects a method-only decorator on a class at compile time and at runtime', () => {
    const Bad = (): MethodDecorator => applyDecorators(Get('x'), Security('session'));
    expect(() => {
      // @ts-expect-error -- a MethodDecorator can't decorate a class
      @Bad()
      class BadController {}
      return BadController;
    }).toThrow(
      'applyDecorators(): @Get() is a method decorator and cannot be applied to a class (class BadController).',
    );
  });

  it('applies nothing when a misplaced decorator is found', () => {
    const Bad = applyDecorators(Security('session'), Get('x')) as unknown as ClassDecorator;
    class Target {}
    expect(() => Bad(Target)).toThrow(/@Get\(\)/);
    expect(getRoutes(Target.prototype)).toEqual([]);
  });

  it('rejects a class-only decorator on a method', () => {
    const Bad = (): ClassDecorator => applyDecorators(Route('x'), Tags('x'));
    expect(() => {
      class BadController {
        // @ts-expect-error -- a ClassDecorator can't decorate a method
        @Bad()
        public m(): void {}
      }
      return BadController;
    }).toThrow(
      'applyDecorators(): @Route() is a class decorator and cannot be applied to a method (method BadController.m).',
    );
  });

  it('rejects parameter decorators', () => {
    // @ts-expect-error -- parameter decorators can't be composed
    const Bad = applyDecorators(Param('id'));
    expect(() => {
      class BadController {
        @Bad
        public m(): void {}
      }
      return BadController;
    }).toThrow(/@Param\(\) is a parameter decorator and cannot be composed/);
  });

  it('rejects use of the composed decorator on a parameter', () => {
    const Composed = applyDecorators(Security('session')) as unknown as ParameterDecorator;
    class Target {
      public m(_id: string): void {}
    }
    expect(() => Composed(Target.prototype, 'm', 0)).toThrow(
      /cannot be used on a parameter \(method Target\.m, parameter 0\)/,
    );
  });
});
