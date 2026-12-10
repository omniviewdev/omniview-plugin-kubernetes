import type { ObjectRef } from '../kinds/detail/overview';

import { entriesOf, entryIdOf } from './containers';
import type { PodSpecDetail } from './object';
import { volumesModel } from './volumes';

// The ConfigMaps and the Secrets that the containers of a Pod read, by container: the variables of the environment an object gives by name or with every key, where a container mounts it (the volume of an object, and a source of a projected volume that is one),
// and the Secrets the Pod pulls its images with, which each of its containers pulls with. What a mount is of comes from the table of volumes (`volumes.ts`), the one place that knows the sources of a volume and which volume is the token every Pod has, which
// is not a thing the Pod reads. Pure and time-free.

/** One way a container reads an object. */
export type ConfigurationUse =
  /** The number of variables it gives by name (`valueFrom`). */
  | { readonly kind: 'env'; readonly variables: number }
  /** Every key of it as a variable, after a prefix; the container starts without it if it is `optional`. */
  | { readonly kind: 'envFrom'; readonly prefix: string | undefined; readonly optional: boolean }
  /** Each place the container mounts a volume of it, in the order of its mounts. */
  | { readonly kind: 'mount'; readonly paths: readonly string[] }
  /** The Pod pulls its images with it: every container pulls with it. */
  | { readonly kind: 'pull' };

/** The kinds of object a container reads for its configuration. */
export type ConfigurationKind = 'ConfigMap' | 'Secret';

export type ConfigurationObject = {
  /** `ConfigMap:<name>` or `Secret:<name>`. */
  readonly id: string;
  readonly ref: ObjectRef & { readonly kind: ConfigurationKind };
  /** What each container does with it, by the id of the container's entry in the tab, with the ways in the order environment, every key, mount, pull. A container that does nothing with it is not in the map. */
  readonly uses: ReadonlyMap<string, readonly ConfigurationUse[]>;
};

export type ConfigurationModel = {
  /** Each ConfigMap, then each Secret, by name. */
  readonly objects: readonly ConfigurationObject[];
  /** The containers that read an object, by the id of their entry, in the order of the list of the tab. */
  readonly containers: readonly string[];
};

/** What is known of an object as the containers are read, before it is put in the order the model says it. */
type Found = {
  readonly ref: ConfigurationObject['ref'];
  readonly env: Map<string, number>;
  readonly envFrom: Map<string, ConfigurationUse[]>;
  readonly mounts: Map<string, string[]>;
  readonly pulls: Set<string>;
};

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** What the containers of a spec read. `namespace` is where the objects the spec names are. */
export function configurationOf(spec: PodSpecDetail, namespace: string | undefined): ConfigurationModel {
  const found = new Map<string, Found>();
  const of = (kind: ConfigurationKind, name: string): Found => {
    const id = `${kind}:${name}`;
    let one = found.get(id);
    if (one === undefined) {
      one = { ref: { group: '', kind, name, namespace }, env: new Map(), envFrom: new Map(), mounts: new Map(), pulls: new Set() };
      found.set(id, one);
    }

    return one;
  };

  const containers = entriesOf(spec);
  for (const { id, container } of containers) {
    for (const { from } of container.env) {
      if (from?.kind === 'configMapKeyRef' || from?.kind === 'secretKeyRef') {
        const env = of(from.kind === 'configMapKeyRef' ? 'ConfigMap' : 'Secret', from.name).env;
        env.set(id, (env.get(id) ?? 0) + 1);
      }
    }

    for (const { prefix, ref } of container.envFrom) {
      const from = of(ref.kind === 'configMap' ? 'ConfigMap' : 'Secret', ref.name).envFrom;
      from.set(id, [...(from.get(id) ?? []), { kind: 'envFrom', prefix, optional: ref.optional === true }]);
    }
  }

  for (const { mount, sources } of volumesModel(spec, namespace).rows) {
    for (const source of sources) {
      if (mount !== undefined && (source.ref?.kind === 'ConfigMap' || source.ref?.kind === 'Secret')) {
        const paths = of(source.ref.kind, source.ref.name).mounts;
        const id = entryIdOf(mount.kind, mount.container);
        paths.set(id, [...(paths.get(id) ?? []), mount.path]);
      }
    }
  }

  for (const name of spec.imagePullSecrets) {
    const pulls = of('Secret', name).pulls;
    for (const { id } of containers) {
      pulls.add(id);
    }
  }

  const objects = [...found.entries()]
    .map(([id, one]): ConfigurationObject => {
      const uses = new Map<string, readonly ConfigurationUse[]>();
      for (const { id: container } of containers) {
        const variables = one.env.get(container);
        const paths = one.mounts.get(container);
        const ways: readonly ConfigurationUse[] = [
          ...(variables === undefined ? [] : [{ kind: 'env' as const, variables }]),
          ...(one.envFrom.get(container) ?? []),
          ...(paths === undefined ? [] : [{ kind: 'mount' as const, paths }]),
          ...(one.pulls.has(container) ? [{ kind: 'pull' as const }] : []),
        ];
        if (ways.length > 0) {
          uses.set(container, ways);
        }
      }

      return { id, ref: one.ref, uses };
    })
    .filter((object) => object.uses.size > 0)
    .sort((a, b) => (a.ref.kind === b.ref.kind ? byName(a.ref.name, b.ref.name) : a.ref.kind === 'ConfigMap' ? -1 : 1));
  return { objects, containers: containers.filter(({ id }) => objects.some((object) => object.uses.has(id))).map(({ id }) => id) };
}
