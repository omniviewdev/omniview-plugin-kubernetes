import { absent, answered, configMapText, keyValue, look, secretMasked, type EnvOrigin, type EnvValue, type ReferencedObjects } from './env';
import type { ContainerSpec, PodSpecDetail, VolumeSpec } from './object';
import { resolveField, resolveResource, type Referent } from './resolve';
import { fieldsOf, own } from './volumes';

// What a volume of an API object holds, file by file, for the mounts of a container to open to: the keys of a ConfigMap with their text, the keys of a Secret (covered: the page holds no value of one), the fields of the Pod that a downward API volume
// writes and what a projected volume gathers from several of them. A mount is the files of its volume or, where it names a path inside the volume (`subPath`), the one file it names. A file says where it comes from as the environment says it of a variable
// (the object and the key, the field, the resource), and its value the way the environment says one (`EnvValue`), through the same helpers, so that what an object gave is said the same way wherever it is said. A volume of anything else holds nothing of the
// API: a directory of the node or of memory, a claim, a share. Pure and time-free.

/** Where a file comes from: an object and its key, a field of the Pod, a resource of a container, or what a projected volume gathers that the page does not read (the token of the account, a bundle of trust). */
export type MountOrigin =
  | Extract<EnvOrigin, { readonly kind: 'object' | 'field' | 'resource' }>
  | { readonly kind: 'token'; readonly audience: string | undefined }
  | { readonly kind: 'bundle'; readonly name: string };

export type MountFile = {
  /** The path of the file under the mount, as the volume names it (the key of a ConfigMap, the path of an item); none for the mount of one file, which is the file. */
  readonly path: string | undefined;
  readonly origin: MountOrigin;
  readonly value: EnvValue;
};

/** What the files of a volume are read against: the objects the page read, and the Pod (or the template of a workload) whose fields a downward API volume writes. */
export type MountReading = { readonly objects: ReferencedObjects; readonly referent: Referent };

type Item = { readonly key: string; readonly path: string };

/** The keys a volume lists and the path each is given: none where it lists none, which is every key of the object. */
function itemsOf(value: unknown): readonly Item[] | undefined {
  const entries: readonly unknown[] = Array.isArray(value) ? value : [];
  const items = entries.flatMap((entry): readonly Item[] => {
    const item = fieldsOf(entry);
    const key = own(item, 'key');
    const path = own(item, 'path');
    return key === undefined || path === undefined ? [] : [{ key, path }];
  });
  return items.length === 0 ? undefined : items;
}

const byPath = (a: MountFile, b: MountFile): number => ((a.path ?? '') < (b.path ?? '') ? -1 : (a.path ?? '') > (b.path ?? '') ? 1 : 0);

/** What a mount keeps of a volume: the files of the volume, or those at and under the path inside it that the mount names. */
type Mount = {
  /** Whether the mount keeps a file of this path in the volume. */
  readonly keeps: (path: string) => boolean;
  /** The path of a kept file as the mount has it: relative to the path the mount names, and none for that path itself. */
  readonly under: (path: string) => string | undefined;
  readonly subPath: string | undefined;
};

function mountOf(subPath: string | undefined): Mount {
  return {
    subPath,
    keeps: (path) => subPath === undefined || path === subPath || path.startsWith(`${subPath}/`),
    under: (path) => (subPath === undefined ? path : path === subPath ? undefined : path.slice(subPath.length + 1)),
  };
}

type Context = { readonly spec: PodSpecDetail; readonly container: ContainerSpec; readonly reading: MountReading; readonly mount: Mount };

/** The files that the keys of one ConfigMap or Secret make, as a volume or a source of a projected volume says them: every key of the object, or those the volume lists at the paths it gives them. */
function objectFiles(object: 'ConfigMap' | 'Secret', name: string, source: Readonly<Record<string, unknown>>, { reading: { objects }, mount }: Context): readonly MountFile[] {
  const optional = source.optional === true;
  const origin = (key: string): MountOrigin => ({ kind: 'object', object, name, key });
  const valueOf = (key: string): EnvValue =>
    object === 'ConfigMap'
      ? keyValue(look(objects.configMaps, name), key, optional, configMapText).value
      : keyValue<number | undefined>(look(objects.secrets, name), key, optional, (size) => secretMasked(objects, name, key, size)).value;
  const items = itemsOf(source.items);
  if (items !== undefined) {
    return items.filter(({ path }) => mount.keeps(path)).map(({ key, path }): MountFile => ({ path: mount.under(path), origin: origin(key), value: valueOf(key) }));
  }

  // A path inside a volume of the whole object is a key of it: the one file.
  if (mount.subPath !== undefined) {
    return [{ path: undefined, origin: origin(mount.subPath), value: valueOf(mount.subPath) }];
  }

  const found = object === 'ConfigMap' ? look(objects.configMaps, name) : look(objects.secrets, name);
  // An object that is not there to be read is said once, with the reason and no key.
  return found.state === 'found' ? [...found.object.keys()].map((key): MountFile => ({ path: key, origin: origin(key), value: valueOf(key) })) : [{ path: undefined, origin: origin(''), value: valueOf('') }];
}

/** The files a downward API volume writes, or a source of a projected volume: a field of the Pod as the Pod answers it, and a resource of a container as the platform divides it. */
function downwardFiles(source: Readonly<Record<string, unknown>>, { spec, container, reading: { referent }, mount }: Context): readonly MountFile[] {
  const entries: readonly unknown[] = Array.isArray(source.items) ? source.items : [];
  return entries.flatMap((entry): readonly MountFile[] => {
    const item = fieldsOf(entry);
    const path = own(item, 'path');
    if (path === undefined || !mount.keeps(path)) {
      return [];
    }

    const fieldPath = own(fieldsOf(item.fieldRef), 'fieldPath');
    if (fieldPath !== undefined) {
      return [{ path: mount.under(path), origin: { kind: 'field', path: fieldPath }, value: answered(resolveField(referent, fieldPath), fieldPath) }];
    }

    const resource = fieldsOf(item.resourceFieldRef);
    const name = own(resource, 'resource');
    return name === undefined
      ? []
      : [{ path: mount.under(path), origin: { kind: 'resource', resource: name }, value: answered(resolveResource(spec, container, { resource: name, containerName: own(resource, 'containerName'), divisor: own(resource, 'divisor') }), name) }];
  });
}

/** The files of each source of a projected volume, in the order of its sources and by path within one. */
function projectedFiles(source: Readonly<Record<string, unknown>>, context: Context): readonly MountFile[] {
  const sources: readonly unknown[] = Array.isArray(source.sources) ? source.sources : [];
  return sources.flatMap((entry): readonly MountFile[] => {
    const item = fieldsOf(entry);
    const configMap = own(fieldsOf(item.configMap), 'name');
    if (configMap !== undefined) {
      return objectFiles('ConfigMap', configMap, fieldsOf(item.configMap), context).toSorted(byPath);
    }

    const secret = own(fieldsOf(item.secret), 'name');
    if (secret !== undefined) {
      return objectFiles('Secret', secret, fieldsOf(item.secret), context).toSorted(byPath);
    }

    if ('downwardAPI' in item) {
      return downwardFiles(fieldsOf(item.downwardAPI), context).toSorted(byPath);
    }

    // What the page does not read: the token the platform signs for the account, and the bundles of trust it gathers.
    const token = fieldsOf(item.serviceAccountToken);
    const tokenPath = own(token, 'path');
    if ('serviceAccountToken' in item && tokenPath !== undefined && context.mount.keeps(tokenPath)) {
      return [{ path: context.mount.under(tokenPath), origin: { kind: 'token', audience: own(token, 'audience') }, value: absent('unread') }];
    }

    const bundle = fieldsOf(item.clusterTrustBundle);
    const bundlePath = own(bundle, 'path');
    return 'clusterTrustBundle' in item && bundlePath !== undefined && context.mount.keeps(bundlePath)
      ? [{ path: context.mount.under(bundlePath), origin: { kind: 'bundle', name: own(bundle, 'name') ?? own(bundle, 'signerName') ?? 'Trust bundle' }, value: absent('unread') }]
      : [];
  });
}

/**
 * The files a mount of a volume holds, or nothing for a volume that holds none of the API's. `subPath` is the path inside the volume the mount names: the file it is, or the files under it. A path that the platform fills in from the container's environment
 * (`subPathExpr`) is not a path the page knows, so it holds nothing here.
 */
export function filesOf(volume: VolumeSpec, subPath: string | undefined, spec: PodSpecDetail, container: ContainerSpec, reading: MountReading): readonly MountFile[] | undefined {
  if (subPath?.includes('$(') === true) {
    return undefined;
  }

  const context: Context = { spec, container, reading, mount: mountOf(subPath) };
  const { source } = volume;
  switch (volume.kind) {
    case 'configMap': {
      const name = own(source, 'name');
      return name === undefined ? [] : objectFiles('ConfigMap', name, source, context).toSorted(byPath);
    }

    case 'secret': {
      const name = own(source, 'secretName');
      return name === undefined ? [] : objectFiles('Secret', name, source, context).toSorted(byPath);
    }

    case 'downwardAPI':
      return downwardFiles(source, context).toSorted(byPath);
    case 'projected':
      return projectedFiles(source, context);
    default:
      return undefined;
  }
}
