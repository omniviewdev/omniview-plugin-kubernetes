import type { Cell } from '@omniviewdev/kit';

import { workloadSessions } from '../../forward/workload';
import { workloadPermissionsTab } from '../../rbac/workloadTab';
import { column, typeOf, type KindDefinition } from '../definition';
import { DELETING, DELETING_CHOICE, deletingOption } from '../leaving';
import { templateReader } from '../detail/template';
import { workloadProblem } from '../detail/workloadProblem';
import { ageCell, mono, none, statusCell } from '../display';
import { count, flag, member, objects } from '../object';
import { resourceFilters } from '../resourceFilters';
import { problemFilter, jobRule } from '../verdicts';
import { logsRowMenu } from '../rowActions';
import { LOGS_ROW_ACTIONS } from '../rowItems';

import { jobOverview, jobPodCounts, jobRunningCounts } from './detail';
import { completionsText, jobRecord, jobRow, jobRows, jobSearchText, type JobRow } from './row';

// The Job definition, as the mock's `PRINTER.Job` has it (MOCK k8s-resource-definitions.js:769-774; ch17 K60.3): after the name, Status, Completions, Duration and Age. The wide set (Images, Owner),
// the Owner facet and the Columns chooser's wait for the list page to have them. A Job's name can be generated (a CronJob's schedule time), so the end of it stays whole when it is cut.

const identity = { group: 'batch', version: 'v1', resource: 'jobs' } as const;

const filters = resourceFilters(jobRecord, [
  {
    id: 'state',
    label: 'Status',
    aliases: ['State'],
    visual: { icon: 'activity', tone: 'purple' },
    description: 'Match the reported state of the Job.',
    kind: 'choice',
    options: [
      { value: 'running', label: 'Running', visual: { role: 'running' } },
      { value: 'complete', label: 'Complete', visual: { role: 'healthy' } },
      { value: 'failed', label: 'Failed', visual: { role: 'error' } },
      { value: 'suspended', label: 'Suspended', visual: { role: 'stopped' } },
      deletingOption,
    ],
    paths: ['/metadata/deletionTimestamp', '/status/conditions/*/type', '/status/conditions/*/status'],
    read: (row) => {
      // The table needs the spec map to exist, but does not use any of its members for State.
      if (jobRecord(row)?.record.coverage.paths.includes('/spec')) return null;
      switch (row.status?.word) {
        case DELETING: return DELETING_CHOICE;
        case 'Running': return 'running';
        case 'Complete': return 'complete';
        case 'Failed': return 'failed';
        case 'Suspended': return 'suspended';
        default: return undefined;
      }
    },
  },
  {
    id: 'completion-mode',
    label: 'Completion mode',
    visual: { icon: 'list-ordered', tone: 'blue' },
    description: 'Match whether the Job assigns an index to each completion.',
    kind: 'choice',
    options: [
      { value: 'NonIndexed', label: 'Non-indexed' },
      { value: 'Indexed', label: 'Indexed' },
    ],
    paths: ['/spec/completionMode'],
    read: (_, body) => {
      const mode = member(body.spec, 'completionMode');
      return mode === 'Indexed' || mode === 'NonIndexed' ? mode : undefined;
    },
  },
  {
    id: 'suspend-request',
    label: 'Suspend request',
    description: 'Match the requested suspension, even before the controller reports it.',
    kind: 'choice',
    options: [
      { value: 'true', label: 'Requested' },
      { value: 'false', label: 'Not requested' },
    ],
    paths: ['/spec/suspend'],
    read: (_, body) => {
      const suspend = flag(member(body.spec, 'suspend'));
      return suspend === undefined ? undefined : String(suspend);
    },
  },
  problemFilter<JobRow>(jobRule, ['/metadata/deletionTimestamp', '/status/conditions/*/type', '/status/conditions/*/status']),
], {
  legacy: {
    running: { field: 'state', value: 'running' },
    complete: { field: 'state', value: 'complete' },
    failed: { field: 'state', value: 'failed' },
    suspended: { field: 'state', value: 'suspended' },
  },
});

/**
 * The span a Job ran: from its start to its completion, to the second; a Job that has not finished (still running, or Failed, which has no completion time) is read from its start to now and the page's
 * clock keeps it current. kubectl and the mock read it the same way; a Job that never started has none.
 */
function durationCell({ startedAt, finishedAt }: JobRow): Cell {
  if (startedAt === undefined) {
    return none('The Job has not started.');
  }

  return { kind: 'elapsed', since: startedAt, ...(finishedAt === undefined ? {} : { until: finishedAt }) };
}

/** The reader of the Pod template of a Job: the Containers tab reads it, and so does Forward port, which keeps what it read for each record, so that a template is read once. */
const readTemplate = templateReader();

export const jobDefinition: KindDefinition<JobRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Job',
  shortNames: [],
  namespaced: true,
  nouns: { one: 'Job', other: 'Jobs' },
  page: 'jobs',
  tile: { icon: 'clipboard-check', tone: 'blue' },
  model: { row: jobRow, rows: jobRows, searchText: jobSearchText, record: jobRecord },
  reads: [
    '/spec/completions',
    '/spec/parallelism',
    '/spec/completionMode',
    '/spec/suspend',
    '/status/active',
    '/status/succeeded',
    '/status/failed',
    '/status/terminating',
    '/status/startTime',
    '/status/completionTime',
    '/status/conditions/*/type',
    '/status/conditions/*/status',
  ],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 107 px holds the longest word of a Job, `Suspended`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 107, 'left', 'text'),
    column('completions', 'Completions', 'fixed', 98, 'right', 'ratio'),
    column('duration', 'Duration', 'fixed', 94, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    rowMenu: (row) => logsRowMenu(jobDefinition, row, jobPodCounts),
    rowActions: LOGS_ROW_ACTIONS,
    identity: { tail: (row) => row.nameTail },
    filters,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, 'The Job reports no state.'),
    },
    {
      id: 'completions',
      sortValue: (row) => row.completions,
      display: ({ completions }) =>
        completions === undefined
          ? none('The Job states no completions.')
          : mono(completionsText(completions)),
    },
    {
      id: 'duration',
      // A Job that has not finished is read against now: this runs when the user sorts, never in render.
      sortValue: ({ startedAt, finishedAt }) =>
        startedAt === undefined
          ? undefined
          : Math.floor(((finishedAt ?? Date.now()) - startedAt) / 1000),
      display: durationCell,
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The Job has no creation time.'),
    },
  ],
  // The page of one Job (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'job',
    identity: ['namespace', 'name'],
    overview: jobOverview,
    podTemplate: readTemplate,
    secondaryTab: workloadPermissionsTab,
    hostDelete: true,
    // Logs reads the pods the Job controls, through the host's Logs tool: the page's own command, which a Job that never started a pod cannot press (`../../logs/workload`). Forward port forwards a port its Pod template declares to one of its pods that run
    // (`../../forward/workload`): the pods a finished Job made have logs to read and nothing to forward to.
    useSections: workloadProblem({
      kind: 'Job',
      row: jobRow,
      wanted: (spec) => count(member(spec, 'parallelism')) ?? 1,
      // A Job that completed is done, and one whose Pods run as they should is well, whatever failed on the way.
      broken: (_spec, status) => {
        const active = count(member(status, 'active')) ?? 0;
        const done = objects(member(status, 'conditions'))?.some((condition) => condition.type === 'Complete' && condition.status === 'True') === true;
        return !done && (active === 0 ? (count(member(status, 'failed')) ?? 0) > 0 : (count(member(status, 'ready')) ?? 0) < active);
      },
      faults: (conditions) => conditions?.filter(({ type }) => type === 'Failed'),
    }),
    useSessions: workloadSessions({ kind: () => jobDefinition, primaryLogs: true, podCounts: jobPodCounts, running: jobRunningCounts, template: readTemplate }),
  },
};
