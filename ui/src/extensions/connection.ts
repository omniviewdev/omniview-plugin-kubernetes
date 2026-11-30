import { clusterOverview, connectionActions } from '@omniviewdev/kubernetes-extension-points';
import { menuOutlet, outlet, type PointContext } from '@omniviewdev/runtime/ui/extensions/v1';

import type { ConnectionStateV1, ConnectionV1, DetailView } from '../contract/v1';
import type { Observation } from '../overview/assess';
import { KEYS, readFact, type MetadataRead } from '../overview/facts';

import { CAPABILITIES_KEY, capabilitiesFrom, capabilityNames } from './capabilities';
import { count, defined, list } from './facts';

// What the plugin publishes of a CONNECTION to the contributors of the points that are about one (`ui/extension-points/index.ts`, `connectionFacts` and `clusterFacts`, which say what each fact means and what is never published). The landing exists before any
// connection is made and a connection's labels come from the user's kubeconfig, so every fact is made here from what the plugin already has, by ONE builder, and nothing else of the connection can reach a contributor: the builder reads the connection's
// state and name and FOUR of its labels, and no other member of it. Its facts have the host's three states: a fact that is known is a key, one that is not is absent, and a text is published only when it has the shape of what it says.
//
// The rules, each held by `connection.test.ts`:
//   - `state` is always a fact, in four words (`stateOf`); everything else is there when it is known and absent otherwise;
//   - a text the kubeconfig or the cluster wrote is published only as a plain token (`token`), a version only as a version (`version`), and a name only as a plain label (`publishableName`: never an email, an ARN, an address, a run of twelve digits or the
//     cloud account the labels state): anything else is no fact, and is never cleaned up into one;
//   - the facts of the cluster are the LAST KNOWN ones where the connection may not be connected (the landing: `lastKnown`) and the CURRENT ones where it is (`lastKnown` false), and a fact the connection's labels state needs no connection;
//   - never the server's address, the user, any authentication, the kubeconfig's path, the cloud account, the reason a start failed, the namespace or the names of the kubeconfig's entries.

/** The labels a connection's kubeconfig gives it and the facts its cluster publishes, under one key each: the backend gives a fact that a label can state the label's own key (`connection_metadata.go`). These four are the only labels this file reads. */
const KEY = {
  clusterName: 'k8s.cluster.name',
  provider: 'cloud.provider',
  region: 'cloud.region',
  account: 'cloud.account.id',
} as const;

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

/** A name a person gives: letters, digits, spaces and `.`, `_`, `-`, at most 100 characters, beginning and ending with a letter or a digit. An email has an `@`, an ARN a `:`, a path and an address a `/`: none is plain. */
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,98}[\p{L}\p{N}])?$/u;
/** The length of an AWS account id: twelve digits in a row. */
const ACCOUNT_ID = /\p{Nd}{12}/u;

/**
 * The name of a connection as a contributor may be told it, or nothing. The name is the context's name unless the user renamed it (an EKS context, whose name is an ARN, is the cluster's name already), and a context name can be an email
 * (`ops@example.com`) or hold a cloud project (`gke_<project>_<zone>_<cluster>`), so the name is published only when it is a plain label (`LABEL`), holds no run of twelve digits and does not hold the cloud account or project that the connection's
 * own labels state. It is a screen on the shape of what the kubeconfig wrote and no promise that a name embeds nothing; `clusterName` is the cloud's own name for the cluster. Never the word the card adds to tell two equal names apart (a file's
 * name, a description with an account): this is the connection's own name alone.
 */
export function publishableName(name: string, labels: Labels): string | undefined {
  const plain = shaped(name, LABEL);
  if (plain === undefined || ACCOUNT_ID.test(plain)) {
    return undefined;
  }

  const account = labels[KEY.account];
  return typeof account === 'string' && account.trim() !== '' && plain.toLowerCase().includes(account.trim().toLowerCase())
    ? undefined
    : plain;
}

/** A text the kubeconfig or the cluster wrote that is published as a name: a plain token of at most 100 letters, digits, `.`, `_` and `-`, beginning and ending with a letter or a digit (a region, a cloud, the cloud's name for a cluster). */
const TOKEN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
/** A Kubernetes version as an API server says it: three numbers, then an optional build (`v1.35.0`, `v1.31.4-eks-aeac579`, `v1.30.5+k3s1`). */
const VERSION = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z._+-]{1,80})?$/;

/** The text a value is when it has the shape (surrounding white space aside, as the card says it), else nothing. A value that is not text is no text. */
function shaped(value: unknown, shape: RegExp): string | undefined {
  const text = typeof value === 'string' ? value.trim() : undefined;
  return text !== undefined && shape.test(text) ? text : undefined;
}

/**
 * A fact of the cluster that is text: what the cluster says while it is observed (current), else what the labels of the kubeconfig state, else, where `lastKnown`, the last value the cluster said. Each is held to `shape` and the first that has it is
 * the fact: a label that holds what is not a plain token (an exec argument that is a sentence) does not hide the value behind it, and is never published.
 */
function said(read: MetadataRead, key: string, shape: RegExp, label: unknown, lastKnown: boolean): string | undefined {
  const fact = readFact(read, key);
  const observed = fact.state === 'current' ? shaped(fact.value, shape) : undefined;
  if (observed !== undefined) {
    return observed;
  }

  const stated = shaped(label, shape);
  if (stated !== undefined) {
    return stated;
  }

  return lastKnown && fact.state === 'stale' ? shaped(fact.value, shape) : undefined;
}

/** What the cluster serves: what it says while it is observed (`[]` when its facts are watched and it serves none of the notable groups) and, where `lastKnown`, the last list it said. Never `[]` made up from not knowing. */
function groupsServed(read: MetadataRead, lastKnown: boolean): readonly string[] | undefined {
  const current = capabilitiesFrom(read);
  if (current !== undefined || !lastKnown) {
    return current;
  }

  const fact = readFact(read, CAPABILITIES_KEY);
  return fact.state === 'stale' ? capabilityNames(fact.value) : undefined;
}

/**
 * The facts that say what a cluster is, which the connection menu of the landing and the cluster's Overview have in common: the cloud's name for it, the cloud and the region, the version of Kubernetes and what it serves. `read` is what the runtime's
 * metadata hook last said of the connection (`reads.ts` holds it for a menu), or nothing when no page has read it; `labels` are the connection's, of which only the three that state these facts are read. `lastKnown` is the landing's rule (a connection
 * that may not be connected says what it last said) and not the Overview's (a connected cluster says what is current).
 */
export function clusterFacts(labels: Labels, read: MetadataRead | undefined, lastKnown: boolean) {
  const observation = read ?? NOTHING;
  return defined({
    clusterName: said(observation, KEY.clusterName, TOKEN, labels[KEY.clusterName], lastKnown),
    provider: said(observation, KEY.provider, TOKEN, labels[KEY.provider], lastKnown),
    region: said(observation, KEY.region, TOKEN, labels[KEY.region], lastKnown),
    kubernetesVersion: said(observation, KEYS.version, VERSION, undefined, lastKnown),
    clusterCapabilities: list(groupsServed(observation, lastKnown)),
  });
}

/**
 * The facts of one connection on the landing, from the host's connection and what the runtime last read of its cluster: its state, its name when it is plain, and the last known facts of the cluster. A connection that was never connected has no
 * observed fact (no version, no capabilities) and still has the ones its labels state. Nothing else of the connection is read.
 */
export function connectionFacts(connection: Pick<ConnectionV1, 'name' | 'state' | 'labels'>, read: MetadataRead | undefined): ConnectionFacts {
  return {
    state: stateOf(connection.state),
    ...defined({ name: publishableName(connection.name, connection.labels) }),
    ...clusterFacts(connection.labels, read, true),
  };
}

/** The menu of a connection on the landing: the point and the facts of ITS connection. */
export function connectionMenu(connection: Pick<ConnectionV1, 'name' | 'state' | 'labels'>, read: MetadataRead | undefined) {
  return menuOutlet(connectionActions, connectionFacts(connection, read));
}

/** What a command chosen in a connection's menu says it was chosen for: the card's name, which the host takes at 256 characters and says in one line of at most 80. The key of the connection is never said. */
export function aboutOf(name: string): string {
  return name.length <= 256 ? name : name.slice(0, 256);
}

/** The facts of a card in the Overview of a connected cluster. */
export type ClusterFacts = PointContext<typeof clusterOverview>;

/**
 * How many Nodes the cluster has, when the Overview has the whole count without asking again: its read of the Nodes is answered, complete and not failed. A count that is partial (a first page, an estimate), refused or on its way is not
 * known, and a count that could not be refreshed is the last good read's and not known to hold: never a number made up from what is not the whole.
 */
export function nodeCountOf({ served, complete, problem, loaded }: Pick<Observation, 'served' | 'complete' | 'problem' | 'loaded'>): number | undefined {
  return served && complete && problem === undefined ? count(loaded) : undefined;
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
