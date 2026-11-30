import type * as runtime from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it } from 'vitest';

import type { ConnectionStateV1, ConnectionV1 } from '../contract/v1';
import type { MetadataRead } from '../overview/facts';

import { CAPABILITIES_KEY } from './capabilities';
import { aboutOf, clusterFacts, clusterOverviewFacts, clusterPlacement, connectionFacts, connectionMenu, nodeCountOf, publishableName, stateOf } from './connection';

// What a connection publishes to the contributors of the points that are about one. The landing exists before any connection is made and a connection's labels come from the user's kubeconfig, so each of these says what is
// known and what is not (absent, never made up), and that nothing the connection holds but the facts below reaches a contributor.

type Entries = runtime.ConnectionMetadataSnapshot['entries'];
type Entry = Entries[string];

const at = '2026-11-29T20:00:00Z';
const fact = (state: 'current' | 'stale', value: string): Entry => ({ state, value, observedAt: at });

/** What the runtime's metadata hook answers for a connection whose facts are `entries`: watched while the connection is active, as the host reports them. */
function read(entries: Entries, active = true): MetadataRead {
  return {
    supported: true,
    transportAvailable: true,
    isLoading: false,
    error: undefined,
    snapshot: { connectionID: 'prod', generation: 'g', revision: '1', active, refreshing: false, entries },
  } as MetadataRead;
}

/** A connection as the host holds it: the state, the name the card shows and the labels the backend put on it. */
function connection(state: ConnectionStateV1, labels: Record<string, string> = {}, name = 'prod'): Pick<ConnectionV1, 'name' | 'state' | 'labels'> {
  return { name, state, labels };
}

describe('the facts of a connection on the landing', () => {
  it('for a connection that was never connected are its state, its name and what the labels of its kubeconfig state of the cluster: nothing observed, because nothing was', () => {
    const labels = { 'k8s.cluster.name': 'prod-eks', 'cloud.provider': 'aws', 'cloud.region': 'us-east-1', 'kubernetes.platform': 'eks' };

    expect(connectionFacts(connection('disconnected', labels), undefined)).toStrictEqual({
      state: 'disconnected',
      name: 'prod',
      clusterName: 'prod-eks',
      provider: 'aws',
      region: 'us-east-1',
    });
    // The same for a connection whose facts were asked for and have not arrived, and for a kubeconfig that states nothing.
    const waiting: MetadataRead = { supported: true, transportAvailable: true, isLoading: true };
    expect(connectionFacts(connection('connecting', labels), waiting)).toStrictEqual(connectionFacts(connection('connecting', labels), undefined));
    expect(connectionFacts(connection('disconnected'), undefined)).toStrictEqual({ state: 'disconnected', name: 'prod' });
  });

  it('for a connection that is connected are the current facts of the cluster, which come before what the labels state; the last known ones of a connection that is not are published with its state, and a fact that was never said is not there', () => {
    const entries: Entries = {
      'kubernetes.server.version': fact('current', 'v1.31.4-eks-aeac579'),
      [CAPABILITIES_KEY]: fact('current', 'argo,metrics'),
      'cloud.region': fact('current', 'eu-west-1'),
      'cloud.provider': fact('current', 'aws'),
    };
    const labels = { 'cloud.region': 'us-east-1' };

    expect(connectionFacts(connection('connected', labels), read(entries))).toStrictEqual({
      state: 'connected',
      name: 'prod',
      provider: 'aws',
      region: 'eu-west-1',
      kubernetesVersion: 'v1.31.4-eks-aeac579',
      clusterCapabilities: ['argo', 'metrics'],
    });

    // The connection stopped: what it said is the last known and is published as such, under a state that says it is not connected. A fact the labels state is as current as ever.
    const stale: Entries = Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, { ...entry, state: 'stale' }])) as Entries;
    expect(connectionFacts(connection('disconnected', labels), read(stale, false))).toStrictEqual({
      state: 'disconnected',
      name: 'prod',
      provider: 'aws',
      region: 'us-east-1',
      kubernetesVersion: 'v1.31.4-eks-aeac579',
      clusterCapabilities: ['argo', 'metrics'],
    });
  });

  it('says `[]` for a watched cluster that serves none of the notable groups and nothing for one it has no list of (the last list is the only one a stopped connection can say)', () => {
    const noGroups: Entries = { 'kubernetes.server.version': fact('current', 'v1.35.0') };

    expect(connectionFacts(connection('connected'), read(noGroups)).clusterCapabilities).toEqual([]);
    expect(connectionFacts(connection('disconnected'), read({ 'kubernetes.server.version': fact('stale', 'v1.35.0') }, false))).toStrictEqual({
      state: 'disconnected',
      name: 'prod',
      kubernetesVersion: 'v1.35.0',
    });
  });

  it('holds each text of the kubeconfig or the cluster to the shape of what it says: a label that is not a plain name does not hide the value behind it and is never published, and a version is a version', () => {
    const odd = { 'cloud.region': 'us east; drop table', 'cloud.provider': 'https://example.test', 'k8s.cluster.name': 'ops@example.com' };
    expect(clusterFacts(odd, undefined, true)).toStrictEqual({});
    expect(clusterFacts(odd, read({ 'cloud.region': fact('current', 'eu-west-1') }, false), true)).toStrictEqual({ region: 'eu-west-1' });

    const versionOf = (said: string) => clusterFacts({}, read({ 'kubernetes.server.version': fact('current', said) }), false).kubernetesVersion;
    for (const version of ['v1.35.0', '1.35.0', 'v1.31.4-eks-aeac579', 'v1.30.5+k3s1', 'v1.30.2-gke.1587003']) {
      expect(versionOf(version)).toBe(version);
    }
    // What is not a version is no fact: another word, two numbers, a build that is a page, one that is far too long. White space around the text is not part of it.
    for (const version of ['custom-build', 'v1.35', 'v1.35.0 see https://example.test', `v1.35.0-${'x'.repeat(100)}`, '']) {
      expect(versionOf(version)).toBeUndefined();
    }
    expect(versionOf(' v1.35.0\n')).toBe('v1.35.0');
  });

  it('are the current ones alone where the connection is connected (`lastKnown` false): a value the cluster said when it was last observed is not known to hold', () => {
    const stale: Entries = { 'kubernetes.server.version': fact('stale', 'v1.31.4'), [CAPABILITIES_KEY]: fact('stale', 'argo'), 'cloud.region': fact('stale', 'eu-west-1') };

    expect(clusterFacts({ 'cloud.region': 'us-east-1' }, read(stale), false)).toStrictEqual({ region: 'us-east-1' });
    expect(clusterFacts({ 'cloud.region': 'us-east-1' }, read(stale), true)).toStrictEqual({
      region: 'us-east-1',
      kubernetesVersion: 'v1.31.4',
      clusterCapabilities: ['argo'],
    });
    expect(clusterFacts({}, read(stale), true).region).toBe('eu-west-1');
  });
});

describe('the name of a connection as a fact', () => {
  it('is the name the card shows when it is a plain label', () => {
    for (const name of ['kind-dev', 'docker-desktop', 'minikube', 'prod_2', 'Production EU', 'cluster.example', 'a', 'Продакшн', 'x'.repeat(100)]) {
      expect(publishableName(name, {})).toBe(name);
    }
    expect(publishableName('  staging  ', {})).toBe('staging');
    // The account is known to the labels and the name does not hold it: the name stands.
    expect(publishableName('main', { 'cloud.account.id': 'acme-prod' })).toBe('main');
  });

  it('is never an email, an ARN, an address, a path, a sentence, a run of twelve digits or the account or project the connection\'s own labels state, and is not the word the card adds to tell two names apart', () => {
    const account = { 'cloud.account.id': 'acme-prod' };
    for (const [name, labels] of [
      ['ops@example.com', {}],
      ['admin@talos-default', {}],
      ['arn:aws:eks:us-east-1:111122223333:cluster/prod', {}],
      ['https://10.0.0.1:6443', {}],
      ['/Users/me/.kube/config', {}],
      ['prod-111122223333', {}],
      ['gke_acme-prod_us-central1-a_main', account],
      ['GKE_ACME-PROD_main', account],
      ['prod · config', {}],
      ['x'.repeat(101), {}],
      ['', {}],
      ['   ', {}],
      ['-prod', {}],
    ] as const) {
      expect(publishableName(name, labels), JSON.stringify(name)).toBeUndefined();
    }
  });
});

describe('the state of a connection', () => {
  it('is one of the landing\'s four words: every start that failed is `failed` whatever the class of the failure, and so is a state the host has not told this plugin of', () => {
    const states: ConnectionStateV1[] = ['connected', 'connecting', 'disconnected', 'unauthorized', 'forbidden', 'certificate', 'unreachable', 'failed'];

    expect(states.map(stateOf)).toEqual(['connected', 'connecting', 'disconnected', 'failed', 'failed', 'failed', 'failed', 'failed']);
    expect(stateOf('quarantined' as ConnectionStateV1)).toBe('failed');
  });
});

describe('what never reaches a contributor', () => {
  it('is nothing of the connection but its facts: not the server\'s address, the user, any authentication, the kubeconfig\'s path or entries, the cloud account, the namespace or the reason a start failed, whether the labels or the cluster say them', () => {
    const secrets = [
      'https://10.9.8.7:6443',
      '10.9.8.7',
      'planted-user-9f3a',
      'planted-cluster-entry',
      '/Users/planted/.kube/config',
      'planted-exec-command',
      'planted-profile',
      'arn:aws:iam::123456789012:role/planted-role',
      '123456789012',
      'planted-namespace',
      'dial tcp 10.9.8.7:6443',
    ];
    const labels = {
      'kubernetes.server': 'https://10.9.8.7:6443',
      'kubernetes.host': '10.9.8.7',
      'kubeconfig.user': 'planted-user-9f3a',
      'kubeconfig.cluster': 'planted-cluster-entry',
      'kubeconfig.path': '/Users/planted/.kube/config',
      'auth.method': 'planted-exec-command',
      'aws.profile': 'planted-profile',
      'aws.role': 'arn:aws:iam::123456789012:role/planted-role',
      'cloud.account.id': '123456789012',
      'kubernetes.namespace': 'planted-namespace',
      'cloud.region': 'us-east-1',
    };
    const cluster: Entries = {
      'kubernetes.server': fact('current', 'https://10.9.8.7:6443'),
      'kubernetes.user.name': fact('current', 'planted-user-9f3a'),
      'cloud.account.id': fact('current', '123456789012'),
      'kubernetes.server.version': fact('current', 'v1.35.0'),
    };
    // The host's own connection also carries a description (`EKS · us-east-1 · 123456789012`) and a reason, and the builder is given them with the rest: it reads neither.
    const host = { ...connection('connected', labels), description: 'EKS · us-east-1 · 123456789012', reason: 'dial tcp 10.9.8.7:6443: i/o timeout' };
    const said = [connectionFacts(host, read(cluster)), connectionMenu(host, read(cluster)), clusterFacts(labels, read(cluster), true), clusterFacts(labels, read(cluster), false)];

    for (const text of said.map((facts) => JSON.stringify(facts))) {
      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
    }
    expect(said[0]).toStrictEqual({ state: 'connected', name: 'prod', region: 'us-east-1', kubernetesVersion: 'v1.35.0', clusterCapabilities: [] });
  });
});

describe('what a command chosen in the menu says it was chosen for', () => {
  it('is the card\'s name, cut where the host stops reading it, and never the key', () => {
    expect(aboutOf('prod · config')).toBe('prod · config');
    expect(aboutOf('x'.repeat(256))).toHaveLength(256);
    expect(aboutOf('x'.repeat(300))).toHaveLength(256);
  });

  it('is asked for the point of the connection menu with the connection\'s facts', () => {
    expect(connectionMenu(connection('connected'), undefined)).toStrictEqual({ point: 'connection-actions', context: { state: 'connected', name: 'prod' } });
  });
});

describe('the card in the Overview of a connected cluster', () => {
  it('has the current facts of the cluster and the count of its Nodes, and no fact is always known: a cluster that has said nothing has none, and what the cluster said when it was last observed is not published for a connected one', () => {
    const watched = read({ 'kubernetes.server.version': fact('current', 'v1.35.0'), [CAPABILITIES_KEY]: fact('current', 'argo') });

    expect(clusterOverviewFacts({ 'cloud.region': 'eu-west-1' }, watched, 3)).toStrictEqual({ region: 'eu-west-1', kubernetesVersion: 'v1.35.0', clusterCapabilities: ['argo'], nodeCount: 3 });
    expect(clusterOverviewFacts({}, undefined, undefined)).toStrictEqual({});
    // A count of zero is a count, and the facts of a cluster that is not observed are the last known and are not published.
    expect(clusterOverviewFacts({}, read({ 'kubernetes.server.version': fact('stale', 'v1.35.0') }, false), 0)).toStrictEqual({ nodeCount: 0 });
  });

  it('counts the Nodes only when the read of them is answered, whole and not failed: a first page, an estimate, a refusal and a count that could not be refreshed are not the count', () => {
    const nodes = { served: true, complete: true, problem: undefined, loaded: 3 };
    const problem = { denied: false, cause: 'The Nodes could not be read.', retry: undefined };

    expect(nodeCountOf(nodes)).toBe(3);
    expect(nodeCountOf({ ...nodes, loaded: 0 })).toBe(0);
    expect(nodeCountOf({ ...nodes, complete: false })).toBeUndefined();
    expect(nodeCountOf({ ...nodes, served: false })).toBeUndefined();
    expect(nodeCountOf({ ...nodes, problem })).toBeUndefined();
  });

  it('is placed with the connection as its scope key and the card point with the facts', () => {
    expect(clusterPlacement('kind-a', { kubernetesVersion: 'v1.35.0' })).toStrictEqual({ extensionScopeKey: 'kind-a', outlets: [{ point: 'cluster-overview', context: { kubernetesVersion: 'v1.35.0' } }] });
  });
});
