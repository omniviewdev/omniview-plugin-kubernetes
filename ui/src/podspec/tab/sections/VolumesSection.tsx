import { Matrix, SectionCard, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';

import type { VolumeUse, VolumeUseModel } from '../../volumeUse';

/** One place a container mounts a volume as a mark: a lock where the container can only read and a pencil where it can write, and the words of both with the path (and a path inside the volume) for a screen reader and for the tip. The path is not drawn: a path is as wide as the columns it would make, and the Mounts say it. */
function markOf(use: VolumeUse): MatrixMark {
  return { icon: use.readOnly ? 'lock' : 'pencil', label: `${use.path}, ${use.readOnly ? 'Read only' : 'Read and write'}${use.subPath === undefined ? '' : `, sub path ${use.subPath}`}` };
}

/**
 * The volumes of the Pod, as a matrix of the volumes by the containers that mount one: each pair is a mark for each place the container mounts the volume, or a dash, and a volume that nothing mounts is a row of dashes. A volume has the glyph of its kind beside its
 * name. `containers` says the names of the columns, and which of them the Pod has. The model is there only where two containers mount a volume: for one, its Mounts say it all.
 */
export function VolumesSection({ model, containers }: { readonly model: VolumeUseModel; readonly containers: ReadonlyMap<string, MatrixHeader> }) {
  const rows = model.volumes.map(({ name, mark }): MatrixHeader => ({ id: name, label: name, visual: { fallback: mark.icon } }));
  const columns = [...containers.values()].filter((header) => model.containers.includes(header.id));
  const cell = (row: string, column: string): readonly MatrixMark[] | null => model.uses.get(row)?.get(column)?.map(markOf) ?? null;
  return (
    <SectionCard title="Volumes" count={rows.length} pad>
      <Matrix label="Volumes mounted by each container" corner="Volumes" rows={rows} columns={columns} cell={cell} />
    </SectionCard>
  );
}
