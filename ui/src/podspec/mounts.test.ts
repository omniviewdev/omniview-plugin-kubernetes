import { describe, expect, it } from 'vitest';

import { mountsOf } from './mounts';
import { podSpecOf } from './object';
import { containerNamed, labPod } from './testing';

// The mounts of one container, as the Overview's table of volumes says them (the same model, `volumes.ts`: the kind of each volume, what its source names, whether it is read-only) filtered to the container, sorted by path, with what the
// table does not say of a mount: the root file system, a device, a path inside a volume that is never updated, a propagation that reaches the node, a read-only that is recursive.

const SHOWCASE = podSpecOf(labPod('showcase').spec);
const mounts = (name: string, kind: 'regular' | 'init' | 'ephemeral' = 'regular') => mountsOf(SHOWCASE, containerNamed(SHOWCASE, name), kind, 'cv1').rows;
const spec = (container: Record<string, unknown>, volumes: ReadonlyArray<Record<string, unknown>>) => {
  const decoded = podSpecOf({ containers: [{ name: 'c', ...container }], volumes });
  return mountsOf(decoded, containerNamed(decoded, 'c'), 'regular', 'ns').rows;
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
