import type { ZodType } from 'zod';

/** The Zod 4 internal def fields read here. Typed loosely. */
interface ZodDef {
  type: string;
  shape?: Record<string, ZodType>;
  innerType?: ZodType;
}

function defOf(schema: ZodType): ZodDef | undefined {
  return (schema as unknown as { _zod?: { def?: ZodDef } })._zod?.def;
}

/** Wrappers that don't change whether the value is an array. */
const TRANSPARENT = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'readonly',
  'catch',
  'nonoptional',
]);

/** Whether a field schema expects an array (`z.array` / `z.tuple`), looking through wrappers. */
function expectsArray(schema: ZodType): boolean {
  let def = defOf(schema);
  while (def && TRANSPARENT.has(def.type) && def.innerType) {
    def = defOf(def.innerType);
  }
  return def?.type === 'array' || def?.type === 'tuple';
}

const cache = new WeakMap<ZodType, string[]>();

/** The keys of an object schema whose fields expect an array (cached per schema). */
function arrayFields(schema: ZodType): string[] {
  let fields = cache.get(schema);
  if (!fields) {
    const def = defOf(schema);
    fields =
      def?.type === 'object'
        ? Object.entries(def.shape ?? {})
            .filter(([, field]) => expectsArray(field))
            .map(([key]) => key)
        : [];
    cache.set(schema, fields);
  }
  return fields;
}

/**
 * Wraps a single query value in an array for each field the `@Query` schema
 * declares as an array. Express parses `?tag=a&tag=b` as `['a', 'b']` but
 * `?tag=a` as `'a'`; the OpenAPI document (form style, `explode: true`) allows
 * both, so `?tag=a` must validate as `['a']`. Returns `query` itself when
 * nothing needs wrapping.
 *
 * @param schema - The route's `@Query` schema.
 * @param query - The parsed query string (`req.query`).
 * @returns The query with single values wrapped where the schema expects arrays.
 */
export function wrapQueryArrays(
  schema: ZodType,
  query: Record<string, unknown>,
): Record<string, unknown> {
  const toWrap = arrayFields(schema).filter(
    (key) => query[key] !== undefined && !Array.isArray(query[key]),
  );
  if (toWrap.length === 0) {
    return query;
  }
  const wrapped = { ...query };
  for (const key of toWrap) {
    wrapped[key] = [query[key]];
  }
  return wrapped;
}
