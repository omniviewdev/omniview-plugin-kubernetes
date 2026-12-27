import { clusterOverview, connectionActions } from '@omniviewdev/kubernetes-extension-points';
import { menuOutlet, outlet, type PointContext } from '@omniviewdev/runtime/ui/extensions/v2';
import type { ConnectionStateV1, ConnectionV1, DetailView } from '@omniviewdev/runtime/ui/pages/v1';

import { KEYS, readFact, type MetadataRead } from '../overview/facts';
import type { Observation } from '../overview/observation';

import { CAPABILITIES_KEY, capabilitiesFrom, capabilityNames, documentedCapabilities } from './capabilities';
import { defined } from './facts';

// What the plugin publishes of a CONNECTION to the contributors of the points that are about one (`ui/extension-points/index.ts`: `connectionFacts`, `clusterFacts` and `clusterOverviewFacts`, which say what each fact means). The landing exists before any
// connection is made and a connection's labels come from the user's kubeconfig, which is text that a person, a tool or someone else wrote in their own words, so a fact is made here from what the plugin already has by ONE builder, and EVERY value that reaches a
// contributor is a member of a closed vocabulary or a bounded number, whatever its source:
//   - `state`: four words (`stateOf`);
//   - `provider`: `aws`, `gcp` or `azure` (`providerOf`);
//   - `region`: a region in the naming of THAT provider (`regionOf`): AWS's and GCP's by a grammar of the areas and directions that exist, Azure's by a closed list, and none while the provider is not known;
//   - `kubernetesVersion`: `v<major>.<minor>.<patch>` and nothing after it (`versionOf`);
//   - `clusterCapabilities`: the names of `clusterCapabilityNames` that the cluster serves, sorted (`documentedCapabilities`);
//   - `nodeCount`: a whole number from 0 to 100,000, from a complete read (`nodeCountOf`).
// A value outside its vocabulary is no fact and is never cleaned up into one. The builder reads the connection's `state`, two of its labels (`cloud.provider` and `cloud.region`, which a kubeconfig's exec arguments can fill with anything: `--region 123456789012`)
// and the facts the runtime read of the cluster; nothing else of the connection is read (not its name, its description or its other labels), so none of it can be passed on. The facts have the host's three states: a fact that is known is a key, one that is not known is
// absent, and one that is wrong is never published. They are minimisation and not isolation: a contributor is trusted code that runs in the host's own realm (ruling R10).

/** The two labels of a connection that are read, and the facts of its cluster that say the same thing under the same key (`pkg/plugin/resource/connection_metadata.go`). No other label is read. */
const KEY = { provider: 'cloud.provider', region: 'cloud.region' } as const;

/** The labels of a connection: the backend's, as the host holds them. */
type Labels = Readonly<Record<string, unknown>>;

/** The facts of the menu of a connection on the landing. */
export type ConnectionFacts = PointContext<typeof connectionActions>;

/** Nothing has been read of the connection: its facts are on their way, as `readFact` says it. */
const NOTHING: MetadataRead = { supported: undefined, transportAvailable: false, isLoading: false };

/**
 * Where a connection stands, in four words: `connected`, `connecting` and `disconnected` as the host says them, and `failed` for every start that failed, whatever the class of the failure (a sign-in is needed, access is refused, the certificate is not
 * trusted, the server does not answer) and for a state the host adds later, which is the host's own rule for a plugin that does not know one. A condition tests one value, so the class of a failure is the page's word and not a fact; what the host is
 * doing to a connection (checking, disconnecting, removing it) is not a state.
 */
export function stateOf(state: ConnectionStateV1): 'connected' | 'connecting' | 'disconnected' | 'failed' {
  return state === 'connected' || state === 'connecting' || state === 'disconnected' ? state : 'failed';
}

/** The clouds a cluster may say it runs in, and nothing else: the OpenTelemetry values of `cloud.provider` that the backend writes. */
const PROVIDERS = ['aws', 'gcp', 'azure'] as const;
type Provider = (typeof PROVIDERS)[number];

/** The provider a value names, when it is exactly one of `PROVIDERS`. */
function providerOf(value: unknown): Provider | undefined {
  return PROVIDERS.find((provider) => provider === value);
}

// AWS names a region `<area>-<direction>-<number>` (`us-east-1`, `ap-southeast-2`, `us-gov-west-1`) and GCP `<area>-<direction><number>` (`us-central1`, `europe-west4`, `northamerica-northeast1`). The backend's own grammars of them (`awsRegion` and `gcpRegion`,
// `pkg/plugin/resource/connection_environment.go`) take any words of that shape (`john-smith-1`), so both are held here to the areas and directions that exist: a person's word is none, and a zone (`us-central1-a`) is not a region. Azure's names are plain words (`eastus`,
// `westeurope`) that no shape tells from a name, so they are a closed list: a region the list lacks is no fact until the plugin knows it.
const DIRECTION = 'central|east|north|northeast|northwest|south|southeast|southwest|west';
const AWS_REGION = new RegExp(`^(?:af|ap|ca|cn|eu|il|me|mx|sa|us)(?:-gov|-iso|-isob)?-(?:${DIRECTION})-[1-9][0-9]?$`);
const GCP_REGION = new RegExp(`^(?:africa|asia|australia|europe|me|northamerica|southamerica|us)-(?:${DIRECTION})[1-9][0-9]?$`);
const AZURE_REGIONS: readonly string[] = [
  'australiacentral', 'australiacentral2', 'australiaeast', 'australiasoutheast', 'austriaeast', 'belgiumcentral', 'brazilsouth', 'brazilsoutheast', 'canadacentral', 'canadaeast', 'centralindia', 'centralus', 'chilecentral', 'chinaeast2', 'chinaeast3',
  'chinanorth2', 'chinanorth3', 'eastasia', 'eastus', 'eastus2', 'francecentral', 'francesouth', 'germanynorth', 'germanywestcentral', 'indonesiacentral', 'israelcentral', 'italynorth', 'japaneast', 'japanwest', 'jioindiacentral', 'jioindiawest',
  'koreacentral', 'koreasouth', 'malaysiawest', 'mexicocentral', 'newzealandnorth', 'northcentralus', 'northeurope', 'norwayeast', 'norwaywest', 'polandcentral', 'qatarcentral', 'southafricanorth', 'southafricawest', 'southcentralus', 'southeastasia',
  'southindia', 'spaincentral', 'swedencentral', 'switzerlandnorth', 'switzerlandwest', 'uaecentral', 'uaenorth', 'uksouth', 'ukwest', 'usgovarizona', 'usgovtexas', 'usgovvirginia', 'westcentralus', 'westeurope', 'westindia', 'westus', 'westus2', 'westus3',
];

/** Whether a text is a region of the provider's own naming. */
const REGIONS: Readonly<Record<Provider, (region: string) => boolean>> = {
  aws: (region) => AWS_REGION.test(region),
  gcp: (region) => GCP_REGION.test(region),
  azure: (region) => AZURE_REGIONS.includes(region),
};

/** The region a value names, when it is a region of THIS provider; none while the provider is not known. */
function regionOf(provider: Provider | undefined, value: unknown): string | undefined {
  return provider !== undefined && typeof value === 'string' && REGIONS[provider](value) ? value : undefined;
}

/** A Kubernetes version as an API server says it: three numbers (no leading zeros, at most three digits each) after the `v`, then an optional build (`-eks-aeac579`, `+k3s1`, `-gke.1587003`), which is dropped. */
const VERSION = /^v(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})(?:[-+].*)?$/;

/** The `v<major>.<minor>.<patch>` a value begins with and nothing more of it, rebuilt from the three numbers; none for what is not a version. */
function versionOf(value: unknown): string | undefined {
  const found = typeof value === 'string' ? VERSION.exec(value) : null;
  return found === null ? undefined : `v${found[1]}.${found[2]}.${found[3]}`;
}

/**
 * A fact of the cluster that is text: what the cluster says while it is observed (current), else what the labels of the kubeconfig state, else, where `lastKnown`, the last value the cluster said. Each is held to `screen`, whatever its source, and the first that
 * passes is the fact: a value that is not in the vocabulary (a label that holds an exec argument) does not hide the one behind it, and is never published.
 */
function said<T extends string>(read: MetadataRead, key: string, screen: (value: unknown) => T | undefined, label: unknown, lastKnown: boolean): T | undefined {
  const fact = readFact(read, key);
  return (fact.state === 'current' ? screen(fact.value) : undefined) ?? screen(label) ?? (lastKnown && fact.state === 'stale' ? screen(fact.value) : undefined);
}

/** What the cluster serves, in the contract's names: what it says while it is observed (`[]` when its facts are watched and it serves none of the notable groups) and, where `lastKnown`, the last list it said. Never `[]` made up from not knowing. */
function groupsServed(read: MetadataRead, lastKnown: boolean): readonly string[] | undefined {
  const fact = readFact(read, CAPABILITIES_KEY);
  const names = capabilitiesFrom(read) ?? (lastKnown && fact.state === 'stale' ? capabilityNames(fact.value) : undefined);
  return names === undefined ? undefined : documentedCapabilities(names);
}

/**
 * The facts that say what a cluster is, which the connection menu of the landing and the cluster's Overview have in common: the cloud, its region, the version of Kubernetes and what the cluster serves. `read` is what the runtime's metadata hook last said of the
 * connection (`reads.ts` holds it for a menu), or nothing when no page has read it; `labels` are the connection's, of which only `cloud.provider` and `cloud.region` are read. `lastKnown` is the landing's rule (a connection that may not be connected says what it last
 * said) and not the Overview's (a connected cluster says what is current).
 */
export function clusterFacts(labels: Labels, read: MetadataRead | undefined, lastKnown: boolean) {
  const observation = read ?? NOTHING;
  const provider = said(observation, KEY.provider, providerOf, labels[KEY.provider], lastKnown);
  return defined({
    provider,
    region: said(observation, KEY.region, (value) => regionOf(provider, value), labels[KEY.region], lastKnown),
    kubernetesVersion: said(observation, KEYS.version, versionOf, undefined, lastKnown),
    clusterCapabilities: groupsServed(observation, lastKnown),
  });
}

/**
 * The facts of one connection on the landing, from the host's connection and what the runtime last read of its cluster: its state and the last known facts of the cluster. A connection that was never connected has no observed fact (no version, no capabilities)
 * and still has the provider and region its labels state. Nothing else of the connection is read, and its name is not a fact.
 */
export function connectionFacts(connection: Pick<ConnectionV1, 'state' | 'labels'>, read: MetadataRead | undefined): ConnectionFacts {
  return { state: stateOf(connection.state), ...clusterFacts(connection.labels, read, true) };
}

/** The menu of a connection on the landing: the point and the facts of ITS connection. */
export function connectionMenu(connection: Pick<ConnectionV1, 'state' | 'labels'>, read: MetadataRead | undefined) {
  return menuOutlet(connectionActions, connectionFacts(connection, read));
}

/** The facts of a card in the Overview of a connected cluster. */
export type ClusterFacts = PointContext<typeof clusterOverview>;

/** The most Nodes a count says. Kubernetes' own limit is 5,000; a count above this is no fact. */
const MAX_NODES = 100_000;

/**
 * How many Nodes the cluster has, when the Overview has the whole count without asking again: its read of the Nodes is answered, complete and not failed. A count that is partial (a first page, an estimate), refused or on its way is not known, and a count that
 * could not be refreshed is the last good read's and not known to hold: never a number made up from what is not the whole. A whole number from 0 to `MAX_NODES`.
 */
export function nodeCountOf({ served, complete, problem, loaded }: Pick<Observation, 'served' | 'complete' | 'problem' | 'loaded'>): number | undefined {
  return served && complete && problem === undefined && Number.isInteger(loaded) && loaded >= 0 && loaded <= MAX_NODES ? loaded : undefined;
}

/**
 * The facts of the card in the Overview of a connected cluster: what the cluster is (the CURRENT facts: a connected cluster says what it says now, and what it said when it was last observed is not known to hold, `lastKnown` false) and how many
 * Nodes it has when that is known. No fact is always known, so a cluster that has said nothing yet has none.
 */
export function clusterOverviewFacts(labels: Labels, read: MetadataRead | undefined, nodes: number | undefined): ClusterFacts {
  return { ...clusterFacts(labels, read, false), ...defined({ nodeCount: nodes }) };
}

/** One outlet of a page, as the detail contract holds it. */
type DetailOutlet = NonNullable<DetailView['tabOutlet']>;

/** What the Overview of a connected cluster places: its scope key and the outlets of its Overview tab. */
export type ClusterPlacement = { readonly extensionScopeKey: string; readonly outlets: readonly DetailOutlet[] };

/**
 * What the Overview of a connected cluster places: its scope key, which is the connection (the page has no object to name; the key is never said to a person nor given to a contributor) and its one card point, with the cluster's facts. The page
 * gives it only while the connection is connected and the page is ready.
 */
export function clusterPlacement(connection: string, facts: ClusterFacts): ClusterPlacement {
  return { extensionScopeKey: connection, outlets: [outlet(clusterOverview, facts)] };
}
