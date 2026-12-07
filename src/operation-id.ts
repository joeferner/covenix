import { getPrefix, getRoutes, type RouteMetadata } from './metadata.js';
import type { ControllerSource } from './swagger.js';

/** Joins operationId prefixes (nested groups, a group plus a `register`) with `_`. */
export function joinOperationIdPrefix(
  base: string | undefined,
  extra: string | undefined,
): string | undefined {
  const joined = [base, extra].filter((s): s is string => Boolean(s)).join('_');
  return joined === '' ? undefined : joined;
}

/**
 * The operationId of a route as mounted: its `@OperationId` (or, by default, the
 * handler's method name), behind the mount's `operationIdPrefix` if any.
 */
export function operationIdFor(route: RouteMetadata, operationIdPrefix?: string): string {
  return joinOperationIdPrefix(operationIdPrefix, route.operationId ?? route.handlerName) ?? '';
}

/**
 * Turns a tag into the camelCase key of its generated-client group
 * (`User Management` → `userManagement`).
 */
export function tagGroupKey(tag: string): string {
  const camel = tag.replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) =>
    c ? c.toUpperCase() : '',
  );
  return camel.charAt(0).toLowerCase() + camel.slice(1);
}

/** The two names of an operation. */
export interface OperationNames {
  /** The OpenAPI operationId, unique across the API. */
  operationId: string;
  /** The generated client's method name, unique within the operation's tag group. */
  clientName: string;
}

interface NamedRoute {
  /** `operationIdFor()`: `@OperationId` or the handler name, behind the mount prefix. */
  name: string;
  /** The client group: the key of the first tag, or `''` for the client's root. */
  group: string;
  tag: string | undefined;
  where: string;
}

function duplicateError(id: string, tag: string | undefined, first: string, where: string): Error {
  return new Error(
    `covenix: duplicate operationId "${id}"${tag === undefined ? '' : ` in tag "${tag}"`}:\n` +
      `  ${first}\n  ${where}\n` +
      `operationIds must be unique${tag === undefined ? '' : ' within a tag'}: rename a ` +
      `handler or set @OperationId('...'). For a controller mounted more than once (e.g. ` +
      `under /v1 and /v2), give each mount an operationIdPrefix in register() or group().`,
  );
}

/**
 * Names every operation of the sources, as `[source][route]` in `getRoutes()` order.
 *
 * The client method name is `@OperationId` or the handler name (behind the
 * mount's `operationIdPrefix`), and must be unique within its client group: the
 * first tag, or the client root for untagged operations. A clash there throws,
 * since the generated client would lose an operation.
 *
 * The OpenAPI operationId is that same name when no other operation uses it.
 * Names shared by operations in different groups get their group key in front
 * (`users_list`, `tags_list`), for every tagged operation sharing the name, so
 * the result does not depend on registration order. An untagged one keeps the
 * bare name. A derived operationId that still clashes throws.
 */
export function resolveOperationNames(sources: ControllerSource[]): OperationNames[][] {
  const routes: NamedRoute[][] = sources.map(({ prototype, basePrefix, operationIdPrefix }) => {
    const prefix = basePrefix ? `${basePrefix}/${getPrefix(prototype)}` : getPrefix(prototype);
    const controller =
      (prototype.constructor as { name?: string } | undefined)?.name || 'controller';
    return getRoutes(prototype).map((route) => {
      const path = `/${prefix}/${route.path}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
      const tag = route.tags?.[0];
      return {
        name: operationIdFor(route, operationIdPrefix),
        group: tag === undefined ? '' : tagGroupKey(tag),
        tag,
        where: `${controller}.${route.handlerName} (${route.method.toUpperCase()} ${path})`,
      };
    });
  });

  const inGroup = new Map<string, string>();
  const uses = new Map<string, number>();
  for (const route of routes.flat()) {
    const key = `${route.group}\0${route.name}`;
    const first = inGroup.get(key);
    if (first !== undefined) {
      throw duplicateError(route.name, route.tag, first, route.where);
    }
    inGroup.set(key, route.where);
    uses.set(route.name, (uses.get(route.name) ?? 0) + 1);
  }

  const seen = new Map<string, string>();
  return routes.map((list) =>
    list.map((route) => {
      const shared = (uses.get(route.name) ?? 0) > 1 && route.group !== '';
      const operationId = shared ? `${route.group}_${route.name}` : route.name;
      const first = seen.get(operationId);
      if (first !== undefined) {
        throw duplicateError(operationId, undefined, first, route.where);
      }
      seen.set(operationId, route.where);
      return { operationId, clientName: route.name };
    }),
  );
}

/**
 * Throws when two operations cannot be told apart: see {@link resolveOperationNames}.
 * OpenAPI requires unique operationIds, and the generated client names its
 * methods within a tag group, so a clash would silently replace one operation.
 */
export function assertUniqueOperationIds(sources: ControllerSource[]): void {
  resolveOperationNames(sources);
}
