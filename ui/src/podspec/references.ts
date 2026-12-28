import type { EnvFromSource, PodSpecDetail, VolumeSpec } from './object';
import type { ReferencedNames } from './useReferencedObjects';
import { fieldsOf, isTokenVolume, own } from './volumes';

// The ConfigMaps and the Secrets a template reads, which the Containers tab reads from the cluster to say what its variables and its mounts hold: the ones its containers read a variable from, and the ones the volumes its containers mount are made of
// (a volume of a ConfigMap, of a Secret, and the sources of a projected volume). A volume that no container mounts has no line on the tab and the token volume every Pod has is not listed, so neither is read. Pure and time-free.

type Named = ReadonlyArray<readonly ['configMap' | 'secret', string]>;

/** The objects a volume is made of, by kind and name. */
function volumeObjects(volume: VolumeSpec): Named {
  const { source } = volume;
  switch (volume.kind) {
    case 'configMap': {
      const name = own(source, 'name');
      return name === undefined ? [] : [['configMap', name]];
    }

    case 'secret': {
      const name = own(source, 'secretName');
      return name === undefined ? [] : [['secret', name]];
    }

    case 'projected': {
      const sources: readonly unknown[] = Array.isArray(source.sources) ? source.sources : [];
      return sources.flatMap((entry): Named => {
        const item = fieldsOf(entry);
        const configMap = own(fieldsOf(item.configMap), 'name');
        const secret = own(fieldsOf(item.secret), 'name');
        return [...(configMap === undefined ? [] : [['configMap', configMap] as const]), ...(secret === undefined ? [] : [['secret', secret] as const])];
      });
    }

    default:
      return [];
  }
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The name of every ConfigMap and Secret that any container of a template reads a variable from, or that a volume any container mounts is made of, each once, in the order of their names: what the page reads to fill the rows. */
export function objectReferences(spec: PodSpecDetail): ReferencedNames {
  const configMaps = new Set<string>();
  const secrets = new Set<string>();
  const containers = [...(spec.initContainers ?? []), ...(spec.containers ?? []), ...(spec.ephemeralContainers ?? [])];
  const fromEntries = (entries: readonly EnvFromSource[]): void => {
    for (const { ref } of entries) {
      (ref.kind === 'configMap' ? configMaps : secrets).add(ref.name);
    }
  };
  for (const container of containers) {
    fromEntries(container.envFrom);
    for (const { from } of container.env) {
      if (from?.kind === 'configMapKeyRef') {
        configMaps.add(from.name);
      } else if (from?.kind === 'secretKeyRef') {
        secrets.add(from.name);
      }
    }
  }

  const mounted = new Set(containers.flatMap((container) => container.mounts.map((mount) => mount.name)));
  for (const volume of spec.volumes) {
    if (!mounted.has(volume.name) || isTokenVolume(volume)) {
      continue;
    }

    for (const [kind, name] of volumeObjects(volume)) {
      (kind === 'configMap' ? configMaps : secrets).add(name);
    }
  }

  return { configMaps: [...configMaps].sort(byName), secrets: [...secrets].sort(byName) };
}
