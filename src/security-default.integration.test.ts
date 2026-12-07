import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import SwaggerParser from '@apidevtools/swagger-parser';
import { z } from 'zod';
import {
  AllowAnonymous,
  Get,
  Public,
  Returns,
  ReturnsProblem,
  Route,
  Security,
} from './decorators.js';
import { Principal } from './parameters.js';
import { Covenix, type CovenixOptions } from './covenix.js';
import { SecurityError } from './errors.js';
import { apiKey, bearer, type SecurityConfig } from './security.js';
import { generateSwagger } from './swagger.js';
import { generateContract } from './contract.js';

const Who = z.object({ user: z.string().nullable() });

/**
 * X-Key: `good` → principal, `bad` → throws 401, `forbidden` → throws 403,
 * missing → null. The bearer scheme accepts the token `admin`.
 */
const security: SecurityConfig = {
  key: apiKey({ in: 'header', name: 'X-Key' }, (_req, _scopes, key) => {
    if (key === 'bad') {
      throw new SecurityError(401, 'Invalid key');
    }
    if (key === 'forbidden') {
      throw new SecurityError(403, 'Forbidden');
    }
    return key === 'good' ? 'alice' : null;
  }),
  admin: bearer((_req, _scopes, token) => (token === 'admin' ? 'root' : null)),
};

@Route('app')
class AppController {
  @Get('private')
  @Returns(200, Who)
  public private(@Principal() user: string | undefined): unknown {
    return { user: user ?? null };
  }

  @Get('health')
  @Public()
  @Returns(200, Who)
  public health(@Principal() user: string | undefined): unknown {
    return { user: user ?? null };
  }

  @Get('status')
  @AllowAnonymous()
  @Returns(200, Who)
  public status(@Principal() user: string | undefined): unknown {
    return { user: user ?? null };
  }

  @Get('admin')
  @Security('admin')
  @Returns(200, Who)
  public admin(@Principal() user: string | undefined): unknown {
    return { user: user ?? null };
  }
}

@Route('open')
@Public()
class OpenController {
  @Get()
  @Returns(200, Who)
  public open(): unknown {
    return { user: null };
  }

  @Get('locked')
  @Security('key')
  @Returns(200, Who)
  public locked(@Principal() user: string | undefined): unknown {
    return { user: user ?? null };
  }
}

@Route('maybe')
@Security('key')
@AllowAnonymous()
class MaybeController {
  @Get()
  @Returns(200, Who)
  public maybe(@Principal() user: string | undefined): unknown {
    return { user: user ?? null };
  }
}

const info = { title: 'T', version: '1.0.0' };

function api(options: Partial<CovenixOptions> = {}): Covenix {
  return new Covenix({ info, security, defaultSecurity: ['key'], ...options })
    .register(new AppController())
    .register(new OpenController())
    .register(new MaybeController());
}

function app(options: Partial<CovenixOptions> = {}): express.Express {
  const instance = express();
  api(options).mount(instance);
  return instance;
}

describe('defaultSecurity at runtime', () => {
  const server = app();

  async function call(path: string, key?: string): Promise<{ status: number; user?: unknown }> {
    const req = request(server).get(path);
    const res = await (key ? req.set('X-Key', key) : req);
    return { status: res.status, user: (res.body as { user?: unknown }).user };
  }

  it('protects a route without its own @Security', async () => {
    expect(await call('/app/private')).toMatchObject({ status: 401 });
    expect(await call('/app/private', 'good')).toEqual({ status: 200, user: 'alice' });
  });

  it('lets a @Public() route through without running any scheme', async () => {
    expect(await call('/app/health')).toEqual({ status: 200, user: null });
    // Not even a bad key is looked at.
    expect(await call('/app/health', 'bad')).toEqual({ status: 200, user: null });
  });

  it('lets a route’s own @Security replace the default', async () => {
    expect(await call('/app/admin', 'good')).toMatchObject({ status: 401 });
    const res = await request(server).get('/app/admin').set('Authorization', 'Bearer admin');
    expect(res.body).toEqual({ user: 'root' });
  });

  it('applies a class-level @Public(), which a method’s @Security overrides', async () => {
    expect(await call('/open')).toEqual({ status: 200, user: null });
    expect(await call('/open/locked')).toMatchObject({ status: 401 });
    expect(await call('/open/locked', 'good')).toEqual({ status: 200, user: 'alice' });
  });
});

describe('@AllowAnonymous() at runtime', () => {
  const server = app();

  async function call(path: string, key?: string): Promise<{ status: number; user?: unknown }> {
    const req = request(server).get(path);
    const res = await (key ? req.set('X-Key', key) : req);
    return { status: res.status, user: (res.body as { user?: unknown }).user };
  }

  it('injects the principal when the default scheme accepts the request', async () => {
    expect(await call('/app/status', 'good')).toEqual({ status: 200, user: 'alice' });
  });

  it('lets the request through anonymously when the scheme returns null', async () => {
    expect(await call('/app/status')).toEqual({ status: 200, user: null });
    expect(await call('/app/status', 'unknown')).toEqual({ status: 200, user: null });
  });

  it('still rejects with the error a scheme throws', async () => {
    expect(await call('/app/status', 'bad')).toMatchObject({ status: 401 });
    expect(await call('/app/status', 'forbidden')).toMatchObject({ status: 403 });
  });

  it('works class-level, with the class’s own @Security', async () => {
    expect(await call('/maybe')).toEqual({ status: 200, user: null });
    expect(await call('/maybe', 'good')).toEqual({ status: 200, user: 'alice' });
  });
});

describe('security decorators that contradict each other', () => {
  it('throws for @Public() with @Security on one method', () => {
    expect(() => {
      class C {
        @Get()
        @Public()
        @Security('key')
        public get(): void {}
      }
      return C;
    }).toThrow(/"get" has both @(Public|Security) and @(Public|Security)/);
  });

  it('throws for @Public() with @AllowAnonymous() on one method, in either order', () => {
    expect(() => {
      class C {
        @Get()
        @Public()
        @AllowAnonymous()
        public get(): void {}
      }
      return C;
    }).toThrow(/contradict/);
    expect(() => {
      class C {
        @Get()
        @AllowAnonymous()
        @Public()
        public get(): void {}
      }
      return C;
    }).toThrow(/contradict/);
  });

  it('throws for a class with both @Public() and @Security', () => {
    expect(() => {
      @Public()
      @Security('key')
      class C {}
      return C;
    }).toThrow(/contradict/);
  });
});

describe('mount-time checks', () => {
  it('throws for @AllowAnonymous() on a route with no requirements at all', () => {
    @Route('x')
    class X {
      @Get()
      @AllowAnonymous()
      @Returns(200, Who)
      public get(): unknown {
        return { user: null };
      }
    }
    const instance = new Covenix({ info, security }).register(new X());
    expect(() => instance.mount(express())).toThrow(/@AllowAnonymous on "get" has no effect/);
  });

  it('throws for a defaultSecurity scheme that is not configured', () => {
    expect(() => app({ defaultSecurity: ['nope'] })).toThrow(/defaultSecurity names scheme "nope"/);
  });
});

describe('defaultSecurity in OpenAPI and the contract', () => {
  it('emits the default at document level, [] for @Public(), and {} for @AllowAnonymous()', async () => {
    const doc = api().swagger();
    const security = (path: string): unknown =>
      (doc.paths?.[path]?.get as { security?: unknown } | undefined)?.security;

    expect(doc.security).toEqual([{ key: [] }]);
    expect(doc.paths?.['/app/private']?.get).not.toHaveProperty('security'); // inherits
    expect(security('/app/health')).toEqual([]);
    expect(security('/app/status')).toEqual([{ key: [] }, {}]);
    expect(security('/app/admin')).toEqual([{ admin: [] }]);
    expect(security('/open')).toEqual([]);
    expect(security('/open/locked')).toEqual([{ key: [] }]);
    expect(security('/maybe')).toEqual([{ key: [] }, {}]);
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
  });

  it('takes defaultSecurity in static generation too', () => {
    const schemes = Object.fromEntries(Object.entries(security).map(([k, s]) => [k, s.scheme]));
    const fromClasses = generateSwagger([AppController, OpenController, MaybeController], info, {
      securitySchemes: schemes,
      defaultSecurity: ['key'],
    });
    expect(fromClasses).toEqual(api().swagger());
  });

  it('lists the security that applies to each contract operation', () => {
    const ops = Object.fromEntries(
      api()
        .contract()
        .operations.map((op) => [op.operationId, op]),
    );

    expect(ops['private']).toMatchObject({ security: [{ scheme: 'key', scopes: [] }] });
    expect(ops['private']).not.toHaveProperty('allowAnonymous');
    expect(ops['health']).not.toHaveProperty('security');
    expect(ops['status']).toMatchObject({
      security: [{ scheme: 'key', scopes: [] }],
      allowAnonymous: true,
    });
    expect(ops['admin']).toMatchObject({ security: [{ scheme: 'admin', scopes: [] }] });
    expect(
      generateContract([AppController], info, { defaultSecurity: ['key'] }).operations,
    ).toEqual(
      api()
        .contract()
        .operations.filter((op) => op.path.startsWith('/app')),
    );
  });

  it('accepts { scheme, scopes } entries', () => {
    const doc = api({ defaultSecurity: [{ scheme: 'key', scopes: ['read'] }, 'admin'] }).swagger();
    expect(doc.security).toEqual([{ key: ['read'] }, { admin: [] }]);
  });
});

describe('documented 401/403 responses of secured routes (#87)', () => {
  @Route('scoped')
  class ScopedController {
    @Get()
    @Security('key', ['admin'])
    @Returns(200, Who)
    public scoped(): unknown {
      return { user: null };
    }

    @Get('own')
    @Security('key', ['admin'])
    @ReturnsProblem(401, { description: 'Session expired' })
    @Returns(200, Who)
    public own(): unknown {
      return { user: null };
    }
  }

  const withScoped = (options: Partial<CovenixOptions> = {}): Covenix =>
    api(options).register(new ScopedController());
  const statuses = (doc: ReturnType<Covenix['swagger']>, path: string): string[] =>
    Object.keys(doc.paths?.[path]?.get?.responses ?? {});

  it('adds 401 to every route with security, default or own, @AllowAnonymous() included', async () => {
    const doc = withScoped().swagger();
    expect(statuses(doc, '/app/private')).toEqual(['200', '401']); // the default
    expect(statuses(doc, '/app/admin')).toEqual(['200', '401']); // its own @Security
    expect(statuses(doc, '/app/status')).toEqual(['200', '401']); // @AllowAnonymous()
    expect(statuses(doc, '/app/health')).toEqual(['200']); // @Public()
    expect(statuses(doc, '/open')).toEqual(['200']); // class-level @Public()
    expect(doc.paths?.['/app/private']?.get?.responses?.['401']).toEqual({
      description: 'Missing or invalid credentials',
      content: {
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      },
    });
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeDefined();
  });

  it('adds 403 when a requirement has scopes', () => {
    const doc = withScoped().swagger();
    expect(statuses(doc, '/scoped')).toEqual(['200', '401', '403']);
    expect(doc.paths?.['/scoped']?.get?.responses?.['403']).toMatchObject({
      description: 'Insufficient scope',
    });
  });

  it('keeps a status the route declares itself', () => {
    const doc = withScoped().swagger();
    expect(doc.paths?.['/scoped/own']?.get?.responses?.['401']).toMatchObject({
      description: 'Session expired',
    });
  });

  it('lists them in the contract too, so the client types the 401', () => {
    const ops = Object.fromEntries(
      withScoped()
        .contract()
        .operations.map((op) => [op.operationId, op]),
    );
    expect(Object.keys(ops['private']?.responses ?? {})).toEqual(['200', '401']);
    expect(ops['private']?.responses['401']).toMatchObject({
      mediaType: 'application/problem+json',
    });
    expect(Object.keys(ops['scoped']?.responses ?? {})).toEqual(['200', '401', '403']);
    expect(Object.keys(ops['health']?.responses ?? {})).toEqual(['200']);
  });

  it('turns off with securityResponses: false, on the instance and in static generation', () => {
    const off = withScoped({ securityResponses: false });
    expect(statuses(off.swagger(), '/scoped')).toEqual(['200']);
    expect(
      Object.keys(off.contract().operations.find((op) => op.path === '/scoped')?.responses ?? {}),
    ).toEqual(['200']);
    const schemes = Object.fromEntries(Object.entries(security).map(([k, s]) => [k, s.scheme]));
    expect(
      statuses(
        generateSwagger([ScopedController], info, {
          securitySchemes: schemes,
          securityResponses: false,
        }),
        '/scoped',
      ),
    ).toEqual(['200']);
    expect(
      generateContract([ScopedController], info, { securityResponses: false }).operations[0]
        ?.responses,
    ).not.toHaveProperty('401');
  });
});
