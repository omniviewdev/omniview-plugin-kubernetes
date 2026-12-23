// The archive that hack/package.sh makes, for the platform this runs on: what it holds, and what its contract.json says the
// plugin uses. Needs Go, pnpm and the UI's installed modules; it builds the UI and replaces dist/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const platform = `${{ win32: 'windows' }[process.platform] ?? process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
const run = (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });

/** The files of the visual packs: the packs, their artwork and the artwork's attribution. */
const visuals = () => readdirSync(join(root, 'visuals'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && !entry.name.endsWith('.go'))
  .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));

test('a packed archive holds the plugin and says what it uses', () => {
  run('bash', ['hack/package.sh', '9.9.9', platform]);
  const archive = `dist/kubernetes-${platform}.tar.gz`;
  const built = JSON.parse(readFileSync(join(root, 'ui/dist/ui-facts.json'), 'utf8'));

  const members = run('tar', ['-tzf', archive]).trim().split('\n');
  assert.deepEqual(members.slice(0, 2), ['plugin.yaml', 'contract.json']);
  assert.deepEqual(members.toSorted(), [
    'plugin.yaml',
    'contract.json',
    'README.md',
    platform.startsWith('windows') ? 'bin/plugin.exe' : 'bin/plugin',
    'checks/workloads.yaml',
    ...visuals(),
    ...built.files.map((file) => file.path),
  ].toSorted());

  const facts = JSON.parse(run('tar', ['-xzOf', archive, 'contract.json']));
  assert.equal(facts.plugin.version, '9.9.9');
  const surfaces = facts.uses.map((use) => use.surface);
  for (const surface of ['sdk/resource@5', 'sdk/logs@2', 'host/kit@0']) {
    assert.ok(surfaces.includes(surface), `contract.json uses ${surface}; it lists ${surfaces.join(', ')}`);
  }

  // What the archive smoke of the host takes out of it.
  const manifest = run('tar', ['-xzOf', archive, 'plugin.yaml']);
  assert.match(manifest, /^version: 9\.9\.9$/m);
});
