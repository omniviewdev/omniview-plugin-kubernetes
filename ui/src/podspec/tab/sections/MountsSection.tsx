import { Chip, DataTable, Icon, SectionCard, tip, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';


import { MountPathCell, VolumeSourceCell, VolumeTypeCell } from '../../cells';
import { sourceRun } from '../../measure';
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

const pathText = (row: MountRow): string => `${row.row.mount?.path ?? ''}${row.row.mount?.subPath === undefined ? '' : ` \u203a ${row.row.mount.subPath}`}`;

const columnsOf = (resolve: Resolve): ReadonlyArray<DataTableColumn<MountRow>> => [
  {
    id: 'path',
    header: 'Path',
    fit: 'flex',
    text: (row) => [{ text: pathText(row), font: 'mono' }],
    keepEnd: () => 20,
    cell: (row) => (
      <div className={styles.mountPath} data-mount={row.row.mount?.path}>
        <MountPathCell row={row.row} />
        {row.marks.map((mark) => (
          <Mark key={mark.id} mark={mark} />
        ))}
      </div>
    ),
  },
  { id: 'type', header: 'Type', fit: 'fixed', width: 120, cell: (row) => <VolumeTypeCell row={row.row} /> },
  { id: 'source', header: 'Source', fit: 'flex', text: (row) => [sourceRun(row.row)], cell: (row) => <VolumeSourceCell row={row.row} resolve={resolve} /> },
  { id: 'access', header: 'Access', fit: 'fixed', width: 168, cell: (row) => <Access access={row.access} /> },
];

/** What a container mounts, a row for each path in the order of the paths: what it is of, and whether it can be written. The same volumes and cells as the Overview's table of volumes. Nothing for a container that mounts none. */
export function MountsSection({ model, resolve }: { readonly model: MountsModel; readonly resolve: Resolve }) {
  const columns = useMemo(() => columnsOf(resolve), [resolve]);
  if (model.rows.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Mounts" level={3} meta={String(model.rows.length)}>
      <DataTable label="Mounts" rows={model.rows} getRowKey={(row) => row.key} columns={columns} maxHeight={360} />
    </SectionCard>
  );
}
