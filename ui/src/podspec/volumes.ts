import type { IconName } from '@omniviewdev/kit';

import type { ObjectRef } from '../kinds/detail/overview';

import type { ContainerKind } from './containers';
import type { ContainerSpec, PodSpecDetail, VolumeSpec } from './object';
import { bytesText, quantityOf } from './quantity';

// What a template says of its volumes, as plain data: for each volume its kind, what its source names, and every place a container mounts it. The table draws one row for each mount (a table's rows are one line
// high, so a volume that is mounted three times is three rows, and each line says one container, one path and one access), and a volume that nothing mounts is one row of its own. The first row of a volume says the
// volume (its name, its kind and its source); the rows of its other mounts say only their mount. Pure and time-free, so a template maps to the same value in a test, in a browser and in a different year.

/** The kind of a volume as the Type column draws it: the glyph and the compact word of its kind, and the whole name when the word is short for it. */
export type VolumeMark = {
  readonly icon: IconName;
  readonly word: string;
  readonly name?: string;
};

/**
 * One thing a volume's source says, drawn as a chip: the glyph of what it is, its words and, for an object of the cluster that it names, `ref`. The chip is a link when the plugin has a page for the kind of `ref`
 * (`resolve` says), and plain text when it has none: no link goes nowhere.
 */
export type VolumeSource = {
  readonly key: string;
  readonly icon: IconName;
  readonly text: string;
  /** An address, a path or an identifier: the code face. */
  readonly mono: boolean;
  readonly ref?: ObjectRef | undefined;
  /** What the chip is in words ("Secret orders-credentials", "Type Directory"): the glyph alone does not say it. */
  readonly tip?: string | undefined;
};

/** Where one container mounts a volume. */
export type VolumeMountLine = {
  readonly container: string;
  readonly kind: ContainerKind;
  readonly path: string;
  readonly readOnly: boolean;
};

/** One row of the Volumes table: a volume, and one place it is mounted (none, for a volume that nothing mounts). */
export type VolumeRow = {
  /** The volume and the mount: stable while the rest of the template changes, so a live update never remounts the other rows. */
  readonly key: string;
  readonly volume: string;
  /** The first row of a volume says the volume; the rows of its other mounts say only their mount. */
  readonly first: boolean;
  readonly mark: VolumeMark;
  readonly sources: readonly VolumeSource[];
  readonly mount: VolumeMountLine | undefined;
};

export type VolumesModel = {
  readonly rows: readonly VolumeRow[];
  /** Whether a mount says which container it is the container's: only when the template has more than one, as the mock lists them. */
  readonly containers: boolean;
};

/** The glyph each referenced kind wears here: the glyph of its tile in the lists and the sidebar (`volumes.test.ts` holds the two to each other), so a Secret is the same key everywhere. */
export const REFERENCE_ICONS = {
  ConfigMap: 'file-cog',
  Secret: 'key-round',
  PersistentVolumeClaim: 'hard-drive-download',
  ServiceAccount: 'box',
  StorageClass: 'archive',
} as const satisfies Readonly<Record<string, IconName>>;

type ReferencedKind = keyof typeof REFERENCE_ICONS;

const MARKS: Readonly<Record<string, VolumeMark>> = {
  configMap: { icon: REFERENCE_ICONS.ConfigMap, word: 'ConfigMap' },
  secret: { icon: REFERENCE_ICONS.Secret, word: 'Secret' },
  persistentVolumeClaim: { icon: REFERENCE_ICONS.PersistentVolumeClaim, word: 'PVC', name: 'PersistentVolumeClaim' },
  emptyDir: { icon: 'folder', word: 'EmptyDir' },
  hostPath: { icon: 'folder-tree', word: 'HostPath' },
  projected: { icon: 'layers', word: 'Projected' },
  downwardAPI: { icon: 'arrow-down-to-line', word: 'DownwardAPI' },
  csi: { icon: 'plug', word: 'CSI', name: 'Container Storage Interface' },
  nfs: { icon: 'network', word: 'NFS', name: 'Network File System' },
  ephemeral: { icon: 'hourglass', word: 'Ephemeral', name: 'Generic ephemeral volume' },
};

const ACRONYMS = /\b(api|url|uri|ip|id|uid|dns|tls|ttl|cpu|http|https|cidr|os|sa)\b/gi;

/** A field name said as a person says it: `awsElasticBlockStore` is "Aws elastic block store" (the mock's `sentenceOf`). */
function sentenceOf(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(' ')
    .map((word) => (/^[A-Z]{2,}$/.test(word) ? word : word.toLowerCase()))
    .join(' ')
    .replace(ACRONYMS, (match) => match.toUpperCase())
    .replace(/^./, (letter) => letter.toUpperCase());
}

/** A volume whose kind the table has no word for says its field as a person does, with the generic storage glyph; one that names no source is a volume. */
const markOf = (volume: VolumeSpec): VolumeMark => (volume.kind === undefined ? { icon: 'database', word: 'Volume' } : (MARKS[volume.kind] ?? { icon: 'database', word: sentenceOf(volume.kind) }));

const own = (source: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const value = source[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
};

/** A value as the object it is, with its fields as they come: anything that is not an object has none. */
const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {});

/** The chip of an object of the cluster that a volume names: its kind's glyph, its name, and where it is. A name the volume does not give is no chip. */
function reference(kind: ReferencedKind, name: string | undefined, namespace: string | undefined, key: string = kind): readonly VolumeSource[] {
  return name === undefined ? [] : [{ key: `${key}:${name}`, icon: REFERENCE_ICONS[kind], text: name, mono: false, ref: { kind, name, namespace }, tip: `${kind} ${name}` }];
}

const plain = (key: string, icon: IconName, text: string, tip?: string): VolumeSource => ({ key, icon, text, mono: false, tip });

/** The chips of what one source of a projected volume names. */
function projectedSource(entry: unknown, namespace: string | undefined, account: string | undefined): readonly VolumeSource[] {
  const item = fieldsOf(entry);
  if ('serviceAccountToken' in item) {
    const audience = own(fieldsOf(item.serviceAccountToken), 'audience');
    const tip = [account === undefined ? undefined : `ServiceAccount ${account}`, audience === undefined ? undefined : `Audience ${audience}`].filter((part) => part !== undefined).join(' · ');
    return [{ key: 'serviceAccountToken', icon: 'shield-check', text: 'Service account token', mono: false, ref: account === undefined ? undefined : { kind: 'ServiceAccount', name: account, namespace }, tip: tip === '' ? undefined : tip }];
  }

  if ('configMap' in item) {
    return reference('ConfigMap', own(fieldsOf(item.configMap), 'name'), namespace);
  }

  if ('secret' in item) {
    return reference('Secret', own(fieldsOf(item.secret), 'name'), namespace);
  }

  if ('downwardAPI' in item) {
    return [plain('downwardAPI', 'box', 'Pod fields')];
  }

  if ('clusterTrustBundle' in item) {
    const bundle = fieldsOf(item.clusterTrustBundle);
    return [plain('clusterTrustBundle', 'shield', own(bundle, 'name') ?? own(bundle, 'signerName') ?? 'Trust bundle')];
  }

  return [plain('other', 'layers', 'Other')];
}

/** What the source of a volume names: the object it reads, the disk or the memory it lives on, the path or the server it reaches. */
function sourcesOf(volume: VolumeSpec, namespace: string | undefined, account: string | undefined): readonly VolumeSource[] {
  const { source } = volume;
  switch (volume.kind) {
    case 'configMap':
      return reference('ConfigMap', own(source, 'name'), namespace);
    case 'secret':
      return reference('Secret', own(source, 'secretName'), namespace);
    case 'persistentVolumeClaim':
      return reference('PersistentVolumeClaim', own(source, 'claimName'), namespace);
    case 'emptyDir': {
      const limit = quantityOf(own(source, 'sizeLimit'));
      const size = limit === undefined ? undefined : bytesText(limit);
      return [
        own(source, 'medium') === 'Memory' ? plain('medium', 'cpu', 'Memory') : plain('medium', 'hard-drive', 'Node disk'),
        ...(size === undefined ? [] : [plain('limit', 'ruler', `${size} limit`)]),
      ];
    }

    case 'hostPath': {
      const path = own(source, 'path');
      const type = own(source, 'type');
      return path === undefined ? [] : [{ key: 'path', icon: 'server', text: path, mono: true, tip: type === undefined ? undefined : `Type ${type}` }];
    }

    case 'downwardAPI':
      return [plain('downwardAPI', 'box', 'Pod fields')];
    case 'projected': {
      const entries: readonly unknown[] = Array.isArray(source.sources) ? source.sources : [];
      const chips = entries.flatMap((entry) => projectedSource(entry, namespace, account));
      // Two sources of one kind that name the same thing are one chip.
      return chips.filter((chip, index) => chips.findIndex((other) => other.key === chip.key) === index);
    }

    case 'csi': {
      const driver = own(source, 'driver');
      return driver === undefined ? [] : [{ key: 'driver', icon: 'plug', text: driver, mono: true, tip: `CSI driver ${driver}` }];
    }

    case 'nfs': {
      const server = own(source, 'server');
      const path = own(source, 'path');
      return server === undefined || path === undefined ? [] : [{ key: 'share', icon: 'network', text: `${server}:${path}`, mono: true }];
    }

    case 'ephemeral': {
      const claim = fieldsOf(fieldsOf(source.volumeClaimTemplate).spec);
      const requested = quantityOf(own(fieldsOf(fieldsOf(claim.resources).requests), 'storage'));
      const size = requested === undefined ? undefined : bytesText(requested);
      const chips = [...(size === undefined ? [] : [plain('size', 'hard-drive', size)]), ...reference('StorageClass', own(claim, 'storageClassName'), undefined)];
      return chips.length === 0 ? [plain('claim', 'hard-drive-download', 'Claim for each Pod')] : chips;
    }

    default:
      return [];
  }
}

/** Where each container mounts a volume: regular and debug containers first, init containers last, as the mock lists them. */
function mountsOf(spec: PodSpecDetail, volume: string): readonly VolumeMountLine[] {
  const { containers = [], initContainers = [], ephemeralContainers = [] } = spec;
  const listed: ReadonlyArray<readonly [ContainerKind, readonly ContainerSpec[]]> = [['regular', containers], ['ephemeral', ephemeralContainers], ['init', initContainers]];
  return listed.flatMap(([kind, specs]) =>
    specs.flatMap((container) => container.mounts.filter((mount) => mount.name === volume).map((mount) => ({ container: container.name, kind, path: mount.mountPath, readOnly: mount.readOnly }))),
  );
}

/** The name every generated token volume has (`kube-api-access-c2ht5`). The name alone does not make a volume the generated one: see `isTokenVolume`. */
const TOKEN_VOLUME = /^kube-api-access-/;

/**
 * The token volume every Pod gets from its service account: a projected volume with that name that carries the account's token. It says nothing about this Pod, so it is not listed. A volume
 * that only has the name (a ConfigMap a person called `kube-api-access-settings`) is one of the Pod's own, and is listed with its mounts.
 */
const isTokenVolume = (volume: VolumeSpec): boolean =>
  TOKEN_VOLUME.test(volume.name) && volume.kind === 'projected' && Array.isArray(volume.source.sources) && volume.source.sources.some((entry) => 'serviceAccountToken' in fieldsOf(entry));

/** The rows of the Volumes table. `namespace` is where the objects the volumes name live: the template's own. */
export function volumesModel(spec: PodSpecDetail, namespace: string | undefined): VolumesModel {
  const containers = (spec.containers?.length ?? 0) + (spec.initContainers?.length ?? 0) + (spec.ephemeralContainers?.length ?? 0) > 1;
  const rows = spec.volumes
    .filter((volume) => !isTokenVolume(volume))
    .flatMap((volume): readonly VolumeRow[] => {
      const mark = markOf(volume);
      const sources = sourcesOf(volume, namespace, spec.serviceAccountName);
      const mounts = mountsOf(spec, volume.name);
      if (mounts.length === 0) {
        return [{ key: volume.name, volume: volume.name, first: true, mark, sources, mount: undefined }];
      }

      return mounts.map((mount, index) => ({ key: `${volume.name}#${mount.kind}:${mount.container}:${mount.path}`, volume: volume.name, first: index === 0, mark, sources, mount }));
    });
  return { rows, containers };
}
