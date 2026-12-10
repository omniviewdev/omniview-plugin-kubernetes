import { describe, expect, it } from 'vitest';

import { typeKeyOf } from '../kinds/definition';
import { secretDefinition } from '../kinds/secrets/definition';

import { claimTemplatesOf, podSpecOf } from './object';
import { volumesModel, type VolumeRow, type VolumeSource } from './volumes';

// What a template says of its volumes: for each volume its kind and what its source names, and a row for each place a container mounts it.

const rowsOf = (spec: unknown, namespace: string | undefined = 'checkout'): readonly VolumeRow[] => volumesModel(podSpecOf(spec), namespace).rows;
/** What the first row of each volume says of its source, without the rest of the row. */
const sourcesOf = (row: VolumeRow | undefined) =>
  (row?.sources ?? []).map((source: VolumeSource) => ({ as: source.as, text: source.text, kind: source.kind, ref: source.ref, icon: source.icon, mono: source.mono, tip: source.tip }));
const words = (row: VolumeRow | undefined) => (row?.sources ?? []).map((source) => source.text);

describe('the kind of each volume', () => {
  it('is a glyph and a compact word, with the whole name where the word is short for it', () => {
    const marks = rowsOf({
      volumes: [
        { name: 'a', configMap: { name: 'x' } },
        { name: 'b', secret: { secretName: 'x' } },
        { name: 'c', persistentVolumeClaim: { claimName: 'x' } },
        { name: 'd', emptyDir: {} },
        { name: 'e', hostPath: { path: '/x' } },
        { name: 'f', projected: { sources: [] } },
        { name: 'g', downwardAPI: {} },
        { name: 'h', csi: { driver: 'x' } },
        { name: 'i', nfs: { server: 's', path: '/p' } },
        { name: 'j', ephemeral: {} },
        { name: 'k', image: { reference: 'x' } },
      ],
    }).map((row) => [row.mark.word, row.mark.name, row.mark.icon]);
    expect(marks).toEqual([
      ['ConfigMap', undefined, 'file-cog'],
      ['Secret', undefined, 'key-round'],
      ['PVC', 'PersistentVolumeClaim', 'hard-drive-download'],
      ['EmptyDir', undefined, 'folder'],
      ['HostPath', 'Path on the node', 'server'],
      ['Projected', undefined, 'layers'],
      ['DownwardAPI', 'Downward API', 'arrow-down-to-line'],
      ['CSI', 'Container Storage Interface', 'plug'],
      ['NFS', 'Network File System', 'network'],
      ['Ephemeral', 'Generic ephemeral volume', 'clock'],
      ['Image', 'Container image', 'package'],
    ]);
  });

  it('never shows one glyph for two ideas: each kind of volume has its own', () => {
    const icons = rowsOf({ volumes: [{ name: 'a', configMap: {} }, { name: 'b', secret: {} }, { name: 'c', persistentVolumeClaim: {} }, { name: 'd', emptyDir: {} }, { name: 'e', hostPath: {} }, { name: 'f', projected: {} }, { name: 'g', downwardAPI: {} }, { name: 'h', csi: {} }, { name: 'i', nfs: {} }, { name: 'j', ephemeral: {} }, { name: 'k', image: {} }] }).map((row) => row.mark.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it('says the older built-in kinds as `kubectl describe` spells them, and any other as a person says its field', () => {
    const words = rowsOf({ volumes: [{ name: 'a', awsElasticBlockStore: {} }, { name: 'b', gcePersistentDisk: {} }, { name: 'c', iscsi: {} }, { name: 'd', rbd: {} }, { name: 'e', someNewVolume: {} }, { name: 'f' }] }).map((row) => row.mark.word);
    expect(words).toEqual(['AWSElasticBlockStore', 'GCEPersistentDisk', 'ISCSI', 'RBD', 'Some new volume', 'Volume']);
  });
});

describe('what the source of a volume names', () => {
  it('names the object a ConfigMap, a Secret and a claim read, as a chip with its kind in words and the namespace the link needs, and no glyph: the Type column says it', () => {
    const rows = rowsOf({
      volumes: [{ name: 'a', configMap: { name: 'settings' } }, { name: 'b', secret: { secretName: 'credentials' } }, { name: 'c', persistentVolumeClaim: { claimName: 'data' } }],
    });
    expect(rows.map((row) => sourcesOf(row))).toEqual([
      [{ as: 'chip', text: 'settings', kind: 'ConfigMap', ref: { group: '', kind: 'ConfigMap', name: 'settings', namespace: 'checkout' }, icon: undefined, mono: false, tip: undefined }],
      [{ as: 'chip', text: 'credentials', kind: 'Secret', ref: { group: '', kind: 'Secret', name: 'credentials', namespace: 'checkout' }, icon: undefined, mono: false, tip: undefined }],
      [{ as: 'chip', text: 'data', kind: 'PersistentVolumeClaim', ref: { group: '', kind: 'PersistentVolumeClaim', name: 'data', namespace: 'checkout' }, icon: undefined, mono: false, tip: undefined }],
    ]);
  });

  it('says the medium of an emptyDir and its limit as one fact, not as chips: a chip is for a thing', () => {
    const [disk, memory, bare] = rowsOf({ volumes: [{ name: 'a', emptyDir: { sizeLimit: '1Gi' } }, { name: 'b', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } }, { name: 'c', emptyDir: {} }] });
    expect([disk, memory, bare].map((row) => sourcesOf(row).map((source) => [source.as, source.text]))).toEqual([[['fact', 'Node disk · 1 GiB limit']], [['fact', 'Memory · 64 MiB limit']], [['fact', 'Node disk']]]);
  });

  it('says a host path as a fact in the code face, cut on its segments, with its type as the tip; a share and an image the same', () => {
    const [path, share, image] = rowsOf({ volumes: [{ name: 'a', hostPath: { path: '/var/log', type: 'Directory' } }, { name: 'b', nfs: { server: 'files.example.io', path: '/export' } }, { name: 'c', image: { reference: 'registry.example.io/tools:1.2' } }] });
    expect(path?.sources[0]).toMatchObject({ as: 'fact', text: '/var/log', mono: true, path: true, tip: 'Type Directory' });
    expect(share?.sources[0]).toMatchObject({ as: 'fact', text: 'files.example.io:/export', mono: true });
    expect(image?.sources[0]).toMatchObject({ as: 'fact', text: 'registry.example.io/tools:1.2', mono: true });
  });

  it('says a driver as a chip in the code face', () => {
    const [row] = rowsOf({ volumes: [{ name: 'a', csi: { driver: 'ebs.csi.aws.com' } }] });
    expect(sourcesOf(row)).toEqual([{ as: 'chip', text: 'ebs.csi.aws.com', kind: 'CSI driver', ref: undefined, icon: undefined, mono: true, tip: undefined }]);
  });

  it('names each source of a projected volume, with its own glyph because no column says what it is, and the token as "Token" with the words in the tip', () => {
    const [row] = rowsOf({
      serviceAccountName: 'deployer',
      volumes: [
        {
          name: 'p',
          projected: {
            sources: [
              { serviceAccountToken: { path: 'token', audience: 'vault' } },
              { configMap: { name: 'ca-bundle' } },
              { secret: { name: 'tls' } },
              { downwardAPI: { items: [] } },
              { downwardAPI: { items: [] } },
              { secret: { name: 'tls' } },
            ],
          },
        },
      ],
    });
    expect(sourcesOf(row)).toEqual([
      { as: 'chip', text: 'Token', kind: 'Service account', ref: { group: '', kind: 'ServiceAccount', name: 'deployer', namespace: 'checkout' }, icon: 'shield-check', mono: false, tip: 'Service account token for deployer · Audience vault' },
      { as: 'chip', text: 'ca-bundle', kind: 'ConfigMap', ref: { group: '', kind: 'ConfigMap', name: 'ca-bundle', namespace: 'checkout' }, icon: 'file-cog', mono: false, tip: undefined },
      { as: 'chip', text: 'tls', kind: 'Secret', ref: { group: '', kind: 'Secret', name: 'tls', namespace: 'checkout' }, icon: 'key-round', mono: false, tip: undefined },
      { as: 'fact', text: 'Pod fields', kind: undefined, ref: undefined, icon: undefined, mono: false, tip: undefined },
    ]);
  });

  it('keeps two trust bundles apart, and says a source two entries name once', () => {
    const [row] = rowsOf({ volumes: [{ name: 'p', projected: { sources: [{ clusterTrustBundle: { name: 'roots' } }, { clusterTrustBundle: { name: 'intermediates' } }, { clusterTrustBundle: { name: 'roots' } }] } }] });
    expect(words(row)).toEqual(['roots', 'intermediates']);
  });

  it('says the size a Pod asks for its own claim as a fact and the class as a chip with the glyph of its kind', () => {
    const [row, bare] = rowsOf({
      volumes: [{ name: 'e', ephemeral: { volumeClaimTemplate: { spec: { storageClassName: 'fast', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '10Gi' } } } } } }, { name: 'f', ephemeral: { volumeClaimTemplate: { spec: {} } } }],
    });
    expect(sourcesOf(row)).toEqual([
      { as: 'fact', text: '10 GiB', kind: undefined, ref: undefined, icon: undefined, mono: false, tip: 'Access ReadWriteOnce' },
      { as: 'chip', text: 'fast', kind: 'StorageClass', ref: { group: 'storage.k8s.io', kind: 'StorageClass', name: 'fast', namespace: undefined }, icon: 'archive', mono: false, tip: undefined },
    ]);
    expect(bare?.sources).toEqual([]);
  });

  it('has no source for a kind it has no words for: the Type column says its field', () => {
    const [row] = rowsOf({ volumes: [{ name: 'd', awsElasticBlockStore: { volumeID: 'vol-1' } }] });
    expect(row?.sources).toEqual([]);
    expect(row?.mark).toEqual({ icon: 'database', word: 'AWSElasticBlockStore' });
  });

  it('gives the chip the key of its kind\'s type, so the glyph a person chose for the kind is the one the chip draws', () => {
    const [row] = rowsOf({ volumes: [{ name: 'p', projected: { sources: [{ secret: { name: 'tls' } }] } }] });
    expect(row?.sources[0]?.type).toBe(typeKeyOf(secretDefinition));
  });

  it('cuts the token chip at its end, as a phrase is, and the chip of a name in its middle', () => {
    const [row] = rowsOf({ serviceAccountName: 'deployer', volumes: [{ name: 'p', projected: { sources: [{ serviceAccountToken: { path: 'token' } }, { secret: { name: 'tls' } }] } }] });
    expect(row?.sources.map((source) => source.cut)).toEqual(['end', undefined]);
  });
});

describe('the claim templates of a StatefulSet', () => {
  const spec = {
    containers: [{ name: 'db', volumeMounts: [{ name: 'data', mountPath: '/var/lib/db' }, { name: 'config', mountPath: '/etc/db', readOnly: true }] }],
    volumes: [{ name: 'config', configMap: { name: 'db-config' } }],
  };
  const claims = [
    { metadata: { name: 'data' }, spec: { storageClassName: 'fast', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } } } },
    { metadata: { name: 'backup' }, spec: { resources: { requests: { storage: '5Gi' } } } },
  ];
  const model = volumesModel({ ...podSpecOf(spec), volumes: [...podSpecOf(spec).volumes, ...claimTemplatesOf(claims)] }, 'checkout');

  it('are rows like the volumes of the template: a mount of one is found by its name, and one that nothing mounts is a row of its own', () => {
    expect(model.rows.map((row) => [row.volume, row.mark.word, row.mount?.path])).toEqual([
      ['config', 'ConfigMap', '/etc/db'],
      ['data', 'PVC template', '/var/lib/db'],
      ['backup', 'PVC template', undefined],
    ]);
    expect(model.count).toBe(3);
  });

  it('say the size as a fact, with the access it wants as the tip, and the class as a chip', () => {
    const data = model.rows.find((row) => row.volume === 'data');
    expect(sourcesOf(data).map((source) => [source.as, source.text, source.tip])).toEqual([['fact', '20 GiB', 'Access ReadWriteOnce'], ['chip', 'fast', undefined]]);
    expect(data?.mark).toEqual({ icon: 'hard-drive-download', word: 'PVC template', name: 'PersistentVolumeClaim template' });
  });

  it('are none for a workload that has no claim templates', () => {
    expect(claimTemplatesOf(undefined)).toEqual([]);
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

  it('counts the volumes, not the rows', () => {
    expect(volumesModel(podSpecOf(spec), 'checkout').count).toBe(3);
  });

  it('says which container only when the template has more than one', () => {
    expect(volumesModel(podSpecOf(spec), 'checkout').containers).toBe(true);
    expect(volumesModel(podSpecOf({ containers: [{ name: 'only' }], volumes: [] }), 'checkout').containers).toBe(false);
  });

  it('does not list the token volume a service account generates, and lists a volume that only has the name', () => {
    const generated = { name: 'kube-api-access-c2ht5', projected: { sources: [{ serviceAccountToken: { path: 'token' } }] } };
    const named = { name: 'kube-api-access-settings', configMap: { name: 'settings' } };
    expect(rowsOf({ volumes: [generated, named] }).map((row) => row.volume)).toEqual(['kube-api-access-settings']);
  });

  it('gives a name a template does not say no namespace: a reference needs the namespace its object lives in', () => {
    const [row] = volumesModel(podSpecOf({ volumes: [{ name: 'a', configMap: { name: 'settings' } }] }), undefined).rows;
    expect(row?.sources[0]?.ref).toEqual({ group: '', kind: 'ConfigMap', name: 'settings', namespace: undefined });
  });

  it('keeps the path inside the volume that a mount takes, from `subPath` and from `subPathExpr`', () => {
    const rows = rowsOf({
      containers: [{ name: 'db', volumeMounts: [{ name: 'data', mountPath: '/var/lib/db', subPath: 'pgdata' }, { name: 'data', mountPath: '/var/log/db', subPathExpr: '$(POD_NAME)' }, { name: 'data', mountPath: '/tmp' }] }],
      volumes: [{ name: 'data', emptyDir: {} }],
    });
    expect(rows.map((row) => [row.mount?.path, row.mount?.subPath])).toEqual([['/var/lib/db', 'pgdata'], ['/var/log/db', '$(POD_NAME)'], ['/tmp', undefined]]);
  });
});

describe('whether a mount is read-only', () => {
  const mounted = (volume: Record<string, unknown>, mount: Record<string, unknown> = {}) => rowsOf({ containers: [{ name: 'c', volumeMounts: [{ name: 'v', mountPath: '/v', ...mount }] }], volumes: [{ name: 'v', ...volume }] })[0]?.mount?.readOnly;

  it('is what the mount says', () => {
    expect(mounted({ emptyDir: {} }, { readOnly: true })).toBe(true);
    expect(mounted({ emptyDir: {} })).toBe(false);
    expect(mounted({ emptyDir: {} }, { readOnly: false })).toBe(false);
  });

  it('is true for the contents of an API object or an image, whatever the mount says: they are mounted read-only', () => {
    expect([
      mounted({ configMap: { name: 'x' } }),
      mounted({ secret: { secretName: 'x' } }),
      mounted({ downwardAPI: {} }),
      mounted({ projected: { sources: [] } }),
      mounted({ image: { reference: 'x' } }),
    ]).toEqual([true, true, true, true, true]);
  });

  it('is true when the source is opened read-only: a claim, a driver or a share', () => {
    expect([
      mounted({ persistentVolumeClaim: { claimName: 'x', readOnly: true } }),
      mounted({ csi: { driver: 'x', readOnly: true } }),
      mounted({ nfs: { server: 's', path: '/p', readOnly: true } }),
    ]).toEqual([true, true, true]);
    expect(mounted({ persistentVolumeClaim: { claimName: 'x' } })).toBe(false);
    expect(mounted({ persistentVolumeClaim: { claimName: 'x', readOnly: false } })).toBe(false);
  });

  it('is false for the volumes a container writes: a directory, a path of the node, a claim of its own', () => {
    expect([mounted({ emptyDir: {} }), mounted({ hostPath: { path: '/x' } }), mounted({ ephemeral: {} })]).toEqual([false, false, false]);
  });
});
