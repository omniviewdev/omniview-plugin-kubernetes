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

// What the Pod points publish (`ui/extension-points/index.ts`, `podFacts`): the contract itself, so a fact added, dropped, retyped or made required is a failure here and a new protocol major there.
const POD_FACTS = {
  name: 'string',
  namespace: 'string',
  uid: 'string',
  phase: 'string',
  status: 'string',
  node: 'string',
  podIP: 'string',
  ownerKind: 'string',
  ownerName: 'string',
  serviceAccount: 'string',
  containers: 'list',
  restarts: 'number',
  labelKeys: 'list',
  appName: 'string',
  appInstance: 'string',
  appVersion: 'string',
  appComponent: 'string',
  appPartOf: 'string',
  appManagedBy: 'string',
  managedBy: 'string',
  defaultContainer: 'string',
  capabilities: 'list',
};
const POD_REQUIRED = ['name', 'namespace', 'uid'];

test("the host's decoder accepts the catalogue of the canonical build, which declares exactly the seven points of the owner", async () => {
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
        ['pod-tabs', 'view', 'detail-tab', 'kubernetes/pod-view@1', undefined],
        ['pod-actions', 'menu', 'context-menu', 'kubernetes/pod-menu@1', undefined],
        ['pod-overview', 'section', 'overview-section', 'kubernetes/pod-section@1', undefined],
      ],
    );
    const point = (id) => manifest.points.find((candidate) => candidate.id === id);
    // Tabs and menu share every fact; only the three that identify the Pod are required, and every other one is absent when not known.
    for (const id of ['pod-tabs', 'pod-actions']) {
      assert.deepEqual({ ...point(id).fields }, POD_FACTS, id);
      assert.deepEqual(
        [...point(id).optional].sort(),
        Object.keys(POD_FACTS)
          .filter((fact) => !POD_REQUIRED.includes(fact))
          .sort(),
        id,
      );
    }
    // An Overview card has no optional fact (a section protocol cannot): only what every Pod with a phase has.
    assert.deepEqual(
      { ...point('pod-overview').fields },
      Object.fromEntries(['name', 'namespace', 'uid', 'phase', 'status'].map((fact) => [fact, 'string'])),
    );
    assert.equal(point('pod-overview').optional, undefined);
    assert.deepEqual({ ...point('pod-overview').schema }, { label: 'string', value: 'string' });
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

// What a contributor writes against the owner's published package: the test-only contributor of the Pod points (`fixtures/pod-contributor`), built by its own project with the host's packager and decoded with the host's decoder.
const fixture = fileURLToPath(new URL('../fixtures/pod-contributor/ui', import.meta.url));

test("the test contributor binds an offer of every kind to the Pod points, and each binding finds a point of the owner with the same definition", async () => {
  const owner = await build();
  const output = await mkdtemp(join(tmpdir(), 'kubernetes-contributor-'));
  try {
    const built = spawnSync(process.execPath, [vite, 'build'], {
      cwd: fixture,
      env: { ...process.env, OMNIVIEW_BUILD_OUTPUT_DIRECTORY: output },
      encoding: 'utf8',
    });
    assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);
    const plain = (value) => JSON.parse(JSON.stringify(value));
    const { points } = plain(
      decodeExtensionManifest('kubernetes', await readFile(join(owner.output, 'assets', 'extensions.v1.json'), 'utf8')),
    );
    const { offers, bindings } = plain(
      decodeExtensionManifest('k2a-pod-fixture', await readFile(join(output, 'assets', 'extensions.v1.json'), 'utf8')),
    );
    // Every binding names a published point and an offer built for exactly its definition (protocol, kind, facts, which are optional): the host parks a binding that was built for another.
    for (const binding of bindings) {
      const point = points.find((candidate) => `kubernetes/${candidate.id}` === binding.target);
      const offer = offers.find((candidate) => candidate.id === binding.offer);
      assert.ok(point && offer, JSON.stringify(binding));
      assert.deepEqual(
        [offer.protocol, offer.kind, offer.fields, [...(offer.optional ?? [])].sort()],
        [point.protocol, point.kind, point.fields, [...(point.optional ?? [])].sort()],
        binding.offer,
      );
    }
    // One offer of every kind the points take: two tabs, a menu item of each action (the command asks first), a card; and the three points are each bound.
    assert.deepEqual(
      offers.map(({ id, kind, action }) => [id, kind, action?.kind]).sort(),
      [
        ['argo', 'menu', 'info'],
        ['calm', 'menu', 'info'],
        ['card', 'section', undefined],
        ['describe', 'menu', 'info'],
        ['facts', 'view', undefined],
        ['open-facts', 'menu', 'openView'],
        ['record', 'menu', 'command'],
        ['web', 'view', undefined],
      ],
    );
    assert.ok(offers.find(({ id }) => id === 'record').action.confirm.verb);
    assert.deepEqual(
      [...new Set(bindings.map(({ target }) => target))].sort(),
      ['kubernetes/pod-actions', 'kubernetes/pod-overview', 'kubernetes/pod-tabs'],
    );
    // `open-facts` opens the tab `facts`, which is bound to the tab point.
    const open = offers.find(({ id }) => id === 'open-facts').action;
    assert.deepEqual([open.point, open.offer], ['kubernetes/pod-tabs', 'facts']);
    assert.ok(bindings.some(({ offer, target }) => offer === open.offer && target === open.point));
    // Conditions: `includes` for a list fact and `equals` for a scalar one, each on a fact the offer requests.
    const tests = bindings.flatMap(({ when = [] }) => when);
    assert.deepEqual([...new Set(tests.map((test) => ('includes' in test ? 'includes' : 'equals')))].sort(), ['equals', 'includes']);
    for (const { when = [], offer } of bindings) {
      for (const { field } of when) assert.ok(offers.find(({ id }) => id === offer).requests.includes(field), `${offer} ${field}`);
    }
  } finally {
    await rm(owner.output, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
});

test('the vendored point package is the source it was packed from: a point changed in ui/extension-points is repacked by hack/vendor-host.sh before anything uses it', async () => {
  const source = await import('../extension-points/index.ts');
  const packed = await import('@omniviewdev/kubernetes-extension-points');
  assert.deepEqual(JSON.parse(JSON.stringify(source)), JSON.parse(JSON.stringify(packed)));
});
