# kitchen-sink

A two-package workspace that exercises **every** covenix feature end to end. It is
**aspirational**: it represents the state we want to be in once
[`tmp/requirements.md`](../../tmp/requirements.md) is implemented and the root
[`README.md`](../../README.md) is fulfilled. `covenix` is not implemented yet, so
this example does **not** compile — that is expected and fine for now.

## Layout

```
kitchen-sink/
  schemas/                 # node module #1 — shared Zod schemas only
    src/
      common.ts            #   PaginationQuerySchema
      user.ts              #   User / CreateUser / UpdateUser / UserList
      auth.ts              #   Login / Token
      index.ts             #   re-exports
  express-app/             # node module #2 — a typical Express app
    src/
      api.ts               #   the configured Covenix instance + controllers grouped under /v1 (shared)
      main.ts              #   server startup: mount + covenixErrorHandler + listen
      generate-swagger.ts  #   headless swagger.json generation (no server), reuses api.ts
      services/            #   UserService, AuthService — fake in-memory, constructor-injected
      controllers/         #   files named after the class they export
        UsersController.ts    # full CRUD — all method/param decorators, multiple @Returns
        HealthController.ts   # @Req/@Res escape hatch, createParamDecorator
        AuthController.ts     # login + me + session, @Cookies/@CookieParam
```

## The cross-module point

The schemas live in their **own package** (`@kitchen-sink/schemas`) and are
imported by the controllers in `@kitchen-sink/express-app`. The decorators in one
module reference Zod schemas defined in another — demonstrating that a covenix
schema is just a value and works across module boundaries with no special wiring.

## Feature coverage

| Feature                                                           | Where                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------ |
| `@Route`, `@Tags`                                                 | every controller                                             |
| `@Get`/`@Post`/`@Put`/`@Patch`/`@Delete`                          | `UsersController.ts`                                         |
| `@Params`, `@Query`, `@Body`, stackable `@Returns`, `@Summary`    | `UsersController.ts`                                         |
| `@Param`, `@QueryParam`, `@BodyParam`, `@HeaderParam`             | `UsersController.ts`, `AuthController.ts`                    |
| `@Headers`/`@Cookies` (+ `@CookieParam`) request params           | `UsersController.ts`, `AuthController.ts`                    |
| Multipart upload — `z.file()` in `@Body`, `@File`/`@Files`        | `UsersController.ts`                                         |
| `@ReturnsFile` + `FileResponse`; `RangeFileResponse` (HTTP Range) | `UsersController.ts`                                         |
| `@Security` + `@Principal`, scopes, `bearer()` handler            | `AuthController.ts`, `UsersController.ts`, `api-security.ts` |
| `@Use` middleware (controller-level)                              | `HealthController.ts`                                        |
| `@Sse` Server-Sent Events stream                                  | `HealthController.ts`                                        |
| `serveDocs` (docs UI + spec), standalone `schemas`                | `main.ts`, `api-schemas.ts`                                  |
| `group('/v1', …)` versioning — every route mounts under `/v1`     | `api.ts`, `generate-swagger-static.ts`                       |
| `@Req` / `@Res` escape hatch                                      | `HealthController.ts`                                        |
| `new Covenix({ info })`, `register`, `mount`, `swagger`           | `api.ts`, `main.ts`, `generate-swagger.ts`                   |
| `covenixErrorHandler({ all: true })` via `serve`                  | `main.ts`                                                    |
| `@ReturnsProblem` — errors as `application/problem+json`          | `UsersController.ts`, `AuthController.ts`                    |
| `http-errors` thrown from handlers                                | controllers + services                                       |
| Named schemas via `.meta({ id })` → `#/components/schemas/*`      | `schemas/`                                                   |
