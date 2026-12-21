import { CellView, MissingValue, type DataTableColumn, type LinkTarget } from '@omniviewdev/kit';
import type { DetailSection, DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import type { ObjectRef } from '../kinds/detail/overview';
import { stateCell } from '../kinds/display';

import {
  ContainerNameCell,
  ImageCell,
  MountAccessCell,
  MountContainerCell,
  MountPathCell,
  ReadyCell,
  Run,
  VolumeNameCell,
  VolumeSourceCell,
  VolumeTypeCell,
} from './cells';
import { CONTAINER_KIND_TITLES, type ContainerKind, type ContainerRow } from './containers';
import { sourceRun } from './measure';
import type { PodSpecModel } from './model';
import type { VolumeRow, VolumesModel } from './volumes';

// The tables that a template draws, as the sections of an Overview (the contribution contract's `DetailTableSection`): its containers, its init and debug containers, and its volumes. The Pod's page and the pages of the
// workloads that make Pods draw them from here, each from its own rows, so they are the same tables wherever they are. What a table says is the model's (`model.ts`); this file decides how it is drawn.

/** Where a reference to another object goes, or undefined when the plugin has no page for its kind: the plugin's one answer, which every page asks. */
export type Resolve = (ref: ObjectRef) => LinkTarget | undefined;

// --- the containers ---------------------------------------------------------------------------------------------------------------------------------------------------

const columnsOfContainers = new Map<string, ReadonlyArray<DataTableColumn<ContainerRow>>>();

/**
 * The columns of a table of containers. The Ports and Resources columns are drawn only when some row has something to put in them (a column that says nothing in any row is not drawn, as in the mock), and an init or a debug
 * container has no Ready. The image keeps what is left of the row (its name and tag stay whole when it is cut) and measures in the code face it is drawn in; the quantities and the states have the widths of their formats, and
 * a longer run is cut with its whole text in the tip. A table of the containers of a template (`status` false) has no State, Ready or Restarts: it runs nothing, so it has nothing to say of them. A table keeps the identity of
 * its columns across renders, so each combination is built once.
 */
function containerColumns(kind: ContainerKind, ports: boolean, resources: boolean, status: boolean): ReadonlyArray<DataTableColumn<ContainerRow>> {
  const id = `${kind}:${String(ports)}:${String(resources)}:${String(status)}`;
  let columns = columnsOfContainers.get(id);
  if (columns === undefined) {
    columns = [
      { id: 'name', header: 'Name', fit: 'id', lead: 22, text: (row) => row.name, cell: (row) => <ContainerNameCell row={row} /> },
      { id: 'image', header: 'Image', fit: 'flex', text: (row) => [{ text: row.image ?? '', font: 'mono' }], keepEnd: (row) => row.imageTail, cell: (row) => <ImageCell row={row} /> },
      ...(ports
        ? [{ id: 'ports', header: 'Ports', fit: 'flex' as const, text: (row: ContainerRow) => [{ text: row.ports ?? '', font: 'mono' as const }], cell: (row: ContainerRow) => <Run text={row.ports} name="No ports" mono /> }]
        : []),
      ...(resources ? [{ id: 'resources', header: 'Resources', fit: 'flex' as const, text: (row: ContainerRow) => row.resources ?? '', cell: (row: ContainerRow) => <Run text={row.resources} name="No resources" /> }] : []),
      ...(status
        ? [
          { id: 'state', header: 'State', fit: 'fixed' as const, width: 116, cell: (row: ContainerRow) => <CellView cell={stateCell(row.state, 'No state')} /> },
          ...(kind === 'regular' ? [{ id: 'ready', header: 'Ready', fit: 'fixed' as const, width: 56, cell: (row: ContainerRow) => <ReadyCell ready={row.ready} /> }] : []),
          {
            id: 'restarts',
            header: 'Restarts',
            fit: 'fixed' as const,
            width: 112,
            align: 'end' as const,
            cell: (row: ContainerRow) => (row.restarts === undefined ? <MissingValue name="No restarts" /> : <Run text={row.restarts.text} name="No restarts" tip={row.restarts.tip ?? row.restarts.text} />),
          },
        ]
        : []),
    ];
    columnsOfContainers.set(id, columns);
  }

  return columns;
}

function containersSection(id: string, title: string, priority: number, kind: ContainerKind, rows: readonly ContainerRow[], status: boolean): DetailTableSection<ContainerRow> {
  return {
    id,
    kind: 'table',
    title,
    count: rows.length,
    priority,
    columns: containerColumns(kind, rows.some((row) => row.ports !== undefined), rows.some((row) => row.resources !== undefined), status),
    rows,
    getRowKey: (row) => row.key,
  };
}

// --- the volumes ------------------------------------------------------------------------------------------------------------------------------------------------------

/** The mount path and the path inside the volume after it, for the measure of the column. */
const pathText = (row: VolumeRow): string => (row.mount === undefined ? '' : `${row.mount.path}${row.mount.subPath === undefined ? '' : ` \u203a ${row.mount.subPath}`}`);

/** The columns of the Volumes table, kept by the plugin's resolver (the cells of the Source column ask it) and by whether the mounts say their container. */
const columnsOfVolumes = new WeakMap<Resolve, readonly [ReadonlyArray<DataTableColumn<VolumeRow>>, ReadonlyArray<DataTableColumn<VolumeRow>>]>();

/**
 * A row for each place a volume is mounted: a volume that is mounted twice is two rows, the second saying only its mount, so each mount is one line of a container, a path and an access, and a table of one-line rows draws
 * any number of them. No column has a sort key: a sort would scatter the rows of a volume. The Container column is drawn only when the template has more than one container, as the mock says its container then. The Source
 * column is as wide as its widest row needs (`sourceRun`: the words, and the room the chips take), and a row that has less room shows what fits and a `+N` chip for the rest.
 */
function volumeColumns(resolve: Resolve, containers: boolean): ReadonlyArray<DataTableColumn<VolumeRow>> {
  let kept = columnsOfVolumes.get(resolve);
  if (kept === undefined) {
    const build = (withContainer: boolean): ReadonlyArray<DataTableColumn<VolumeRow>> => [
      { id: 'name', header: 'Name', fit: 'id', text: (row) => (row.first ? row.volume : `\u21b3 ${row.volume}`), cell: (row) => <VolumeNameCell row={row} /> },
      { id: 'type', header: 'Type', fit: 'fixed', width: 120, cell: (row) => <VolumeTypeCell row={row} /> },
      { id: 'source', header: 'Source', fit: 'flex', text: (row) => [sourceRun(row)], cell: (row) => <VolumeSourceCell row={row} resolve={resolve} /> },
      ...(withContainer ? [{ id: 'container', header: 'Container', fit: 'flex' as const, text: (row: VolumeRow) => row.mount?.container ?? '', cell: (row: VolumeRow) => <MountContainerCell row={row} /> }] : []),
      { id: 'path', header: 'Mounted at', fit: 'flex', text: (row) => [{ text: pathText(row), font: 'mono' }], keepEnd: () => 20, cell: (row) => <MountPathCell row={row} /> },
      { id: 'access', header: 'Access', fit: 'fixed', width: 72, cell: (row) => <MountAccessCell row={row} /> },
    ];
    kept = [build(false), build(true)];
    columnsOfVolumes.set(resolve, kept);
  }

  return kept[containers ? 1 : 0];
}

/**
 * The Volumes section. A rule is drawn above the first row of each volume only where some volume has more than one row: where every volume has one, the rules would be a line between every pair of rows, which no other
 * table has, and say nothing a row does not.
 */
function volumesSection(volumes: VolumesModel, resolve: Resolve): DetailTableSection<VolumeRow> {
  return {
    id: 'volumes',
    kind: 'table',
    title: 'Volumes',
    count: volumes.count,
    priority: 30,
    columns: volumeColumns(resolve, volumes.containers),
    rows: volumes.rows,
    getRowKey: (row) => row.key,
    groupStart: volumes.rows.some((row) => !row.first) ? (row) => row.first : undefined,
  };
}

// --- the sections ---------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The sections of a template that have something to say, in the order of the design (K59: the containers, the init containers, the debug containers, the volumes); a section that has nothing to say is not there. `status` says whether
 * the rows of the containers carry what the platform says of each (a Pod's do, a workload's template does not), which is whether their tables have the State, Ready and Restarts columns. `resolve` is where a reference to another
 * object goes.
 */
export function podSpecSections(model: PodSpecModel, { resolve, status }: { readonly resolve: Resolve; readonly status: boolean }): readonly DetailSection[] {
  const sections: ReadonlyArray<DetailSection | undefined> = [
    model.containers.length === 0 ? undefined : containersSection('containers', CONTAINER_KIND_TITLES.regular, 20, 'regular', model.containers, status),
    model.initContainers.length === 0 ? undefined : containersSection('init-containers', CONTAINER_KIND_TITLES.init, 21, 'init', model.initContainers, status),
    model.debugContainers.length === 0 ? undefined : containersSection('ephemeral-containers', CONTAINER_KIND_TITLES.ephemeral, 22, 'ephemeral', model.debugContainers, status),
    model.volumes.rows.length === 0 ? undefined : volumesSection(model.volumes, resolve),
  ];
  return sections.filter((section): section is DetailSection => section !== undefined);
}
