import { cronJobLogsCommand } from '../../logs/workload/command';
import { workloadPermissionsTab } from '../../rbac/workloadTab';
import { column, typeOf, type KindDefinition, type KindSessionInput, type KindSessions } from '../definition';
import { DELETING, DELETION_PATH, DELETING_CHOICE, deletingOption } from '../leaving';
import { templateReader } from '../detail/template';
import { ageCell, countCell, statusCell, textCell } from '../display';
import { member } from '../object';
import { resourceFilters } from '../resourceFilters';
import { logsRowMenu } from '../rowActions';
import { LOGS_ROW_ACTIONS } from '../rowItems';

import { cronJobOverview } from './detail';
import { cronJobRecord, cronJobRow, cronJobRows, cronJobSearchText, type CronJobRow } from './row';

// The CronJob definition, as the mock's `PRINTER.CronJob` has it (MOCK k8s-resource-definitions.js:762-766; ch17 K60.3): after the name, Schedule, Status, Active, Last schedule and Age. The wide set
// (Suspend, Time zone) and the Columns chooser's (Containers, Images, Concurrency policy, ...) wait for the list page to have them. The state is the mock's: Active, or Suspended when `spec.suspend`
// says so; kubectl prints the boolean. A CronJob's name is not generated (its Jobs' are).

const identity = { group: 'batch', version: 'v1', resource: 'cronjobs' } as const;

const NO_SCHEDULE = 'The CronJob states no schedule.';

const filters = resourceFilters(cronJobRecord, [
  {
    id: 'state',
    label: 'Status',
    aliases: ['State'],
    visual: { icon: 'activity', tone: 'purple' },
    description: 'Match whether the CronJob is active or suspended.',
    kind: 'choice',
    options: [
      { value: 'active', label: 'Active', visual: { role: 'healthy' } },
      { value: 'suspended', label: 'Suspended', visual: { role: 'stopped' } },
      deletingOption,
    ],
    paths: ['/spec/suspend', DELETION_PATH],
    read: ({ status }) => {
      if (status?.word === DELETING) return DELETING_CHOICE;
      if (status?.word === 'Active') return 'active';
      if (status?.word === 'Suspended') return 'suspended';
      return undefined;
    },
  },
  {
    id: 'schedule',
    label: 'Schedule',
    visual: { icon: 'calendar-clock', tone: 'blue' },
    description: 'Match the exact cron expression.',
    kind: 'string',
    suggest: 'observed',
    paths: ['/spec/schedule'],
    read: ({ schedule }) => schedule === '' ? undefined : schedule,
  },
  {
    id: 'concurrency-policy',
    label: 'Concurrency policy',
    description: 'Match the policy for overlapping Job runs.',
    kind: 'choice',
    options: [
      { value: 'Allow', label: 'Allow' },
      { value: 'Forbid', label: 'Forbid' },
      { value: 'Replace', label: 'Replace' },
    ],
    paths: ['/spec/concurrencyPolicy'],
    read: (_, body) => {
      const policy = member(body.spec, 'concurrencyPolicy');
      return policy === 'Allow' || policy === 'Forbid' || policy === 'Replace' ? policy : undefined;
    },
  },
], {
  legacy: {
    active: { field: 'state', value: 'active' },
    suspended: { field: 'state', value: 'suspended' },
  },
});

export const cronJobDefinition: KindDefinition<CronJobRow> = {
  identity,
  type: typeOf(identity),
  kind: 'CronJob',
  shortNames: ['cj'],
  namespaced: true,
  nouns: { one: 'CronJob', other: 'CronJobs' },
  page: 'cronjobs',
  tile: { icon: 'calendar-clock', tone: 'blue' },
  model: { row: cronJobRow, rows: cronJobRows, searchText: cronJobSearchText, record: cronJobRecord },
  reads: ['/spec/schedule', '/spec/suspend', '/spec/concurrencyPolicy', '/status/active', '/status/lastScheduleTime'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('schedule', 'Schedule', 'flex', 72, 'left', 'text'),
    // 107 px holds the longest state word of a CronJob, `Suspended`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 107, 'left', 'text'),
    column('active', 'Active', 'fixed', 59, 'right', 'number'),
    column('lastSchedule', 'Last schedule', 'fixed', 120, 'left', 'time'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    rowMenu: (row) => logsRowMenu(cronJobDefinition, row),
    rowActions: LOGS_ROW_ACTIONS,
    identity: { tail: () => 0 },
    filters,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'schedule',
      sortValue: (row) => row.schedule,
      display: ({ schedule }) => textCell(schedule, NO_SCHEDULE),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, NO_SCHEDULE),
    },
    {
      id: 'active',
      sortValue: (row) => row.active,
      display: ({ active }) => countCell(active, 'The CronJob reports no status yet.'),
    },
    {
      id: 'lastSchedule',
      sortValue: (row) => row.lastScheduleAt,
      display: ({ lastScheduleAt }) =>
        ageCell(lastScheduleAt, 'The CronJob has not run yet.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The CronJob has no creation time.'),
    },
  ],
  // The page of one CronJob (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'cronjob',
    identity: ['namespace', 'name'],
    overview: cronJobOverview,
    podTemplate: templateReader('jobTemplate'),
    secondaryTab: workloadPermissionsTab,
    hostDelete: true,
    useSessions: useCronJobSessions,
  },
};

/** The page's Logs: of the Pods of the Jobs the CronJob controls, as its row's. */
function useCronJobSessions({ panel, record, name, plugin, namespace, scope, route }: KindSessionInput): KindSessions {
  return { commands: { secondary: [cronJobLogsCommand({ panel, record, name, plugin, namespace: namespace ?? '', scope, route, kind: cronJobDefinition })] } };
}
