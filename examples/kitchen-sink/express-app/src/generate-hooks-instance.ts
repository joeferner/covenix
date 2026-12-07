import { writeFile } from 'node:fs/promises';
import { generateReactQueryClient } from 'covenix';
import { api } from './api.js';
import { additionalSchemas } from './api-schemas.js';

// Generate TanStack Query (React) bindings on top of the generated client: query
// keys, queryOptions/mutationOptions factories and useX hooks. The output imports
// `Client` from the base client file (generate it too, with `npm run client`), so
// a frontend writes both files and needs `@tanstack/react-query` + `react`.
const out = process.argv[2] ?? 'api.hooks.gen.ts';
await writeFile(
  out,
  generateReactQueryClient(api.contract({ schemas: additionalSchemas }), {
    clientImport: './api.gen.js',
  }),
);
console.log(`Wrote ${out}`);
