import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import type { ReferencedObjects } from './env';
import type { MountReading } from './mountFiles';
import { mountsOf, type MountRow } from './mounts';
import { podSpecOf } from './object';
import { containerNamed, labConfigMapData, labPod, labSecretSizes } from './testing';

// The mounts of one container, as the Overview's table of volumes says them (the same model, `volumes.ts`: the kind of each volume, what its source names, whether it is read-only) filtered to the container, sorted by path, with what the
// table does not say of a mount: the root file system, a device, a path inside a volume that is never updated, a propagation that reaches the node, a read-only that is recursive; and what a volume of an API object holds, file by file.

const POD = toPodDetail(labPod('showcase'));
const SHOWCASE = POD.spec;

/** What the page read of the lab's objects: the ConfigMaps whole and the Secrets as the backend sends them, a key and its size. */
const OBJECTS: ReferencedObjects = {
  configMaps: { state: 'ready', objects: new Map(['app-config', 'app-settings', 'flags'].map((name) => [name, labConfigMapData(name)])) },
  secrets: { state: 'ready', objects: new Map(['api-tls', 'app-db'].map((name) => [name, labSecretSizes(name)])) },
};
const READING: MountReading = { objects: OBJECTS, referent: { mode: 'pod', pod: POD } };

const mounts = (name: string, kind: 'regular' | 'init' | 'ephemeral' = 'regular') => mountsOf(SHOWCASE, containerNamed(SHOWCASE, name), kind, 'cv1', READING).rows;
const spec = (container: Record<string, unknown>, volumes: ReadonlyArray<Record<string, unknown>>, objects: ReferencedObjects = OBJECTS) => {
  const decoded = podSpecOf({ containers: [{ name: 'c', ...container }], volumes });
  return mountsOf(decoded, containerNamed(decoded, 'c'), 'regular', 'ns', { objects, referent: { mode: 'template', spec: decoded, namespace: 'ns', labels: { app: 'web' }, annotations: {} } }).rows;
};

describe('the mounts of the lab\'s container', () => {
  const rows = mounts('api');

  it('are in the order of their paths, the root file system first, and none for the token volume every Pod has', () => {
    expect(rows.map((row) => row.row.mount?.path)).toEqual(['/', '/etc/app', '/etc/tls/tls.crt', '/tmp', '/var/lib/data', '/var/log/node', '/www']);
  });

  it('are the rows of the Overview\'s table: the same kind of volume, the same sources and the same access', () => {
    const config = rows.find((row) => row.row.mount?.path === '/etc/app');
    expect(config?.row).toMatchObject({ volume: 'config', first: true, mark: { word: 'ConfigMap' }, sources: [{ text: 'app-config', ref: { kind: 'ConfigMap', name: 'app-config', namespace: 'cv1' } }] });
    expect(config?.access).toBe('read-only');
    expect(rows.find((row) => row.row.mount?.path === '/www')).toMatchObject({ access: 'read-write', row: { mark: { word: 'EmptyDir' } } });
    expect(rows.find((row) => row.row.mount?.path === '/tmp')?.row.sources).toMatchObject([{ text: 'Memory · 64 MiB limit', as: 'fact' }]);
    expect(rows.find((row) => row.row.mount?.path === '/var/lib/data')?.row.mark.word).toBe('PVC');
  });

  it('has the root file system as a row of its own when the container cannot write to it', () => {
    expect(rows[0]).toMatchObject({ access: 'read-only', row: { mount: { path: '/', readOnly: true }, sources: [{ text: 'image' }] }, marks: [] });
    expect(mounts('worker').some((row) => row.row.mount?.path === '/')).toBe(false);
  });

  it('marks a path inside a volume that comes from an object, which the platform never updates while the container runs', () => {
    const tls = rows.find((row) => row.row.mount?.path === '/etc/tls/tls.crt');
    expect(tls?.row.mount?.subPath).toBe('tls.crt');
    expect(tls?.marks).toEqual([{ id: 'static', label: 'Not updated while running', tone: 'warning' }]);
    expect(rows.find((row) => row.row.mount?.path === '/etc/app')?.marks).toEqual([]);
  });

  it('are only the container\'s own: the rows of another container, and of a container of another kind, are not in them', () => {
    expect(mounts('worker').map((row) => row.row.mount?.path)).toEqual(['/tmp', '/var/lib/data']);
    expect(mounts('migrate', 'init')).toEqual([]);
  });
});

describe('what a mount says that its table does not', () => {
  it('says a propagation that reaches back to the node, which is a risk, and says none for the one that only receives', () => {
    const rows = spec(
      { volumeMounts: [{ name: 'host', mountPath: '/a', mountPropagation: 'Bidirectional' }, { name: 'host', mountPath: '/b', mountPropagation: 'HostToContainer' }] },
      [{ name: 'host', hostPath: { path: '/mnt' } }],
    );
    expect(rows.map((row) => [row.row.mount?.path, row.marks.map((mark) => mark.id)])).toEqual([['/a', ['bidirectional']], ['/b', []]]);
    expect(rows[0]?.marks[0]).toMatchObject({ label: 'Bidirectional propagation', tone: 'warning' });
  });

  it('says a read-only that reaches the mounts below it', () => {
    const rows = spec({ volumeMounts: [{ name: 'v', mountPath: '/a', readOnly: true, recursiveReadOnly: 'Enabled' }, { name: 'v', mountPath: '/b', readOnly: true, recursiveReadOnly: 'Disabled' }] }, [{ name: 'v', emptyDir: {} }]);
    expect(rows.map((row) => row.marks.map((mark) => mark.id))).toEqual([['recursive'], []]);
    expect(rows[0]?.marks[0]).toMatchObject({ label: 'Read-only below', tone: 'neutral' });
  });

  it('has a device as a row with the path it appears at, in place of an access', () => {
    const rows = spec({ volumeDevices: [{ name: 'raw', devicePath: '/dev/xvdb' }] }, [{ name: 'raw', persistentVolumeClaim: { claimName: 'raw-block' } }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ access: 'device', row: { mount: { path: '/dev/xvdb' }, mark: { word: 'PVC' }, sources: [{ text: 'raw-block' }] } });
  });

  it('is not a mount of a path inside a volume of a kind that is updated in place', () => {
    const rows = spec({ volumeMounts: [{ name: 'v', mountPath: '/a', subPath: 'x' }] }, [{ name: 'v', emptyDir: {} }]);
    expect(rows[0]?.marks).toEqual([]);
  });

  it('has no row for a mount of a volume the Pod does not declare, which the Overview\'s table has none of either', () => {
    const rows = spec({ volumeMounts: [{ name: 'missing', mountPath: '/gone' }] }, []);
    expect(rows).toEqual([]);
  });
});

// What a volume of an API object holds, file by file: the keys of a ConfigMap with their text, the keys of a Secret covered, the fields of the Pod a downward API volume writes, and the sources of a projected volume. A mount is the files of its volume, or the
// one file that a path inside the volume names. A file says where it comes from as the environment says it of a variable (the object and the key, the field, the resource) and its value the way the environment says one, so that every place that shows
// what an object gave shows it the same way.
describe('what a volume of an API object holds, file by file', () => {
  const filesOf = (rows: readonly MountRow[], path: string) => rows.find((row) => row.row.mount?.path === path)?.files;
  const configMap = (name: string, key: string) => ({ kind: 'object', object: 'ConfigMap', name, key });
  const secret = (name: string, key: string) => ({ kind: 'object', object: 'Secret', name, key });
  const text = (value: string) => ({ kind: 'text', segments: [{ kind: 'text', text: value }], lines: value === '' ? 1 : value.replace(/\n$/, '').split('\n').length });
  const SETTINGS = labConfigMapData('app-settings').get('config.yaml') ?? '';
  const onPod = (container: Record<string, unknown>, volumes: ReadonlyArray<Record<string, unknown>>) => {
    const pod = toPodDetail({ metadata: { name: 'p', namespace: 'ns', labels: { app: 'web' } }, spec: { containers: [{ name: 'c', ...container }], volumes }, status: { podIP: '10.0.0.7' } });
    return mountsOf(pod.spec, containerNamed(pod.spec, 'c'), 'regular', 'ns', { objects: OBJECTS, referent: { mode: 'pod', pod } }).rows;
  };

  it('is each key of a ConfigMap that a volume holds whole, as a file named by the key with its text, in the order of the names', () => {
    expect(filesOf(mounts('api'), '/etc/app')).toEqual([
      { path: 'DATABASE_URL', origin: configMap('app-config', 'DATABASE_URL'), value: text('overridden-by-env') },
      { path: 'LOG_LEVEL', origin: configMap('app-config', 'LOG_LEVEL'), value: text('info') },
      { path: 'REGION', origin: configMap('app-config', 'REGION'), value: text('eu-west-1') },
    ]);
  });

  it('is the one key of a Secret that a path inside the volume names, as the file the mount is, covered with its size', () => {
    expect(filesOf(mounts('api'), '/etc/tls/tls.crt')).toEqual([{ origin: secret('api-tls', 'tls.crt'), value: { kind: 'masked', size: 25 } }]);
  });

  it('has the Reveal of a key of a Secret where the page knows the Secret by its incarnation, and the version it read', () => {
    const reference = { address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/secrets', scope: [{ dimension: 'namespace', value: 'ns' }], id: 'api-tls' }, incarnation: 'uid-api-tls' };
    const known: ReferencedObjects = { ...OBJECTS, secrets: { ...OBJECTS.secrets, state: 'ready', objects: new Map([['api-tls', labSecretSizes('api-tls')]]), facts: new Map([['api-tls', { source: { route: { connection: 'kind-a' }, reference }, version: '7', written: { all: undefined, keys: new Map() }, addressKey: undefined }]]) } };
    const rows = spec({ volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.key', subPath: 'tls.key' }] }, [{ name: 'tls', secret: { secretName: 'api-tls' } }], known);
    expect(filesOf(rows, '/etc/tls/tls.key')).toEqual([{ origin: secret('api-tls', 'tls.key'), value: { kind: 'masked', size: 25, reveal: { kind: 'secret', route: { connection: 'kind-a' }, reference, key: 'tls.key', version: '7' } } }]);
  });

  it('is nothing for a volume that holds no object of the API: a directory of the node or of memory, a claim, the root of the image', () => {
    const rows = mounts('api');
    for (const path of ['/', '/tmp', '/www', '/var/lib/data', '/var/log/node']) {
      expect(filesOf(rows, path), path).toBeUndefined();
    }
  });

  it('is only the keys a volume lists, each at the path the volume gives it, and the one file that a mount names by its path inside the volume', () => {
    const rows = spec({ volumeMounts: [{ name: 'v', mountPath: '/etc/app' }, { name: 'v', mountPath: '/etc/one.yaml', subPath: 'conf/app.yaml' }] }, [{ name: 'v', configMap: { name: 'app-settings', items: [{ key: 'config.yaml', path: 'conf/app.yaml' }] } }]);
    expect(filesOf(rows, '/etc/app')).toEqual([{ path: 'conf/app.yaml', origin: configMap('app-settings', 'config.yaml'), value: text(SETTINGS) }]);
    expect(filesOf(rows, '/etc/one.yaml')).toEqual([{ origin: configMap('app-settings', 'config.yaml'), value: text(SETTINGS) }]);
  });

  it.each([
    ['an object that is being read', { configMaps: { state: 'loading' }, secrets: OBJECTS.secrets }, { kind: 'pending' }],
    ['an object that the person may not read', { configMaps: { state: 'denied' }, secrets: OBJECTS.secrets }, { kind: 'absent', reason: 'denied' }],
    ['an object that failed to read', { configMaps: { state: 'failed' }, secrets: OBJECTS.secrets }, { kind: 'absent', reason: 'unread' }],
    ['an object that is not there', { configMaps: { state: 'ready', objects: new Map() }, secrets: OBJECTS.secrets }, { kind: 'absent', reason: 'no-object' }],
  ] as const)('says, as the environment says it of a variable, why a volume has no files when %s', (_why, objects, value) => {
    const rows = spec({ volumeMounts: [{ name: 'v', mountPath: '/etc/app' }] }, [{ name: 'v', configMap: { name: 'app-config' } }], objects as ReferencedObjects);
    expect(filesOf(rows, '/etc/app')).toEqual([{ origin: configMap('app-config', ''), value }]);
  });

  it('says that a key of a list that the object does not have is not there, an error where the volume requires it and a muted dash where the volume says it is optional', () => {
    const volume = (optional: boolean) => [{ name: 'v', configMap: { name: 'app-config', optional, items: [{ key: 'gone', path: 'gone' }] } }];
    const mount = { volumeMounts: [{ name: 'v', mountPath: '/etc/app' }] };
    expect(filesOf(spec(mount, volume(false)), '/etc/app')).toEqual([{ path: 'gone', origin: configMap('app-config', 'gone'), value: { kind: 'absent', reason: 'no-key' } }]);
    expect(filesOf(spec(mount, volume(true)), '/etc/app')).toEqual([{ path: 'gone', origin: configMap('app-config', 'gone'), value: { kind: 'absent', reason: 'optional' } }]);
  });

  it('is each field of the Pod that a downward API volume writes, as the Pod answers it, and each resource of a container as the platform divides it', () => {
    const rows = onPod({ resources: { limits: { cpu: '500m' } }, volumeMounts: [{ name: 'info', mountPath: '/etc/podinfo' }] }, [
      {
        name: 'info',
        downwardAPI: { items: [{ path: 'podip', fieldRef: { fieldPath: 'status.podIP' } }, { path: 'labels', fieldRef: { fieldPath: 'metadata.labels' } }, { path: 'cpu_limit', resourceFieldRef: { containerName: 'c', resource: 'limits.cpu', divisor: '1m' } }] },
      },
    ]);
    expect(filesOf(rows, '/etc/podinfo')).toEqual([
      { path: 'cpu_limit', origin: { kind: 'resource', resource: 'limits.cpu' }, value: { kind: 'resolved', text: '500' } },
      { path: 'labels', origin: { kind: 'field', path: 'metadata.labels' }, value: { kind: 'resolved', text: 'app="web"' } },
      { path: 'podip', origin: { kind: 'field', path: 'status.podIP' }, value: { kind: 'resolved', text: '10.0.0.7' } },
    ]);
  });

  it('says that a field each Pod of a workload is given its own of is not known to the template, which a Pod knows', () => {
    const rows = spec({ volumeMounts: [{ name: 'info', mountPath: '/etc/podinfo' }] }, [{ name: 'info', downwardAPI: { items: [{ path: 'podip', fieldRef: { fieldPath: 'status.podIP' } }, { path: 'ns', fieldRef: { fieldPath: 'metadata.namespace' } }] } }]);
    expect(filesOf(rows, '/etc/podinfo')).toEqual([
      { path: 'ns', origin: { kind: 'field', path: 'metadata.namespace' }, value: { kind: 'resolved', text: 'ns' } },
      { path: 'podip', origin: { kind: 'field', path: 'status.podIP' }, value: { kind: 'absent', reason: 'per-pod' } },
    ]);
  });

  it('is the files of each source of a projected volume in the order of its sources: the keys of an object, the fields of the Pod, and the token, which the page does not read', () => {
    const rows = spec({ volumeMounts: [{ name: 'p', mountPath: '/etc/all' }] }, [
      {
        name: 'p',
        projected: {
          sources: [
            { configMap: { name: 'flags', items: [{ key: 'new-ui', path: 'flags/new-ui' }] } },
            { secret: { name: 'app-db' } },
            { downwardAPI: { items: [{ path: 'ns', fieldRef: { fieldPath: 'metadata.namespace' } }] } },
            { serviceAccountToken: { path: 'token', audience: 'vault' } },
          ],
        },
      },
    ]);
    expect(filesOf(rows, '/etc/all')).toEqual([
      { path: 'flags/new-ui', origin: configMap('flags', 'new-ui'), value: text('true') },
      { path: 'password', origin: secret('app-db', 'password'), value: { kind: 'masked', size: 22 } },
      { path: 'username', origin: secret('app-db', 'username'), value: { kind: 'masked', size: 18 } },
      { path: 'ns', origin: { kind: 'field', path: 'metadata.namespace' }, value: { kind: 'resolved', text: 'ns' } },
      { path: 'token', origin: { kind: 'token', audience: 'vault' }, value: { kind: 'absent', reason: 'unread' } },
    ]);
  });
});
