// Compare the list's real decoders and rows with the facts of the same server
// captures. The Go driver supplies the objects, expected results and cache dir.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { json } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cases = await json(process.stdin);
const ui = new URL('../../../../../ui/', import.meta.url);
const require = createRequire(new URL('package.json', ui));
const { createServer } = await import(pathToFileURL(require.resolve('vite')));
const server = await createServer({
  root: fileURLToPath(ui),
  configFile: false,
  cacheDir: process.argv[2],
  server: { middlewareMode: true, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true },
});

try {
  const { hostRecord } = await server.ssrLoadModule('/src/kinds/testing.ts');
  for (const { type, object, word, role } of cases) {
    const resource = type.split('/')[1];
    const rows = await server.ssrLoadModule(`/src/kinds/${resource}/row.ts`);
    const row = rows[object.kind[0].toLowerCase() + object.kind.slice(1) + 'Row'];
    const { status } = row(hostRecord(object, undefined, type));
    assert.deepEqual([status?.word, status?.role], [word, role], `${type} ${object.metadata.name}`);
  }
} finally {
  await server.close();
}
