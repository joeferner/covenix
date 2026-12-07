import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Readable } from 'node:stream';
import { Get, ReturnsFile, Route } from './decorators.js';
import { Covenix } from './covenix.js';
import { FileResponse } from './file-response.js';
import { RangeFileResponse } from './range-file-response.js';

/** A stream that sends one chunk, then fails. */
function failingStream(): Readable {
  async function* chunks(): AsyncGenerator<string> {
    yield 'first chunk\n';
    await new Promise((resolve) => setTimeout(resolve, 20));
    throw new Error('source failed');
  }
  return Readable.from(chunks());
}

/** A stream that never ends on its own, recording when it is destroyed. */
function endlessStream(onDestroy: () => void): Readable {
  return new Readable({
    read(): void {
      setTimeout(() => this.push('tick\n'), 5);
    },
    destroy(err, callback): void {
      onDestroy();
      callback(err);
    },
  });
}

const state = { endlessDestroyed: false };

@Route('file')
class FilesController {
  @Get('failing')
  @ReturnsFile(200)
  public failing(): FileResponse {
    return new FileResponse(failingStream(), { contentType: 'text/plain', filename: 'f.txt' });
  }

  @Get('endless')
  @ReturnsFile(200)
  public endless(): FileResponse {
    return new FileResponse(
      endlessStream(() => {
        state.endlessDestroyed = true;
      }),
      { contentType: 'text/plain' },
    );
  }

  @Get('range-failing')
  @ReturnsFile(200)
  public rangeFailing(): RangeFileResponse {
    return new RangeFileResponse(
      { size: 1_000, stream: () => failingStream() },
      { contentType: 'text/plain' },
    );
  }
}

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  state.endlessDestroyed = false;
});

/** Starts the app; `errors` collects what reaches the error middleware. */
async function start(errors: unknown[]): Promise<string> {
  const app = express();
  new Covenix({ info: { title: 'T', version: '1.0.0' } })
    .register(new FilesController())
    .mount(app);
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      errors.push(err);
      res.destroy();
    },
  );
  const listening = app.listen(0);
  server = listening;
  await new Promise((resolve) => listening.once('listening', resolve));
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('streamed file bodies', () => {
  it.each(['failing', 'range-failing'])(
    'aborts the response and reports the error when the %s stream fails',
    async (path) => {
      const errors: unknown[] = [];
      const base = await start(errors);
      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown): void => {
        uncaught.push(err);
      };
      process.on('uncaughtException', onUncaught);
      try {
        const res = await fetch(`${base}/file/${path}`);
        expect(res.status).toBe(200);
        // The body fails instead of hanging (the test would time out).
        await expect(res.text()).rejects.toThrow();
        await until(() => errors.length > 0);
        expect((errors[0] as Error).message).toBe('source failed');
        expect(uncaught).toEqual([]);
      } finally {
        process.off('uncaughtException', onUncaught);
      }
    },
  );

  it('destroys the stream when the client goes away, without reporting an error', async () => {
    const errors: unknown[] = [];
    const base = await start(errors);
    const controller = new AbortController();
    const res = await fetch(`${base}/file/endless`, { signal: controller.signal });
    const reader = res.body?.getReader();
    await reader?.read();
    controller.abort();

    await until(() => state.endlessDestroyed);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(errors).toEqual([]);
  });
});
