import { AccessChip, Chip, Icon, MiddleEllipsis, PathTree, SectionCard, tip, type PathTreeColumn } from '@omniviewdev/kit';

import type { Resolve } from '../../../kinds/definition';
import { VolumeSourceCell, VolumeTypeCell } from '../../cells';
import type { MountAccess, MountMark, MountRow, MountsModel } from '../../mounts';
import type { ReadSecret } from '../../reveal';

import { MountFiles, type FileCovering } from './MountFiles';
import styles from './sections.module.css';
import { useRefusedSecrets } from './useRefusedSecrets';

/** What a mount says of itself in the facts at the end of its line, each a column of the tree: what the volume is of, and whether it can be written. The same two facts, in the same words, as the Overview's table of volumes. */
const COLUMNS: readonly PathTreeColumn[] = [
  { id: 'source', label: 'Source' },
  { id: 'access', label: 'Access' },
];

/** How a mount is opened, as the Overview's table of volumes says it: the kit's access chip. A device is no mount: it is a path the container is given the device at. */
function Access({ access }: { readonly access: MountAccess }) {
  return access === 'device' ? (
    <Chip size="small" icon="hard-drive">
      Device
    </Chip>
  ) : (
    <AccessChip mode={access} />
  );
}

/** A mark of a mount: a warning for what the platform does not do as a person may expect, a lock for what is read-only below. */
function Mark({ mark }: { readonly mark: MountMark }) {
  return (
    <span className={mark.tone === 'warning' ? styles.markWarning : styles.restart} role="img" aria-label={mark.label} {...tip(mark.label)}>
      <Icon name={mark.tone === 'warning' ? 'triangle-alert' : 'lock'} size={12} />
    </span>
  );
}

/**
 * What stands after the name of a mount: the kind of volume it is of, as the Overview's table says it, the path inside the volume that is mounted as a quiet suffix, and the marks of what the platform does not do as a person may expect. The box says the path of its
 * line, so that a line is found by it.
 */
function Type({ row }: { readonly row: MountRow }) {
  const { mount } = row.row;
  return (
    <span className={styles.mountType} data-mount={mount?.path}>
      <VolumeTypeCell row={row.row} />
      {mount?.subPath === undefined ? null : (
        <span className={styles.subPath} {...tip(`Sub path ${mount.subPath}`)}>
          <span aria-hidden="true">{'\u203a '}</span>
          <span className={styles.hidden}>sub path </span>
          {mount.subPath}
        </span>
      )}
      {row.marks.map((mark) => (
        <Mark key={mark.id} mark={mark} />
      ))}
    </span>
  );
}

/** What the volume of a mount is of, as the Overview's table says it, in a box that keeps to a width: a name that is longer is cut in the middle, so that the name of the path keeps its room. */
function Source({ row, resolve }: { readonly row: MountRow; readonly resolve: Resolve }) {
  return (
    <span className={styles.mountSource}>
      <VolumeSourceCell row={row.row} resolve={resolve} />
    </span>
  );
}

/** The line of a mount whose path a tree cannot say: the line of the tree without its nesting, with the same parts in the same order. */
function Line({ row, path, resolve }: { readonly row: MountRow; readonly path: string; readonly resolve: Resolve }) {
  return (
    <li className={styles.mountLine}>
      <span className={styles.mountPath}>
        <MiddleEllipsis path>{path}</MiddleEllipsis>
      </span>
      <Type row={row} />
      <Source row={row} resolve={resolve} />
      <span className={styles.mountAccess}>
        <Access access={row.access} />
      </span>
    </li>
  );
}

type Mounted = { readonly row: MountRow; readonly path: string };

/** Whether another mount stands under the path of this one: a line that opens to its files would hide it. */
const hasMountsUnder = (mounts: readonly Mounted[], path: string): boolean => mounts.some((other) => other.path !== path && other.path.startsWith(path.endsWith('/') ? path : `${path}/`));

/**
 * What a container mounts, as a tree of the paths like the file system it is: a line for each segment of each path, nested, in the order of the paths. After the name of a line the kind of volume, and at the end of it, in columns that line up down the whole
 * tree, what it is of and whether it can be written: the same volumes and cells as the Overview's table of volumes. A mount of a volume of an API object opens to its files and what is in them (`MountFiles`): the keys of a ConfigMap with their text, the keys of a
 * Secret covered until a person asks for one, the fields of the Pod a downward API volume writes. A mount that has mounts under it has no files to open: opening it would hide the mounts under it. A tree holds absolute paths with slashes and says every path as one
 * (it would say `/C:\data` of the path `C:\data` of a Windows container, which the API accepts), so a container with a path that is not one has a line for each path, in the same order, as it was written: with one such path a tree would say the others differently from the
 * way they are said in the lines. Nothing for a container that mounts none.
 */
export function MountsSection({
  model,
  resolve,
  namespace,
  container,
  readSecret,
}: {
  readonly model: MountsModel;
  readonly resolve: Resolve;
  /** Where the objects the volumes name live. */
  readonly namespace: string | undefined;
  /** The container the mounts are of: a part of what a revealed value was read for. */
  readonly container: string;
  /** What reads a Secret's key when Reveal is pressed. Absent: a Secret's key is the mask and its size. */
  readonly readSecret?: ReadSecret | undefined;
}) {
  const { refused, onRefused } = useRefusedSecrets();
  const mounts = model.rows.flatMap((row): readonly Mounted[] => (row.row.mount === undefined ? [] : [{ row, path: row.row.mount.path }]));
  if (mounts.length === 0) {
    return null;
  }

  const covering: FileCovering = { container, readSecret, refused, onRefused };
  return (
    <SectionCard title="Mounts" level={3} count={mounts.length}>
      {mounts.every(({ path }) => path.startsWith('/')) ? (
        <div className={styles.mountTree}>
          <PathTree
            label="Mounts"
            columns={COLUMNS}
            rows={mounts.map(({ row, path }) => ({
              path,
              icon: row.files?.length === 1 && row.files[0]?.path === undefined ? 'file-text' as const : 'hard-drive' as const,
              cells: {
                source: (
                  <div className={styles.mountFacts}>
                    <Type row={row} />
                    <Source row={row} resolve={resolve} />
                  </div>
                ),
                access: <Access access={row.access} />,
              },
              ...(row.row.volume === '' ? {} : { tip: `Volume ${row.row.volume}` }),
              ...(row.files === undefined || row.files.length === 0 || hasMountsUnder(mounts, path) ? {} : { details: <MountFiles files={row.files} resolve={resolve} namespace={namespace} covering={covering} /> }),
            }))}
          />
        </div>
      ) : (
        <ul className={styles.mountLines} aria-label="Mounts">
          {mounts.map(({ row, path }) => (
            <Line key={row.key} row={row} path={path} resolve={resolve} />
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
