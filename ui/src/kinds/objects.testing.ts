import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { step } from './bodyReads';
import type { KindDefinition, KindRow } from './definition';
import { hostRecord, type Capture } from './testing';

// Test support only: the objects of each kind's fixtures as a list holds them, whole or cut to the fields that the list names.

/** The part of a value at the pointers, as the host cuts it: each map and list on the way to a pointer stays, and a list keeps an element for each of its own. */
export function cut(value: unknown, pointers: readonly string[]): unknown {
  if (pointers.includes('') || typeof value !== 'object' || value === null) {
    return pointers.includes('') ? value : undefined;
  }

  const below = (name: string) => pointers.flatMap((pointer) => (pointer === `/${name}` || pointer.startsWith(`/${name}/`) ? [pointer.slice(name.length + 1)] : []));
  if (Array.isArray(value)) {
    return value.map((element) => (typeof element === 'object' ? cut(element, below('*')) : cut(element, below('*')) ?? null));
  }

  return Object.fromEntries(Object.entries(value).flatMap(([name, member]) => {
    const inside = below(step(name));
    const kept = inside.length === 0 ? undefined : cut(member, inside);
    return kept === undefined ? [] : [[name, kept]];
  }));
}

export type Captured = { readonly metadata: { readonly uid?: string } };

const container = (name: string, state: object, more: object = {}) => ({ name, containerID: `containerd://${name}`, restartCount: 1, ready: true, state, ...more });
const crashed = { terminated: { exitCode: 1, reason: 'Error' } };
const conditions = [{ type: 'Ready', status: 'False', reason: 'Pending' }, { type: 'Issuing', status: 'True' }];

/** Objects that no fixture has: of cert-manager's kinds, which the API server of the fixtures does not serve, and those that a row's menu says more of. */
const MADE: Readonly<Record<string, readonly Captured[]>> = {
  certificates: [{ metadata: { name: 'c', namespace: 'shop', uid: 'c' }, spec: { secretName: 'web-tls', issuerRef: { name: 'ca', kind: 'ClusterIssuer', group: 'cert-manager.io' } }, status: { notAfter: '2027-01-30T10:00:00Z', conditions } } as Captured],
  certificaterequests: [
    { metadata: { name: 'r', namespace: 'shop', uid: 'r', resourceVersion: '7' }, spec: { username: 'jane', issuerRef: { name: 'ca', kind: 'Issuer', group: 'cert-manager.io' } }, status: { conditions } } as Captured,
    { metadata: { name: 's', namespace: 'shop', uid: 's' }, spec: { username: 'jane', issuerRef: { name: 'ca' } }, status: { certificate: 'LS0t', conditions: [{ type: 'Approved', status: 'True' }] } } as Captured,
  ],
  certificatesigningrequests: [{ metadata: { name: 'q', uid: 'q', resourceVersion: '7' }, spec: { username: 'jane', signerName: 'example.com/a' }, status: {} } as Captured],
  // One whose Pods are only on nodes that it no longer selects, and Jobs that each count is of.
  daemonsets: [{ metadata: { name: 'agent', namespace: 'shop', uid: 'd' }, status: { desiredNumberScheduled: 0, currentNumberScheduled: 0, numberMisscheduled: 1 } } as Captured],
  jobs: ['active', 'succeeded', 'failed', 'terminating'].map((count) => ({ metadata: { name: 'once', namespace: 'shop', uid: count }, status: { [count]: 1 } } as Captured)),
  pods: ['hostPID', 'hostNetwork', 'hostIPC'].map((shared) => ({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'web', namespace: 'shop', uid: shared },
    spec: { [shared]: true, containers: [{ name: 'app' }, { name: 'agent' }, { name: 'late' }], initContainers: [{ name: 'setup' }, { name: 'retry' }], ephemeralContainers: [{ name: 'debugger-1' }, { name: 'debugger-2' }] },
    status: {
      phase: 'Running',
      containerStatuses: [container('app', { running: {} }), container('agent', { waiting: { reason: 'CrashLoopBackOff' } }, { lastState: crashed }), container('late', { waiting: { reason: 'PodInitializing' } })],
      initContainerStatuses: [container('setup', { terminated: { exitCode: 0, reason: 'Completed' } }), container('retry', { waiting: { reason: 'CrashLoopBackOff' } }, { lastState: crashed })],
      ephemeralContainerStatuses: [container('debugger-1', { running: {} }), container('debugger-2', crashed)],
    },
  } as Captured)),
};

/** The objects of the kind's fixtures, which an API server served, and those made here. */
export function objectsOf(page: string): readonly Captured[] {
  return [...served(page), ...(MADE[page] ?? [])];
}

type Fixture = { readonly captures: ReadonlyArray<Omit<Capture, 'rows'> & { readonly rows: ReadonlyArray<{ readonly object: Captured }> }> };

const FIXTURES = import.meta.glob<Fixture>('./*/fixtures/*-table.json', { eager: true, import: 'default' });

function served(page: string): readonly Captured[] {
  return Object.entries(FIXTURES)
    .filter(([file]) => file.startsWith(`./${page}/`))
    .flatMap(([, { captures }]) => captures.flatMap(({ rows }) => rows.map(({ object }) => object)));
}

/** The object as a list holds it: under the incarnation of its own uid, which a row's menu asks for. */
export function recordOf(kind: KindDefinition<KindRow>, object: Captured, body?: unknown): HostRecord {
  const made = hostRecord(object, object.metadata.uid, kind.type);
  if (object.metadata.uid !== undefined) {
    made.record.reference.incarnation = object.metadata.uid;
  }

  return body === undefined ? made : { ...made, record: { ...made.record, body: body as HostRecord['record']['body'] } };
}
