import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Packages the TEST-ONLY contributor (this directory) as a plugin archive a real host installs beside the Kubernetes plugin: `plugin.yaml` and `assets/` at the root, the layout of every plugin (`hack/package.sh`).
//
//   node ui/fixtures/pod-contributor/package.mjs <archive.tar.gz>
//
// It is built with the project's own Vite and the host's packager, from the owner's published package. Nothing here is published or imported by the plugin.
const here = fileURLToPath(new URL('.', import.meta.url));
const ui = resolve(here, '../..');
const archive = resolve(process.argv[2] ?? 'k2a-pod-fixture.tar.gz');
const stage = mkdtempSync(join(tmpdir(), 'k2a-pod-fixture-'));
try {
  const built = spawnSync(process.execPath, [join(ui, 'node_modules/vite/bin/vite.js'), 'build'], {
    cwd: join(here, 'ui'),
    env: { ...process.env, OMNIVIEW_BUILD_OUTPUT_DIRECTORY: join(stage, 'build') },
    stdio: 'inherit',
  });
  if (built.status !== 0) throw new Error('the contributor did not build');
  cpSync(join(stage, 'build/assets'), join(stage, 'archive/assets'), { recursive: true });
  cpSync(join(here, 'plugin.yaml'), join(stage, 'archive/plugin.yaml'));
  const packed = spawnSync('tar', ['-czf', archive, '-C', join(stage, 'archive'), 'plugin.yaml', 'assets'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: 'inherit',
  });
  if (packed.status !== 0) throw new Error('tar failed');
  console.log(`wrote ${archive}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
