import type { ShellScopeFace } from '@omniviewdev/runtime/ui/pages/v1';
import { useConnections, type Connection } from '@omniviewdev/runtime/ui/v2';
import { useEffect } from 'react';

import { namespacesOf, NAMESPACE_SCOPE, scopeFaceText, type NamespaceScope } from './sidebar/scope';

// The connection a page of this plugin reads, and how its scope lane names it. Every page of the plugin shares this one answer, so the Pods list and the page of one Pod
// read the same connection for the same route and say the same thing in the lane.
//
// A connection has two things that look alike and are not. Its ID (`<slug>-<10 hex>`, e.g. `kind-dev-54c660ecd1`) is a key and a route: pages read by it, a tab is found by it, a Logs
// target is told apart by it. Its NAME is what a person reads: the plugin states it (the name of the context it was made from, or the cluster's name for an EKS context, whose context
// name is an unreadable ARN), or the user renamed it. Its DESCRIPTION is the secondary text the plugin gives it (`EKS · us-east-1 · 111122223333`). The frame prints names and never ids.

export type PageConnection = {
  /** The connection the page reads: the one the route names, or the only one where the route names none. Absent otherwise, and while the plugin's connections are on their way. Its `id` is the key the page reads by; never print it. */
  readonly chosen: Connection | undefined;
  /** The plugin's connections are on their way. */
  readonly pending: boolean;
  /**
   * The name the frame gives the connection (the scope lane, the status bar's path, the scope of a Logs session): the name of the one the page reads, with a second word when another
   * connection has the same name (see `connectionName`). It is never the connection's id and never the route, which holds an id. Undefined where there is no `chosen`.
   */
  readonly named: string | undefined;
  /**
   * The list, once read, has no connection for this page although it could have one: the route names one it does not hold, or names none and there are several. The one line a page says
   * in place of reading or starting anything; the person chooses in the lane.
   */
  readonly unchosen: string | undefined;
};

/** What a connection is called when it has no name and no context to take one from. */
const UNNAMED = 'Unnamed';

/** The separator between a connection's name and the word that tells it from another connection of the same name: a space, a middle dot, a space. */
const WHERE_SEPARATOR = ' \u00B7 ';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * What a name is made from: the plugin's own connection (`useConnections`) and the host's (`ConnectionV1`, the landing's, which has no `data`) both have a name, a description and labels, and that is all the name reads.
 * Whichever list a page reads, it says the same name for the same connection.
 */
export type Nameable = {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly labels?: Readonly<Record<string, unknown>> | undefined;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
};

/** The name a person reads for one connection, alone: its name; when that is blank, the context it was made from; when there is none either, a fixed word. Never the id. */
function ownName(connection: Nameable): string {
  return text(connection.name) || text(connection.data?.context) || UNNAMED;
}

/** The segments of the path of the kubeconfig a connection came from (split on `/` and `\`, empty ones dropped); none when the connection carries no usable one. */
function kubeconfigSegments(connection: Nameable): readonly string[] {
  const path = connection.labels?.['kubeconfig.path'];
  return typeof path === 'string' ? path.split(/[\\/]/).filter((segment) => segment !== '') : [];
}

/**
 * The name the frame gives a connection among the plugin's. Its own name when no other connection has it. Names are not unique (two kubeconfig files may both define `prod`, two EKS
 * clusters of one name may sit in two regions of one file, and all the connections are live, with ids that differ), so connections that share a name get a second word: `<name> · <where>`.
 *
 * When the connections that share a name do not all have the same description, `<where>` is the connection's own description (`prod · EKS · us-east-1 · 111122223333`): the path cannot
 * tell two contexts of one file apart, and the plugin has already said what does. A connection with a blank description among them falls to the path.
 *
 * Otherwise `<where>` is the shortest trailing run of segments of the path of the kubeconfig (the `kubeconfig.path` label the plugin sets) that tells them apart: `~/.kube/config` and
 * `~/work/other` read `config` and `other`, and `~/.kube/config` and `~/work/config` read `.kube/config` and `work/config`. A connection with no usable label keeps the bare name.
 * The answer depends only on the connection and the list, never on their order.
 */
export function connectionName(connection: Nameable, list: readonly Nameable[]): string {
  const name = ownName(connection);
  const same = list.filter((other) => ownName(other) === name);
  if (same.length < 2) {
    return name;
  }

  const description = text(connection.description);
  if (description !== '' && new Set(same.map((other) => text(other.description))).size > 1) {
    return `${name}${WHERE_SEPARATOR}${description}`;
  }

  const own = kubeconfigSegments(connection);
  if (own.length === 0) {
    return name;
  }

  const sharing = same.map(kubeconfigSegments).filter((segments) => segments.length > 0);

  // The shortest run, the same length for every connection of the name, after which no two of them read alike; when no run does (the same path twice), the whole path is the most that can be said.
  const longest = Math.max(...sharing.map((segments) => segments.length));
  const tail = (segments: readonly string[], length: number) => segments.slice(-length).join('/');
  let length = 1;
  while (length < longest && new Set(sharing.map((segments) => tail(segments, length))).size < new Set(sharing.map((segments) => segments.join('/'))).size) {
    length += 1;
  }

  return `${name}${WHERE_SEPARATOR}${tail(own, length)}`;
}

/** The names the connections were last read under, by id: what a page says of one that has left the list. */
const lastNames = new Map<string, string>();
/** The readable part of a derived id: `<slug>-<10 hex>`. */
const SLUG_ID = /^(.+)-[0-9a-f]{10}$/;

/** A tab restored after its connection left the list has only the id to go by, and no id is printed: its slug is the context's name made readable. */
function goneText(id: string, others: boolean): string {
  const said = `${lastNames.get(id) ?? SLUG_ID.exec(id)?.[1] ?? 'This connection'} is not in the kubeconfig any more.`;
  return others ? `${said} Choose another connection.` : said;
}

/** What a page says where its route names no connection and there are several: none of them is the page's until a person says so. */
const CHOOSE_ONE_TEXT = 'Choose a connection.';

/**
 * A route that names a connection reads that one or nothing: another connection is another cluster. A route that names none reads the only connection, and none of several, whose order
 * says nothing about which cluster a person means. While the connections are pending, or could not be read, nothing is said of them.
 */
export function useChosenConnection(plugin: string, route: string | undefined): PageConnection {
  const { connections } = useConnections({ plugin });
  const list = connections.data ?? [];
  const chosen = route === undefined ? (list.length === 1 ? list[0] : undefined) : list.find((candidate) => candidate.id === route);
  const pending = connections.isPending;
  const named = chosen === undefined ? undefined : connectionName(chosen, list);
  let unchosen: string | undefined;
  if (chosen === undefined && connections.data !== undefined) {
    if (route !== undefined) {
      unchosen = goneText(route, list.length > 0);
    } else if (list.length > 1) {
      unchosen = CHOOSE_ONE_TEXT;
    }
  }

  const id = chosen?.id;
  useEffect(() => {
    if (id !== undefined && named !== undefined) {
      lastNames.set(id, named);
    }
  }, [id, named]);
  return { chosen, pending, named, unchosen };
}

/** What a page says when the plugin has no connection (or is not installed): there is nothing to read, and nothing to retry. The lists and the cluster overview say it alike. */
export const NO_CONNECTIONS_TEXT = 'No connections';

/** What the Connection face says before the plugin's connections have answered, when the plugin has none, and where the page has none chosen. */
const WAITING_TEXT = 'Loading…';
const NO_CONNECTION_TEXT = 'None';
const CHOOSE_TEXT = 'Choose connection';

/**
 * The scope lane's Connection face. A page declares its lane from its first render, whatever it does not know yet: the host reserves the lane while a plugin loads, and a frame
 * without one gives it back and moves the page by its 40 px (docs/ui-next/status/S1b.md). So the face is always there, and its text is a word while the connection is not known.
 */
export function connectionFace({ named, pending, unchosen }: Pick<PageConnection, 'named' | 'pending' | 'unchosen'>): ShellScopeFace {
  return { label: 'Connection', icon: 'server', text: named ?? (pending ? WAITING_TEXT : unchosen === undefined ? NO_CONNECTION_TEXT : CHOOSE_TEXT), role: 'connection' };
}

/** The most characters of a face's cue (`ShellScopeFace.cue`): the host draws no more, and a longer one is left out rather than cut. */
const CUE_LIMIT = 40;

/** A list of words as a person says it: "Nodes", "Nodes or Namespaces", "Nodes, Roles or Namespaces". */
function orList(words: readonly string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

/**
 * The scope lane's Namespaces face of a page that lists kinds: the control of the namespace dimension (SC1). It names the dimension (`ContributionV1.scopes`), so that the host draws the picker, keeps the choice and writes the face's text; its own text
 * is what a host that predates it draws. `notFiltered` is what the page lists that the choice does not narrow (the plural of a kind that lives in no namespace): while a few namespaces are chosen the face says so in its cue ("Does not filter Nodes"), and
 * says nothing when every namespace is chosen, where there is nothing to say, or when the words would not fit.
 */
export function namespacesControl(scope: NamespaceScope, notFiltered: readonly string[]): ShellScopeFace {
  const face: ShellScopeFace = { label: NAMESPACE_SCOPE.label, icon: NAMESPACE_SCOPE.icon, text: scopeFaceText(scope), dimension: NAMESPACE_SCOPE.dimension };
  const cue = notFiltered.length > 0 && namespacesOf(scope).length > 0 ? `Does not filter ${orList(notFiltered)}` : undefined;
  return cue === undefined || cue.length > CUE_LIMIT ? face : { ...face, cue };
}

/** The scope lane's Namespaces face of the page of one object: the namespace it sits in, as plain text. There is nothing to choose, so the face names no dimension and the host draws it as it is. */
export function namespacesFace(text: string): ShellScopeFace {
  return { label: NAMESPACE_SCOPE.label, icon: NAMESPACE_SCOPE.icon, text };
}

/** The namespace that the context of a connection names, or nothing. */
export const homeIn = (connection: Connection | undefined): string | undefined => text(connection?.data?.namespace) || undefined;
