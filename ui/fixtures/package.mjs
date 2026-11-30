import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Packages a TEST-ONLY contributor of this directory (`pod-contributor`, `pod-gates`) as a plugin archive that a real host installs beside the Kubernetes plugin: `plugin.yaml` and `assets/` at the root, the layout of every plugin
// (`hack/package.sh`).
//
//   node ui/fixtures/package.mjs <fixture> <archive.tar.gz>
//
// It is built with the project's own Vite and the host's packager, from the owner's published package. Nothing here is published or imported by the plugin.
const here = fileURLToPath(new URL('.', import.meta.url));
const ui = resolve(here, '..');
const fixtures = readdirSync(here, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(here, entry.name, 'plugin.yaml')))
  .map((entry) => entry.name);
const [fixture, requested] = process.argv.slice(2);
if (fixture === undefined || !fixtures.includes(fixture)) {
  throw new Error(`usage: node ui/fixtures/package.mjs <${fixtures.join('|')}> <archive.tar.gz>`);
}

const archive = resolve(requested ?? `${fixture}.tar.gz`);
const stage = mkdtempSync(join(tmpdir(), `${fixture}-`));
try {
  const built = spawnSync(process.execPath, [join(ui, 'node_modules/vite/bin/vite.js'), 'build'], {
    cwd: join(here, fixture, 'ui'),
    env: { ...process.env, OMNIVIEW_BUILD_OUTPUT_DIRECTORY: join(stage, 'build') },
    stdio: 'inherit',
  });
  if (built.status !== 0) throw new Error(`${fixture} did not build`);
  cpSync(join(stage, 'build/assets'), join(stage, 'archive/assets'), { recursive: true });
  cpSync(join(here, fixture, 'plugin.yaml'), join(stage, 'archive/plugin.yaml'));
  const packed = spawnSync('tar', ['-czf', archive, '-C', join(stage, 'archive'), 'plugin.yaml', 'assets'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: 'inherit',
  });
  if (packed.status !== 0) throw new Error('tar failed');
  console.log(`wrote ${archive}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
