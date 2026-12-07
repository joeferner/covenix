import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { Get, OperationId, Returns, Route, Tags } from './decorators.js';
import { generateTypeScriptClient } from './generator/contract-client.js';
import { Covenix } from './covenix.js';
import { generateSwagger } from './swagger.js';
import { generateContract } from './contract.js';

@Route('users')
class UsersController {
  @Get()
  @Returns(200, z.object({ users: z.array(z.string()) }))
  public list(): unknown {
    return { users: ['ada'] };
  }
}

@Route('health')
class HealthController {
  @Get()
  @Returns(200, z.object({ ok: z.boolean() }))
  public check(): unknown {
    return { ok: true };
  }
}

// A controller with an empty @Route prefix — the base path is the whole prefix.
@Route('')
class RootController {
  @Get('ping')
  @Returns(200, z.object({ pong: z.boolean() }))
  public ping(): unknown {
    return { pong: true };
  }
}

function build(configure: (api: Covenix) => void): express.Express {
  const instance = express();
  instance.use(express.json());
  const api = new Covenix({ info: { title: 'Grouping', version: '1.0.0' } });
  configure(api);
  api.mount(instance);
  return instance;
}

describe('grouping / versioning — routes', () => {
  it('register({ prefix }) prepends the base path to the @Route prefix', async () => {
    const app = build((api) => api.register(new UsersController(), { prefix: '/v1' }));
    expect((await request(app).get('/v1/users')).status).toBe(200);
    // The un-prefixed path is gone.
    expect((await request(app).get('/users')).status).toBe(404);
  });

  it('group() applies the base path to every controller in the scope', async () => {
    const app = build((api) =>
      api.group('/v1', (v1) => {
        v1.register(new UsersController());
        v1.register(new HealthController());
      }),
    );
    expect((await request(app).get('/v1/users')).status).toBe(200);
    expect((await request(app).get('/v1/health')).status).toBe(200);
  });

  it('the same controller can be mounted under two versions', async () => {
    const app = build((api) => {
      api.register(new UsersController(), { prefix: '/v1' });
      api.register(new UsersController(), { prefix: '/v2', operationIdPrefix: 'v2' });
    });
    expect((await request(app).get('/v1/users')).status).toBe(200);
    expect((await request(app).get('/v2/users')).status).toBe(200);
  });

  it('nested groups append their prefixes', async () => {
    const app = build((api) =>
      api.group('/v1', (v1) => {
        v1.group('/admin', (admin) => {
          admin.register(new UsersController());
        });
      }),
    );
    expect((await request(app).get('/v1/admin/users')).status).toBe(200);
  });

  it('a per-register prefix inside a group appends to the group prefix', async () => {
    const app = build((api) =>
      api.group('/v1', (v1) => {
        v1.register(new UsersController(), { prefix: '/admin' });
      }),
    );
    expect((await request(app).get('/v1/admin/users')).status).toBe(200);
  });

  it('a prefix on a controller without @Route forms the whole prefix', async () => {
    const app = build((api) => api.register(new RootController(), { prefix: '/v1' }));
    expect((await request(app).get('/v1/ping')).status).toBe(200);
  });

  it('register with no options keeps the bare @Route prefix', async () => {
    const app = build((api) => api.register(new UsersController()));
    expect((await request(app).get('/users')).status).toBe(200);
  });
});

describe('grouping / versioning — spec', () => {
  it('the generated paths carry the base prefix', () => {
    const api = new Covenix({ info: { title: 'Grouping', version: '1.0.0' } });
    api.group('/v1', (v1) => {
      v1.register(new UsersController());
      v1.register(new HealthController());
    });
    const doc = api.swagger();
    expect(Object.keys(doc.paths ?? {}).sort()).toEqual(['/v1/health', '/v1/users']);
  });

  it('two versions of one controller produce two path entries', () => {
    const api = new Covenix({ info: { title: 'Grouping', version: '1.0.0' } });
    api.register(new UsersController(), { prefix: '/v1' });
    api.register(new UsersController(), { prefix: '/v2', operationIdPrefix: 'v2' });
    const doc = api.swagger();
    expect(Object.keys(doc.paths ?? {}).sort()).toEqual(['/v1/users', '/v2/users']);
    expect(doc.paths?.['/v1/users']?.get?.operationId).toBe('list');
    expect(doc.paths?.['/v2/users']?.get?.operationId).toBe('v2_list');
  });

  it('generateSwagger({ controller, prefix }) matches api.swagger() for the same prefix', () => {
    const api = new Covenix({ info: { title: 'Grouping', version: '1.0.0' } });
    api.register(new UsersController(), { prefix: '/v1' });
    const fromInstance = api.swagger();
    const fromClasses = generateSwagger([{ controller: UsersController, prefix: '/v1' }], {
      title: 'Grouping',
      version: '1.0.0',
    });
    expect(fromClasses).toEqual(fromInstance);
  });
});

describe('operationIds — uniqueness and operationIdPrefix', () => {
  @Route('groups')
  class GroupsController {
    @Get()
    @Returns(200, z.object({ groups: z.array(z.number()) }))
    public list(): unknown {
      return { groups: [] };
    }
  }

  const api = (): Covenix => new Covenix({ info: { title: 'T', version: '1.0.0' } });

  it('register() throws on a duplicate operationId, naming both handlers', () => {
    const instance = api().register(new UsersController());
    expect(() => instance.register(new GroupsController())).toThrow(
      /duplicate operationId "list":\n {2}UsersController\.list \(GET \/users\)\n {2}GroupsController\.list \(GET \/groups\)/,
    );
  });

  it('a failed register() leaves the instance usable', () => {
    const instance = api().register(new UsersController());
    expect(() => instance.register(new GroupsController())).toThrow();
    expect(Object.keys(instance.swagger().paths ?? {})).toEqual(['/users']);
  });

  it('mounting a controller twice without an operationIdPrefix throws, and suggests one', () => {
    const instance = api().register(new UsersController(), { prefix: '/v1' });
    expect(() => instance.register(new UsersController(), { prefix: '/v2' })).toThrow(
      /operationIdPrefix/,
    );
  });

  it('group() options prefix every operationId, composing with nested groups and register()', () => {
    const instance = api();
    instance.group('/v1', (v1) => v1.register(new UsersController()));
    instance.group(
      '/v2',
      (v2) => {
        v2.register(new UsersController());
        v2.group('/admin', (admin) => admin.register(new UsersController()), {
          operationIdPrefix: 'admin',
        });
        v2.register(new UsersController(), { prefix: '/internal', operationIdPrefix: 'internal' });
      },
      { operationIdPrefix: 'v2' },
    );
    const ids = Object.fromEntries(
      Object.entries(instance.swagger().paths ?? {}).map(([path, item]) => [
        path,
        item?.get?.operationId,
      ]),
    );
    expect(ids).toEqual({
      '/v1/users': 'list',
      '/v2/users': 'v2_list',
      '/v2/admin/users': 'v2_admin_list',
      '/v2/internal/users': 'v2_internal_list',
    });
    expect(instance.contract().operations.map((op) => op.operationId)).toEqual([
      'list',
      'v2_list',
      'v2_admin_list',
      'v2_internal_list',
    ]);
  });

  it('generateSwagger() and generateContract() throw on duplicates too', () => {
    expect(() => generateSwagger([UsersController, GroupsController])).toThrow(
      /duplicate operationId "list"/,
    );
    expect(() => generateContract([UsersController, GroupsController])).toThrow(
      /duplicate operationId "list"/,
    );
  });

  it('static generation accepts an operationIdPrefix and matches the instance', () => {
    const instance = api();
    instance.register(new UsersController(), { prefix: '/v1' });
    instance.register(new UsersController(), { prefix: '/v2', operationIdPrefix: 'v2' });
    const statics = [
      { controller: UsersController, prefix: '/v1' },
      { controller: UsersController, prefix: '/v2', operationIdPrefix: 'v2' },
    ];
    const info = { title: 'T', version: '1.0.0' };
    expect(generateSwagger(statics, info)).toEqual(instance.swagger());
    expect(generateContract(statics, info)).toEqual(instance.contract());
  });

  it('@OperationId resolves a clash between two controllers', () => {
    @Route('teams')
    class TeamsController {
      @Get()
      @OperationId('listTeams')
      @Returns(200, z.object({ teams: z.array(z.string()) }))
      public list(): unknown {
        return { teams: [] };
      }
    }
    expect(() =>
      api().register(new UsersController()).register(new TeamsController()),
    ).not.toThrow();
  });
});

describe('operationIds — the same handler name in different tags (#86)', () => {
  const Names = z.array(z.string());

  @Route('people')
  @Tags('Users')
  class TaggedUsers {
    @Get()
    @Returns(200, Names)
    public list(): unknown {
      return [];
    }

    @Get('me')
    @Returns(200, Names)
    public me(): unknown {
      return [];
    }
  }

  @Route('labels')
  @Tags('Tag Admin')
  class TaggedTags {
    @Get()
    @Returns(200, Names)
    public list(): unknown {
      return [];
    }
  }

  @Route('plain')
  class Untagged {
    @Get()
    @Returns(200, Names)
    public list(): unknown {
      return [];
    }
  }

  const info = { title: 'T', version: '1.0.0' };
  const api = (): Covenix => new Covenix({ info });
  const ids = (instance: Covenix): Record<string, string | undefined> =>
    Object.fromEntries(
      Object.entries(instance.swagger().paths ?? {}).map(([path, item]) => [
        path,
        item?.get?.operationId,
      ]),
    );

  it('puts the tag group in front of a shared name, for every tagged operation using it', () => {
    const instance = api()
      .register(new TaggedUsers())
      .register(new TaggedTags())
      .register(new Untagged());
    expect(ids(instance)).toEqual({
      '/people': 'users_list',
      '/people/me': 'me', // unique: unchanged
      '/labels': 'tagAdmin_list',
      '/plain': 'list', // untagged: the client root keeps the bare name
    });
  });

  it('does not depend on registration order', () => {
    const a = api().register(new TaggedUsers()).register(new TaggedTags());
    const b = api().register(new TaggedTags()).register(new TaggedUsers());
    expect(ids(a)).toEqual(ids(b));
  });

  it('keeps the bare name as the client method, within its tag group', () => {
    const instance = api().register(new TaggedUsers()).register(new TaggedTags());
    const ops = instance.contract().operations;
    expect(ops.map((op) => [op.operationId, op.clientName])).toEqual([
      ['users_list', 'list'],
      ['me', undefined],
      ['tagAdmin_list', 'list'],
    ]);
    const client = generateTypeScriptClient(instance.contract());
    expect(client).toMatch(
      /\n {4}users: \{\n {6}list: method\(\{ method: "get", path: "\/people" \}\),/,
    );
    expect(client).toMatch(
      /\n {4}tagAdmin: \{\n {6}list: method\(\{ method: "get", path: "\/labels" \}\),/,
    );
    expect(client).not.toContain('users_list');
  });

  it('matches static generation', () => {
    const instance = api().register(new TaggedUsers()).register(new TaggedTags());
    expect(generateSwagger([TaggedUsers, TaggedTags], info)).toEqual(instance.swagger());
    expect(generateContract([TaggedUsers, TaggedTags], info)).toEqual(instance.contract());
  });

  it('still throws for a duplicate within one tag, where the client would lose one', () => {
    @Route('more-people')
    @Tags('Users')
    class MoreUsers {
      @Get()
      @Returns(200, Names)
      public list(): unknown {
        return [];
      }
    }
    expect(() => api().register(new TaggedUsers()).register(new MoreUsers())).toThrow(
      /duplicate operationId "list" in tag "Users":\n {2}TaggedUsers\.list \(GET \/people\)\n {2}MoreUsers\.list \(GET \/more-people\)/,
    );
  });

  it('throws when a derived operationId is taken by another operation', () => {
    @Route('odd')
    class Odd {
      @Get()
      @OperationId('users_list')
      @Returns(200, Names)
      public odd(): unknown {
        return [];
      }
    }
    expect(() =>
      api().register(new TaggedUsers()).register(new TaggedTags()).register(new Odd()),
    ).toThrow(/duplicate operationId "users_list"/);
  });

  it('uses an explicit @OperationId as the client name too', () => {
    @Route('teams')
    @Tags('Users')
    class Teams {
      @Get()
      @OperationId('listTeams')
      @Returns(200, Names)
      public list(): unknown {
        return [];
      }
    }
    const instance = api().register(new TaggedUsers()).register(new Teams());
    expect(ids(instance)['/teams']).toBe('listTeams');
    expect(instance.contract().operations.find((op) => op.path === '/teams')).not.toHaveProperty(
      'clientName',
    );
  });
});
