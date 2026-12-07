import { z } from 'zod';

export const UserSchema = z
  .object({
    id: z.string().uuid(),
    username: z.string().min(3).max(32),
    email: z.string().email().describe('Primary contact email; also the login identifier.'),
    role: z.enum(['admin', 'user']).default('user').describe('Authorization role for the user.'),
    createdAt: z.string().datetime(),
    // A real `z.date()` in a response: the handler returns a `Date`, covenix
    // serializes it to an ISO string on the wire, and the *validating* generated
    // client revives it back into a `Date`. (Documented as date-time in OpenAPI.)
    lastSeenAt: z.date().optional().describe('When the user was last seen.'),
  })
  // Descriptions (.describe() / .meta({ description })) flow into both the OpenAPI
  // document and the generated client's JSDoc.
  .meta({ id: 'User', description: 'A registered user account.' });

export const CreateUserSchema = z
  .object({
    username: z.string().min(3).max(32),
    email: z.string().email(),
    role: z.enum(['admin', 'user']).optional(),
    // A `z.date()` in a request body: the incoming JSON value is an ISO string, so
    // `z.coerce.date()` parses it into a `Date` server-side. The validating client
    // accepts a `Date` and serializes it to a string on the way out.
    lastSeenAt: z.coerce.date().optional().describe('When the user was last seen.'),
  })
  .meta({ id: 'CreateUser' });

/** Partial of CreateUser — every field optional, for PATCH. */
export const UpdateUserSchema = CreateUserSchema.partial().meta({
  id: 'UpdateUser',
});

export const UserListSchema = z
  .object({
    items: z.array(UserSchema),
    page: z.number().int(),
    limit: z.number().int(),
    total: z.number().int(),
  })
  .meta({ id: 'UserList' });

/**
 * One page of a cursor scan. `nextCursor` is the opaque cursor for the next page,
 * `null` on the last — what `@Paginate({ next: 'nextCursor' })` points at.
 */
export const UserPageSchema = z
  .object({
    items: z.array(UserSchema),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'UserPage' });

/**
 * One page of a Redis-style scan: the cursor is `'0'` on the last page instead of
 * `null`, which `@Paginate({ end: '0' })` declares.
 */
export const UserScanPageSchema = z
  .object({
    items: z.array(UserSchema),
    cursor: z.string(),
  })
  .meta({ id: 'UserScanPage' });

/** Cursor-scan query: an optional opaque cursor (omitted for the first page). */
export const UserScanQuerySchema = z.object({
  cursor: z.string().optional(),
  count: z.coerce.number().int().min(1).max(100).optional(),
});

/** A search request body — a read-only POST that also pages by cursor. */
export const UserSearchSchema = z.object({
  text: z.string().min(1).describe('Substring matched against username and email.'),
  cursor: z.string().optional(),
  count: z.number().int().min(1).max(100).optional(),
});

/**
 * A multipart/form-data upload. The `z.file()` field is what makes covenix treat
 * the body as `multipart/form-data` (auto-detected) and document it as a binary
 * part; the size/mime constraints come straight from the schema. Multipart form
 * schemas stay inline (no `.meta({ id })`) — they aren't reused as components.
 */
export const AvatarUploadSchema = z.object({
  avatar: z.file().max(2_000_000).mime(['image/png', 'image/jpeg']),
  caption: z.string().max(140).optional(),
});

/** Multiple files in one part: `z.array(z.file())` → injected as `File[]`. */
export const GalleryUploadSchema = z.object({
  photos: z.array(z.file().max(5_000_000).mime(['image/png', 'image/jpeg'])).max(8),
});

export const UploadResultSchema = z
  .object({
    filename: z.string(),
    contentType: z.string(),
    size: z.number().int(),
    caption: z.string().optional(),
  })
  .meta({ id: 'UploadResult' });

export type User = z.infer<typeof UserSchema>;
export type CreateUser = z.infer<typeof CreateUserSchema>;
export type UpdateUser = z.infer<typeof UpdateUserSchema>;
export type UserList = z.infer<typeof UserListSchema>;
export type UploadResult = z.infer<typeof UploadResultSchema>;
export type UserPage = z.infer<typeof UserPageSchema>;
export type UserScanPage = z.infer<typeof UserScanPageSchema>;
