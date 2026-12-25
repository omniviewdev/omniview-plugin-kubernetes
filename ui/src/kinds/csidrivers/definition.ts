import { column, GENERIC_TILE, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, flagCell, namesCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { csiDriverOverview } from './detail';
import { csiDriverRecord, csiDriverRow, csiDriverRows, csiDriverSearchText, type CSIDriverRow } from './row';

// The CSIDriver definition, as the mock's `PRINTER.CSIDriver` has it, with the columns the first UI showed: after the name, Attach required, Pod info on mount, Storage capacity, Filesystem group policy, Modes and Age;
// Token requests and Requires republish in the chooser.

const identity = { group: 'storage.k8s.io', version: 'v1', resource: 'csidrivers' } as const;

const word = (value: boolean | undefined): string | undefined => (value === undefined ? undefined : value ? 'Yes' : 'No');
const UNSTATED = 'The driver states nothing of this.';

export const csiDriverDefinition: KindDefinition<CSIDriverRow> = {
  identity,
  type: typeOf(identity),
  kind: 'CSIDriver',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'CSIDriver', other: 'CSIDrivers' },
  page: 'csidrivers',
  // The mock's glyph is Lucide `circuit-board`, which the kit's registry lacks.
  tile: GENERIC_TILE,
  model: { row: csiDriverRow, rows: csiDriverRows, searchText: csiDriverSearchText, record: csiDriverRecord },
  reads: ['/spec/attachRequired', '/spec/podInfoOnMount', '/spec/storageCapacity', '/spec/requiresRepublish', '/spec/fsGroupPolicy', '/spec/volumeLifecycleModes', '/spec/tokenRequests/*/audience'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('attach', 'Attach required', 'fixed', 120, 'left', 'text'),
    column('podInfo', 'Pod info on mount', 'fixed', 136, 'left', 'text'),
    column('storageCapacity', 'Storage capacity', 'fixed', 128, 'left', 'text'),
    column('fsGroup', 'Filesystem group policy', 'fixed', 168, 'left', 'text'),
    column('modes', 'Modes', 'flex', 120, 'left', 'text'),
    column('tokenRequests', 'Token requests', 'fixed', 120, 'right', 'number', { defaultHidden: true }),
    column('republish', 'Requires republish', 'fixed', 136, 'left', 'text', { defaultHidden: true }),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(csiDriverRecord, [
      {
        id: 'attach',
        label: 'Attach required',
        visual: { icon: 'check', tone: 'teal' },
        description: 'Match whether the volumes of the driver are attached to a node first.',
        kind: 'choice',
        options: [
          { value: 'true', label: 'Yes' },
          { value: 'false', label: 'No' },
        ],
        paths: ['/spec/attachRequired'],
        read: ({ attach }) => (attach === undefined ? undefined : String(attach)),
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'attach', sortValue: (row) => word(row.attach), display: ({ attach }) => flagCell(attach, UNSTATED) },
    { id: 'podInfo', sortValue: (row) => word(row.podInfo), display: ({ podInfo }) => flagCell(podInfo, UNSTATED) },
    { id: 'storageCapacity', sortValue: (row) => word(row.storageCapacity), display: ({ storageCapacity }) => flagCell(storageCapacity, UNSTATED) },
    { id: 'fsGroup', sortValue: (row) => row.fsGroup, display: ({ fsGroup }) => textCell(fsGroup, UNSTATED) },
    { id: 'modes', sortValue: (row) => row.modes?.join(', '), display: ({ modes }) => namesCell(modes, 3, UNSTATED) },
    { id: 'tokenRequests', sortValue: (row) => row.tokenRequests, display: ({ tokenRequests }) => countCell(tokenRequests, UNSTATED) },
    { id: 'republish', sortValue: (row) => word(row.republish), display: ({ republish }) => flagCell(republish, UNSTATED) },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The CSIDriver has no creation time.') },
  ],
  detail: {
    page: 'csidriver',
    identity: ['name'],
    overview: csiDriverOverview,
    hostDelete: true,
  },
};
