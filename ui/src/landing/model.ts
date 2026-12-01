import type { DataColor, StatusRole } from '@omniviewdev/kit';

import { connectionName } from '../connection';
import type { ConnectionBusyV1, ConnectionStateV1, ConnectionV1 } from '../contract/v1';

import { configFacts } from './facts';
import { environmentWord } from './organization/environments';
import type { Folder } from './organization/folders';
import type { Identity } from './organization/identities';
import { evaluate, factsOf } from './organization/rules';
import { verdictOf, type Query } from './query';

// What the landing's pages draw, as plain data: the host's connections (its words and roles for where each stands, what it is doing to each, and the labels the facts come from), counted, narrowed and given the action
// each one is offered. The name that tells two connections of one name apart is the plugin's (`connectionName`), so that a page, the sidebar and the scope lane of the connection's pages say one name. Framework-free,
// so the rules are tests with no page.

/** One connection as a row of the table and a card: everything either draws, and the key (the plugin's id for it: what the host opens it by, never drawn). */
export type ConnectionRow = {
  readonly key: string;
  /** What a person reads: the name the plugin's other pages give the connection (`connectionName`). Never the key. */
  readonly name: string;
  /** The plugin's secondary text for it (`EKS · us-east-1 · 111122223333`). */
  readonly description: string | undefined;
  readonly state: ConnectionStateV1;
  /** The host's word for the state and the role of the kit's `Status` that draws it. */
  readonly word: string;
  readonly role: StatusRole;
  /** Why the last start failed, in a line the host made safe to show. */
  readonly reason: string | undefined;
  /** What the host is doing to the connection now: a start, or the verb that holds it. One thing at a time. */
  readonly busy: ConnectionBusyV1 | undefined;
  /** What the connection's configuration says of the cluster (`facts.ts`). */
  readonly platform: string | undefined;
  readonly region: string | undefined;
  /** The person pinned it (`organization/`): the pin glyph is drawn beside its name, and the home page lists it before the rest. */
  readonly pinned: boolean;
  /** When the person last opened it (`organization/recent.ts`: recorded when a page of it was on screen while it was connected): milliseconds since the epoch. Absent: not as far as this plugin knows. */
  readonly opened: number | undefined;
  /** What the person wrote of it (`organization/identities.ts`): its tags in their order, which the editor shows, and its note. The search reads both; nothing draws them. No tags at all (`undefined`) until the key is read, and while it cannot be: no rule then says a tag is there or is not. */
  readonly tags: readonly string[] | undefined;
  readonly note: string | undefined;
  /** The color the person gave its avatar: the tile on the pages and the row of the sidebar wear it. Absent: the default, which the kit takes from the name (`hue.ts`). */
  readonly color: DataColor | undefined;
  /** The environment the person chose for it (`organization/environments.ts`), as its id is stored, whether this build knows the id or not: its second line says it (the mock's `platform · environment`), and the column, the quick view, the rules and the search read it. None when it is not set, and until the key is read: no rule or search then says it is one or is not. */
  readonly environment?: string | undefined;
  /** The folders it is in, by id: the ones that hold it by hand and the ones whose rules all hold of it (`organization/rules.ts`), the union, computed here and never stored. */
  readonly folders: readonly string[];
  /** Of those, the ones it is in because their rules hold of it (it may be in by hand too): the menu cannot take it out of them. */
  readonly automatic: readonly string[];
  /** Why a search leaves the row when its name and text do not say (a tag or the note matched): the row says it in its second line. Only `narrowed` sets it. */
  readonly why?: string;
};

/** What no connection has been opened: the default of `rowsOf`, the same map every time. */
const NEVER: ReadonlyMap<string, number> = new Map();

/**
 * The rows for the host's connections, in the host's order (by name, then key). Each has the name the plugin's pages call it by, what its labels say of the cluster, whether the person pinned it (`pins`: their keys), when they
 * last opened it (`opened`: by key) and the tags, the color and the environment they gave it (`identities`: by key), and the folders it is in (`folders`: by hand or by their rules). A pin, an open or a tag of a connection that is not listed, a kubeconfig that is away, is kept in what is saved and has no row.
 */
export function rowsOf(connections: readonly ConnectionV1[], pins: readonly string[] = [], opened: ReadonlyMap<string, number> = NEVER, identities?: ReadonlyMap<string, Identity>, folders: readonly Folder[] = []): readonly ConnectionRow[] {
  const pinned = new Set(pins);
  return connections.map((connection) => {
    const { platform, region } = configFacts(connection);
    const identity = identities?.get(connection.key);
    const name = connectionName(connection, connections);
    const tags = identities === undefined ? undefined : (identity?.tags ?? []);
    const environment = identity?.environment;
    const facts = factsOf({ platform, region, name, state: connection.state, tags, environment });
    const ruled = folders.filter((folder) => evaluate(facts, folder.rules) === true);
    return {
      key: connection.key,
      name,
      description: connection.description,
      state: connection.state,
      word: connection.word,
      role: connection.role,
      reason: connection.reason,
      busy: connection.busy,
      platform,
      region,
      pinned: pinned.has(connection.key),
      opened: opened.get(connection.key),
      tags,
      note: identity?.note,
      color: identity?.color,
      environment,
      folders: folders.filter((folder) => folder.members.has(connection.key) || ruled.includes(folder)).map((folder) => folder.id),
      automatic: ruled.map((folder) => folder.id),
    };
  });
}

/**
 * The home page's order (the mock's `homeOrder`): the pinned connections first, in the order they were pinned, then the ones opened lately, the most recent first, then the rest in the order they were given (the host's: by name, then
 * key). Each connection is there once, a pinned one under the pinned; a pin that no connection has is left out here and kept in what is saved. Only the home page has this order: the page of all the connections keeps its own, by name.
 */
export function homeOrder(rows: readonly ConnectionRow[], pins: readonly string[]): readonly ConnectionRow[] {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const pinned = new Set(pins.flatMap((key) => byKey.get(key) ?? []));
  const others = rows.filter((row) => !pinned.has(row));
  // The sort is stable: connections opened at the same moment stay in the host's order.
  const recent = others.flatMap((row) => (row.opened === undefined ? [] : [{ row, at: row.opened }])).sort((a, b) => b.at - a.at);
  return [...pinned, ...recent.map(({ row }) => row), ...others.filter((row) => row.opened === undefined)];
}

/** The line under a connection's name: the environment the person chose, then why a search leaves it when its name and text do not say, else why its last start failed, when it did, else what the plugin says of it (the mock's `platform · environment`). */
export const lineOf = (row: Pick<ConnectionRow, 'environment' | 'why' | 'reason' | 'description'>): string | undefined =>
  [environmentWord(row.environment), row.why ?? row.reason ?? row.description].filter((part) => part !== undefined).join(' · ') || undefined;

const grouped = (count: number): string => count.toLocaleString('en-US');

/**
 * The facts of the home page's header, as the mock says them (`summaryFacts`): how many connections there are and, of them, how many are connected, how many need a sign-in and how many are not connected
 * (a start under way, a connection stopped or one that failed in another way). A part that is zero is left out, except the first.
 */
export function summaryOf(rows: readonly Pick<ConnectionRow, 'state'>[]): readonly string[] {
  const connected = rows.filter((row) => row.state === 'connected').length;
  const signIn = rows.filter((row) => row.state === 'unauthorized').length;
  const other = rows.length - connected - signIn;
  return [
    `${grouped(rows.length)} ${rows.length === 1 ? 'connection' : 'connections'}`,
    ...(connected > 0 ? [`${grouped(connected)} connected`] : []),
    ...(signIn > 0 ? [`${grouped(signIn)} ${signIn === 1 ? 'needs' : 'need'} sign-in`] : []),
    ...(other > 0 ? [`${grouped(other)} not connected`] : []),
  ];
}

/** The states of the strip of quick filters, after All: two by where a connection stands, two by what the person did with it. */
export type Scope = 'connected' | 'attention' | 'pinned' | 'recent';

/** Every scope, in the order the strip draws them (the mock's `renderConnections`). */
export const SCOPES: readonly Scope[] = ['connected', 'attention', 'pinned', 'recent'];

/** A connection needs attention when its start failed: it needs a sign-in, it is refused, its certificate is not trusted, it does not answer or it did not start. One that is stopped, or starting, is not a problem. */
export const needsAttention = (state: ConnectionStateV1): boolean => state === 'unauthorized' || state === 'forbidden' || state === 'certificate' || state === 'unreachable' || state === 'failed';

type Standing = Pick<ConnectionRow, 'state' | 'pinned' | 'opened'>;

/** Whether a row is one a filter holds. No filter, which is All, holds every row. */
function inScope({ state, pinned, opened }: Standing, scope: Scope | null): boolean {
  switch (scope) {
    case null:
      return true;
    case 'connected':
      return state === 'connected';
    case 'attention':
      return needsAttention(state);
    case 'pinned':
      return pinned;
    case 'recent':
      return opened !== undefined;
  }
}

/** How many of the rows each filter holds. The counts are of every row, whatever is searched for: the strip says how the connections stand, and the footer says how many of them the search leaves. */
export function scopeCounts(rows: readonly Standing[]): Readonly<Record<Scope, number>> {
  const count = (scope: Scope): number => rows.filter((row) => inScope(row, scope)).length;
  return { connected: count('connected'), attention: count('attention'), pinned: count('pinned'), recent: count('recent') };
}

/** What narrows the rows besides the search: the state filter, and the values of the facets (a connection is left when its fact is one of the values of each facet that has any). No filter is All. */
export type Narrowing = {
  readonly scope: Scope | null;
  readonly folder?: string | undefined;
  readonly platform: readonly string[];
  readonly region: readonly string[];
  readonly environment: readonly string[];
};

/** Whether a fact is one of a facet's values: a facet with no value narrows nothing. */
const among = (values: readonly string[], fact: string | undefined): boolean => values.length === 0 || (fact !== undefined && values.includes(fact));

/** What a search leaves: the rows, and how many it left out only because a fact a token reads is not known for them. */
export type Narrowed = { readonly rows: readonly ConnectionRow[]; readonly unknown: number };

/**
 * The rows a filter, the facets and a search leave, in the order they were given, and how many the search left out only because it could not say. A search is its terms (`query.ts`): a token is a rule of a folder's kind, true, false or not known of a connection by the evaluator the folders use (`organization/rules.ts`), the positive tokens of one field being alternatives,
 * and a fact that is not known proves nothing, a negative token's too, so a row it leaves is counted and never listed; a word of free text is looked for, in any case, over what a row says of the connection (its name, the plugin's text for it and, for one that failed, why) and what the person wrote of it
 * (its tags and its note). A row that is there only by what the person wrote says which (`why`), as nothing else of it would. No filter is All.
 */
export function narrowed(rows: readonly ConnectionRow[], { scope, folder, platform, region, environment }: Narrowing, { groups, free }: Query): Narrowed {
  const words = free.map(({ text }) => text.toLowerCase());
  let unknown = 0;
  const kept = rows.flatMap((row): readonly ConnectionRow[] => {
    if (!inScope(row, scope) || (folder !== undefined && !row.folders.includes(folder)) || !among(platform, row.platform) || !among(region, row.region) || !among(environment, row.environment)) {
      return [];
    }

    const said = [row.name, row.description, row.reason].join('\n').toLowerCase();
    const written = [...(row.tags ?? []), row.note].join('\n').toLowerCase();
    if (!words.every((word) => said.includes(word) || written.includes(word))) {
      return [];
    }

    const held = groups.length === 0 ? true : verdictOf(groups, factsOf(row));
    if (held !== true) {
      unknown += held === undefined ? 1 : 0;
      return [];
    }

    // The words that only the person's own text holds: the first tag that has one says why the row is there, else the note.
    const only = words.filter((word) => !said.includes(word));
    const tag = (row.tags ?? []).find((candidate) => only.some((word) => candidate.toLowerCase().includes(word)));
    return only.length === 0 ? [row] : [{ ...row, why: tag === undefined ? 'Note matches' : `Tag: ${tag}` }];
  });
  return { rows: kept, unknown };
}

/** What a row's main button says and does: it is for the state the host says the connection is in. */
export type Primary = {
  readonly label: 'Open' | 'Sign in' | 'Retry';
  /** The one filled button of the list: the connection is waiting for the person to sign in. */
  readonly prominent: boolean;
  /** The host is doing something to the connection, so what the button asks of it would be refused: it is drawn busy and does nothing until the host is done. */
  readonly busy: boolean;
};

/**
 * The action a connection is offered first, from the state the host says it is in. Pressing it is always the same thing, `context.connections.open`, which the host answers by starting the connection first when it
 * is not connected (the host never leaves a page to start one) and opening it once it is: so a connection that can be used, or that has not been started, is opened; one that needs a sign-in is offered the sign-in,
 * which is the start again (the credentials are asked for again by the start); and one that was refused, whose certificate is not trusted, that did not answer or that did not start is offered a retry, which is the
 * start again as well, pressed by the person and never by the page: nothing here asks again by itself. While the host is doing something to the connection (a start of its own, a check, a disconnect, a removal) the
 * button is busy.
 */
export function primaryOf({ state, busy }: Pick<ConnectionRow, 'state' | 'busy'>): Primary {
  const working = busy !== undefined || state === 'connecting';
  switch (state) {
    case 'connected':
    case 'connecting':
    case 'disconnected':
      return { label: 'Open', prominent: false, busy: working };
    case 'unauthorized':
      return { label: 'Sign in', prominent: true, busy: working };
    case 'forbidden':
    case 'certificate':
    case 'unreachable':
    case 'failed':
      return { label: 'Retry', prominent: false, busy: working };
  }
}

/** What the host is doing to a connection, in the place of the state's word (the host's own sentences name them: connecting, being checked, disconnecting, being removed). */
export const BUSY_WORDS: Readonly<Record<ConnectionBusyV1, string>> = { connecting: 'Connecting…', checking: 'Checking…', disconnecting: 'Disconnecting…', removing: 'Removing…' };

/** What a row says of where the connection stands: the host's word for its state, or what the host is doing to it, with the role that draws the glyph. */
export function standingOf({ word, role, busy }: Pick<ConnectionRow, 'word' | 'role' | 'busy'>): { readonly word: string; readonly role: StatusRole } {
  return busy === undefined ? { word, role } : { word: BUSY_WORDS[busy], role: 'progress' };
}

/** What is under way, as the reason a verb is refused: the host refuses a second verb on a connection, and its own stop waits behind a start that does not end. */
const UNDER_WAY: Readonly<Record<ConnectionBusyV1, string>> = {
  connecting: 'A start is under way.',
  checking: 'A check is under way.',
  disconnecting: 'A disconnect is under way.',
  removing: 'A removal is under way.',
};

/** What the menu of a connection allows: for each verb, why it is not (the reason the menu says in its tip), or undefined when it is. */
export type Allowed = {
  readonly open: string | undefined;
  readonly connect: string | undefined;
  readonly check: string | undefined;
  readonly disconnect: string | undefined;
  readonly remove: string | undefined;
};

/**
 * The verbs a connection may be given now, by the mock's rules (`connectionMenuItems`): none while the host is doing something to it, which it would refuse in a sentence of its own (`ConnectionsHostV1`: one verb at
 * a time, and a connection that is connecting is not checked, disconnected or removed); Connect only when it is not connected; Check and Disconnect only when it is.
 */
export function allowedOf({ state, busy }: Pick<ConnectionRow, 'state' | 'busy'>): Allowed {
  const working = busy ?? (state === 'connecting' ? 'connecting' : undefined);
  const refused = working === undefined ? undefined : `${UNDER_WAY[working]} Try again when it has finished.`;
  const connected = state === 'connected';
  return {
    open: refused,
    connect: refused ?? (connected ? 'Already connected.' : undefined),
    check: refused ?? (connected ? undefined : 'Connect first to check it.'),
    disconnect: refused ?? (connected ? undefined : state === 'disconnected' ? 'Already disconnected.' : 'Not connected.'),
    remove: refused,
  };
}

/** The border of a card tells a connection in trouble from one that is not, and its word beside it says the same: a tone is never the only cue. */
export const toneOf = (role: StatusRole): 'warning' | 'error' | undefined => (role === 'error' ? 'error' : role === 'attention' ? 'warning' : undefined);
