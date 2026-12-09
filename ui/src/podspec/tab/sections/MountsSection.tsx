import { Chip, Icon, MiddleEllipsis, PathTree, SectionCard, tip, type PathTreeRow } from '@omniviewdev/kit';

import { VolumeSourceCell, VolumeTypeCell } from '../../cells';
import type { MountAccess, MountMark, MountRow, MountsModel } from '../../mounts';
import type { Resolve } from '../../sections';

import styles from './sections.module.css';

/** What the access of a mount says, as a glyph and its words: a mount that can be written is the plain colour, one that cannot is muted. */
function Access({ access }: { readonly access: MountAccess }) {
  switch (access) {
    case 'read-only':
      return (
        <Chip size="small" tone="muted" icon="lock">
          Read only
        </Chip>
      );
    case 'read-write':
      return (
        <Chip size="small" icon="pencil">
          Read and write
        </Chip>
      );
    case 'device':
      return (
        <Chip size="small" icon="hard-drive">
          Device
        </Chip>
      );
  }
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
 * What is at the end of the line of a mount: the path inside the volume that is mounted, as a quiet suffix, the marks of what the platform does not do as a person may expect, what the volume is of (the sources keep to the width the box gives them) and whether it can be
 * written. The box says the path of its line, so that a line is found by it.
 */
function Trail({ row, resolve }: { readonly row: MountRow; readonly resolve: Resolve }) {
  const { mount } = row.row;
  return (
    <div className={styles.mountTrail} data-mount={mount?.path}>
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
      <span className={styles.mountSources}>
        <VolumeSourceCell row={row.row} resolve={resolve} />
      </span>
      <Access access={row.access} />
    </div>
  );
}

/**
 * The line of a mount whose path a tree cannot say: the line of the tree without its nesting. The kind of volume, the path as it was written, in the code face and giving way in the middle, and at the end of the line what a line of the tree has there: the same
 * cells, so that a mount is said the same way in either.
 */
function Line({ row, path, resolve }: { readonly row: MountRow; readonly path: string; readonly resolve: Resolve }) {
  return (
    <li className={styles.mountLine}>
      <span className={styles.mountLead}>
        <span className={styles.mountKind}>
          <VolumeTypeCell row={row.row} />
        </span>
      </span>
      <span className={styles.mountPath}>
        <MiddleEllipsis path>{path}</MiddleEllipsis>
      </span>
      <span className={styles.mountEnd}>
        <Trail row={row} resolve={resolve} />
      </span>
    </li>
  );
}

/**
 * What a container mounts, as a tree of the paths in the order of the paths: the kind of volume before each path, and at the end of its line what it is of and whether it can be written. The same volumes and cells as the Overview's table of volumes; a directory
 * that two paths share is a line of its own. A tree holds absolute paths with slashes and says every path as one (it would say `/C:\data` of the path `C:\data` of a Windows container, which the API accepts), so a container with a path that is not one has a line
 * for each path, in the same order, as it was written: with one such path a tree would say the others differently from the way they are said in the lines. Nothing for a container that mounts none.
 */
export function MountsSection({ model, resolve }: { readonly model: MountsModel; readonly resolve: Resolve }) {
  const mounts = model.rows.flatMap((row) => (row.row.mount === undefined ? [] : [{ row, path: row.row.mount.path }]));
  if (mounts.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Mounts" level={3} meta={String(mounts.length)}>
      {mounts.every(({ path }) => path.startsWith('/')) ? (
        <PathTree
          label="Mounts"
          rows={mounts.map(({ row, path }): PathTreeRow => ({
            path,
            lead: (
              <span className={styles.mountKind}>
                <VolumeTypeCell row={row.row} />
              </span>
            ),
            trail: <Trail row={row} resolve={resolve} />,
          }))}
        />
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
