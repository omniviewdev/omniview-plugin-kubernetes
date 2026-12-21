import { useBinding, type DataState, type GraphAnswers, type HostRecord, type PluginGraphBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo } from 'react';

import type { Subject } from './accessRead';
import type { BackendRead } from './useBackendRead';

// Who a Role or a ClusterRole is bound to, from the graph the host keeps: the page's own `neighbourhood` binding one step UP the `uses` relationship the plugin declares from a RoleBinding and a ClusterRoleBinding to the role their `roleRef` names, with the `subjects` fact the
// plugin records of a binding (`facts/links.go`: the first 64 subjects as `Kind/namespace/name`, in a fact of at most 1 KiB). RBAC types are not recorded by the history: the host reads them live, and follows them in the person's own native window; in a browser window the state is not
// `live` and the card says it is a snapshot. The plugin's backend reads no list of bindings for it.

/** The relationship a binding holds to the role it names. */
const USES = 'uses';

/** The most bindings an answer holds: the bound of a neighbourhood. */
const MAX_NODES = 250;

/** The most subjects the plugin records of a binding (`resource.MaxFactListItems`), and the bytes of the fact (`maxSubjectBytes`) with room for one more subject (`resource.MaxFactTextBytes` and the comma and quotes). */
const MAX_SUBJECTS = 64;
const SUBJECT_BYTES = 1024 - (256 + 3);

/** A binding that grants the role, and the subjects of it the plugin recorded. */
export type BoundBinding = {
  readonly kind: 'RoleBinding' | 'ClusterRoleBinding';
  readonly namespace: string;
  readonly name: string;
  readonly subjects: readonly Subject[];
  /** The binding may name more subjects than the fact holds: the fact is a prefix of at most 64 subjects and 1 KiB, and says no more. A binding with no fact at all is cut. */
  readonly cut: boolean;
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

const bytesOf = (subjects: readonly string[]): number => new TextEncoder().encode(JSON.stringify(subjects)).length;

/** The subjects of a binding, and whether the fact may be a prefix of them. A fact of a shape the plugin does not write is none, and a binding with none is cut. */
function subjectsOf(fact: unknown): { readonly subjects: readonly Subject[]; readonly cut: boolean } {
  if (!Array.isArray(fact) || !fact.every((item): item is string => typeof item === 'string')) {
    return { subjects: [], cut: true };
  }

  const subjects = fact.flatMap((item) => subjectOf(item) ?? []);
  return { subjects, cut: subjects.length !== fact.length || fact.length >= MAX_SUBJECTS || bytesOf(fact) > SUBJECT_BYTES };
}

/** The bindings one step up from the role, in the order the cluster would list them: scope, then name. */
export function roleBindingsOf(answer: Neighbourhood, { coverage }: Pick<DataState, 'coverage'>): RoleBindings {
  const bindings = answer.nodes.flatMap((node): BoundBinding[] => {
    const { type, id, scope } = node.resource.reference.address;
    const kind = KINDS[type];
    if (node.depth !== -1 || node.stub !== undefined || kind === undefined) {
      return [];
    }

    return [{ kind, namespace: scope.find((entry) => entry.dimension === 'namespace')?.value ?? '', name: id, ...subjectsOf(node.attributes?.subjects) }];
  });
  bindings.sort((a, b) => a.namespace.localeCompare(b.namespace, 'en') || a.name.localeCompare(b.name, 'en'));
  return { bindings, whole: coverage === 'complete' && !answer.truncation.truncated };
}

const LOADING = { kind: 'loading' } as const;

function readOf(answer: Neighbourhood | undefined, state: DataState): BackendRead<RoleBindings> {
  switch (state.phase) {
    case 'idle':
    case 'loading':
      // An answer the host holds while it reads again stays drawn.
      return answer === undefined ? LOADING : { kind: 'ready', value: roleBindingsOf(answer, state) };
    case 'ready':
      return answer === undefined ? { kind: 'failed', failure: 'failed' } : { kind: 'ready', value: roleBindingsOf(answer, state) };
    case 'denied':
      return { kind: 'failed', failure: 'denied' };
    case 'not-found':
      return { kind: 'failed', failure: 'removed' };
    case 'replaced':
      return { kind: 'failed', failure: 'changed' };
    case 'failed':
    case 'unavailable':
      return { kind: 'failed', failure: 'failed' };
  }
}

/** The bindings that grant the role of `record`, kept current by the host. Nothing is read before the page holds the object. `live` says the host follows the answer. */
export function useBoundTo(plugin: string, record: HostRecord | undefined): { readonly read: BackendRead<RoleBindings>; readonly retry: () => void; readonly live: boolean } {
  const route = record?.route;
  const reference = record?.record.reference;
  const binding = useMemo<Extract<PluginGraphBinding, { readonly read: 'neighbourhood' }> | undefined>(
    () => (route === undefined || reference === undefined
      ? undefined
      : { source: 'graph', read: 'neighbourhood', request: { target: { pluginID: plugin, route, reference }, up: 1, down: 0, relationships: [USES], attributes: ['subjects'], maxNodes: MAX_NODES } }),
    [plugin, route, reference],
  );
  const { data, state, refresh } = useBinding(binding);
  const read = useMemo(() => readOf(data, state), [data, state]);
  const retry = useCallback(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return { read, retry, live: state.freshness === 'live' };
}
