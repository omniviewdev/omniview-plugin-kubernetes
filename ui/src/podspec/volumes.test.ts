import { describe, expect, it } from 'vitest';

import { configMapDefinition } from '../kinds/configmaps/definition';
import { persistentVolumeClaimDefinition } from '../kinds/persistentvolumeclaims/definition';
import { secretDefinition } from '../kinds/secrets/definition';
import { serviceAccountDefinition } from '../kinds/serviceaccounts/definition';
import { storageClassDefinition } from '../kinds/storageclasses/definition';

import { podSpecOf } from './object';
import { REFERENCE_ICONS, volumesModel, type VolumeRow } from './volumes';

// What a template says of its volumes: for each volume its kind and what its source names, and a row for each place a container mounts it.

const rowsOf = (spec: unknown, namespace: string | undefined = 'checkout'): readonly VolumeRow[] => volumesModel(podSpecOf(spec), namespace).rows;
const chips = (row: VolumeRow | undefined) => (row?.sources ?? []).map((source) => ({ text: source.text, icon: source.icon, mono: source.mono, ref: source.ref, tip: source.tip }));

describe('the glyph of each kind a volume names', () => {
  it('is the glyph of the tile of that kind in the lists and the sidebar, so a Secret is the same key everywhere', () => {
    const tiles = [configMapDefinition, secretDefinition, persistentVolumeClaimDefinition, serviceAccountDefinition, storageClassDefinition];
    expect(tiles.map((definition) => [definition.kind, definition.tile.icon])).toEqual(
      Object.entries(REFERENCE_ICONS).sort(([a], [b]) => tiles.findIndex((tile) => tile.kind === a) - tiles.findIndex((tile) => tile.kind === b)),
    );
  });
});

describe('what the source of a volume names', () => {
  it('names the object a ConfigMap, a Secret and a claim read, with the kind and the namespace the link needs', () => {
    const rows = rowsOf({
      volumes: [{ name: 'a', configMap: { name: 'settings' } }, { name: 'b', secret: { secretName: 'credentials' } }, { name: 'c', persistentVolumeClaim: { claimName: 'data' } }],
    });
    expect(rows.map((row) => chips(row))).toEqual([
      [{ text: 'settings', icon: 'file-cog', mono: false, ref: { kind: 'ConfigMap', name: 'settings', namespace: 'checkout' }, tip: 'ConfigMap settings' }],
      [{ text: 'credentials', icon: 'key-round', mono: false, ref: { kind: 'Secret', name: 'credentials', namespace: 'checkout' }, tip: 'Secret credentials' }],
      [{ text: 'data', icon: 'hard-drive-download', mono: false, ref: { kind: 'PersistentVolumeClaim', name: 'data', namespace: 'checkout' }, tip: 'PersistentVolumeClaim data' }],
    ]);
    expect(rows.map((row) => row.mark.word)).toEqual(['ConfigMap', 'Secret', 'PVC']);
    expect(rows[2]?.mark.name).toBe('PersistentVolumeClaim');
  });

  it('says where an emptyDir lives, and its limit as a chip of its own', () => {
    const [disk, memory, bare] = rowsOf({
      volumes: [{ name: 'a', emptyDir: { sizeLimit: '1Gi' } }, { name: 'b', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } }, { name: 'c', emptyDir: {} }],
    });
    expect(chips(disk).map((chip) => chip.text)).toEqual(['Node disk', '1 GiB limit']);
    expect(chips(memory).map((chip) => chip.text)).toEqual(['Memory', '64 MiB limit']);
    expect(chips(bare).map((chip) => chip.text)).toEqual(['Node disk']);
  });

  it('names a host path, a driver and a share in the code face, and the type of the path as the tip', () => {
    const [path, driver, share] = rowsOf({
      volumes: [{ name: 'a', hostPath: { path: '/var/log', type: 'Directory' } }, { name: 'b', csi: { driver: 'ebs.csi.aws.com' } }, { name: 'c', nfs: { server: 'files.example.io', path: '/export' } }],
    });
    expect(chips(path)).toEqual([{ text: '/var/log', icon: 'server', mono: true, ref: undefined, tip: 'Type Directory' }]);
    expect(chips(driver).map((chip) => [chip.text, chip.mono])).toEqual([['ebs.csi.aws.com', true]]);
    expect(chips(share).map((chip) => [chip.text, chip.mono])).toEqual([['files.example.io:/export', true]]);
  });

  it('names each source of a projected volume, the token with the service account it is of, and says one that two sources name once', () => {
    const [row] = rowsOf({
      serviceAccountName: 'deployer',
      volumes: [
        {
          name: 'p',
          projected: {
            sources: [
              { serviceAccountToken: { path: 'token', audience: 'vault' } },
              { configMap: { name: 'kube-root-ca.crt' } },
              { secret: { name: 'tls' } },
              { downwardAPI: { items: [] } },
              { downwardAPI: { items: [] } },
            ],
          },
        },
      ],
    });
    expect(chips(row).map((chip) => [chip.text, chip.ref?.kind, chip.ref?.name])).toEqual([
      ['Service account token', 'ServiceAccount', 'deployer'],
      ['kube-root-ca.crt', 'ConfigMap', 'kube-root-ca.crt'],
      ['tls', 'Secret', 'tls'],
      ['Pod fields', undefined, undefined],
    ]);
    expect(row?.sources[0]?.tip).toBe('ServiceAccount deployer · Audience vault');
  });

  it('names the size and the class of a claim a Pod makes for itself, with the class as a cluster-wide reference', () => {
    const [row, bare] = rowsOf({
      volumes: [{ name: 'e', ephemeral: { volumeClaimTemplate: { spec: { storageClassName: 'fast', resources: { requests: { storage: '10Gi' } } } } } }, { name: 'f', ephemeral: { volumeClaimTemplate: { spec: {} } } }],
    });
    expect(chips(row).map((chip) => [chip.text, chip.ref])).toEqual([['10 GiB', undefined], ['fast', { kind: 'StorageClass', name: 'fast', namespace: undefined }]]);
    expect(chips(bare).map((chip) => chip.text)).toEqual(['Claim for each Pod']);
  });

  it('has no chip for a source it has no words for: the Type column says its field as a person does', () => {
    const [row] = rowsOf({ volumes: [{ name: 'd', awsElasticBlockStore: { volumeID: 'vol-1' } }] });
    expect(row?.sources).toEqual([]);
    expect(row?.mark).toEqual({ icon: 'database', word: 'Aws elastic block store' });
  });
});

describe('where a volume is mounted', () => {
  const spec = {
    containers: [{ name: 'app', volumeMounts: [{ name: 'data', mountPath: '/data' }, { name: 'config', mountPath: '/etc/app', readOnly: true }] }, { name: 'sidecar', volumeMounts: [{ name: 'data', mountPath: '/shared' }] }],
    initContainers: [{ name: 'setup', volumeMounts: [{ name: 'data', mountPath: '/seed', readOnly: true }] }],
    ephemeralContainers: [{ name: 'debugger', volumeMounts: [{ name: 'data', mountPath: '/probe' }] }],
    volumes: [{ name: 'data', emptyDir: {} }, { name: 'config', configMap: { name: 'settings' } }, { name: 'unused', emptyDir: {} }],
  };

  it('is a row for each mount: the regular containers first, then the debug ones, then the init containers, as the mock lists them', () => {
    const rows = rowsOf(spec);
    expect(rows.map((row) => [row.volume, row.first, row.mount?.container, row.mount?.kind, row.mount?.path, row.mount?.readOnly])).toEqual([
      ['data', true, 'app', 'regular', '/data', false],
      ['data', false, 'sidecar', 'regular', '/shared', false],
      ['data', false, 'debugger', 'ephemeral', '/probe', false],
      ['data', false, 'setup', 'init', '/seed', true],
      ['config', true, 'app', 'regular', '/etc/app', true],
      ['unused', true, undefined, undefined, undefined, undefined],
    ]);
  });

  it('keys each row by its volume and its mount, so a mount that comes or goes never renames the others', () => {
    const keys = rowsOf(spec).map((row) => row.key);
    expect(keys).toEqual(['data#regular:app:/data', 'data#regular:sidecar:/shared', 'data#ephemeral:debugger:/probe', 'data#init:setup:/seed', 'config#regular:app:/etc/app', 'unused']);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('says which container only when the template has more than one', () => {
    expect(volumesModel(podSpecOf(spec), 'checkout').containers).toBe(true);
    expect(volumesModel(podSpecOf({ containers: [{ name: 'only' }], volumes: [] }), 'checkout').containers).toBe(false);
  });

  it('does not list the token volume a service account generates, and lists a volume that only has its name', () => {
    const generated = { name: 'kube-api-access-c2ht5', projected: { sources: [{ serviceAccountToken: { path: 'token' } }] } };
    const named = { name: 'kube-api-access-settings', configMap: { name: 'settings' } };
    expect(rowsOf({ volumes: [generated, named] }).map((row) => row.volume)).toEqual(['kube-api-access-settings']);
  });

  it('gives a name a template does not say no link: a reference needs the namespace its object lives in', () => {
    const [row] = volumesModel(podSpecOf({ volumes: [{ name: 'a', configMap: { name: 'settings' } }] }), undefined).rows;
    expect(row?.sources[0]?.ref).toEqual({ kind: 'ConfigMap', name: 'settings', namespace: undefined });
  });
});
