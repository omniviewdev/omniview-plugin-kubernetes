// The objects of the lab as a real cluster holds them (CV1-k8s): `lab.mjs` applied, `kubectl debug` run, the Pods settled. Makes `ui/src/podspec/fixtures/lab.json`:
//
//   KUBECONFIG=<the cluster's kubeconfig> node hack/containers-capture/capture.mjs [--context kind-cv1-lab]
//
// The Secrets are read as the plugin's backend sends them (`data` is a map from a key to `{ size }`: no value, ever), not as the API serves them, so no value of the lab is in the fixture; the ConfigMaps are whole.
// `managedFields` are dropped: they are noise for the tab.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUTPUT = join(HERE, '../../ui/src/podspec/fixtures/lab.json');
const context = process.argv.includes('--context') ? process.argv[process.argv.indexOf('--context') + 1] : undefined;
const get = (...args) => {
  const done = spawnSync('kubectl', [...(context === undefined ? [] : ['--context', context]), '--request-timeout=60s', '-n', 'cv1', 'get', ...args, '-o', 'json'], { encoding: 'utf8' });
  if (done.status !== 0) throw new Error(done.stderr);
  return JSON.parse(done.stdout);
};
// `last-applied-configuration` holds the applied manifest, values and all: the backend leaves it out of a Secret (`pkg/plugin/resource/resourcers/projection.go`), and here it is dropped from every object.
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';
const clean = (object) => {
  const { managedFields: _dropped, annotations = {}, ...metadata } = object.metadata ?? {};
  const { [LAST_APPLIED]: _applied, ...kept } = annotations;
  return { ...object, metadata: { ...metadata, ...(Object.keys(kept).length === 0 ? {} : { annotations: kept }) } };
};
const byName = (kind, project = clean) => Object.fromEntries(get(kind).items.map((item) => [item.metadata.name, project(item)]));

const sizeOf = (encoded) => Buffer.from(encoded, 'base64').length;
const projected = (secret) => {
  const { data = {}, ...rest } = clean(secret);
  return { ...rest, data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, { size: sizeOf(value) }])) };
};

const pods = byName('pods');
// The Pods that a controller made are not the lab's own: the Pod named `showcase`, the one with the debug container, and the Pods that fail.
const own = Object.fromEntries(Object.entries(pods).filter(([name]) => ['showcase', 'crashloop', 'oomkilled', 'imagepull', 'config-missing', 'probes-all'].includes(name)));
const controllers = {
  Deployment: byName('deployments')['showcase-deploy'],
  StatefulSet: byName('statefulsets')['showcase-sts'],
  DaemonSet: byName('daemonsets')['showcase-ds'],
  ReplicaSet: byName('replicasets')['showcase-rs'],
  Job: byName('jobs')['showcase-job'],
  CronJob: byName('cronjobs')['showcase-cron'],
};
const version = JSON.parse(spawnSync('kubectl', [...(context === undefined ? [] : ['--context', context]), 'version', '-o', 'json'], { encoding: 'utf8' }).stdout).serverVersion.gitVersion;
writeFileSync(
  OUTPUT,
  `${JSON.stringify({ serverVersion: version, pods: own, controllers, configMaps: byName('configmaps'), secrets: byName('secrets', projected) }, null, 2)}\n`,
);
process.stdout.write(`lab from ${version}: ${Object.keys(own).join(', ')}\n`);
