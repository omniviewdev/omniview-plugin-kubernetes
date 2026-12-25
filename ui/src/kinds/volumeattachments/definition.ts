import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, flagCell, refCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { volumeAttachmentOverview } from './detail';
import { volumeAttachmentRecord, volumeAttachmentRow, volumeAttachmentRows, volumeAttachmentSearchText, type VolumeAttachmentRow } from './row';

// The VolumeAttachment definition, as the mock's `PRINTER.VolumeAttachment` has it and kubectl lists it: after the name, Attacher, PV, Node, Attached and Age; Attach error in the chooser.

const identity = { group: 'storage.k8s.io', version: 'v1', resource: 'volumeattachments' } as const;

export const volumeAttachmentDefinition: KindDefinition<VolumeAttachmentRow> = {
  identity,
  type: typeOf(identity),
  kind: 'VolumeAttachment',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'VolumeAttachment', other: 'VolumeAttachments' },
  page: 'volumeattachments',
  tile: { icon: 'link', tone: 'blue' },
  model: { row: volumeAttachmentRow, rows: volumeAttachmentRows, searchText: volumeAttachmentSearchText, record: volumeAttachmentRecord },
  reads: ['/spec/attacher', '/spec/source/persistentVolumeName', '/spec/nodeName', '/status/attached', '/status/attachError/message', '/status/detachError/message'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // Set widths: the table has no text to measure for them, and left to take what is left they shrink to their headers.
    column('attacher', 'Attacher', 'fixed', 160, 'left', 'text'),
    column('volume', 'PV', 'fixed', 200, 'left', 'text'),
    column('node', 'Node', 'fixed', 180, 'left', 'text'),
    column('attached', 'Attached', 'fixed', 88, 'left', 'text'),
    column('attachError', 'Attach error', 'flex', 144, 'left', 'text', { defaultHidden: true }),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(volumeAttachmentRecord, [
      {
        id: 'node',
        label: 'Node',
        visual: { icon: 'server', tone: 'blue' },
        description: 'Match the exact name of the Node the volume is attached to.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/spec/nodeName'],
        read: ({ node }) => node,
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'attacher', sortValue: (row) => row.attacher, display: ({ attacher }) => textCell(attacher, 'The attachment names no attacher.') },
    {
      id: 'volume',
      sortValue: (row) => row.volume,
      display: ({ volume }, resolve) => refCell(volume === undefined ? undefined : { kind: 'PersistentVolume', name: volume }, volume, 'The attachment names no PersistentVolume.', resolve),
    },
    {
      id: 'node',
      sortValue: (row) => row.node,
      display: ({ node }, resolve) => refCell(node === undefined ? undefined : { kind: 'Node', name: node }, node, 'The attachment names no Node.', resolve),
    },
    { id: 'attached', sortValue: (row) => (row.attached === undefined ? undefined : row.attached ? 'Yes' : 'No'), display: ({ attached }) => flagCell(attached, 'The attacher has not reported.') },
    { id: 'attachError', sortValue: (row) => row.attachError, display: ({ attachError }) => textCell(attachError, 'The attacher reports no error.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The VolumeAttachment has no creation time.') },
  ],
  detail: {
    page: 'volumeattachment',
    identity: ['name'],
    overview: volumeAttachmentOverview,
    readOnly: () => 'The cluster writes a VolumeAttachment, so it is read-only.',
    hostDelete: true,
  },
};
