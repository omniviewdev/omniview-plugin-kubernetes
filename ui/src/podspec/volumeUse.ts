import { entriesOf, entryIdOf } from './containers';
import type { PodSpecDetail } from './object';
import { volumesModel, type VolumeMark } from './volumes';

// The volumes of a Pod by the containers that mount them: where each container mounts a volume and whether it can write there. It is for a Pod whose containers share volumes; where one container alone mounts any, its own Mounts say it all, so there is nothing to
// say here. The rows are the table of volumes of the Overview (`volumes.ts`), which does not list the token volume every Pod has. Pure and time-free.

/** One place a container mounts a volume. */
export type VolumeUse = {
  readonly path: string;
  /** The path inside the volume that is mounted instead of its root. */
  readonly subPath?: string | undefined;
  /** Whether the mount is read-only: its own say, the kind of volume it is of, or the source's own. */
  readonly readOnly: boolean;
};

export type VolumeUseModel = {
  /** Each volume the Pod declares, in its order, with the glyph and the word of its kind, whether anything mounts it or not. */
  readonly volumes: ReadonlyArray<{ readonly name: string; readonly mark: VolumeMark }>;
  /** The containers that mount a volume, by the id of their entry in the tab, in the order of its list. */
  readonly containers: readonly string[];
  /** Where each container mounts each volume, by the name of the volume and then the id of the container's entry, in the order of the container's mounts. */
  readonly uses: ReadonlyMap<string, ReadonlyMap<string, readonly VolumeUse[]>>;
};

/** The volumes of a spec by the containers that mount them, or nothing when fewer than two containers mount a volume. `namespace` is where the objects the volumes name are. */
export function volumeUseOf(spec: PodSpecDetail, namespace: string | undefined): VolumeUseModel | undefined {
  const volumes = new Map<string, VolumeMark>();
  const uses = new Map<string, Map<string, VolumeUse[]>>();
  const mounting = new Set<string>();
  for (const { volume, mark, mount } of volumesModel(spec, namespace).rows) {
    volumes.set(volume, mark);
    if (mount !== undefined) {
      const id = entryIdOf(mount.kind, mount.container);
      const places = uses.get(volume) ?? new Map<string, VolumeUse[]>();
      places.set(id, [...(places.get(id) ?? []), { path: mount.path, subPath: mount.subPath, readOnly: mount.readOnly }]);
      uses.set(volume, places);
      mounting.add(id);
    }
  }

  const containers = entriesOf(spec)
    .map(({ id }) => id)
    .filter((id) => mounting.has(id));
  return containers.length < 2 ? undefined : { volumes: [...volumes].map(([name, mark]) => ({ name, mark })), containers, uses };
}
