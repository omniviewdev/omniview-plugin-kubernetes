import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

// ESLint fingerprints options but not the implementations of local rules.
const hash = createHash('sha256').update(process.version);
for (const file of globSync(['pnpm-lock.yaml', 'eslint.config.mjs', 'scripts/eslint/*.mjs']).sort()) {
  hash.update(file).update(readFileSync(file));
}
const cache = `node_modules/.cache/ui-lint/eslint-${hash.digest('hex')}`;
const workers = Math.min(6, availableParallelism() - 1);
const eslint = fileURLToPath(new URL('bin/eslint.js', import.meta.resolve('eslint/package.json')));
const result = spawnSync(process.execPath, [
  '--max-semi-space-size=32', eslint, '--cache', '--cache-strategy', 'content', '--cache-location', cache,
  '--concurrency', workers > 1 && !existsSync(cache) ? String(workers) : 'off', 'src',
], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
