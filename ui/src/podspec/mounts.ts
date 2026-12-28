import type { ContainerKind } from './containers';
import { filesOf, type MountFile, type MountReading } from './mountFiles';
import type { ContainerSpec, PodSpecDetail } from './object';
import { markOf, sourcesOf, volumesModel, type VolumeRow } from './volumes';

// The mounts of one container, as the Overview's table of volumes says them (the same model, `volumes.ts`: the kind of each volume, what its source names, whether it is read-only) filtered to the container and sorted by path, with
// what the table does not say of a mount: the root file system, a device, a path inside a volume that is never updated, a propagation that reaches the node, a read-only that is recursive, and the files that a volume of an API object holds (`mountFiles.ts`).

export type MountMark = {
  readonly id: 'static' | 'bidirectional' | 'recursive';
  readonly label: string;
  readonly tone: 'warning' | 'neutral';
};

export type MountAccess = 'read-only' | 'read-write' | 'device';

export type MountRow = {
  readonly key: string;
  /** The row the Overview's cells draw: the volume, its kind, its sources and the one place it is mounted. It always says its volume. */
  readonly row: VolumeRow;
  readonly access: MountAccess;
  readonly marks: readonly MountMark[];
  /** The files the mount holds, for a volume of an API object: its keys and what is in them. None for a volume that holds none of the API's, and for the root file system and a device. */
  readonly files: readonly MountFile[] | undefined;
};

export type MountsModel = { readonly rows: readonly MountRow[] };

/** The kinds of volume whose contents the platform updates in place while a container runs, except where a container mounts one path of it: that mount is made once. */
const UPDATED_IN_PLACE: ReadonlySet<string> = new Set(['configMap', 'secret', 'projected', 'downwardAPI']);

function marksOf(row: VolumeRow): readonly MountMark[] {
  const { mount } = row;
  if (mount === undefined) {
    return [];
  }

  return [
    ...(mount.subPath !== undefined && row.kind !== undefined && UPDATED_IN_PLACE.has(row.kind) ? [{ id: 'static' as const, label: 'Not updated while running', tone: 'warning' as const }] : []),
    ...(mount.propagation === 'Bidirectional' ? [{ id: 'bidirectional' as const, label: 'Bidirectional propagation', tone: 'warning' as const }] : []),
    ...(mount.recursiveReadOnly === 'Enabled' || mount.recursiveReadOnly === 'IfPossible' ? [{ id: 'recursive' as const, label: 'Read-only below', tone: 'neutral' as const }] : []),
  ];
}

/** The root file system of a container that cannot write to it: an image, read-only, at the root. */
function rootRow(container: ContainerSpec, kind: ContainerKind): MountRow {
  return {
    key: 'root',
    access: 'read-only',
    marks: [],
    files: undefined,
    row: {
      key: 'root',
      volume: '',
      first: true,
      mark: { icon: 'package', word: 'Image' },
      sources: [{ key: 'image', as: 'fact', text: 'image', mono: false }],
      mount: { container: container.name, kind, path: '/', readOnly: true },
    },
  };
}

/** The mounts of a container, in the order of their paths, the root file system first. `namespace` is where the objects the volumes name live, and `reading` what the files of a volume are read against. */
export function mountsOf(spec: PodSpecDetail, container: ContainerSpec, kind: ContainerKind, namespace: string | undefined, reading: MountReading): MountsModel {
  const mounted = volumesModel(spec, namespace).rows.filter((row) => row.mount?.container === container.name && row.mount.kind === kind);
  const mounts: readonly MountRow[] = mounted.map((row) => {
    const volume = spec.volumes.find((candidate) => candidate.name === row.volume);
    return {
      key: row.key,
      // A row of a volume mounted more than once says its volume on each: this table is of one container, so each row stands alone.
      row: { ...row, first: true },
      access: row.mount?.readOnly === true ? 'read-only' : 'read-write',
      marks: marksOf(row),
      files: volume === undefined ? undefined : filesOf(volume, row.mount?.subPath, spec, container, reading),
    };
  });
  const devices = container.devices.flatMap((device): MountRow[] => {
    const volume = spec.volumes.find((candidate) => candidate.name === device.name);
    return volume === undefined
      ? []
      : [
        {
          key: `device:${device.name}:${device.devicePath}`,
          access: 'device',
          marks: [],
          files: undefined,
          row: {
            key: `device:${device.name}:${device.devicePath}`,
            volume: volume.name,
            first: true,
            mark: markOf(volume),
            kind: volume.kind,
            sources: sourcesOf(volume, namespace, spec.serviceAccountName),
            mount: { container: container.name, kind, path: device.devicePath, readOnly: false },
          },
        },
      ];
  });
  const everything = [...(container.securityContext?.readOnlyRootFilesystem === true ? [rootRow(container, kind)] : []), ...mounts, ...devices];
  // Paths are compared by their characters, so that a path comes before every path below it.
  return { rows: everything.sort((a, b) => ((a.row.mount?.path ?? '') < (b.row.mount?.path ?? '') ? -1 : 1)) };
}
