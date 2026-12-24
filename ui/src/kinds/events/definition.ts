import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, refCell, statusCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { eventOverview } from './detail';
import { eventRecord, eventRow, eventRows, eventSearchText, type EventRow } from './row';

// The core Event definition, as the mock's printer has it (MOCK k8s-resource-definitions.js `k8s:/events`) and kubectl lists it (`get events`: LAST SEEN, TYPE, REASON, OBJECT, MESSAGE; COUNT wide):
// newest first. The core list holds the Events of both APIs: what is written through events.k8s.io is read here with its `eventTime` and `series`.

const identity = { group: '', version: 'v1', resource: 'events' } as const;

export const eventDefinition: KindDefinition<EventRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Event',
  shortNames: ['ev'],
  namespaced: true,
  nouns: { one: 'Event', other: 'Events' },
  page: 'events',
  tile: { icon: 'activity', tone: 'blue' },
  model: { row: eventRow, rows: eventRows, searchText: eventSearchText, record: eventRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('lastSeen', 'Last seen', 'fixed', 88, 'left', 'time'),
    column('type', 'Type', 'fixed', 104, 'left', 'text'),
    column('reason', 'Reason', 'fixed', 132, 'left', 'text'),
    column('object', 'Object', 'fixed', 176, 'left', 'text'),
    // The count stands before the message, so that a long message is what a narrow window cuts. Object and message are fixed: left to take what is left, the table gives them too little to read.
    column('count', 'Count', 'fixed', 72, 'right', 'number'),
    column('message', 'Message', 'fixed', 280, 'left', 'text'),
    column('firstSeen', 'First seen', 'fixed', 88, 'left', 'time', { defaultHidden: true }),
    column('source', 'Source', 'flex', 120, 'left', 'text', { defaultHidden: true }),
  ],
  list: {
    defaultSort: { id: 'lastSeen', direction: 'desc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(eventRecord, [
      {
        id: 'type',
        label: 'Type',
        visual: { icon: 'activity', tone: 'purple' },
        description: 'Match the type of the Event.',
        kind: 'choice',
        options: [
          { value: 'Warning', label: 'Warning', visual: { role: 'attention' } },
          { value: 'Normal', label: 'Normal', visual: { role: 'info' } },
        ],
        paths: ['/type'],
        read: ({ type }) => type,
      },
    ], { pinned: ['type'] }),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'lastSeen',
      sortValue: (row) => row.lastSeen,
      display: ({ lastSeen }) => ageCell(lastSeen, 'The Event states no time.'),
    },
    {
      id: 'type',
      sortValue: (row) => row.type,
      display: ({ status }) => statusCell(status, 'The Event states no type.'),
    },
    {
      id: 'reason',
      sortValue: (row) => row.reason,
      display: ({ reason }) => textCell(reason, 'The Event states no reason.'),
    },
    {
      id: 'object',
      sortValue: (row) => row.object,
      display: ({ involved, object, builtin }, resolve) => refCell(involved, object, 'The Event names no object.', builtin ? resolve : undefined),
    },
    {
      id: 'count',
      sortValue: (row) => row.count,
      display: ({ count }) => countCell(count, 'The Event states no count.'),
    },
    {
      id: 'message',
      sortValue: (row) => row.message,
      display: ({ message }) => textCell(message, 'The Event has no message.'),
    },
    {
      id: 'firstSeen',
      sortValue: (row) => row.firstSeen,
      display: ({ firstSeen }) => ageCell(firstSeen, 'The Event states no time.'),
    },
    {
      id: 'source',
      sortValue: (row) => row.source,
      display: ({ source }) => textCell(source, 'The Event names no source.'),
    },
  ],
  // The page of one Event (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'event',
    identity: ['namespace', 'name'],
    overview: eventOverview,
    hostDelete: true,
  },
};
