import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import express, { type IRouter, type Request, type RequestHandler } from 'express';
import type { ZodType } from 'zod';
import type { OpenApiDocument, SpecVersion } from './swagger.js';

const require = createRequire(import.meta.url);

/** Documentation UI `serveDocs` can render. */
export type DocsUi = 'scalar' | 'swagger-ui' | 'redoc';

/** Options for {@link import('./covenix.js').Covenix.serveDocs}. */
export interface ServeDocsOptions {
  /** Which UI to render. Defaults to `'scalar'`. */
  ui?: DocsUi;
  /**
   * Serve the UI assets from a CDN instead of the installed package. `false`
   * (default) self-hosts from `node_modules` — works offline / under strict CSP,
   * but requires the UI's package to be installed. `true` needs no install but
   * fetches the bundle from jsDelivr at runtime.
   */
  cdn?: boolean;
  /** OpenAPI spec version to serve. Defaults to `'3.1'`. */
  specVersion?: SpecVersion;
  /**
   * Route-less named schemas (`.meta({ id })`) to add to the served document's
   * `components.schemas` — the same `schemas` accepted by {@link import('./covenix.js').Covenix.swagger}.
   * Pass these so the docs spec includes types not referenced by any route.
   */
  schemas?: ZodType[];
  /** Page `<title>`. Defaults to `'API Reference'`. */
  title?: string;
}

/** The optional peer package each self-hosted UI needs. */
const UI_PACKAGE: Record<DocsUi, string> = {
  scalar: '@scalar/api-reference',
  'swagger-ui': 'swagger-ui-dist',
  redoc: 'redoc',
};

/** Escapes a string for safe interpolation into HTML text/attributes. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Finds the on-disk root directory of an installed package. */
function packageDir(name: string): string {
  let dir = dirname(require.resolve(name));
  for (;;) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
      if (pkg.name === name) {
        return dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`could not locate the root of "${name}"`);
    }
    dir = parent;
  }
}

/** Friendly error when a self-hosted UI's package isn't installed. */
function missing(ui: DocsUi): Error {
  return new Error(
    `covenix: serveDocs({ ui: '${ui}' }) needs "${UI_PACKAGE[ui]}" installed ` +
      `(npm i ${UI_PACKAGE[ui]}), or pass { cdn: true } to load it from a CDN.`,
  );
}

/**
 * `res.sendFile` options for the UI bundle. Without a `root`, `send` treats any
 * dot-directory in the absolute path (pnpm's `node_modules/.pnpm/`, a checkout
 * under `~/.something/`) as a dotfile and answers 404. The path is fixed by
 * the server, never taken from the request, so allowing them is safe.
 */
const SEND_FILE_OPTIONS = { dotfiles: 'allow' } as const;

const HEAD = (title: string): string =>
  `<meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
  `<meta name="viewport" content="width=device-width, initial-scale=1">`;

/**
 * The prefix, relative to the docs page, under which the page's own files
 * (spec, bundle, assets) are served: `./docs/` or `./`.
 *
 * The page answers at both `/docs` and `/docs/`, and a browser resolves a
 * relative URL against the last `/` of the page URL: `./openapi.json` means
 * `/openapi.json` from `/docs` but `/docs/openapi.json` from `/docs/`. The last
 * path segment of the request URL tells the two apart. That segment is the same
 * one the browser sees, also when the router is mounted under a prefix or the
 * app runs behind a proxy that strips one.
 */
function assetPrefix(req: Request): string {
  const path = req.originalUrl.split(/[?#]/, 1)[0] ?? '';
  if (path === '' || path.endsWith('/')) {
    return './';
  }
  return `./${path.slice(path.lastIndexOf('/') + 1)}/`;
}

/**
 * Mounts a documentation UI and the spec it renders onto an Express app or
 * router. The spec is served at `${mountPath}/openapi.json` (regenerated per
 * request via `getSpec`); the UI's HTML is served at `mountPath`. Self-hosted
 * assets are resolved from the installed UI package and served under
 * `mountPath`.
 *
 * The HTML references the spec and assets by URLs relative to the page, so the
 * docs keep working when `router` is itself mounted under a prefix
 * (`app.use('/prefix', router)`) or served behind a path-stripping proxy.
 */
export function mountDocs(
  router: IRouter,
  mountPath: string,
  getSpec: () => OpenApiDocument,
  options: ServeDocsOptions = {},
): void {
  const ui = options.ui ?? 'scalar';
  const base = mountPath.replace(/\/+$/, '');
  const root = base === '' ? '/' : base;
  const title = options.title ?? 'API Reference';

  router.get(`${base}/openapi.json`, (_req, res) => {
    res.json(getSpec());
  });

  /** Serves the page; `body` receives the HTML-escaped {@link assetPrefix}. */
  const sendHtml = (body: (prefix: string) => string): RequestHandler => {
    return (req, res) => {
      const html = body(escapeHtml(assetPrefix(req)));
      res
        .type('html')
        .send(`<!doctype html><html><head>${HEAD(title)}</head><body>${html}</body></html>`);
    };
  };

  if (ui === 'swagger-ui') {
    if (!options.cdn) {
      let dir: string;
      try {
        dir = dirname(require.resolve('swagger-ui-dist/swagger-ui-bundle.js'));
      } catch {
        throw missing('swagger-ui');
      }
      router.use(`${base}/assets`, express.static(dir));
    }
    router.get(
      root,
      sendHtml((p) => {
        const cssUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/swagger-ui-dist/swagger-ui.css'
          : `${p}assets/swagger-ui.css`;
        const jsUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/swagger-ui-dist/swagger-ui-bundle.js'
          : `${p}assets/swagger-ui-bundle.js`;
        return (
          `<link rel="stylesheet" href="${cssUrl}"><div id="app"></div>` +
          `<script src="${jsUrl}"></script>` +
          `<script>window.ui=SwaggerUIBundle({url:${JSON.stringify(`${p}openapi.json`)},dom_id:'#app'})</script>`
        );
      }),
    );
    return;
  }

  if (ui === 'redoc') {
    if (!options.cdn) {
      let file: string;
      try {
        file = require.resolve('redoc/bundles/redoc.standalone.js');
      } catch {
        throw missing('redoc');
      }
      router.get(`${base}/redoc.standalone.js`, (_req, res) => {
        res.sendFile(file, SEND_FILE_OPTIONS);
      });
    }
    router.get(
      root,
      sendHtml((p) => {
        const jsUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/redoc/bundles/redoc.standalone.js'
          : `${p}redoc.standalone.js`;
        return `<redoc spec-url="${p}openapi.json"></redoc><script src="${jsUrl}"></script>`;
      }),
    );
    return;
  }

  // scalar (default)
  if (!options.cdn) {
    let file: string;
    try {
      file = join(packageDir('@scalar/api-reference'), 'dist', 'browser', 'standalone.js');
    } catch {
      throw missing('scalar');
    }
    router.get(`${base}/scalar.js`, (_req, res) => {
      res.sendFile(file, SEND_FILE_OPTIONS);
    });
  }
  router.get(
    root,
    sendHtml((p) => {
      const jsUrl = options.cdn
        ? 'https://cdn.jsdelivr.net/npm/@scalar/api-reference'
        : `${p}scalar.js`;
      return `<script id="api-reference" data-url="${p}openapi.json"></script><script src="${jsUrl}"></script>`;
    }),
  );
}
