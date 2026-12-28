import type { Cell } from '@omniviewdev/kit';
import type { DetailSection, DetailTableColumn, DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../kinds/definition';
import { blank as BLANK, none, stateCell } from '../kinds/display';

import { CONTAINER_KIND_TITLES, type ContainerKind, type ContainerRow } from './containers';
import type { PodSpecModel } from './model';
import type { VolumeRow, VolumeSource, VolumesModel } from './volumes';

// The tables that a template draws, as the sections of an Overview (the contribution contract's `DetailTableSection`, whose cells are the vocabulary `omniview.cell/v1`): its containers, its init and debug containers, and its
// volumes. The Pod's page and the pages of the workloads that make Pods draw them from here, each from its own rows, so they are the same tables wherever they are. What a table says is the model's (`model.ts`); this file decides
// which cell each column has.

/** What a muted word says of a container that is not a regular one, in the tip of its name. */
const CONTAINER_WORDS: Readonly<Partial<Record<ContainerKind, string>>> = { init: 'Init container', ephemeral: 'Debug container' };

// --- the containers ---------------------------------------------------------------------------------------------------------------------------------------------------

const text = (value: string | undefined, reason: string, mono = false, tip?: string): Cell =>
  value === undefined ? none(reason) : { kind: 'text', text: value, ...(mono ? { mono: true as const } : {}), ...(tip === undefined ? {} : { tip }) };

/** What a character takes at the table's type, in px: wide letters, capitals, digits, the narrow ones, the rest. An estimate on the wide side, without a layout. */
const advanceOf = (character: string): number => (/[mwMW]/.test(character) ? 12 : /[A-Z\u2013]/.test(character) ? 8.6 : /[0-9]/.test(character) ? 7.3 : /[ iljtfr.,:;\u00b7-]/.test(character) ? 4.6 : 7.4);

/** The width of a column whose words are short and must be read whole (a state, an amount): its longest text, the insets of the cell and what is drawn beside the words, in px. Never less than its header takes. */
const widthOf = (header: string, texts: ReadonlyArray<string | undefined>, beside = 0): number => {
  const measure = (value: string): number => Array.from(value).reduce((sum, character) => sum + advanceOf(character), 0);
  return Math.ceil(22 + Math.max(measure(header), ...texts.map((value) => (value === undefined ? 0 : measure(value) + beside))));
};

/** The glyph of a state and the gap after it, in px. */
const STATE_GLYPH = 22;

/** The restarts in the table: a last exit whose reason the platform calls Unknown says nothing beside the number, so it is in the tip and in the container's own header. */
const restartsText = (row: ContainerRow): string | undefined => row.restarts?.text.replace(/ \u00b7 Unknown$/, '');

type ContainerWidths = { readonly resources: number; readonly state: number; readonly restarts: number };

const widthsOf = (rows: readonly ContainerRow[]): ContainerWidths => ({
  resources: widthOf('Resources', rows.map((row) => row.resources)),
  state: widthOf('State', rows.map((row) => row.state?.word), STATE_GLYPH),
  restarts: widthOf('Restarts', rows.map(restartsText)),
});

const columnsOfContainers = new Map<string, ReadonlyArray<DetailTableColumn<ContainerRow>>>();

/**
 * The columns of a table of containers. The Ports and Resources columns are drawn only when some row has something to put in them (a column that says nothing in any row is not drawn, as in the mock), and an init or a debug
 * container has no Ready. The ports are chips, whole ones and a `+N` for the rest. The quantities, the states and the restarts are as wide as their longest words, so that none is cut; the image and the ports share what is left. A table of the containers of a template (`status` false) has no State, Ready or Restarts: it runs nothing, so it has nothing to say of
 * them. A table keeps the identity of its columns across renders, so each combination is built once.
 */
function containerColumns(kind: ContainerKind, ports: boolean, resources: boolean, status: boolean, widths: ContainerWidths): ReadonlyArray<DetailTableColumn<ContainerRow>> {
  const id = `${kind}:${String(ports)}:${String(resources)}:${String(status)}:${String(widths.resources)}:${String(widths.state)}:${String(widths.restarts)}`;
  let columns = columnsOfContainers.get(id);
  if (columns === undefined) {
    columns = [
      { id: 'name', header: 'Name', cell: (row) => text(row.name, 'No name', false, CONTAINER_WORDS[row.kind]) },
      { id: 'image', header: 'Image', keepEnd: (row) => row.imageTail, cell: (row) => text(row.image, 'No image', true) },
      ...(ports ? [{ id: 'ports', header: 'Ports', cell: (row: ContainerRow): Cell => (row.ports === undefined ? none('No ports') : { kind: 'tags', items: row.ports.map((port) => ({ text: port })) }) }] : []),
      ...(resources ? [{ id: 'resources', header: 'Resources', width: widths.resources, cell: (row: ContainerRow) => text(row.resources, 'No resources') }] : []),
      ...(status
        ? [
          { id: 'state', header: 'State', width: widths.state, cell: (row: ContainerRow) => stateCell(row.state, 'No state') },
          // A bare Yes or No is a plain word, never a state (design 13 SR2): the bool cell with its own words reads so.
          ...(kind === 'regular' ? [{ id: 'ready', header: 'Ready', width: 56, cell: (row: ContainerRow): Cell => (row.ready === undefined ? none('No readiness') : { kind: 'bool', value: row.ready }) }] : []),
          { id: 'restarts', header: 'Restarts', width: widths.restarts, align: 'end' as const, cell: (row: ContainerRow) => (row.restarts === undefined ? none('No restarts') : text(restartsText(row), 'No restarts', false, row.restarts.tip ?? row.restarts.text)) },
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
    columns: containerColumns(kind, rows.some((row) => row.ports !== undefined), rows.some((row) => row.resources !== undefined), status, widthsOf(rows)),
    rows,
    getRowKey: (row) => row.key,
  };
}

// --- the volumes ------------------------------------------------------------------------------------------------------------------------------------------------------

/** What a volume's source names: a chip for each thing it names (a link when the plugin has a page for its kind) and for each fact it says. */
function sourceCell(row: VolumeRow, resolve: Resolve): Cell {
  if (!row.first) {
    return BLANK;
  }

  if (row.sources.length === 0) {
    return none('No source');
  }

  return {
    kind: 'tags',
    // What a source says beyond its name (the type of a host path, the audience of a token, the access a claim asks for) is a chip of its own, beside it: a chip has no tip to hold it.
    items: row.sources.flatMap((source: VolumeSource) => {
      const to = source.ref === undefined ? undefined : resolve(source.ref);
      return [{ text: source.text, ...(source.icon === undefined ? {} : { icon: source.icon }), ...(to === undefined ? {} : { to }) }, ...(source.tip === undefined ? [] : source.tip.split(' \u00b7 ').map((part) => ({ text: part })))];
    }),
  };
}

/** The mount path and the path inside the volume after it. */
const pathText = (row: VolumeRow): string | undefined => (row.mount === undefined ? undefined : `${row.mount.path}${row.mount.subPath === undefined ? '' : ` \u203a ${row.mount.subPath}`}`);

const columnsOfVolumes = new WeakMap<Resolve, Map<number, ReadonlyArray<DetailTableColumn<VolumeRow>>>>();

/**
 * A row for each place a volume is mounted: a volume that is mounted twice is two rows, the second saying only its mount, so each mount is one line of a container, a path and an access, and a table of one-line rows draws
 * any number of them. The Container column is drawn only when the template has more than one container, and is as wide as the longest of their names
 * (`containerWidth`, 0 for no column): the names are what tells its rows apart.
 */
function volumeColumns(resolve: Resolve, containerWidth: number): ReadonlyArray<DetailTableColumn<VolumeRow>> {
  const byWidth = columnsOfVolumes.get(resolve) ?? new Map<number, ReadonlyArray<DetailTableColumn<VolumeRow>>>();
  columnsOfVolumes.set(resolve, byWidth);
  let kept = byWidth.get(containerWidth);
  if (kept === undefined) {
    kept = [
      // The mark says "the same volume as the row above" without the colour.
      { id: 'name', header: 'Name', cell: (row) => ({ kind: 'text', text: row.first ? row.volume : `\u21b3 ${row.volume}` }) },
      { id: 'type', header: 'Type', width: 120, cell: (row) => (row.first ? { kind: 'tags', items: [{ text: row.mark.word, icon: row.mark.icon }] } : BLANK) },
      { id: 'source', header: 'Source', cell: (row) => sourceCell(row, resolve) },
      ...(containerWidth > 0 ? [{ id: 'container', header: 'Container', width: containerWidth, cell: (row: VolumeRow): Cell => (row.mount === undefined ? BLANK : text(row.mount.container, 'No container', false, CONTAINER_WORDS[row.mount.kind])) }] : []),
      { id: 'path', header: 'Mounted at', keepEnd: () => 20, cell: (row) => (row.mount === undefined ? none('Not mounted') : text(pathText(row), 'Not mounted', true, row.mount.subPath === undefined ? undefined : `Sub path ${row.mount.subPath}`)) },
      { id: 'access', header: 'Access', width: 72, cell: (row) => (row.mount === undefined ? BLANK : { kind: 'tags', items: [{ text: row.mount.readOnly ? 'RO' : 'RW', ...(row.mount.readOnly ? { icon: 'lock' as const } : {}) }] }) },
    ];
    byWidth.set(containerWidth, kept);
  }

  return kept;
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
    columns: volumeColumns(resolve, volumes.containers ? widthOf('Container', volumes.rows.map((row) => row.mount?.container)) : 0),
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
