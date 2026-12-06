import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import createError from 'http-errors';
import { z } from 'zod';
import { Get, Returns, Route, Security } from './decorators.js';
import { Covenix } from './covenix.js';
import {
  CovenixError,
  SecurityError,
  covenixErrorHandler,
  type CovenixErrorHandlerOptions,
} from './errors.js';
import { apiKey, basic, bearer, oauth2, type SecurityConfig } from './security.js';

const Ok = z.object({ ok: z.boolean() });

@Route('c')
class ChallengeController {
  @Get('bearer')
  @Security('bearer')
  @Returns(200, Ok)
  public bearerOnly(): unknown {
    return { ok: true };
  }

  @Get('key')
  @Security('key')
  @Returns(200, Ok)
  public keyOnly(): unknown {
    return { ok: true };
  }

  @Get('either')
  @Security('bearer')
  @Security('basic')
  @Security('key')
  @Returns(200, Ok)
  public either(): unknown {
    return { ok: true };
  }

  @Get('bearer-or-key')
  @Security('bearer')
  @Security('key')
  @Returns(200, Ok)
  public bearerOrKey(): unknown {
    return { ok: true };
  }

  @Get('key-or-bearer')
  @Security('key')
  @Security('bearer')
  @Returns(200, Ok)
  public keyOrBearer(): unknown {
    return { ok: true };
  }

  @Get('custom')
  @Security('custom')
  @Returns(200, Ok)
  public custom(): unknown {
    return { ok: true };
  }
}

const reject = (): null => null;

function makeApp(
  security: SecurityConfig,
  handler: CovenixErrorHandlerOptions | false = {},
): express.Express {
  const app = express();
  const api = new Covenix({ info: { title: 'T', version: '1.0.0' }, security });
  api.register(new ChallengeController());
  api.mount(app);
  if (handler !== false) {
    app.use(covenixErrorHandler({ onServerError: () => {}, ...handler }));
  }
  return app;
}

const defaults: SecurityConfig = {
  bearer: bearer(reject),
  basic: basic(reject),
  key: apiKey({ in: 'header', name: 'x-api-key' }, reject),
};

describe('scheme builders: challenge', () => {
  it('bearer defaults to "Bearer", with an optional realm', () => {
    expect(bearer(reject).challenge).toBe('Bearer');
    expect(bearer(reject, { realm: 'api' }).challenge).toBe('Bearer realm="api"');
    expect(bearer(reject, { realm: 'say "hi" \\o/' }).challenge).toBe(
      'Bearer realm="say \\"hi\\" \\\\o/"',
    );
  });

  it('basic defaults to realm "api" (RFC 7617 requires one)', () => {
    expect(basic(reject).challenge).toBe('Basic realm="api"');
    expect(basic(reject, { realm: 'Admin' }).challenge).toBe('Basic realm="Admin"');
  });

  it('lets bearer/basic override or disable the challenge', () => {
    expect(bearer(reject, { challenge: 'Bearer error="invalid_token"' }).challenge).toBe(
      'Bearer error="invalid_token"',
    );
    expect(bearer(reject, { challenge: false })).not.toHaveProperty('challenge');
    expect(basic(reject, { challenge: false })).not.toHaveProperty('challenge');
  });

  it('apiKey and oauth2 have no challenge unless given one', () => {
    expect(apiKey({ in: 'header', name: 'k' }, reject)).not.toHaveProperty('challenge');
    expect(oauth2({}, reject)).not.toHaveProperty('challenge');
    expect(apiKey({ in: 'header', name: 'k' }, reject, { challenge: 'ApiKey' }).challenge).toBe(
      'ApiKey',
    );
    expect(oauth2({}, reject, { challenge: 'Bearer' }).challenge).toBe('Bearer');
  });
});

describe('WWW-Authenticate on 401', () => {
  it('sends the bearer challenge when the handler returns null', async () => {
    const res = await request(makeApp({ bearer: bearer(reject, { realm: 'api' }) })).get(
      '/c/bearer',
    );
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer realm="api"');
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('sends no challenge for an API key', async () => {
    const res = await request(makeApp(defaults)).get('/c/key');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });

  it('sends an apiKey challenge when one is configured', async () => {
    const app = makeApp({
      key: apiKey({ in: 'header', name: 'x-api-key' }, reject, { challenge: 'ApiKey' }),
    });
    const res = await request(app).get('/c/key');
    expect(res.headers['www-authenticate']).toBe('ApiKey');
  });

  it('lists every failed scheme with a challenge, in @Security order', async () => {
    const res = await request(makeApp(defaults)).get('/c/either');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer, Basic realm="api"');
  });

  it('sends the challenge when an API key without one is tried first', async () => {
    const app = makeApp(defaults);
    expect((await request(app).get('/c/bearer-or-key')).headers['www-authenticate']).toBe('Bearer');
    expect((await request(app).get('/c/key-or-bearer')).headers['www-authenticate']).toBe('Bearer');
  });

  it('adds the challenge to a thrown 401 SecurityError', async () => {
    const app = makeApp({
      bearer: bearer(() => {
        throw new SecurityError(401, 'Token expired');
      }),
    });
    const res = await request(app).get('/c/bearer');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.body).toMatchObject({ detail: 'Token expired' });
  });

  it('keeps a challenge the thrown error already carries', async () => {
    const app = makeApp({
      bearer: bearer(() => {
        throw new SecurityError(401, 'Token expired', {
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
        });
      }),
    });
    const res = await request(app).get('/c/bearer');
    expect(res.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
  });

  it('adds the challenge to a thrown http-errors 401', async () => {
    const app = makeApp(
      {
        bearer: bearer(() => {
          throw createError(401, 'nope');
        }),
      },
      { all: true },
    );
    const res = await request(app).get('/c/bearer');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
  });

  it('sends no challenge on a 403', async () => {
    const app = makeApp({
      bearer: bearer(() => {
        throw new SecurityError(403, 'Forbidden');
      }),
      basic: basic(reject),
      key: apiKey({ in: 'header', name: 'x-api-key' }, reject),
    });
    const res = await request(app).get('/c/either');
    expect(res.status).toBe(403);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });

  it('sends no challenge when disabled', async () => {
    const res = await request(makeApp({ bearer: bearer(reject, { challenge: false }) })).get(
      '/c/bearer',
    );
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });

  it('uses the challenge of a raw { scheme, handler, challenge }', async () => {
    const app = makeApp({
      custom: {
        scheme: { type: 'http', scheme: 'digest' },
        handler: reject,
        challenge: 'Digest realm="api"',
      },
    });
    const res = await request(app).get('/c/custom');
    expect(res.headers['www-authenticate']).toBe('Digest realm="api"');
  });

  it("is sent by Express's default error handler too", async () => {
    const res = await request(makeApp({ bearer: bearer(reject) }, false)).get('/c/bearer');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
  });
});

describe('CovenixError headers', () => {
  @Route('h')
  class HeadersController {
    @Get('limited')
    @Returns(200, Ok)
    public limited(): unknown {
      throw new CovenixError(429, 'Slow down', { headers: { 'Retry-After': '30' } });
    }

    @Get('plain')
    @Returns(200, Ok)
    public plain(): unknown {
      throw new SecurityError(403, 'Forbidden');
    }

    @Get('foreign')
    @Returns(200, Ok)
    public foreign(): unknown {
      throw createError(429, 'Slow down', { headers: { 'Retry-After': '10' } });
    }
  }

  function headersApp(options: CovenixErrorHandlerOptions = {}): express.Express {
    const app = express();
    const api = new Covenix({ info: { title: 'T', version: '1.0.0' } });
    api.register(new HeadersController());
    api.mount(app);
    app.use(covenixErrorHandler({ onServerError: () => {}, ...options }));
    return app;
  }

  it('keeps the positional constructor signatures', () => {
    const error = new SecurityError(403, 'Forbidden');
    expect(error.status).toBe(403);
    expect(error.message).toBe('Forbidden');
    expect(error.headers).toBeUndefined();
    expect(new SecurityError().status).toBe(401);
    expect(new CovenixError(418, 'teapot', { headers: { a: 'b' } }).headers).toEqual({ a: 'b' });
  });

  it('sets the headers on the default Problem Details response', async () => {
    const res = await request(headersApp()).get('/h/limited');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('sets the headers with formatError', async () => {
    const res = await request(
      headersApp({ formatError: (error) => ({ message: error.message }) }),
    ).get('/h/limited');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body).toEqual({ message: 'Slow down' });
  });

  it('sets the headers with all: true, alongside http-errors headers', async () => {
    const app = headersApp({ all: true });
    expect((await request(app).get('/h/limited')).headers['retry-after']).toBe('30');
    expect((await request(app).get('/h/foreign')).headers['retry-after']).toBe('10');
  });

  it('sends no extra headers when none are given', async () => {
    const res = await request(headersApp()).get('/h/plain');
    expect(res.status).toBe(403);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });
});
