import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import type { Options } from 'multer';
import { Body, Multipart, Post, Returns, Route } from './decorators.js';
import { File } from './parameters.js';
import { Covenix } from './covenix.js';
import { getMultipartFields } from './multipart.js';

const Ok = z.object({ size: z.number() });

/** An app with one controller, optionally with instance-level multer options. */
function app(controller: object, multipart?: Options): express.Express {
  const instance = express();
  const api = new Covenix({
    info: { title: 'T', version: '1.0.0' },
    ...(multipart ? { multipart } : {}),
  });
  api.register(controller);
  api.mount(instance);
  return instance;
}

function upload(server: express.Express, path: string, field: string, bytes: number): request.Test {
  return request(server)
    .post(path)
    .attach(field, Buffer.alloc(bytes, 0x41), { filename: 'f.bin', contentType: 'text/plain' });
}

describe('getMultipartFields: limits from the schema', () => {
  it('reads z.file().max() and z.array(z.file()).max(n), through wrappers', () => {
    const schema = z.object({
      avatar: z.file().max(2_000).optional(),
      photos: z.array(z.file().max(500)).max(3).default([]),
      any: z.file(),
    });
    expect(getMultipartFields(schema)).toEqual([
      { name: 'avatar', multiple: false, maxSize: 2_000 },
      { name: 'photos', multiple: true, maxSize: 500, maxCount: 3 },
      { name: 'any', multiple: false },
    ]);
  });
});

describe('per-route multipart limits', () => {
  @Route('up')
  class UploadController {
    @Post('small')
    @Body(z.object({ file: z.file().max(100) }))
    @Returns(200, Ok)
    public small(@File('file') file: globalThis.File): unknown {
      return { size: file.size };
    }

    @Post('large')
    @Body(z.object({ file: z.file().max(1_000) }))
    @Returns(200, Ok)
    public large(@File('file') file: globalThis.File): unknown {
      return { size: file.size };
    }

    @Post('mixed')
    @Body(z.object({ capped: z.file().max(100).optional(), open: z.file().optional() }))
    @Returns(200, Ok)
    public mixed(@File('open') file: globalThis.File | undefined): unknown {
      return { size: file?.size ?? 0 };
    }

    @Post('override')
    @Multipart({ limits: { fileSize: 50 } })
    @Body(z.object({ file: z.file().max(1_000) }))
    @Returns(200, Ok)
    public override(@File('file') file: globalThis.File): unknown {
      return { size: file.size };
    }

    @Post('fields')
    @Multipart({ limits: { fields: 1 } })
    @Body(z.object({ file: z.file(), a: z.string().optional(), b: z.string().optional() }))
    @Returns(200, Ok)
    public fields(@File('file') file: globalThis.File): unknown {
      return { size: file.size };
    }
  }

  const server = app(new UploadController());

  it('gives each route the limit of its own z.file().max()', async () => {
    expect((await upload(server, '/up/small', 'file', 100)).status).toBe(200);
    expect((await upload(server, '/up/small', 'file', 101)).status).toBe(413);
    expect((await upload(server, '/up/large', 'file', 500)).status).toBe(200);
    expect((await upload(server, '/up/large', 'file', 1_001)).status).toBe(413);
  });

  it('derives no fileSize while any file field has no max (multer applies it to every file)', async () => {
    expect((await upload(server, '/up/mixed', 'open', 5_000)).status).toBe(200);
    // The capped field is still checked, after parsing, by the schema.
    expect((await upload(server, '/up/mixed', 'capped', 200)).status).toBe(422);
  });

  it('lets @Multipart limits win over the schema', async () => {
    // A fileSize set by hand keeps multer's meaning: a file must be smaller.
    expect((await upload(server, '/up/override', 'file', 49)).status).toBe(200);
    expect((await upload(server, '/up/override', 'file', 50)).status).toBe(413);
  });

  it('passes other @Multipart limits through; a count limit answers 422', async () => {
    const res = await request(server)
      .post('/up/fields')
      .field('a', '1')
      .field('b', '2')
      .attach('file', Buffer.from('x'), { filename: 'f.bin', contentType: 'text/plain' });
    expect(res.status).toBe(422);
  });

  it('caps the schema limit with the instance limits.fileSize', async () => {
    const capped = app(new UploadController(), { limits: { fileSize: 300 } });
    expect((await upload(capped, '/up/large', 'file', 299)).status).toBe(200);
    expect((await upload(capped, '/up/large', 'file', 300)).status).toBe(413);
    // A smaller schema limit still applies under the cap.
    expect((await upload(capped, '/up/small', 'file', 101)).status).toBe(413);
  });

  it('answers 413 for a text field over the instance fieldSize', async () => {
    const strict = app(new UploadController(), { limits: { fieldSize: 5 } });
    const res = await request(strict)
      .post('/up/fields')
      .field('a', 'way too long')
      .attach('file', Buffer.from('x'), { filename: 'f.bin', contentType: 'text/plain' });
    expect(res.status).toBe(413);
  });
});

describe('@Multipart on a route without a file field', () => {
  it('throws when the routes are mounted', () => {
    @Route('json')
    class JsonController {
      @Post()
      @Multipart({ limits: { fileSize: 10 } })
      @Body(z.object({ name: z.string() }))
      @Returns(200, Ok)
      public create(): unknown {
        return { size: 0 };
      }
    }
    expect(() => app(new JsonController())).toThrow(
      /@Multipart on "create" has no effect: its @Body has no z.file\(\) field/,
    );
  });
});
