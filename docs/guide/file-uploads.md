# File Uploads

To **receive** files, declare them in your [`@Body`](/api/functions/Body) schema
as [`z.file()`](https://zod.dev) fields. covenix auto-detects the route as
`multipart/form-data` (there is no `@Multipart` marker), parses it with
[multer](https://github.com/expressjs/multer), and injects each uploaded file as
a web-standard [`File`](https://developer.mozilla.org/docs/Web/API/File) via
[`@File`](/api/functions/File) / [`@Files`](/api/functions/Files).

```typescript
import { z } from 'zod';
import { Route, Post, Params, Body, Returns, Param, File, BodyParam } from 'covenix';

const AvatarUpload = z.object({
  // The z.file() field is what makes this route multipart. Size/mime
  // constraints live in the schema — the single source of truth.
  avatar: z.file().max(2_000_000).mime(['image/png', 'image/jpeg']),
  caption: z.string().max(140).optional(),
});

@Route('users')
class UsersController {
  @Post('{id}/avatar')
  @Params(z.object({ id: z.string().uuid() }))
  @Body(AvatarUpload)
  @Returns(200, UploadResultSchema)
  async uploadAvatar(
    @Param('id') id: string,
    @File('avatar') avatar: File,
    @BodyParam('caption') caption?: string,
  ): Promise<UploadResult> {
    const bytes = new Uint8Array(await avatar.arrayBuffer());
    await db.users.setAvatar(id, { bytes, contentType: avatar.type });
    return { filename: avatar.name, contentType: avatar.type, size: avatar.size, caption };
  }
}
```

## How it works

A `@Body` schema is normally validated as JSON. The moment it contains a file
field, covenix switches the route to `multipart/form-data` and:

- runs **multer** before the handler, so text fields land on `req.body` and files
  on `req.files`,
- adapts each uploaded file to a web-standard **`File`** (so `file.name`,
  `file.type`, `file.size`, `file.arrayBuffer()`, and `file.stream()` all work),
- assembles those into the body object and validates it against your schema with
  the **same `safeParse`** as any other body — file `.max()`/`.mime()`
  constraints included,
- and injects the result: `@File(name)` gives a single `File`, `@Files(name)`
  gives `File[]`, and `@BodyParam(name)` gives a text field.

A validation failure (wrong mime type, missing required file, too many files)
responds **`422`**, just like any other body failure. A file larger than its
`z.file().max()` (or a multer size limit) responds **`413 Content Too Large`**,
because it is refused while it streams in (see [limits](#per-route-limits)).

## Single vs. multiple files

The schema decides the shape. A single `z.file()` injects one `File`; wrap it in
`z.array(z.file())` to accept several and inject a `File[]`:

```typescript
const GalleryUpload = z.object({
  photos: z.array(z.file().max(5_000_000).mime(['image/png', 'image/jpeg'])).max(8),
});

@Post('{id}/photos')
@Body(GalleryUpload)
@Returns(200, z.object({ uploaded: z.number().int() }))
async uploadPhotos(@Files('photos') photos: File[]): Promise<{ uploaded: number }> {
  return { uploaded: photos.length };
}
```

## Constraints live in the schema

Because file fields go through the same validation path as everything else,
their constraints belong in the Zod schema — not in the decorator:

- **size** — `z.file().max(bytes)` / `.min(bytes)`
- **mime type** — `z.file().mime(['image/png', 'image/jpeg'])`
- **required** — a plain `z.file()` is required; `.optional()` makes it not
- **count** — `z.array(z.file()).max(n)`

These same constraints are reflected in the generated OpenAPI document, so the
spec and the runtime check never drift.

## Storage and limits

By default uploads are buffered **in memory**, so each handler receives a `File`
backed by the bytes. Configure multer through the `Covenix` constructor — the
`multipart` option is passed straight to multer:

```typescript
import multer from 'multer';

const api = new Covenix({
  info: { title: 'My API', version: '1.0.0' },
  multipart: {
    // Disk storage for large uploads — covenix still hands the handler a `File`,
    // backed lazily by the file on disk (it isn't read into memory until you
    // read the File).
    storage: multer.diskStorage({ destination: '/tmp/uploads' }),
    // The default limits for every upload route, and the cap on the limits
    // covenix derives from each route's schema (below).
    limits: { fileSize: 10 * 1024 * 1024 },
  },
});
```

## Per-route limits

Each upload route is limited by its own `@Body` schema, so an oversized file is
refused while it streams in (`413`) rather than after it has been buffered:

- **size**: multer's `limits.fileSize` is set from the largest `z.file().max()`
  of the route's file fields, capped by the instance's `limits.fileSize`. It is
  only derived when every file field has a `.max()`, since multer applies one
  size to every file; the exact per-field `.max()` is still checked afterwards.
- **count**: each `z.array(z.file()).max(n)` field accepts at most `n` files.

So two routes with different limits need no extra configuration:

```typescript
@Post('import')
@Body(z.object({ file: z.file().max(20_000_000) })) // CSV import: 20 MB
importCsv(@File('file') file: File) {}

@Post('avatar')
@Body(z.object({ image: z.file().max(2_000_000) })) // avatar: 2 MB
setAvatar(@File('image') image: File) {}
```

For anything else, `@Multipart(options)` sets multer options for one route, on
top of the instance's `multipart` option. Its options win over the derived
limits, and `limits` merge key by key:

```typescript
@Post('import')
@Multipart({ limits: { fileSize: 20_000_000, fields: 5 } })
@Body(z.object({ file: z.file(), note: z.string().optional() }))
importCsv(@File('file') file: File) {}
```

A `fileSize` you set yourself (on the instance or with `@Multipart`) keeps
multer's meaning: a file must be smaller than it. `@Multipart` on a route whose
`@Body` has no `z.file()` field throws when the routes are mounted.

## OpenAPI

A multipart `@Body` is documented as a `multipart/form-data` request body, with
file fields rendered as binary:

```jsonc
"requestBody": {
  "required": true,
  "content": {
    "multipart/form-data": {
      "schema": {
        "type": "object",
        "properties": {
          "avatar": { "type": "string", "format": "binary" },
          "caption": { "type": "string" }
        },
        "required": ["avatar"]
      }
    }
  }
}
```

This is the upload counterpart to [File downloads](/guide/file-downloads), which
covers sending binary responses with `@ReturnsFile`, `FileResponse`, and `RangeFileResponse`.
