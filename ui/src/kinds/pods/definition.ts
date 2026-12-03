import { podTabs } from '@omniviewdev/kubernetes-extension-points';
import type { Value } from '@omniviewdev/runtime/ui/v1';

import type { ListFilterCatalog, ListFilterField } from '../../contract/page';
import { useRowCapabilities } from '../../extensions/capabilities';
import { podMenu } from '../../extensions/pod';
import { rowMenu } from '../../extensions/row';
import { column, typeOf, type FilterKindDefinition, type KindDetail } from '../definition';
import { ageCell, countCell, none, ratioCell, refCell, statusCell, textCell } from '../display';

import { podMember } from './pod';
import { podRecord, podRow, podRows, podSearchText, type PodRow } from './row';

// The Pod definition: the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4; MOCK k8s-resource-definitions.js:1053-1086) with the Pods columns of PRINTER.Pod
// (:737-742). The generic list page and the data hook read it; they know no Pod rule of their own. CPU and Memory are not here (tier B, plan 1.2).

const identity = { group: '', version: 'v1', resource: 'pods' } as const;

const stateOptions = [
  { value: 'running', label: 'Running', visual: { role: 'running' }, description: 'Pods with Running status.' },
  { value: 'pending', label: 'Pending', visual: { role: 'progress', queued: true }, description: 'Pods waiting to start or in transition.' },
  { value: 'failed', label: 'Failed', visual: { role: 'error' }, description: 'Pods whose status reports a failure.' },
  { value: 'completed', label: 'Completed', visual: { role: 'healthy' }, description: 'Pods with Completed or Succeeded status.' },
] as const satisfies Extract<ListFilterField<PodRow>, { kind: 'choice' }>['options'];

// The JSON pointers needed to compute the displayed State. `*` matches a list index.
const statePaths = [
  '/metadata/deletionTimestamp',
  '/spec/initContainers/*/name',
  '/spec/initContainers/*/restartPolicy',
  '/status/phase',
  '/status/reason',
  '/status/conditions/*/type',
  '/status/conditions/*/reason',
  '/status/conditions/*/status',
  '/status/initContainerStatuses/*/name',
  '/status/initContainerStatuses/*/started',
  '/status/initContainerStatuses/*/state/waiting/reason',
  '/status/initContainerStatuses/*/state/terminated/reason',
  '/status/initContainerStatuses/*/state/terminated/signal',
  '/status/initContainerStatuses/*/state/terminated/exitCode',
  '/status/containerStatuses/*/ready',
  '/status/containerStatuses/*/state/running',
  '/status/containerStatuses/*/state/waiting/reason',
  '/status/containerStatuses/*/state/terminated/reason',
  '/status/containerStatuses/*/state/terminated/signal',
  '/status/containerStatuses/*/state/terminated/exitCode',
];

function podFilterRecord(row: PodRow) {
  const record = podRecord(row)?.record;
  if (record === undefined) return undefined;
  const { id, revision } = record.representation;
  if (revision !== id || (id !== 'kubernetes.object.v1/v1' && id !== 'kubernetes.model.v1/v1')) return undefined;
  const { kind, paths } = record.coverage;
  return (kind === 'complete' && paths.length === 0) || (kind === 'partial' && paths.length !== 0)
    ? record
    : undefined;
}

const isOmissionPath = (path: string): boolean => path.startsWith('/') && !/~(?![01])/.test(path);

function podFilterRead(
  paths: readonly string[],
  read: (row: PodRow) => string | undefined,
): (row: PodRow) => string | undefined | null {
  const dependencies = paths.map((path) => path.slice(1).split('/'));
  return (row) => {
    const record = podFilterRecord(row);
    if (record?.body.kind !== 'map') return null;

    for (const path of record.coverage.paths) {
      if (!isOmissionPath(path)) return null; // The root pointer or a path we cannot interpret.
      const omitted = path.slice(1).split('/');
      if (dependencies.some((readPath) => omitted.length <= readPath.length
        && omitted.every((part, i) => readPath[i] === '*' || readPath[i] === part))) {
        return null;
      }
    }

    return read(row);
  };
}

// Kubernetes qualified names: an optional DNS subdomain, then an alphanumeric name with interior dots, dashes or underscores.
const DNS_SUBDOMAIN = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/;
const TAG_NAME = /^[A-Za-z0-9](?:[-_.A-Za-z0-9]{0,61}[A-Za-z0-9])?$/;
function isTagKey(key: string, annotation: boolean): boolean {
  if (key.length > 317) return false; // 253 for the prefix, 1 for the slash, 63 for the name.
  // Kubernetes validates a simple-lowercased copy of annotations. Unlike Go, JS expands İ to i + a combining dot.
  const qualified = annotation ? key.replaceAll('\u0130', 'i').toLowerCase() : key;
  const slash = qualified.indexOf('/');
  return slash === -1
    ? TAG_NAME.test(qualified)
    : slash <= 253 && DNS_SUBDOMAIN.test(qualified.slice(0, slash)) && TAG_NAME.test(qualified.slice(slash + 1));
}

const inSubtree = (path: string, root: string): boolean =>
  path.startsWith(root) && (path.length === root.length || path[root.length] === '/');

type TaggedMap = Extract<Value, { kind: 'map' }>;
const EMPTY_TAG_NAMES: readonly string[] = [];
const EMPTY_TAG_KEYS = { names: EMPTY_TAG_NAMES, complete: true };
const PARTIAL_TAG_KEYS = { names: EMPTY_TAG_NAMES, complete: false };

function* tagNames(map: TaggedMap['value'], withheld: ReadonlySet<string> | undefined): IterableIterator<string> {
  // Leave syntax checks to the budgeted caller. Do not read map entries or copy the set of names.
  for (const key in map) {
    if (Object.hasOwn(map, key) && !withheld?.has(key)) yield key;
  }
}

function podTagFilter(
  id: 'labels' | 'annotations',
  presentation: Pick<ListFilterField<PodRow>, 'label' | 'visual' | 'description'>,
): Extract<ListFilterField<PodRow>, { kind: 'keyed' }> {
  const mapPath = `/metadata/${id}`;
  const entryPath = `${mapPath}/`;
  const annotation = id === 'annotations';
  const mode = annotation ? 'presence' : 'values';
  const keyMode = (key: string) => (isTagKey(key, annotation) ? mode : 'hidden');

  function tags(body: TaggedMap) {
    const metadata = podMember(body.value, 'metadata');
    if (metadata === undefined) return undefined;
    if (metadata.kind !== 'map') return null;
    const map = podMember(metadata.value, id);
    return map === undefined ? undefined : map.kind === 'map' ? map.value : null;
  }

  return {
    id,
    ...presentation,
    kind: 'keyed',
    keyMode,
    keys(row) {
      const record = podFilterRecord(row);
      if (record?.body.kind !== 'map') return null;
      let withheld: Set<string> | undefined;
      for (const omitted of record.coverage.paths) {
        if (!isOmissionPath(omitted) || inSubtree(mapPath, omitted)) return null;
        if (!omitted.startsWith(entryPath)) continue;
        // A descendant omission withholds its whole tag. Decode only the first segment.
        const end = omitted.indexOf('/', entryPath.length);
        const segment = omitted.slice(entryPath.length, end === -1 ? undefined : end);
        (withheld ??= new Set()).add(segment.replaceAll('~1', '/').replaceAll('~0', '~'));
      }

      const map = tags(record.body);
      if (map === null) return null;
      const complete = withheld === undefined;
      if (map === undefined) return complete ? EMPTY_TAG_KEYS : PARTIAL_TAG_KEYS;
      return { names: tagNames(map, withheld), complete };
    },
    read(row, key) {
      if (keyMode(key) === 'hidden') return null;
      const record = podFilterRecord(row);
      if (record?.body.kind !== 'map') return null;
      let keyPath: string | undefined;
      for (const omitted of record.coverage.paths) {
        if (!isOmissionPath(omitted) || inSubtree(mapPath, omitted)) return null;
        if (!omitted.startsWith(entryPath)) continue;
        keyPath ??= `${entryPath}${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
        if (inSubtree(omitted, keyPath)) return null;
      }

      const map = tags(record.body);
      if (map === null) return null;
      if (map === undefined || !Object.hasOwn(map, key)) return undefined;
      // Presence never retrieves the entry, not even to inspect its tag.
      if (mode === 'presence') return true;
      const value = map[key];
      return value?.kind === 'string' && (value.value === '' || TAG_NAME.test(value.value)) ? value.value : null;
    },
  };
}

const filters: ListFilterCatalog<PodRow> = {
  primary: 'state',
  pinned: ['state', 'node', 'labels', 'annotations'],
  fields: [
    {
      id: 'state',
      label: 'State',
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the status shown for the Pod, including waiting and failure reasons.',
      kind: 'choice',
      options: stateOptions,
      read: podFilterRead(statePaths, ({ status }) => {
        if (status?.word === 'Running') return 'running';
        if (status?.role === 'progress') return 'pending';
        if (status?.role === 'error') return 'failed';
        if (status?.word === 'Completed' || status?.word === 'Succeeded') return 'completed';
        return undefined;
      }),
    },
    {
      id: 'node',
      label: 'Node',
      visual: { icon: 'server', tone: 'blue' },
      description: 'Match the exact name of the node the Pod is scheduled to.',
      kind: 'string',
      suggest: 'observed',
      read: podFilterRead(['/spec/nodeName'], (row) => row.node),
    },
    podTagFilter('labels', {
      label: 'Labels',
      visual: { icon: 'bookmark', tone: 'teal' },
      description: 'Match label keys or their exact values.',
    }),
    podTagFilter('annotations', {
      label: 'Annotations',
      visual: { icon: 'scroll-text', tone: 'orange' },
      description: 'Match whether an annotation key is present or missing.',
    }),
  ],
  legacy: {
    running: { field: 'state', value: 'running' },
    pending: { field: 'state', value: 'pending' },
    failed: { field: 'state', value: 'failed' },
    completed: { field: 'state', value: 'completed' },
  },
};

export const podDefinition: FilterKindDefinition<PodRow> & { readonly detail: KindDetail } = {
  identity,
  type: typeOf(identity),
  kind: 'Pod',
  namespaced: true,
  nouns: { one: 'Pod', other: 'Pods' },
  page: 'pods',
  tile: { icon: 'box', tone: 'blue' },
  model: { row: podRow, rows: podRows, searchText: podSearchText, record: podRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('ready', 'Ready', 'fixed', 59, 'right', 'ratio'),
    column('status', 'Status', 'fixed', 157, 'left', 'text'),
    column('restarts', 'Restarts', 'fixed', 72, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
    column('node', 'Node', 'fixed', 180, 'left', 'text'),
    column('ip', 'IP', 'fixed', 144, 'left', 'text'),
    column('containers', 'Containers', 'flex', 128, 'left', 'text'),
    column('controlledBy', 'Controlled By', 'flex', 136, 'left', 'text'),
    column('qos', 'QoS', 'fixed', 92, 'left', 'text'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: (row) => row.nameTail },
    filters,
    // The menu of a Pod's row: the `pod-actions` point and the facts of the row's own Pod, made when the row's menu opens from the record the row came from (`rowMenu`: the Pod is located the way its page locates it, so a row and the page say the same of the same Pod).
    rowOutlet: (row) => rowMenu(podRecord(row), row, podDefinition, podMenu),
    useRowFacts: useRowCapabilities,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'ready',
      sortValue: (row) => row.ready,
      display: ({ ready }) => ratioCell(ready, 'The Pod lists no containers.'),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, 'The Pod reports no phase.'),
    },
    {
      id: 'restarts',
      sortValue: (row) => row.restarts,
      display: ({ restarts }) =>
        countCell(restarts, 'No container has reported a restart count yet.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }, now) => ageCell(createdAt, now, 'The Pod has no creation time.'),
    },
    {
      id: 'node',
      sortValue: (row) => row.node,
      display: ({ node }) =>
        node === undefined ? none('Not scheduled to a node yet.') : { kind: 'text', text: node },
    },
    {
      id: 'ip',
      sortValue: (row) => row.ip,
      display: ({ ip }) =>
        ip === undefined
          ? none('No address assigned yet.')
          : { kind: 'text', text: ip, mono: true },
    },
    {
      id: 'containers',
      sortValue: (row) => row.containers?.text,
      display: ({ containers }) =>
        containers === undefined
          ? none('The Pod lists no named containers.')
          : { kind: 'text', ...containers },
    },
    {
      id: 'controlledBy',
      sortValue: (row) => row.controlledBy,
      display: ({ controller, controlledBy, namespace }) =>
        refCell(
          controller && { ...controller, namespace },
          controlledBy,
          'The Pod has no controlling owner.',
        ),
    },
    {
      id: 'qos',
      sortValue: (row) => row.qos,
      display: ({ qos }) => textCell(qos, 'The Pod reports no QoS class.'),
    },
  ],
  // The Pod's page (`ui/src/pod/`), which is the plugin's own and not the generic one: it has no overview here. A row with no namespace has no identity to open. The page places the tabs of `pod-tabs` and says so ahead of its data, which
  // is also what lets a row's menu open one of them (`../list.tsx`, `rowDetail`).
  detail: { page: 'pod', identity: ['namespace', 'name'], tabPoints: [podTabs.id] },
};
