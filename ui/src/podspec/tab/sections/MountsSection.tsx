import { Chip, Icon, PathTree, SectionCard, tip, type PathTreeRow } from '@omniviewdev/kit';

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
 * What a container mounts, as a tree of the paths in the order of the paths: the kind of volume before each path, and at the end of its line what it is of and whether it can be written. The same volumes and cells as the Overview's table of volumes; a directory
 * that two paths share is a line of its own. Nothing for a container that mounts none.
 */
export function MountsSection({ model, resolve }: { readonly model: MountsModel; readonly resolve: Resolve }) {
  const rows = model.rows.flatMap((row): readonly PathTreeRow[] =>
    row.row.mount === undefined
      ? []
      : [
        {
          path: row.row.mount.path,
          lead: (
            <span className={styles.mountKind}>
              <VolumeTypeCell row={row.row} />
            </span>
          ),
          trail: <Trail row={row} resolve={resolve} />,
        },
      ],
  );
  if (rows.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Mounts" level={3} meta={String(rows.length)}>
      <PathTree label="Mounts" rows={rows} />
    </SectionCard>
  );
}
