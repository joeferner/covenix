import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { wrapQueryArrays } from './query-arrays.js';
import { Get, Query, Returns, Route } from './decorators.js';
import { QueryParam } from './parameters.js';
import { Covenix } from './covenix.js';
import { toExpress } from './express.js';

describe('wrapQueryArrays', () => {
  const schema = z.object({
    tag: z.array(z.string()).optional(),
    ids: z.array(z.uuid()).max(20).default([]),
    pair: z.tuple([z.string()]).nullable().optional(),
    q: z.string().optional(),
  });

  it('wraps a single value for array (and tuple) fields, through wrappers', () => {
    expect(wrapQueryArrays(schema, { tag: 'a', ids: 'x', pair: 'p', q: 'search' })).toEqual({
      tag: ['a'],
      ids: ['x'],
      pair: ['p'],
      q: 'search',
    });
  });

  it('leaves repeated values, absent fields and non-array fields alone', () => {
    const query = { tag: ['a', 'b'], q: 'search' };
    expect(wrapQueryArrays(schema, query)).toBe(query);
  });

  it('ignores a non-object schema', () => {
    const query = { tag: 'a' };
    expect(wrapQueryArrays(z.record(z.string(), z.unknown()), query)).toBe(query);
  });
});

describe('array query fields at runtime', () => {
  const ListQuery = z.object({ tag: z.array(z.uuid()).max(20).optional() });
  const Tags = z.object({ tag: z.array(z.string()).optional() });

  @Route('items')
  class ItemsController {
    @Get()
    @Query(ListQuery)
    @Returns(200, Tags)
    public list(@QueryParam() query: z.infer<typeof ListQuery>): z.infer<typeof Tags> {
      return query;
    }
  }

  function app(): ReturnType<typeof toExpress> {
    const api = new Covenix({ info: { title: 'T', version: '1.0.0' } });
    api.register(new ItemsController());
    return toExpress(api, { docs: false });
  }

  const a = '00000000-0000-4000-8000-00000000000a';
  const b = '00000000-0000-4000-8000-00000000000b';

  it('accepts a single value (?tag=a) as a one-element array', async () => {
    const res = await request(app()).get(`/items?tag=${a}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ tag: [a] });
  });

  it('accepts repeated values (?tag=a&tag=b)', async () => {
    const res = await request(app()).get(`/items?tag=${a}&tag=${b}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ tag: [a, b] });
  });

  it('still validates the wrapped items', async () => {
    const res = await request(app()).get('/items?tag=not-a-uuid');
    expect(res.status).toBe(400);
  });

  it('leaves an absent optional array absent', async () => {
    const res = await request(app()).get('/items');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
  });
});
