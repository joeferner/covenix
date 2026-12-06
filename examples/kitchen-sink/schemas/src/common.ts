import { z } from 'zod';

/**
 * Reusable pagination query. `z.coerce` turns the raw string query params into
 * numbers, and `.default(...)` fills them in — exactly the coercion/defaulting
 * covenix applies before the handler runs.
 */
export const PaginationQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .meta({ id: 'PaginationQuery' });

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;
