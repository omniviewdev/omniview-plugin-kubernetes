import type { IconName } from '@omniviewdev/kit';

import { configMapDefinition } from '../kinds/configmaps/definition';
import { typeKeyOf } from '../kinds/definition';
import type { ObjectRef } from '../kinds/detail/overview';
import { persistentVolumeClaimDefinition } from '../kinds/persistentvolumeclaims/definition';
import { secretDefinition } from '../kinds/secrets/definition';
import { serviceAccountDefinition } from '../kinds/serviceaccounts/definition';
import { storageClassDefinition } from '../kinds/storageclasses/definition';

import type { ContainerKind } from './containers';
import { CLAIM_TEMPLATE, type ContainerSpec, type PodSpecDetail, type VolumeMount, type VolumeSpec } from './object';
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
 * One thing a volume's source says. A `chip` is something with an identity of its own (an object of the cluster, a driver), drawn as a chip: a link when the plugin has a page for the kind of `ref` (`resolve`
 * says), and plain text when it has none, so no link goes nowhere. A `fact` is a medium, a size or a path: muted text, because a chip is for a thing and a fact is not one.
 */
export type VolumeSource = {
  readonly key: string;
  readonly as: 'chip' | 'fact';
  readonly text: string;
  /** An address, a path or an identifier: the code face. */
  readonly mono: boolean;
  /** A path: it is cut on its segments. */
  readonly path?: boolean | undefined;
  /** The object a chip names, when it names one. */
  readonly ref?: ObjectRef | undefined;
  /** What a chip is, in words ("Secret"): said to a screen reader before its name and at the start of its tip. */
  readonly kind?: string | undefined;
  /** The glyph of a chip, only where the Type column does not already say what it is (a source of a projected volume, a class). */
  readonly icon?: IconName | undefined;
  /** The key of the kind's type in the window's visual store: the glyph a person chose for the kind, before `icon`. */
  readonly type?: string | undefined;
  /** Where the chip gives way when the column is short: in the middle of its name (default), or at its end, for a phrase whose end tells nothing apart. */
  readonly cut?: 'end' | 'middle' | undefined;
  /** More than the words say ("Type Directory", "Audience vault"): the tip. */
  readonly tip?: string | undefined;
};

/** Where one container mounts a volume. */
export type VolumeMountLine = {
  readonly container: string;
  readonly kind: ContainerKind;
  readonly path: string;
  /** The path inside the volume that is mounted. */
  readonly subPath?: string | undefined;
  /** Whether the mount is read-only: its own say, the kind of volume it is of (the contents of an API object cannot be written) or the source's own `readOnly`. */
  readonly readOnly: boolean;
  /** `Bidirectional`: what the container mounts under this path reaches the node. */
  readonly propagation?: string | undefined;
  /** `Enabled` or `IfPossible`: the mounts below this one are read-only too. */
  readonly recursiveReadOnly?: string | undefined;
};

/** One row of the Volumes table: a volume, and one place it is mounted (none, for a volume that nothing mounts). */
export type VolumeRow = {
  /** The volume and the mount: stable while the rest of the template changes, so a live update never remounts the other rows. */
  readonly key: string;
  readonly volume: string;
  /** The first row of a volume says the volume; the rows of its other mounts say only their mount. */
  readonly first: boolean;
  readonly mark: VolumeMark;
  /** The kind of the volume's source (`configMap`, `emptyDir`, ...): what a mount says of it that its word does not. Absent for a volume that names no source. */
  readonly kind?: string | undefined;
  readonly sources: readonly VolumeSource[];
  readonly mount: VolumeMountLine | undefined;
};

export type VolumesModel = {
  readonly rows: readonly VolumeRow[];
  /** How many volumes the rows are of (a volume is one or more rows). */
  readonly count: number;
  /** Whether a mount says which container it is the container's: only when the template has more than one, as the mock lists them. */
  readonly containers: boolean;
};

// The kinds a volume names, by the definition that draws them in the lists and the sidebar. Read when asked, never when the module loads: the definitions are a graph of modules that must not be walked by this one's evaluation.
const DEFINITIONS = {
  ConfigMap: () => configMapDefinition,
  Secret: () => secretDefinition,
  PersistentVolumeClaim: () => persistentVolumeClaimDefinition,
  ServiceAccount: () => serviceAccountDefinition,
  StorageClass: () => storageClassDefinition,
} as const;

type ReferencedKind = keyof typeof DEFINITIONS;

/** The glyph of a kind's tile in the lists and the sidebar, so a Secret is the same key everywhere, and the key of its type in the window's visual store, so it is the one a person chose. */
export function lookOf(kind: ReferencedKind): { readonly icon: IconName; readonly type: string } {
  const definition = DEFINITIONS[kind]();
  return { icon: definition.tile.icon, type: typeKeyOf(definition) };
}

/** What the older built-in kinds of volume are called, as `kubectl describe` spells them. */
const OLD_NAMES: Readonly<Record<string, string>> = {
  awsElasticBlockStore: 'AWSElasticBlockStore',
  azureDisk: 'AzureDisk',
  azureFile: 'AzureFile',
  cephfs: 'CephFS',
  cinder: 'Cinder',
  fc: 'FC',
  flexVolume: 'FlexVolume',
  flocker: 'Flocker',
  gcePersistentDisk: 'GCEPersistentDisk',
  gitRepo: 'GitRepo',
  glusterfs: 'Glusterfs',
  iscsi: 'ISCSI',
  photonPersistentDisk: 'PhotonPersistentDisk',
  portworxVolume: 'PortworxVolume',
  quobyte: 'Quobyte',
  rbd: 'RBD',
  scaleIO: 'ScaleIO',
  storageos: 'StorageOS',
  vsphereVolume: 'VsphereVolume',
};

const ACRONYMS = /\b(api|url|uri|ip|id|uid|dns|tls|ttl|cpu|http|https|cidr|os|sa)\b/gi;

/** A field name said as a person says it: `someNewVolume` is "Some new volume" (the mock's `sentenceOf`). */
function sentenceOf(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(' ')
    .map((word) => (/^[A-Z]{2,}$/.test(word) ? word : word.toLowerCase()))
    .join(' ')
    .replace(ACRONYMS, (match) => match.toUpperCase())
    .replace(/^./, (letter) => letter.toUpperCase());
}

/**
 * The glyph and the word of the kind of a volume. One glyph for one idea, each legible at 12 px, and the glyph of a kind of object is the glyph of its tile. A kind this table has no word for says its field as `kubectl describe`
 * does for the older built-in kinds and as a person does for any other, with the generic storage glyph; one that names no source is a volume.
 */
export function markOf(volume: VolumeSpec): VolumeMark {
  switch (volume.kind) {
    case undefined:
      return { icon: 'database', word: 'Volume' };
    case 'configMap':
      return { icon: lookOf('ConfigMap').icon, word: 'ConfigMap' };
    case 'secret':
      return { icon: lookOf('Secret').icon, word: 'Secret' };
    case 'persistentVolumeClaim':
      return { icon: lookOf('PersistentVolumeClaim').icon, word: 'PVC', name: 'PersistentVolumeClaim' };
    case CLAIM_TEMPLATE:
      return { icon: lookOf('PersistentVolumeClaim').icon, word: 'PVC template', name: 'PersistentVolumeClaim template' };
    case 'emptyDir':
      return { icon: 'folder', word: 'EmptyDir' };
    case 'hostPath':
      return { icon: 'server', word: 'HostPath', name: 'Path on the node' };
    case 'projected':
      return { icon: 'layers', word: 'Projected' };
    case 'downwardAPI':
      return { icon: 'arrow-down-to-line', word: 'DownwardAPI', name: 'Downward API' };
    case 'csi':
      return { icon: 'plug', word: 'CSI', name: 'Container Storage Interface' };
    case 'nfs':
      return { icon: 'network', word: 'NFS', name: 'Network File System' };
    case 'ephemeral':
      return { icon: 'clock', word: 'Ephemeral', name: 'Generic ephemeral volume' };
    case 'image':
      return { icon: 'package', word: 'Image', name: 'Container image' };
    default:
      return { icon: 'database', word: OLD_NAMES[volume.kind] ?? sentenceOf(volume.kind) };
  }
}

/** The text a source holds under a key, or nothing when it holds none or an empty one. */
export const own = (source: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const value = source[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
};

/** A value as the object it is, with its fields as they come: anything that is not an object has none. */
export const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {});

const chip = (key: string, text: string, more: Partial<Omit<VolumeSource, 'key' | 'as' | 'text'>> = {}): VolumeSource => ({ key, as: 'chip', text, mono: false, ...more });
const fact = (key: string, text: string, more: Partial<Omit<VolumeSource, 'key' | 'as' | 'text'>> = {}): VolumeSource => ({ key, as: 'fact', text, mono: false, ...more });

/**
 * The chip of an object of the cluster that a volume names: its name, what it is in words, and where it is. A name the volume does not give is no chip. It has a glyph only where `glyph` says so: the Type column of
 * a volume that is a Secret already says it with the same glyph, and a glyph twice is noise; a source of a projected volume has no column to say it, so it wears its own.
 */
function reference(kind: ReferencedKind, name: string | undefined, namespace: string | undefined, glyph = false, key: string = kind): readonly VolumeSource[] {
  if (name === undefined) {
    return [];
  }

  const { icon, type } = lookOf(kind);
  const group = kind === 'StorageClass' ? 'storage.k8s.io' : '';
  return [chip(`${key}:${name}`, name, { ref: { group, kind, name, namespace }, kind, ...(glyph ? { icon, type } : {}) })];
}

/** The chips and facts of what one source of a projected volume names. */
function projectedSource(entry: unknown, namespace: string | undefined, account: string | undefined): readonly VolumeSource[] {
  const item = fieldsOf(entry);
  if ('serviceAccountToken' in item) {
    const audience = own(fieldsOf(item.serviceAccountToken), 'audience');
    const tip = [`Service account token${account === undefined ? '' : ` for ${account}`}`, audience === undefined ? undefined : `Audience ${audience}`].filter((part) => part !== undefined).join(' · ');
    return [chip('serviceAccountToken', 'Token', { kind: 'Service account', icon: 'shield-check', cut: 'end', ref: account === undefined ? undefined : { group: '', kind: 'ServiceAccount', name: account, namespace }, tip })];
  }

  if ('configMap' in item) {
    return reference('ConfigMap', own(fieldsOf(item.configMap), 'name'), namespace, true);
  }

  if ('secret' in item) {
    return reference('Secret', own(fieldsOf(item.secret), 'name'), namespace, true);
  }

  if ('downwardAPI' in item) {
    return [fact('downwardAPI', 'Pod fields')];
  }

  if ('clusterTrustBundle' in item) {
    const bundle = fieldsOf(item.clusterTrustBundle);
    const name = own(bundle, 'name') ?? own(bundle, 'signerName') ?? 'Trust bundle';
    return [chip(`clusterTrustBundle:${name}`, name, { kind: 'Cluster trust bundle' })];
  }

  return [fact('other', 'Other')];
}

/** What the claim a Pod makes for itself, or a StatefulSet's claim template, asks for: its size (with the access it wants as the tip), and the class it is of. */
function claimSources(claim: Readonly<Record<string, unknown>>): readonly VolumeSource[] {
  const requested = quantityOf(own(fieldsOf(fieldsOf(claim.resources).requests), 'storage'));
  const size = requested === undefined ? undefined : bytesText(requested);
  const modes = Array.isArray(claim.accessModes) ? claim.accessModes.filter((mode): mode is string => typeof mode === 'string') : [];
  return [...(size === undefined ? [] : [fact('size', size, { tip: modes.length === 0 ? undefined : `Access ${modes.join(', ')}` })]), ...reference('StorageClass', own(claim, 'storageClassName'), undefined, true)];
}

/** What the source of a volume names: the object it reads, the disk or the memory it lives on, the path or the server it reaches. */
export function sourcesOf(volume: VolumeSpec, namespace: string | undefined, account: string | undefined): readonly VolumeSource[] {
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
      const medium = own(source, 'medium') === 'Memory' ? 'Memory' : 'Node disk';
      return [fact('medium', size === undefined ? medium : `${medium} · ${size} limit`)];
    }

    case 'hostPath': {
      const path = own(source, 'path');
      const type = own(source, 'type');
      return path === undefined ? [] : [fact('path', path, { mono: true, path: true, tip: type === undefined ? undefined : `Type ${type}` })];
    }

    case 'downwardAPI':
      return [fact('downwardAPI', 'Pod fields')];
    case 'projected': {
      const entries: readonly unknown[] = Array.isArray(source.sources) ? source.sources : [];
      const sources = entries.flatMap((entry) => projectedSource(entry, namespace, account));
      // Two sources that name the same thing are one.
      return sources.filter((one, index) => sources.findIndex((other) => other.key === one.key) === index);
    }

    case 'csi': {
      const driver = own(source, 'driver');
      return driver === undefined ? [] : [chip('driver', driver, { mono: true, kind: 'CSI driver' })];
    }

    case 'nfs': {
      const server = own(source, 'server');
      const path = own(source, 'path');
      return server === undefined || path === undefined ? [] : [fact('share', `${server}:${path}`, { mono: true })];
    }

    case 'image': {
      const reference = own(source, 'reference');
      return reference === undefined ? [] : [fact('image', reference, { mono: true })];
    }

    case 'ephemeral':
      return claimSources(fieldsOf(fieldsOf(source.volumeClaimTemplate).spec));
    case CLAIM_TEMPLATE:
      return claimSources(source);
    default:
      return [];
  }
}

/** The kinds of volume that are mounted read-only whatever the mount says: what an API object holds (a ConfigMap, a Secret, the Pod's own fields, a projection of them) or an image holds can be read and not written. */
const ALWAYS_READ_ONLY: Readonly<Record<string, true>> = { configMap: true, secret: true, downwardAPI: true, projected: true, image: true };

/** Whether a mount of a volume is read-only: the mount says it, or the kind of volume only allows it, or the source says it (a claim, a driver or a share opened `readOnly`). */
export const readOnlyOf = (volume: VolumeSpec, mount: VolumeMount): boolean => mount.readOnly || (volume.kind !== undefined && ALWAYS_READ_ONLY[volume.kind] === true) || volume.source.readOnly === true;

/** Where each container mounts a volume: regular and debug containers first, init containers last, as the mock lists them. */
function mountsOf(spec: PodSpecDetail, volume: VolumeSpec): readonly VolumeMountLine[] {
  const { containers = [], initContainers = [], ephemeralContainers = [] } = spec;
  const listed: ReadonlyArray<readonly [ContainerKind, readonly ContainerSpec[]]> = [['regular', containers], ['ephemeral', ephemeralContainers], ['init', initContainers]];
  return listed.flatMap(([kind, specs]) =>
    specs.flatMap((container) =>
      container.mounts
        .filter((mount) => mount.name === volume.name)
        .map((mount) => ({ container: container.name, kind, path: mount.mountPath, subPath: mount.subPath, readOnly: readOnlyOf(volume, mount), propagation: mount.propagation, recursiveReadOnly: mount.recursiveReadOnly })),
    ),
  );
}

/** The name every generated token volume has (`kube-api-access-c2ht5`). The name alone does not make a volume the generated one: see `isTokenVolume`. */
const TOKEN_VOLUME = /^kube-api-access-/;

/**
 * The token volume every Pod gets from its service account: a projected volume with that name that carries the account's token. It says nothing about this Pod, so it is not listed. A volume
 * that only has the name (a ConfigMap a person called `kube-api-access-settings`) is one of the Pod's own, and is listed with its mounts.
 */
export const isTokenVolume = (volume: VolumeSpec): boolean =>
  TOKEN_VOLUME.test(volume.name) && volume.kind === 'projected' && Array.isArray(volume.source.sources) && volume.source.sources.some((entry) => 'serviceAccountToken' in fieldsOf(entry));

/** The rows of the Volumes table. `namespace` is where the objects the volumes name live: the template's own. */
export function volumesModel(spec: PodSpecDetail, namespace: string | undefined): VolumesModel {
  const containers = (spec.containers?.length ?? 0) + (spec.initContainers?.length ?? 0) + (spec.ephemeralContainers?.length ?? 0) > 1;
  const volumes = spec.volumes.filter((volume) => !isTokenVolume(volume));
  const rows = volumes.flatMap((volume): readonly VolumeRow[] => {
    const mark = markOf(volume);
    const sources = sourcesOf(volume, namespace, spec.serviceAccountName);
    const mounts = mountsOf(spec, volume);
    if (mounts.length === 0) {
      return [{ key: volume.name, volume: volume.name, first: true, mark, kind: volume.kind, sources, mount: undefined }];
    }

    return mounts.map((mount, index) => ({ key: `${volume.name}#${mount.kind}:${mount.container}:${mount.path}`, volume: volume.name, first: index === 0, mark, kind: volume.kind, sources, mount }));
  });
  return { rows, count: volumes.length, containers };
}
