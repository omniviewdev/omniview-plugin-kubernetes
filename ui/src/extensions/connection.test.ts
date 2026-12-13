import type { ConnectionStateV1, ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import type { MetadataRead } from '../overview/facts';

import { CAPABILITIES_KEY } from './capabilities';
import { clusterFacts, clusterOverviewFacts, clusterPlacement, connectionFacts, connectionMenu, nodeCountOf, stateOf } from './connection';

// What a connection publishes to the contributors of the points that are about one. The landing exists before any connection is made and a connection's labels are text a kubeconfig holds in its own words, so every value is a member of a closed vocabulary or a
// bounded number, whoever said it; a fact that is not known is absent, never made up.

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

/** A connection as the host holds it: the state and the labels the backend put on it. */
const connection = (state: ConnectionStateV1, labels: Record<string, string> = {}): Pick<ConnectionV1, 'state' | 'labels'> => ({ state, labels });

describe('the facts of a connection on the landing', () => {
  it('for a connection that was never connected are its state and the provider and region its labels state: nothing observed, because nothing was', () => {
    const labels = { 'cloud.provider': 'aws', 'cloud.region': 'us-east-1', 'kubernetes.platform': 'eks' };

    expect(connectionFacts(connection('disconnected', labels), undefined)).toStrictEqual({ state: 'disconnected', provider: 'aws', region: 'us-east-1' });
    // The same for a connection whose facts were asked for and have not arrived, and for a kubeconfig that states nothing.
    const waiting: MetadataRead = { supported: true, transportAvailable: true, isLoading: true };
    expect(connectionFacts(connection('connecting', labels), waiting)).toStrictEqual(connectionFacts(connection('connecting', labels), undefined));
    expect(connectionFacts(connection('disconnected'), undefined)).toStrictEqual({ state: 'disconnected' });
  });

  it('for a connected cluster are the current facts, which come before the labels; for a connection that is not connected the last known ones, a fact the labels state being as current as ever', () => {
    const entries: Entries = {
      'kubernetes.server.version': fact('current', 'v1.31.4-eks-aeac579'),
      [CAPABILITIES_KEY]: fact('current', 'argo,metrics'),
      'cloud.region': fact('current', 'eu-west-1'),
      'cloud.provider': fact('current', 'aws'),
    };
    const labels = { 'cloud.region': 'us-east-1' };

    expect(connectionFacts(connection('connected', labels), read(entries))).toStrictEqual({
      state: 'connected',
      provider: 'aws',
      region: 'eu-west-1',
      kubernetesVersion: 'v1.31.4',
      clusterCapabilities: ['argo', 'metrics'],
    });
    const stale: Entries = Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, { ...entry, state: 'stale' }])) as Entries;
    expect(connectionFacts(connection('disconnected', labels), read(stale, false))).toStrictEqual({
      state: 'disconnected',
      provider: 'aws',
      region: 'us-east-1',
      kubernetesVersion: 'v1.31.4',
      clusterCapabilities: ['argo', 'metrics'],
    });
  });

  it('says `[]` for a watched cluster that serves none of the notable groups, and nothing for one it has no list of', () => {
    expect(connectionFacts(connection('connected'), read({ 'kubernetes.server.version': fact('current', 'v1.35.0') })).clusterCapabilities).toEqual([]);
    expect(connectionFacts(connection('disconnected'), read({ 'kubernetes.server.version': fact('stale', 'v1.35.0') }, false))).toStrictEqual({ state: 'disconnected', kubernetesVersion: 'v1.35.0' });
  });
});

describe('the vocabularies of the cluster\'s facts', () => {
  const regionFor = (provider: string, region: string) => clusterFacts({ 'cloud.provider': provider, 'cloud.region': region }, undefined, true).region;
  const versionOf = (said: string) => clusterFacts({}, read({ 'kubernetes.server.version': fact('current', said) }), false).kubernetesVersion;
  const served = (said: string) => clusterFacts({}, read({ [CAPABILITIES_KEY]: fact('current', said) }), false).clusterCapabilities;

  it('says a provider only when it is exactly aws, gcp or azure, whoever says it, and a value outside that does not hide the label behind it', () => {
    for (const provider of ['aws', 'gcp', 'azure']) {
      expect(clusterFacts({ 'cloud.provider': provider }, undefined, true)).toStrictEqual({ provider });
    }
    for (const said of ['AWS', ' aws', 'aws ', 'eks', 'digitalocean', 'ops@example.com', 'https://example.test', '']) {
      expect(clusterFacts({ 'cloud.provider': said }, undefined, true), JSON.stringify(said)).toStrictEqual({});
    }
    expect(clusterFacts({ 'cloud.provider': 'gcp' }, read({ 'cloud.provider': fact('current', 'oracle') }), true).provider).toBe('gcp');
  });

  it('says a region only in the naming of its provider: AWS\'s and GCP\'s by their grammars, Azure\'s by a closed list; a number, a key, a word of a person\'s, a zone and a non-ASCII digit are none', () => {
    for (const region of ['us-east-1', 'eu-west-3', 'ap-southeast-2', 'us-gov-west-1', 'cn-northwest-1', 'il-central-1', 'ca-west-1']) expect(regionFor('aws', region)).toBe(region);
    for (const region of ['123456789012', 'AKIAIOSFODNN7EXAMPLE', 'john-smith-1', 'xx-east-1', 'us-east-1a', 'us-central1', 'US-EAST-1', 'us-east-1 ', 'us-east-100', 'us-east-１', '１２３４５６７８９０１２', '١٢٣٤٥٦٧٨٩٠١٢', '']) {
      expect(regionFor('aws', region), region).toBeUndefined();
    }
    for (const region of ['us-central1', 'europe-west4', 'asia-northeast3', 'northamerica-northeast1', 'me-central2', 'africa-south1']) expect(regionFor('gcp', region)).toBe(region);
    for (const region of ['us-central1-a', 'my-project-123456', 'john-smith1', 'acme-east1', 'us-east-1', 'europe-west４', '123456789012']) expect(regionFor('gcp', region), region).toBeUndefined();
    for (const region of ['eastus', 'westeurope', 'southcentralus', 'uksouth']) expect(regionFor('azure', region)).toBe(region);
    for (const region of ['john', 'prod', 'EASTUS', 'eastus ', 'us-east-1', '123456789012']) expect(regionFor('azure', region), region).toBeUndefined();
  });

  it('says no region while the provider is not known, and holds the observed one to the same grammar: a refused value does not hide the label behind it, and a last known one is held to it too', () => {
    expect(clusterFacts({ 'cloud.region': 'us-east-1' }, undefined, true)).toStrictEqual({});
    expect(clusterFacts({ 'cloud.provider': 'digitalocean', 'cloud.region': 'us-east-1' }, undefined, true)).toStrictEqual({});
    expect(clusterFacts({ 'cloud.provider': 'aws', 'cloud.region': 'us-east-1' }, read({ 'cloud.region': fact('current', '123456789012') }), true)).toMatchObject({ provider: 'aws', region: 'us-east-1' });
    expect(clusterFacts({ 'cloud.provider': 'aws' }, read({ 'cloud.region': fact('stale', 'AKIAIOSFODNN7EXAMPLE') }, false), true)).toStrictEqual({ provider: 'aws' });
  });

  it('says a version as v<major>.<minor>.<patch> and nothing more: the build is dropped, and what does not begin with a version is none', () => {
    for (const [said, version] of [['v1.35.0', 'v1.35.0'], ['v1.31.4-eks-aeac579', 'v1.31.4'], ['v1.30.5+k3s1', 'v1.30.5'], ['v1.30.2-gke.1587003', 'v1.30.2'], ['v1.28.15', 'v1.28.15']] as const) {
      expect(versionOf(said)).toBe(version);
    }
    for (const said of ['1.35.0', 'v1.35', 'v1.35.0.1', 'v01.35.0', 'v1.1000.0', 'v１.35.0', 'v1.35.0 see https://example.test', 'v1.35.0\n', 'custom-build', '']) {
      expect(versionOf(said), JSON.stringify(said)).toBeUndefined();
    }
  });

  it('says only the names the contract lists, sorted and each once: another name is dropped, and a cluster that serves none of them serves `[]`', () => {
    expect(served('metrics,argo,argo')).toEqual(['argo', 'metrics']);
    expect(served('argo,planted-group,john.smith-dev,ghp_planted')).toEqual(['argo']);
    expect(served('planted-group')).toEqual([]);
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
  it('is nothing the kubeconfig or the cluster wrote in its own words: not a name, an address, a user, a path, a project, an account, a token, a build or a group, whether the labels or the cluster say it', () => {
    const secrets = [
      'https://10.9.8.7:6443',
      '10.9.8.7',
      'api.prod.example.com',
      'john.smith-dev',
      'planted-cluster-entry',
      '/Users/planted/.kube/config',
      'planted-exec-command',
      'planted-profile',
      'arn:aws:iam::123456789012:role/planted-role',
      '123456789012',
      'AKIAIOSFODNN7EXAMPLE',
      'ghp_planted0token',
      'my-project-123456',
      'prod-acme-corp',
      'planted-namespace',
      'planted-group',
      'PLANTED',
    ];
    const labels = {
      'kubernetes.server': 'https://10.9.8.7:6443',
      'kubernetes.host': 'api.prod.example.com',
      'kubeconfig.user': 'john.smith-dev',
      'kubeconfig.cluster': 'planted-cluster-entry',
      'kubeconfig.path': '/Users/planted/.kube/config',
      'auth.method': 'planted-exec-command',
      'aws.profile': 'planted-profile',
      'aws.role': 'arn:aws:iam::123456789012:role/planted-role',
      'cloud.account.id': 'my-project-123456',
      'k8s.cluster.name': 'prod-acme-corp',
      'kubernetes.namespace': 'planted-namespace',
      'cloud.provider': 'aws',
      'cloud.region': '123456789012',
    };
    const cluster: Entries = {
      'kubernetes.server': fact('current', 'https://10.9.8.7:6443'),
      'kubernetes.user.name': fact('current', 'john.smith-dev'),
      'cloud.account.id': fact('current', '123456789012'),
      'k8s.cluster.name': fact('current', 'prod-acme-corp'),
      'cloud.region': fact('current', 'AKIAIOSFODNN7EXAMPLE'),
      'kubernetes.server.version': fact('current', 'v1.35.0-eks-PLANTED'),
      [CAPABILITIES_KEY]: fact('current', 'argo,planted-group'),
    };
    // The host's own connection also carries a name, a description and a reason, and is given to the builder with the rest: the builder reads none of them.
    const host = { ...connection('connected', labels), name: 'gke_my-project-123456_us-central1-a_prod', description: 'EKS · us-east-1 · 123456789012', reason: 'dial tcp 10.9.8.7:6443: i/o timeout' };
    const said = [connectionFacts(host, read(cluster)), connectionMenu(host, read(cluster)), clusterFacts(labels, read(cluster), true), clusterFacts(labels, read(cluster), false), clusterOverviewFacts(labels, read(cluster), 3)];

    for (const text of said.map((facts) => JSON.stringify(facts))) {
      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
    }
    expect(said[0]).toStrictEqual({ state: 'connected', provider: 'aws', kubernetesVersion: 'v1.35.0', clusterCapabilities: ['argo'] });
    expect(said[1]).toStrictEqual({ point: 'connection-actions', context: said[0] });
  });
});

describe('the card in the Overview of a connected cluster', () => {
  it('has the current facts of the cluster and the count of its Nodes, and no fact is always known: a cluster that has said nothing has none, and what the cluster said when it was last observed is not published for a connected one', () => {
    const watched = read({ 'kubernetes.server.version': fact('current', 'v1.35.0'), [CAPABILITIES_KEY]: fact('current', 'argo') });

    expect(clusterOverviewFacts({ 'cloud.provider': 'aws', 'cloud.region': 'eu-west-1' }, watched, 3)).toStrictEqual({ provider: 'aws', region: 'eu-west-1', kubernetesVersion: 'v1.35.0', clusterCapabilities: ['argo'], nodeCount: 3 });
    expect(clusterOverviewFacts({}, undefined, undefined)).toStrictEqual({});
    // A count of zero is a count, and the facts of a cluster that is not observed are the last known and are not published.
    expect(clusterOverviewFacts({}, read({ 'kubernetes.server.version': fact('stale', 'v1.35.0') }, false), 0)).toStrictEqual({ nodeCount: 0 });
  });

  it('counts the Nodes only when the read of them is answered, whole and not failed, and a whole number up to 100,000: a first page, an estimate, a refusal, a count that could not be refreshed and a larger count are not the count', () => {
    const nodes = { served: true, complete: true, problem: undefined, loaded: 3 };
    const problem = { denied: false, cause: 'The Nodes could not be read.', retry: undefined };

    expect(nodeCountOf(nodes)).toBe(3);
    expect(nodeCountOf({ ...nodes, loaded: 0 })).toBe(0);
    expect(nodeCountOf({ ...nodes, loaded: 100_000 })).toBe(100_000);
    expect(nodeCountOf({ ...nodes, loaded: 100_001 })).toBeUndefined();
    expect(nodeCountOf({ ...nodes, complete: false })).toBeUndefined();
    expect(nodeCountOf({ ...nodes, served: false })).toBeUndefined();
    expect(nodeCountOf({ ...nodes, problem })).toBeUndefined();
  });

  it('is placed with the connection as its scope key and the card point with the facts', () => {
    expect(clusterPlacement('kind-a', { kubernetesVersion: 'v1.35.0' })).toStrictEqual({ extensionScopeKey: 'kind-a', outlets: [{ point: 'cluster-overview', context: { kubernetesVersion: 'v1.35.0' } }] });
  });
});
