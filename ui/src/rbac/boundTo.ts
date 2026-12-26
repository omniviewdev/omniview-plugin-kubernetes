import { useBinding, type DataState, type GraphAnswers, type HostRecord, type PluginGraphBinding } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { useFreshAnswer, useSnapshotRefresh, WITHDRAWN } from '../graphRefresh';

import type { BackendRead, Subject } from './accessRead';

// Who a Role or a ClusterRole is bound to, from the graph the host keeps: the page's own `neighbourhood` binding one step UP the `uses` relationship the plugin declares from a RoleBinding and a ClusterRoleBinding to the role their `roleRef` names, with the facts the plugin
// records of a binding (`facts/links.go`): `subjects` (the first 64 as `Kind/namespace/name`), `subjectCount` (how many the binding names) and `subjectsCut` (true when any is missing from the list). RBAC types are not recorded by the history: the host reads them live. The answer is a snapshot (the host never follows a plugin page's graph binding): the page reads again on its Refresh and when the role changes. The plugin's backend reads no list of bindings for it.
//
// Completeness is the plugin's flag and nothing else: a list is never judged whole by its length or its encoded size. A binding that states no flag is cut.

/** The relationship a binding holds to the role it names. */
const USES = 'uses';

/** The most bindings an answer holds: the bound of a neighbourhood. */
const MAX_NODES = 250;

/** A binding that grants the role, and the subjects of it the plugin recorded. */
export type BoundBinding = {
  readonly kind: 'RoleBinding' | 'ClusterRoleBinding';
  readonly namespace: string;
  readonly name: string;
  readonly subjects: readonly Subject[];
  /** A subject of the binding is missing from `subjects`, as the plugin says it (`subjectsCut`). Without the plugin's word, it is true. */
  readonly cut: boolean;
  /** How many subjects the binding names, as the plugin counted them (`subjectCount`), when it says. */
  readonly count: number | undefined;
};

/** What the graph says of the bindings of a role. */
export type RoleBindings = {
  readonly bindings: readonly BoundBinding[];
  /** The list is the whole of what the host reads: its coverage is complete and no bound cut it. */
  readonly whole: boolean;
};

type Neighbourhood = GraphAnswers['neighbourhood'];

const KINDS: Readonly<Record<string, BoundBinding['kind'] | undefined>> = {
  'k8s:rbac.authorization.k8s.io/rolebindings': 'RoleBinding',
  'k8s:rbac.authorization.k8s.io/clusterrolebindings': 'ClusterRoleBinding',
};

/** A subject as the plugin writes it, `Kind/namespace/name`: the kind and the namespace hold no `/`, a name may. */
function subjectOf(text: string): Subject | undefined {
  const first = text.indexOf('/');
  const second = first < 0 ? -1 : text.indexOf('/', first + 1);
  if (second < 0) {
    return undefined;
  }

  const kind = text.slice(0, first);
  const name = text.slice(second + 1);
  return kind === '' || name === '' ? undefined : { kind, namespace: text.slice(first + 1, second), name };
}

/** The subjects of a binding, and whether any is missing: the plugin's flag, and nothing it infers. A fact of a shape the plugin does not write, or no flag at all, is a binding that is cut. */
function subjectsOf(facts: Readonly<Record<string, unknown>> | undefined): Pick<BoundBinding, 'subjects' | 'cut' | 'count'> {
  const list = facts?.subjects;
  const cut = facts?.subjectsCut;
  const count = facts?.subjectCount;
  if (!Array.isArray(list) || !list.every((item): item is string => typeof item === 'string')) {
    return { subjects: [], cut: true, count: undefined };
  }

  const subjects = list.flatMap((item) => subjectOf(item) ?? []);
  const named = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  return { subjects, cut: cut !== false || subjects.length !== list.length, count: named };
}

/** The bindings one step up from the role, in the order the cluster would list them: scope, then name. */
export function roleBindingsOf(answer: Neighbourhood, { coverage }: Pick<DataState, 'coverage'>): RoleBindings {
  const bindings = answer.nodes.flatMap((node): BoundBinding[] => {
    const { type, id, scope } = node.resource.reference.address;
    const kind = KINDS[type];
    if (node.depth !== -1 || node.stub !== undefined || kind === undefined) {
      return [];
    }

    return [{ kind, namespace: scope.find((entry) => entry.dimension === 'namespace')?.value ?? '', name: id, ...subjectsOf(node.attributes) }];
  });
  bindings.sort((a, b) => a.namespace.localeCompare(b.namespace, 'en') || a.name.localeCompare(b.name, 'en'));
  return { bindings, whole: coverage === 'complete' && !answer.truncation.truncated };
}

const LOADING = { kind: 'loading' } as const;

function readOf(answer: Neighbourhood | undefined, state: DataState): BackendRead<RoleBindings> {
  const kept = answer === undefined ? {} : { value: roleBindingsOf(answer, state) };
  switch (state.phase) {
    case 'idle':
    case 'loading':
      // An answer the host holds while it reads again stays drawn.
      return answer === undefined ? LOADING : { kind: 'ready', value: roleBindingsOf(answer, state) };
    case 'ready':
      return answer === undefined ? { kind: 'failed', failure: 'failed' } : { kind: 'ready', value: roleBindingsOf(answer, state) };
    case 'denied':
      return { kind: 'failed', failure: 'denied' };
    // The host says `not-found` for a history it does not hold, an object it withholds and an incarnation that does not match: none of them says the role is gone.
    case 'not-found':
      return { kind: 'failed', failure: 'unavailable' };
    case 'replaced':
      return { kind: 'failed', failure: 'changed' };
    case 'failed':
    case 'unavailable':
      return { kind: 'failed', failure: 'failed', ...kept };
  }
}

type Held = { readonly identity: string; readonly value: RoleBindings };

/**
 * The bindings that grant the role of `record`, as a snapshot. Nothing is read before the page holds the object, and it is read again on the page's Refresh and when the role's own revision changes. A read the host could not repeat keeps the last answer beside the failure.
 */
export function useBoundTo(
  plugin: string,
  record: HostRecord | undefined,
  onRefresh?: (listener: () => void) => () => void,
): { readonly read: BackendRead<RoleBindings>; readonly retry: () => void; readonly readAt: number | undefined } {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<Extract<PluginGraphBinding, { readonly read: 'neighbourhood' }> | undefined>(
    () => (route === undefined || reference === undefined
      ? undefined
      : { source: 'graph', read: 'neighbourhood', request: { target: { pluginID: plugin, route, reference }, up: 1, down: 0, relationships: [USES], attributes: ['subjects', 'subjectCount', 'subjectsCut'], maxNodes: MAX_NODES } }),
    [plugin, route, reference],
  );
  const { data, state: bound, generation, refresh } = useBinding(binding);
  const { run, rejected } = useSnapshotRefresh({ refresh, revision: record?.record.sourceRevision, onRefresh, answer: data });
  const identity = JSON.stringify([reference?.address, reference?.incarnation]);
  // What the binding still carries after the host took its answer back is no answer until a fresh delivery.
  const { answer, state } = useFreshAnswer(identity, data, bound, generation);
  const fresh = useMemo(() => readOf(answer, state), [answer, state]);
  const [held, setHeld] = useState<Held | undefined>(undefined);
  if (binding !== undefined && fresh.kind === 'ready' && state.phase === 'ready' && (held?.identity !== identity || held.value !== fresh.value)) {
    setHeld({ identity, value: fresh.value });
  } else if (held !== undefined && (binding === undefined || held.identity !== identity || WITHDRAWN.includes(state.phase))) {
    // The binding went away or is another object's (a disconnect, an authorization that lapsed), or the host withdrew the answer or denied it: the cached rows are dropped at once, and no later failure brings them back.
    setHeld(undefined);
  }

  const read = useMemo<BackendRead<RoleBindings>>(() => {
    // Only a failure of a read the page was authorized for (`failed`, `unavailable`) keeps the last answer beside it.
    if (fresh.kind === 'failed' && fresh.value === undefined && held?.identity === identity && !WITHDRAWN.includes(state.phase)) {
      return { ...fresh, value: held.value };
    }

    // A read the host rejected over the answer the page holds: the answer stays, with the failure beside it.
    if (rejected && fresh.kind === 'ready') {
      return { kind: 'failed', failure: 'failed', value: fresh.value };
    }

    return fresh;
  }, [fresh, held, identity, state.phase, rejected]);
  // When what the card draws was read, where nothing keeps it current.
  const confirmed = read.kind === 'loading' || read.value === undefined || state.freshness === 'live' || state.asOf === undefined ? Number.NaN : Date.parse(state.asOf);
  return { read, retry: run, readAt: Number.isNaN(confirmed) ? undefined : confirmed };
}
