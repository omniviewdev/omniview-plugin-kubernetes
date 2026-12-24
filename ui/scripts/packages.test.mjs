// The plugin is built on a stranger's machine: every Omniview package is a published version, named exactly, and nothing comes from a file or a checkout.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('every Omniview package is an exact published version', async () => {
  const manifest = JSON.parse(await read('package.json'));
  const omniview = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([name]) => name.startsWith('@omniviewdev/'));
  assert.deepEqual(omniview.map(([name]) => name).sort(), ['@omniviewdev/kit', '@omniviewdev/kubernetes-extension-points', '@omniviewdev/runtime', '@omniviewdev/vite-plugin']);
  for (const [name, version] of omniview) {
    assert.match(version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, name);
  }
});

test('nothing is installed from a file, a link or a workspace', async () => {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    assert.deepEqual((await read(file)).match(/\b(?:file|link|workspace|portal):[^\s'",}]*/g) ?? [], [], file);
  }
});

test('the test contributors take the packages the plugin takes', async () => {
  const manifest = JSON.parse(await read('package.json'));
  const taken = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const fixture of ['landing-contributor', 'pod-contributor', 'pod-gates', 'workload-contributor']) {
    for (const [name, version] of Object.entries(JSON.parse(await read(`fixtures/${fixture}/ui/package.json`)).dependencies)) {
      assert.equal(version, taken[name], `${fixture}: ${name}`);
    }
  }
});
