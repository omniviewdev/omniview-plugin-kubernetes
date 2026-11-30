import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { decodeExtensionManifest } from '@omniviewdev/runtime/internal/extensions-v1';

// The catalogue of the points this plugin offers is what the host's compiler writes beside the bundle (`assets/extensions.v1.json`), so these tests run the project's own
// build (`vite.config.ts`, as `pnpm run build` does) into a directory of their own and read what it wrote with the host's own decoder, the one the window refuses a catalogue with.
const ui = fileURLToPath(new URL('..', import.meta.url));
const vite = join(ui, 'node_modules', 'vite', 'bin', 'vite.js');

/** One build of the project for the plugin ID `pluginId` (the canonical one when none is given) into a directory of its own, and the files its `assets/` holds. */
async function build(pluginId) {
  const output = await mkdtemp(join(tmpdir(), 'kubernetes-catalogue-'));
  const env = { ...process.env, OMNIVIEW_BUILD_OUTPUT_DIRECTORY: output };
  if (pluginId === undefined) delete env.OMNIVIEW_PLUGIN_ID;
  else env.OMNIVIEW_PLUGIN_ID = pluginId;
  try {
    const result = spawnSync(process.execPath, [vite, 'build'], { cwd: ui, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return { output, files: await readdir(join(output, 'assets')), stdout: result.stdout };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

test("the host's decoder accepts the catalogue of the canonical build, which declares exactly the four points of the owner", async () => {
  const { output, files, stdout } = await build();
  try {
    assert.ok(files.includes('extensions.v1.json'), files.join(', '));
    const text = await readFile(join(output, 'assets', 'extensions.v1.json'), 'utf8');
    const manifest = decodeExtensionManifest('kubernetes', text);
    assert.equal(manifest.id, 'kubernetes');
    assert.deepEqual(
      manifest.points.map(({ id, kind, placement, protocol, read }) => [
        id,
        kind,
        placement,
        protocol,
        read?.id,
      ]),
      [
        ['deployment-tabs', 'view', 'detail-tab', 'kubernetes/deployment-view@1', undefined],
        [
          'service-tabs',
          'view',
          'detail-tab',
          'kubernetes/service-view@1',
          'kubernetes/service-neighbors@1',
        ],
        ['sidebar-tools', 'view', 'sidebar', 'kubernetes/sidebar-view@1', undefined],
        ['terminal-actions', 'menu', 'context-menu', 'kubernetes/terminal-menu@1', undefined],
      ],
    );
    assert.deepEqual([manifest.offers, manifest.bindings], [[], []]);
    assert.ok(!files.includes('extensions.js') && !files.includes('views.js'), files.join(', '));
    assert.ok(!stdout.includes('extension points are declared only'), 'the canonical build declares its points and says nothing of having none');
    // The catalogue belongs to the plugin installed as `kubernetes`: under another ID the host refuses it, which is why a build for another ID must not carry it (below).
    assert.throws(
      () => decodeExtensionManifest('kubernetes-qa', text),
      /id: expected the non-reserved installed source ID/,
    );
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test('a build for another plugin ID packages the page, claims none of the canonical points and says so once', async () => {
  const { output, files, stdout } = await build('kubernetes-qa');
  try {
    assert.ok(files.includes('entry.js'), files.join(', '));
    assert.ok(!files.includes('extensions.v1.json'), files.join(', '));
    assert.equal(stdout.match(/extension points are declared only for plugin id kubernetes; this build has none/g)?.length, 1, stdout);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
