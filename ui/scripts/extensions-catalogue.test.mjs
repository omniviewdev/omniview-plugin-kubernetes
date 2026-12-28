import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { decodeExtensionManifest as decode, loadOutletTests } from '@omniviewdev/runtime/internal/extensions-v2';

const ui = fileURLToPath(new URL('..', import.meta.url));
const vite = join(ui, 'node_modules', 'vite', 'bin', 'vite.js');
const run = promisify(execFile);
// A manifest with a set of facts, or with a test of the resource an offer is at, is read with the host's rules for those tests, as the host reads it.
const rules = await loadOutletTests();
const decodeExtensionManifest = (id, text) => decode(id, text, rules);

async function snapshot(output, stdout) {
  const assets = join(output, 'assets');
  const files = await readdir(assets);
  const text = files.includes('extensions.v2.json') ? await readFile(join(assets, 'extensions.v2.json'), 'utf8') : undefined;
  return { files, text, stdout };
}

// Only CI explicitly supplies stdout from the preceding `pnpm run build`. Never infer freshness from an existing dist directory.
function canonicalBuild() {
  const log = process.env.OMNIVIEW_TEST_BUILD_LOG;
  if (!log) return build();
  return readFile(log, 'utf8').then((stdout) => snapshot(process.env.OMNIVIEW_BUILD_OUTPUT_DIRECTORY || join(ui, 'dist'), stdout));
}

let owner;
function testWithOwner(name, check) {
  test(name, async () => {
    owner ??= canonicalBuild();
    await check(await owner);
  });
}

/** One build of the project for the plugin ID `pluginId` (the canonical one when none is given) into a directory of its own, and the files its `assets/` holds. */
async function build(pluginId) {
  const output = await mkdtemp(join(tmpdir(), 'kubernetes-catalogue-'));
  const env = { ...process.env, OMNIVIEW_BUILD_OUTPUT_DIRECTORY: output };
  if (pluginId === undefined) delete env.OMNIVIEW_PLUGIN_ID;
  else env.OMNIVIEW_PLUGIN_ID = pluginId;
  try {
    const { stdout } = await run(process.execPath, [vite, 'build'], { cwd: ui, env });
    return await snapshot(output, stdout);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

// What the terminal point and the sidebar point publish. The terminal point's facts stay as they are under `@1`; the sidebar point's are the connection's: what its cluster serves, absent when the plugin has not said it.
const K1_POINTS = [
  ['sidebar-tools', { clusterCapabilities: 'list' }, ['clusterCapabilities']],
  ['terminal-actions', { kind: 'string', managedBy: 'string' }, ['managedBy']],
];

// The sets of facts of types (`ui/extension-points/index.ts`): what an offer at a host point of a resource may request and test of a Pod, a Deployment and a Service. A field dropped or retyped is a failure here and a new major there.
const SETS = [
  ['kubernetes/pod-facts@1', 'k8s:/pods', { phase: 'string', status: 'string', node: 'string', serviceAccount: 'string', containers: 'list', defaultContainer: 'string', restarts: 'number' }],
  ['kubernetes/deployment-facts@1', 'k8s:apps/deployments', { desiredReplicas: 'number', readyReplicas: 'number' }],
  ['kubernetes/service-facts@1', 'k8s:/services', { serviceType: 'string', clusterIP: 'string' }],
];

// What a connection says of its cluster (`ui/extension-points/index.ts`: `clusterFacts`, `connectionFacts`): the connection menu of the landing publishes its state (the only fact that is always there) and the cluster's own facts, each ABSENT when not known. The connection's NAME is not a fact.
const CLUSTER_FACTS = { provider: 'string', region: 'string', kubernetesVersion: 'string', clusterCapabilities: 'list' };
const CONNECTION_FACTS = { state: 'string', ...CLUSTER_FACTS };
// The card in the Overview of a connected cluster: the cluster's facts and the count of its Nodes, every one optional (a connected cluster has no fact that is always known), and a section's schema.
const CLUSTER_OVERVIEW_FACTS = { ...CLUSTER_FACTS, nodeCount: 'number' };

testWithOwner("the host's decoder accepts the catalogue of the canonical build: the four points of the owner, none of them on an object, and its three sets of facts",
  async ({ files, stdout, text }) => {
    assert.ok(files.includes('extensions.v2.json'), files.join(', '));
    const manifest = decodeExtensionManifest('kubernetes', text);
    assert.equal(manifest.id, 'kubernetes');
    // Every point names the package and the version that the plugin is built against: a contributor builds against exactly those.
    const published = JSON.parse(await readFile(new URL('../node_modules/@omniviewdev/kubernetes-extension-points/package.json', import.meta.url), 'utf8'));
    for (const { id, contract } of manifest.points) {
      assert.deepEqual([contract.package, contract.version], [published.name, published.version], id);
    }
    assert.deepEqual(
      manifest.points.map(({ id, kind, placement, protocol }) => [id, kind, placement, protocol]),
      [
        ['sidebar-tools', 'view', 'sidebar', 'kubernetes/sidebar-view@1'],
        ['terminal-actions', 'menu', 'context-menu', 'kubernetes/terminal-menu@1'],
        ['connection-actions', 'menu', 'context-menu', 'kubernetes/connection-menu@1'],
        ['cluster-overview', 'section', 'overview-section', 'kubernetes/cluster-section@1'],
      ],
    );
    assert.deepEqual(
      plain(manifest.facts).map(({ protocol, types, fields }) => [protocol, [types].flat(), fields]),
      SETS.map(([id, type, fields]) => [id, [{ provider: 'kubernetes', type }], fields]),
    );
    const point = (id) => manifest.points.find((candidate) => candidate.id === id);
    for (const [id, fields, optional] of K1_POINTS) {
      assert.deepEqual({ ...point(id).fields }, fields, id);
      assert.deepEqual([...(point(id).optional ?? [])].sort(), optional, id);
    }
    // The connection menu of the landing: only `state` is required, so a connection that was never connected still has facts, and every other one is absent when not known. The connection's name is not one of them.
    assert.deepEqual({ ...point('connection-actions').fields }, CONNECTION_FACTS);
    assert.deepEqual([...point('connection-actions').optional].sort(), Object.keys(CONNECTION_FACTS).filter((fact) => fact !== 'state').sort());
    // The cluster's Overview card: a section with no fact that is required, so that it is placed for a cluster that has said nothing yet and a card that asks for a fact runs with the key absent.
    assert.deepEqual({ ...point('cluster-overview').fields }, CLUSTER_OVERVIEW_FACTS);
    assert.deepEqual([...point('cluster-overview').optional].sort(), Object.keys(CLUSTER_OVERVIEW_FACTS).sort());
    assert.deepEqual({ ...point('cluster-overview').schema }, { label: 'string', value: 'string' });
    assert.deepEqual([manifest.offers, manifest.bindings], [[], []]);
    assert.ok(!files.includes('extensions.js') && !files.includes('views.js'), files.join(', '));
    assert.ok(!stdout.includes('no extensions.v2.json'), 'the canonical build declares its points and says nothing of having none');
    // The catalogue belongs to the plugin installed as `kubernetes`: under another ID the host refuses it, which is why a build for another ID must not carry it (below).
    assert.throws(
      () => decodeExtensionManifest('kubernetes-qa', text),
      /id: expected the non-reserved installed source ID/,
    );
  },
);

test('a build for another plugin ID packages the page, claims none of the canonical points and says so once', async () => {
  const { files, stdout } = await build('kubernetes-qa');
  assert.ok(files.includes('entry.js'), files.join(', '));
  assert.ok(!files.includes('extensions.v2.json'), files.join(', '));
  assert.equal(stdout.match(/no extensions\.v2\.json: the descriptor declares plugin "kubernetes" and this build is for "kubernetes-qa"/g)?.length, 1, stdout);
});

// What a contributor writes against the owner's published package: the test-only contributors of the Pod points (`fixtures/pod-contributor` and `fixtures/pod-gates`) and of the Deployment and Service points (`fixtures/workload-contributor`), each
// built by its own project with the host's packager and decoded with the host's decoder.
const fixtures = fileURLToPath(new URL('../fixtures', import.meta.url));
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The offers and bindings of one test contributor, built into a directory of its own and decoded under the plugin ID it declares. */
async function contributor(directory, id) {
  const output = await mkdtemp(join(tmpdir(), 'kubernetes-contributor-'));
  try {
    await run(process.execPath, [vite, 'build'], {
      cwd: join(fixtures, directory, 'ui'),
      env: { ...process.env, OMNIVIEW_BUILD_OUTPUT_DIRECTORY: output },
    });
    const { offers, bindings } = plain(decodeExtensionManifest(id, await readFile(join(output, 'assets', 'extensions.v2.json'), 'utf8')));
    return { offers, bindings };
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

testWithOwner("the test contributors bind their offers about objects to the host's points, with sets the owner publishes, and their offers about a connection to the owner's points, each within what the host shows",
  async ({ text }) => {
    const { points, facts: sets } = plain(decodeExtensionManifest('kubernetes', text));
    const [actions, gates, workloads, landing] = await Promise.all([
      contributor('pod-contributor', 'k2a-pod-fixture'),
      contributor('pod-gates', 'k2a-pod-gates'),
      contributor('workload-contributor', 'k2b1-workload-fixture'),
      contributor('landing-contributor', 'k2b2-landing-fixture'),
    ]);
    const shape = ({ offers }) => offers.map(({ id, kind, action }) => [id, kind, action?.kind]).sort();
    assert.deepEqual(shape(actions), [
      ['card', 'section', undefined],
      ['describe', 'menu', 'info'],
      ['everything', 'section', undefined],
      ['facts', 'view', undefined],
      ['open-facts', 'menu', 'openView'],
      ['record', 'menu', 'command'],
      ['web', 'view', undefined],
    ]);
    assert.deepEqual(shape(gates), [
      ['argo', 'menu', 'info'],
      ['calm', 'menu', 'info'],
    ]);
    assert.deepEqual(shape(workloads), [
      ['about', 'menu', 'info'],
      ['deployment', 'view', undefined],
      ['describe', 'menu', 'info'],
      ['elsewhere', 'view', undefined],
      ['idle', 'view', undefined],
      ['neighbours', 'view', undefined],
      ['open-deployment', 'menu', 'openView'],
      ['open-neighbours', 'menu', 'openView'],
      ['record', 'menu', 'command'],
    ]);
    assert.deepEqual(shape(landing), [
      ['card', 'section', undefined],
      ['describe', 'menu', 'info'],
      ['open-tool', 'menu', 'openView'],
      ['record', 'menu', 'command'],
      ['tool', 'view', undefined],
    ]);
    for (const contributed of [actions, workloads, landing]) assert.ok(contributed.offers.find(({ id }) => id === 'record').action.confirm.verb);
    assert.deepEqual(landing.bindings.find(({ offer }) => offer === 'tool'), { offer: 'tool', target: 'kubernetes/sidebar-tools', when: [{ field: 'clusterCapabilities', includes: 'argo' }] });

    // An offer about an object names no point of the owner: it is at a host point, and what it asks of the object's kind is in a set the owner publishes, with the same kinds (else the host parks it).
    const about = [actions, gates, workloads];
    assert.deepEqual([...new Set(about.flatMap(({ bindings }) => bindings.map(({ target }) => target)))].sort(), ['host/resource-item', 'host/resource-section', 'host/resource-tab']);
    const typesAt = new Map();
    for (const { offers, bindings } of about) {
      for (const offer of offers) {
        const set = offer.facts === undefined ? undefined : sets.find(({ protocol }) => protocol === offer.facts.protocol);
        if (offer.facts !== undefined) {
          assert.ok(set, `${offer.id} names a set that the owner does not publish: ${offer.facts.protocol}`);
          for (const [field, kind] of Object.entries(offer.facts.fields)) assert.equal(set.fields[field], kind, `${offer.id} ${field}`);
        }
        const { target, when = [] } = bindings.find((binding) => binding.offer === offer.id);
        const types = set === undefined ? [when.find((test) => 'type' in test)?.type].flat() : [set.types].flat();
        assert.ok(types.every(Boolean), `${offer.id} is on every resource of every type`);
        for (const { type } of types) {
          const key = `${String(offers.length)}:${offer.id.length > 0 ? target : ''}:${type}`;
          typesAt.set(key, (typesAt.get(key) ?? 0) + 1);
        }
      }
    }
    // The host shows at most three of one contributor's items in a menu or tabs in a strip, and two cards, of one object.
    for (const [key, count] of typesAt) assert.ok(count <= (key.includes('resource-section') ? 2 : 3), `${key} has ${String(count)} offers of one contributor`);

    // The kinds the owner never had a point on, a custom resource among them.
    assert.deepEqual(workloads.bindings.find(({ offer }) => offer === 'elsewhere').when[0].type.map(({ type }) => type), ['k8s:apps/statefulsets', 'k8s:batch/jobs', 'k8s:argoproj.io/applications']);

    // The Pod's tab and second card ask for every field of its set, and the Deployment's and the Service's tabs for every field of theirs, so that a real host can be seen to publish each one.
    const asked = (contributed, id) => Object.keys(contributed.offers.find((offer) => offer.id === id).facts.fields).sort();
    const fieldsOf = (id) => Object.keys(sets.find((set) => set.protocol === id).fields).sort();
    assert.deepEqual(asked(actions, 'facts'), fieldsOf('kubernetes/pod-facts@1'));
    assert.deepEqual(asked(actions, 'everything'), fieldsOf('kubernetes/pod-facts@1'));
    assert.deepEqual(asked(workloads, 'deployment'), fieldsOf('kubernetes/deployment-facts@1'));
    assert.deepEqual(asked(workloads, 'neighbours'), fieldsOf('kubernetes/service-facts@1'));
    // The connection's command and the cluster's card ask for every fact their points publish, and no other; the sidebar entry asks for the one fact its point publishes.
    const factsOf = (id) => Object.keys(points.find((point) => point.id === id).fields).sort();
    const requestsOf = (contributed, id) => [...contributed.offers.find((offer) => offer.id === id).requests].sort();
    assert.deepEqual(requestsOf(landing, 'record'), factsOf('connection-actions'));
    assert.deepEqual(requestsOf(landing, 'card'), factsOf('cluster-overview'));
    assert.deepEqual(requestsOf(landing, 'tool'), factsOf('sidebar-tools'));
  },
);

/** Runs a command and returns what it wrote; a failure says what the command said. */
function capture(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

/** Where two texts first differ, so that a failure says which line of the contract drifted and not only that one did. */
function firstDifference(left, right) {
  const a = left.split('\n');
  const b = right.split('\n');
  const line = a.findIndex((text, index) => text !== b[index]);
  return line === -1
    ? `one has ${String(a.length)} lines and the other ${String(b.length)}`
    : `line ${String(line + 1)}: ${JSON.stringify(a[line]?.slice(0, 160))} against ${JSON.stringify(b[line]?.slice(0, 160))}`;
}

// The plugin builds against the PUBLISHED point package, and its source is here. A change of a point is published only after it is merged, so it goes in two
// steps: the source moves and raises its version, then ui/package.json takes what was published.
test('the point package the plugin builds against is what ui/extension-points builds, comments included, unless the source has raised its version', async () => {
  const versionOf = async (directory) => JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).version;
  const installed = join(ui, 'node_modules', '@omniviewdev', 'kubernetes-extension-points');
  const written = await versionOf(join(ui, 'extension-points'));
  const pinned = (await versionOf(installed)).replace(/-.*/, '');
  if (written !== pinned) {
    assert.ok(written.localeCompare(pinned, undefined, { numeric: true }) > 0, `ui/extension-points says ${written}, which is older than the ${pinned} that ui/package.json pins`);
    return;
  }

  const source = await import('../extension-points/index.ts');
  const published = await import('@omniviewdev/kubernetes-extension-points');
  assert.deepEqual(JSON.parse(JSON.stringify(source)), JSON.parse(JSON.stringify(published)));

  // The text is the contract a contributor reads (its comments say what each fact means), and the values above do not hold it: build the source as the
  // publish workflow does (beside the runtime that ui/ installs, with the project's own compiler) and read the same files of the installed package.
  const stage = await mkdtemp(join(tmpdir(), 'kubernetes-points-'));
  try {
    const scope = join(stage, 'node_modules', '@omniviewdev');
    await mkdir(scope, { recursive: true });
    await symlink(await realpath(join(ui, 'node_modules', '@omniviewdev', 'runtime')), join(scope, 'runtime'), 'junction');
    for (const file of ['index.ts', 'package.json', 'tsconfig.json']) await copyFile(join(ui, 'extension-points', file), join(stage, file));
    capture(process.execPath, [join(ui, 'node_modules', '@typescript', 'native', 'bin', 'tsc'), '-p', 'tsconfig.json'], stage);
    for (const file of ['index.d.ts', 'index.js']) {
      const built = await readFile(join(stage, 'dist', file), 'utf8');
      const released = await readFile(join(installed, 'dist', file), 'utf8');
      assert.ok(released === built, `dist/${file} of the published package is not what ui/extension-points builds (${firstDifference(released, built)}): raise the version in ui/extension-points/package.json`);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});

test("the names the contract says `clusterCapabilities` can hold are the ones the backend's table can say: fifteen, and no other", async () => {
  const { clusterCapabilityNames } = await import('../extension-points/index.ts');
  const go = await readFile(new URL('../../pkg/plugin/resource/connection_capabilities.go', import.meta.url), 'utf8');
  const start = go.indexOf('var capabilityGroups');
  assert.ok(start >= 0, 'the backend has no `capabilityGroups` any more: this test reads its table, and `clusterCapabilityNames` follows it');
  const table = go.slice(start, go.indexOf('\n}\n', start));
  const names = [...table.matchAll(/\{"[^"]+",\s*(?:true|false),\s*"([^"]+)"\}/g)].map((match) => match[1]);
  assert.equal(names.length, 15, 'the backend table has fifteen names: update `clusterCapabilityNames` (and the README) with it');
  assert.deepEqual([...clusterCapabilityNames], [...names].sort(), 'the contract lists the names the backend can say, sorted');
});
