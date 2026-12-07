import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { Get, Returns, Route, Security } from './decorators.js';
import { Principal } from './parameters.js';
import { Covenix } from './covenix.js';
import { toExpress } from './express.js';
import { apiKey, bearer, type SecurityConfig } from './security.js';

const Seen = z.object({ credential: z.string().nullable() });

/** Each scheme's handler accepts every request, recording the credential it was given. */
function recording(): SecurityConfig {
  const seen = (_req: unknown, _scopes: string[], credential: string | undefined): unknown => ({
    credential: credential ?? null,
  });
  return {
    bearer: bearer(seen),
    header: apiKey({ in: 'header', name: 'X-API-Key' }, seen),
    query: apiKey({ in: 'query', name: 'api_key' }, seen),
    cookie: apiKey({ in: 'cookie', name: 'session' }, seen),
  };
}

@Route('who')
class WhoController {
  @Get('bearer')
  @Security('bearer')
  @Returns(200, Seen)
  public bearer(@Principal() seen: unknown): unknown {
    return seen;
  }

  @Get('header')
  @Security('header')
  @Returns(200, Seen)
  public header(@Principal() seen: unknown): unknown {
    return seen;
  }

  @Get('query')
  @Security('query')
  @Returns(200, Seen)
  public query(@Principal() seen: unknown): unknown {
    return seen;
  }

  @Get('cookie')
  @Security('cookie')
  @Returns(200, Seen)
  public cookie(@Principal() seen: unknown): unknown {
    return seen;
  }
}

function app(configure?: (a: express.Express) => void): express.Express {
  const api = new Covenix({ info: { title: 'T', version: '1.0.0' }, security: recording() });
  api.register(new WhoController());
  return toExpress(api, { docs: false, ...(configure ? { configure } : {}) });
}

async function credentialOf(req: request.Test): Promise<unknown> {
  const res = await req;
  expect(res.status).toBe(200);
  return (res.body as { credential: unknown }).credential;
}

describe('bearer(): the token is passed to the handler', () => {
  it('passes the token without the Bearer prefix (scheme case-insensitive)', async () => {
    expect(
      await credentialOf(request(app()).get('/who/bearer').set('Authorization', 'Bearer abc.def')),
    ).toBe('abc.def');
    expect(
      await credentialOf(request(app()).get('/who/bearer').set('Authorization', 'bearer  xyz')),
    ).toBe('xyz');
  });

  it('passes undefined for no header or another scheme', async () => {
    expect(await credentialOf(request(app()).get('/who/bearer'))).toBeNull();
    expect(
      await credentialOf(request(app()).get('/who/bearer').set('Authorization', 'Basic dTpw')),
    ).toBeNull();
  });
});

describe('apiKey(): the key is passed to the handler', () => {
  it('reads a header key (name case-insensitive)', async () => {
    expect(await credentialOf(request(app()).get('/who/header').set('x-api-key', 'k1'))).toBe('k1');
    expect(await credentialOf(request(app()).get('/who/header'))).toBeNull();
  });

  it('reads a query key, the first one when repeated', async () => {
    expect(await credentialOf(request(app()).get('/who/query?api_key=k2'))).toBe('k2');
    expect(await credentialOf(request(app()).get('/who/query?api_key=a&api_key=b'))).toBe('a');
    expect(await credentialOf(request(app()).get('/who/query'))).toBeNull();
  });

  it('parses the Cookie header when no cookie parser ran', async () => {
    const cookie = 'theme=dark; session=%22s%20id%22; other=1';
    expect(await credentialOf(request(app()).get('/who/cookie').set('Cookie', cookie))).toBe(
      '"s id"',
    );
    expect(
      await credentialOf(request(app()).get('/who/cookie').set('Cookie', 'session="quoted"')),
    ).toBe('quoted');
    expect(
      await credentialOf(request(app()).get('/who/cookie').set('Cookie', 'sessionx=1')),
    ).toBeNull();
    expect(await credentialOf(request(app()).get('/who/cookie'))).toBeNull();
  });

  it('reads req.cookies when a cookie parser populated it', async () => {
    const withParser = app((a) =>
      a.use((req, _res, next) => {
        (req as express.Request & { cookies: Record<string, string> }).cookies = {
          session: 'from-parser',
        };
        next();
      }),
    );
    expect(
      await credentialOf(request(withParser).get('/who/cookie').set('Cookie', 'session=raw')),
    ).toBe('from-parser');
  });
});

describe('a missing credential stays the handler’s decision', () => {
  it('answers 401 when the handler returns null for a missing key', async () => {
    @Route('strict')
    class StrictController {
      @Get()
      @Security('key')
      @Returns(200, z.object({ ok: z.boolean() }))
      public get(): unknown {
        return { ok: true };
      }
    }
    const api = new Covenix({
      info: { title: 'T', version: '1.0.0' },
      security: {
        key: apiKey({ in: 'header', name: 'X-API-Key' }, (_req, _scopes, key) =>
          key === 'secret' ? { id: 1 } : null,
        ),
      },
    });
    api.register(new StrictController());
    const server = toExpress(api, { docs: false });

    expect((await request(server).get('/strict')).status).toBe(401);
    expect((await request(server).get('/strict').set('X-API-Key', 'wrong')).status).toBe(401);
    expect((await request(server).get('/strict').set('X-API-Key', 'secret')).status).toBe(200);
  });
});
