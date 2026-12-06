import { createRequire } from 'node:module';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import express, { type IRouter, type Request, type RequestHandler, type Response } from 'express';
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
   * (default) self-hosts from `node_modules`, which works offline and with
   * `script-src 'self'`, but requires the UI's package to be installed. `true`
   * needs no install but fetches the bundle from jsDelivr at runtime. The page
   * never uses inline scripts. The UIs may still need other CSP directives
   * (inline styles, `blob:` workers); the "Content Security Policy" section of
   * the docs guide lists them.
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
  /**
   * A CSP nonce for the docs page, or a function returning the current
   * request's nonce (for example `(_req, res) => res.locals.cspNonce`).
   *
   * The page has no inline scripts, so a `script-src 'self'` policy needs no
   * nonce. This is for nonce-based policies, where `'strict-dynamic'` makes the
   * browser ignore `'self'`. The nonce is set on the page's `<script>` and
   * `<link rel="stylesheet">` tags, and handed to the UIs that can put it on
   * the `<style>` elements they inject: Scalar (through a
   * `<meta property="csp-nonce">` tag) and Redoc (through its `nonce` option).
   */
  nonce?: string | ((req: Request, res: Response) => string);
  /**
   * Path to a UI bundle to serve instead of resolving the UI's package, so
   * the package needn't be installed at runtime. Make the package a
   * devDependency and copy its bundle into your build output. Relative paths
   * are resolved against the working directory when `serveDocs` is called.
   *
   * - `scalar`: the file `@scalar/api-reference/dist/browser/standalone.js`.
   * - `redoc`: the file `redoc/bundles/redoc.standalone.js`.
   * - `swagger-ui`: the directory of `swagger-ui-dist`'s assets, containing at
   *   least `swagger-ui-bundle.js` and `swagger-ui.css`.
   *
   * Can't be combined with `cdn: true`.
   */
  bundle?: string;
  /**
   * Options for the UI, JSON-encoded into the page: Scalar's configuration
   * (`data-configuration`), Swagger UI's `SwaggerUIBundle` options, or Redoc's
   * `Redoc.init` options. Must be JSON-serializable, so callbacks can't be
   * passed. Swagger UI's `dom_id` is always `'#app'`; a `url` here replaces
   * the served spec.
   *
   * The self-hosted Scalar page (no `cdn`) starts from privacy-friendly
   * defaults that keep it from contacting Scalar's services:
   * `{ telemetry: false, agent: { disabled: true }, mcp: { disabled: true },
   * withDefaultFonts: false }`. Your configuration is merged over them (one
   * level deep for objects), so `{ withDefaultFonts: true }` or
   * `{ agent: { disabled: false } }` turns a feature back on.
   */
  configuration?: Record<string, unknown>;
}

/**
 * Defaults for the self-hosted Scalar page, so it doesn't contact Scalar's
 * services (telemetry, the "Ask AI" agent, MCP, fonts from fonts.scalar.com)
 * unless the app opts in. Option names checked against `@scalar/types` 0.14.
 */
const SCALAR_PRIVACY_DEFAULTS: Readonly<Record<string, unknown>> = Object.freeze({
  telemetry: false,
  agent: { disabled: true },
  mcp: { disabled: true },
  withDefaultFonts: false,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Merges `override` over `defaults`, one level deep for plain objects. */
function mergeConfiguration(
  defaults: Readonly<Record<string, unknown>>,
  override: Record<string, unknown> = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(override)) {
    const base = merged[key];
    merged[key] = isPlainObject(base) && isPlainObject(value) ? { ...base, ...value } : value;
  }
  return merged;
}

/**
 * JSON-encodes `value` for a double-quoted HTML attribute. `<`, `>`, `&`, `'`
 * and U+2028/U+2029 become `\uXXXX` escapes inside the JSON, so the decoded
 * attribute holds no markup and no `&...;` sequence. Scalar's parser
 * replaces a literal `&quot;` in the decoded value with `"`, so a raw `&`
 * would corrupt such values. The HTML escaping then takes care of the `"`.
 */
function jsonAttribute(value: unknown): string {
  const json = JSON.stringify(value).replace(
    /[<>&'\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return escapeHtml(json);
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
      `(npm i ${UI_PACKAGE[ui]}), a copy of its bundle passed as { bundle }, ` +
      `or { cdn: true } to load it from a CDN.`,
  );
}

/**
 * The absolute path of the self-hosted bundle to serve: `options.bundle` when
 * given (checked to exist), otherwise `fromPackage()`. `undefined` in `cdn`
 * mode. `required` is the file that must exist relative to a directory
 * bundle (swagger-ui), or `undefined` for a single-file bundle.
 */
function resolveBundle(
  ui: DocsUi,
  options: ServeDocsOptions,
  fromPackage: () => string,
  required?: string,
): string | undefined {
  if (options.cdn) {
    if (options.bundle !== undefined) {
      throw new Error('covenix: serveDocs options `bundle` and `cdn: true` cannot be combined.');
    }
    return undefined;
  }
  if (options.bundle !== undefined) {
    const path = resolvePath(options.bundle);
    const check = required ? join(path, required) : path;
    if (!existsSync(check) || (required === undefined && !statSync(check).isFile())) {
      throw new Error(
        `covenix: serveDocs({ ui: '${ui}', bundle }) could not find ${check}` +
          (required ? ` (bundle must be the directory of ${UI_PACKAGE[ui]}'s assets)` : ''),
      );
    }
    return path;
  }
  try {
    return fromPackage();
  } catch {
    throw missing(ui);
  }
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
 * Starts Swagger UI. Served as its own file (no inline script, so a CSP needs
 * no `'unsafe-inline'`); the page-relative spec URL comes from the script
 * tag's `data-url`, the `configuration` option from `data-configuration`.
 */
const SWAGGER_UI_INIT = `(function () {
  var script = document.currentScript;
  var config = script.dataset.configuration ? JSON.parse(script.dataset.configuration) : {};
  window.ui = SwaggerUIBundle(Object.assign({ url: script.dataset.url }, config, { dom_id: '#app' }));
})();
`;

/**
 * Starts Redoc. Initialized from a file instead of `<redoc spec-url>` so the
 * `configuration` option (from `data-configuration`) and the CSP nonce (read
 * from the `nonce` IDL property, which survives the browser's nonce hiding)
 * can be passed as Redoc options. Redoc puts the nonce on the `<style>`
 * elements it injects.
 */
const REDOC_INIT = `(function () {
  var script = document.currentScript;
  var options = script.dataset.configuration ? JSON.parse(script.dataset.configuration) : {};
  if (script.nonce) options.nonce = script.nonce;
  Redoc.init(script.dataset.url, options, document.querySelector('redoc'));
})();
`;

/** ` data-configuration="..."` for `configuration`, or `''` when empty. */
function configurationAttr(configuration: Record<string, unknown> | undefined): string {
  if (!configuration || Object.keys(configuration).length === 0) {
    return '';
  }
  return ` data-configuration="${jsonAttribute(configuration)}"`;
}

/** Route handler serving a fixed JavaScript source. */
const sendJs =
  (source: string): RequestHandler =>
  (_req, res) => {
    res.type('js').send(source);
  };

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

  /**
   * Serves the page. `body` receives the HTML-escaped {@link assetPrefix} and
   * a ` nonce="..."` attribute (empty without a `nonce` option) to put on each
   * `<script>`/`<link>` tag.
   */
  const sendHtml = (
    body: (prefix: string, nonceAttr: string) => string,
    extraHead: (nonce: string) => string = () => '',
  ): RequestHandler => {
    return (req, res) => {
      const nonce = typeof options.nonce === 'function' ? options.nonce(req, res) : options.nonce;
      const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
      const head = HEAD(title) + (nonce ? extraHead(escapeHtml(nonce)) : '');
      const html = body(escapeHtml(assetPrefix(req)), nonceAttr);
      res.type('html').send(`<!doctype html><html><head>${head}</head><body>${html}</body></html>`);
    };
  };

  if (ui === 'swagger-ui') {
    const dir = resolveBundle(
      ui,
      options,
      () => dirname(require.resolve('swagger-ui-dist/swagger-ui-bundle.js')),
      'swagger-ui-bundle.js',
    );
    if (dir !== undefined) {
      router.use(`${base}/assets`, express.static(dir));
    }
    const config = configurationAttr(options.configuration);
    router.get(`${base}/init.js`, sendJs(SWAGGER_UI_INIT));
    router.get(
      root,
      sendHtml((p, n) => {
        const cssUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/swagger-ui-dist/swagger-ui.css'
          : `${p}assets/swagger-ui.css`;
        const jsUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/swagger-ui-dist/swagger-ui-bundle.js'
          : `${p}assets/swagger-ui-bundle.js`;
        return (
          `<link rel="stylesheet" href="${cssUrl}"${n}><div id="app"></div>` +
          `<script src="${jsUrl}"${n}></script>` +
          `<script src="${p}init.js" data-url="${p}openapi.json"${config}${n}></script>`
        );
      }),
    );
    return;
  }

  if (ui === 'redoc') {
    const file = resolveBundle(ui, options, () =>
      require.resolve('redoc/bundles/redoc.standalone.js'),
    );
    if (file !== undefined) {
      router.get(`${base}/redoc.standalone.js`, (_req, res) => {
        res.sendFile(file, SEND_FILE_OPTIONS);
      });
    }
    const config = configurationAttr(options.configuration);
    router.get(`${base}/init.js`, sendJs(REDOC_INIT));
    router.get(
      root,
      sendHtml((p, n) => {
        const jsUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/redoc/bundles/redoc.standalone.js'
          : `${p}redoc.standalone.js`;
        // No `spec-url` on <redoc>: that would make Redoc start itself without
        // the options init.js passes.
        return (
          `<redoc></redoc><script src="${jsUrl}"${n}></script>` +
          `<script src="${p}init.js" data-url="${p}openapi.json"${config}${n}></script>`
        );
      }),
    );
    return;
  }

  // scalar (default)
  const file = resolveBundle(ui, options, () =>
    join(packageDir('@scalar/api-reference'), 'dist', 'browser', 'standalone.js'),
  );
  if (file !== undefined) {
    router.get(`${base}/scalar.js`, (_req, res) => {
      res.sendFile(file, SEND_FILE_OPTIONS);
    });
  }
  // Self-hosted: keep Scalar from contacting its services unless asked to.
  // From a CDN the page already depends on a third party, so Scalar's own
  // defaults stay.
  const config = configurationAttr(
    options.cdn
      ? options.configuration
      : mergeConfiguration(SCALAR_PRIVACY_DEFAULTS, options.configuration),
  );
  router.get(
    root,
    sendHtml(
      (p, n) => {
        const jsUrl = options.cdn
          ? 'https://cdn.jsdelivr.net/npm/@scalar/api-reference'
          : `${p}scalar.js`;
        // An empty <script> carrying data attributes: Scalar reads its settings
        // from it, it runs no code.
        return (
          `<script id="api-reference" data-url="${p}openapi.json"${config}></script>` +
          `<script src="${jsUrl}"${n}></script>`
        );
      },
      // Scalar reads this for the nonce of the <style id="scalar-style"> it injects.
      (nonce) => `<meta property="csp-nonce" content="${nonce}">`,
    ),
  );
}
