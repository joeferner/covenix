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
 * Throws when two operations share an operationId. OpenAPI requires them to be
 * unique, and the generated client names its methods after them, so a duplicate
 * would silently replace one operation with another.
 */
export function assertUniqueOperationIds(sources: ControllerSource[]): void {
  const seen = new Map<string, string>();
  for (const { prototype, basePrefix, operationIdPrefix } of sources) {
    const prefix = basePrefix ? `${basePrefix}/${getPrefix(prototype)}` : getPrefix(prototype);
    const controller =
      (prototype.constructor as { name?: string } | undefined)?.name || 'controller';
    for (const route of getRoutes(prototype)) {
      const id = operationIdFor(route, operationIdPrefix);
      const path = `/${prefix}/${route.path}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
      const where = `${controller}.${route.handlerName} (${route.method.toUpperCase()} ${path})`;
      const first = seen.get(id);
      if (first !== undefined) {
        throw new Error(
          `covenix: duplicate operationId "${id}":\n  ${first}\n  ${where}\n` +
            `operationIds must be unique: rename a handler or set @OperationId('...'). ` +
            `For a controller mounted more than once (e.g. under /v1 and /v2), give each ` +
            `mount an operationIdPrefix in register() or group().`,
        );
      }
      seen.set(id, where);
    }
  }
}
