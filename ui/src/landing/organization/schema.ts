import { isObject } from '../../kinds/object';

// The person's organization of their connections, as this plugin keeps it in its own saved data (the landing plan, §5): ONE JSON document under one key, `organization.v1`, that only this plugin reads and writes. It holds what a
// kubeconfig cannot say (so far, which connections are pinned) and it is the person's: nothing of it is given to another plugin (`extensions/connection.ts` builds its facts from the host's connection alone, and a test holds them to
// their five keys). Framework-free, so every rule here is a test with no page.
//
// HOW IT EVOLVES (the rule every slice that adds to it keeps; the README of `ui/src/kinds` says it too):
//   `organization.v1` is one key for good. `version` counts breaking changes only (retype, rename or re-meaning of a known member, or a new cross-member invariant); a newer version is read-only and never written. Everything else is
//   additive inside v1: optional members at any depth; readers ignore what they do not know; writers return unknown members unchanged at the depth found (tested by a round-trip over every operation: `operations` below). Known members
//   never change type or meaning; readers check shape, not limits. A collection item that fails admission is carried opaque and shown unavailable, never dropped (the one exception: a BOUNDED LOG, `recent.v1`, drops its oldest valid entries
//   when a write is made; the items that are not entries are still carried). Edits are field-level, idempotent operations on the fresh document; only `changeIn` may `swap` (`store.ts`; `recent.v1` keeps this rule too). Data of different size
//   or churn gets its own key.
//
// WHERE THE REST WILL LIVE: the per-connection identities (tags, note, colour and environment) in their OWN key, `identities.v1` (`identities.ts`, built: it keeps this rule): with 1,024 connections and modest tags and notes they measure 286 to
// 514 KiB, which the cap of this document does not hold. The recent connections are in `recent.v1` (`recent.ts`, built: it keeps this rule, and reads and writes through the same engine, `store.ts`), the table's columns in `table.v1` (`table.ts`, built: the same), the import's
// record in `migration.v1` (`migration.ts`, built: the same; the plan's trigger for the import, `organization.v1` absent, is false after the first pin).
//
// READING is SHAPE, and WRITING is LIMITS. A value that comes out of the store is data of an unknown hand, so its shape is checked before anything draws it: a document of a later version, or one that is not the shape of this version,
// is never interpreted and never written over (the pages show an empty organization, read-only, with one sentence). Nothing else is refused when it is read: not a count, a length or a size, so that a document that a later build, an
// older one or another tool took past a limit is still shown, and a person can unpin their way out of it. An item of `pins` that is not a key is carried as it was, never shown and never dropped. WRITING is an OPERATION: a pure function
// of the document as it is when the write is made, so that a write that lost a race is made again on the document that won it (`store.ts`) and never sent again as it was read. The limits bind the writer (`refusal`).

/** The key of the plugin's saved data that holds the document. */
export const ORGANIZATION_KEY = 'organization.v1';

const VERSION = 1;

/**
 * What binds a WRITER and never a reader: at most `pins` connections pinned (each once); a key whose JSON text, without its quotes, is at most `key` bytes (this plugin's ids are at most 59 ASCII characters: `pkg/connid`); the whole
 * document at most `bytes` bytes of JSON text, which is what the host's accessor counts (it refuses at twice that). The first two hold what this build writes far under the third (`schema.test.ts` derives the worst case). A write that
 * does not make the document larger than it was is allowed whatever it was: that is how a person unpins their way out of a document that a limit was passed in.
 */
export const LIMITS = { pins: 1_024, key: 96, bytes: 256 * 1_024 } as const;

export type OrganizationV1 = {
  readonly version: typeof VERSION;
  /** The `pins` member as it was read, item by item and in its order: a key, or an item this build cannot read (kept as it was, never shown, never dropped). */
  readonly items: readonly unknown[];
  /** The connections pinned: the keys among the items, each once, in the order they were pinned. */
  readonly pins: readonly string[];
  /** Whether the Connections card of the home page is collapsed: `connectionsCollapsed: true`, a member that is read here and stays in `carried` as it was (any other value reads as open). */
  readonly collapsed: boolean;
  /** The members of the document that this build has no meaning for (what a later slice adds to version 1): kept as they were read and written back as they were. */
  readonly carried: Readonly<Record<string, unknown>>;
};

/** An item of `pins` that this build can read: a connection's key as the host gives it, which is text and not empty. */
const isKey = (item: unknown): item is string => typeof item === 'string' && item !== '';

function make(carried: Readonly<Record<string, unknown>>, items: readonly unknown[]): OrganizationV1 {
  return { version: VERSION, items, pins: [...new Set(items.filter(isKey))], collapsed: carried.connectionsCollapsed === true, carried };
}

export const EMPTY: OrganizationV1 = make({}, []);

/** What admission makes of a stored value: an organization, or the reason it is not read (and so never written over). */
export type Admitted = { readonly kind: 'ready'; readonly organization: OrganizationV1 } | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/** What reading the document of one key by its SHAPE says (the rule of this file, for every key of the plugin's saved data): nothing stored, the document (what is under its `member` as it was, and every other member but its version as they were), or why it is not read. */
export type Read<Held> =
  | { readonly kind: 'empty' }
  | { readonly kind: 'document'; readonly held: Held; readonly carried: Readonly<Record<string, unknown>> }
  | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/**
 * The document a stored value says, by its SHAPE, for a `member` of the shape `shaped` says (`none` when it is not there). Nothing stored (`undefined`) is an empty document that may be written. An integer version after `version` is
 * `newer` whatever else the document says (it is not interpreted). Anything else that is not the shape of this version is `malformed`: no object (a stored `null` too), no `version`, a member that is there and is not the shape. No limit is read: a
 * count, a length or a size past what a writer may write is read as it is. A member this version does not know is carried.
 */
function readShaped<Held>(value: unknown, member: string, version: number, none: Held, shaped: (held: unknown) => held is Held): Read<Held> {
  if (value === undefined) {
    return { kind: 'empty' };
  }

  if (!isObject(value)) {
    return { kind: 'unreadable', why: 'malformed' };
  }

  const { version: stored, [member]: held = none, ...carried } = value;
  if (typeof stored === 'number' && Number.isInteger(stored) && stored > version) {
    return { kind: 'unreadable', why: 'newer' };
  }

  return stored === version && shaped(held) ? { kind: 'document', held, carried } : { kind: 'unreadable', why: 'malformed' };
}

/** `readShaped` for a `member` that is a list (`pins`, and the `entries` of `recent.v1`): the list as it was, item by item. */
export const readDocument = (value: unknown, member: string, version: number): Read<readonly unknown[]> =>
  readShaped<readonly unknown[]>(value, member, version, [], (held): held is readonly unknown[] => Array.isArray(held));

/** `readShaped` for a `member` that is a record by key (the `entries` of `identities.v1`): the record as it was, entry by entry. */
export const readRecordDocument = (value: unknown, member: string, version: number): Read<Readonly<Record<string, unknown>>> =>
  readShaped<Readonly<Record<string, unknown>>>(value, member, version, {}, isObject);

/**
 * The organization a stored value says (`readDocument`). An item of `pins` that is not a key is kept in `items` and is no pin; a repeated pin is one pin.
 */
export function admit(value: unknown): Admitted {
  const read = readDocument(value, 'pins', VERSION);
  if (read.kind === 'unreadable') {
    return read;
  }

  return { kind: 'ready', organization: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

/** What the page says when it cannot change what is stored: one sentence for each reason it could not be read. */
export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved organization was written by a newer version of this plugin, so it is shown empty and cannot be changed here.',
  malformed: 'Your saved organization could not be read, so it is shown empty and cannot be changed.',
};

/** The JSON that the store holds for an organization: its version and pins as they were read (and changed), and the members of a later slice as they were read. */
export const documentOf = ({ items, carried }: OrganizationV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, pins: items });

/** The size of a value as the host's accessor counts it: the bytes of its JSON text. */
export const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** The id of a folder or a view: 24 random hex digits made in the window (`randomUUID` needs a secure context, and the host serves a browser over plain http). */
export const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Which side of its neighbour an item of a list the person put in order (the folders, the saved views) is moved to: `up` is before it, `down` after. */
export type Way = 'up' | 'down';

/**
 * `stored` with the item `id` put on the `way` side of the item `next`, the one the person saw beside it, and no other item moved: every item stays, the ones this build cannot read too. Nothing to change (`undefined`) when either is not there
 * (another window took it out), they are one, or the item is on that side already (another window made the same move): a move made twice is made once, and one made over an order another window changed puts the item past `next` wherever both are.
 */
export function movedPast(stored: readonly unknown[], items: readonly { readonly id: string; readonly stored: unknown }[], id: string, way: Way, next: string): readonly unknown[] | undefined {
  const item = items.find((candidate) => candidate.id === id)?.stored;
  const other = items.find((candidate) => candidate.id === next)?.stored;
  const from = stored.indexOf(item);
  const at = stored.indexOf(other);
  if (from < 0 || at < 0 || from === at || (from < at) === (way === 'up')) {
    return undefined;
  }

  const rest = stored.filter((candidate) => candidate !== item);
  return rest.toSpliced(rest.indexOf(other) + (way === 'down' ? 1 : 0), 0, item);
}

/** What a write says when a limit refuses it: one sentence for each. */
export const REFUSED = {
  key: 'That connection cannot be pinned.',
  pins: `You can pin at most ${LIMITS.pins.toLocaleString('en-US')} connections.`,
  bytes: 'Your saved organization is too large to add to.',
} as const;

/** What an operation answers: the organization it makes (`current` itself when there is nothing to change), or the sentence of why it cannot be done. */
export type Operation = (current: OrganizationV1) => OrganizationV1 | string;

/** A key a writer may write: text that is not empty and, as JSON text without its quotes, at most `LIMITS.key` bytes (a pin and a folder's member alike). */
export const writable = (key: string): boolean => isKey(key) && bytesOf(key) - 2 <= LIMITS.key;

/** Pins a connection, after the ones pinned. Pinned already: nothing to change. A key a writer may not write (empty, or past `LIMITS.key`) is a sentence. */
export const pin =
  (key: string): Operation =>
  (current) => {
    if (current.pins.includes(key)) {
      return current;
    }

    return writable(key) ? make(current.carried, [...current.items, key]) : REFUSED.key;
  };

/** Pins these connections after the ones pinned, in this order and in one write; one pinned already stays where it is. All of them pinned: nothing to change. A key a writer may not write is a sentence. */
export const pinAll =
  (keys: readonly string[]): Operation =>
  (current) => {
    const fresh = [...new Set(keys)].filter((key) => !current.pins.includes(key));
    return fresh.length === 0 ? current : fresh.every(writable) ? make(current.carried, [...current.items, ...fresh]) : REFUSED.key;
  };

/** Unpins a connection: every copy of its key, and nothing else. Not pinned: nothing to change. */
export const unpin =
  (key: string): Operation =>
  (current) =>
    current.pins.includes(key) ? make(current.carried, current.items.filter((item) => item !== key)) : current;

/** Collapses the Connections card of the home page, or opens it: the member `connectionsCollapsed` and nothing else. Already so: nothing to change. */
export const collapseConnections =
  (collapsed: boolean): Operation =>
  (current) => {
    const { connectionsCollapsed: _, ...rest } = current.carried;
    return current.collapsed === collapsed ? current : make(collapsed ? { ...rest, connectionsCollapsed: true } : rest, current.items);
  };

/** Every operation, by name. `schema.test.ts` makes each one over a document that has members and items this build does not know and holds it to returning them as they were: an operation added later is added here, and so to that test. */
export const operations = { pin, pinAll, unpin, collapseConnections } as const;

/**
 * Whether a write may be made: the limits bind the WRITER. A write that makes a count or the size pass its limit, and makes it larger than it was, is refused with its sentence. One that leaves each no larger than it was is always
 * allowed, even where it was past the limit already (a later build, an older one or another tool took it there), so that a person can unpin their way out. Answers nothing when the write may be made.
 */
export function refusal(before: OrganizationV1, after: OrganizationV1): string | undefined {
  if (after.pins.length > LIMITS.pins && after.pins.length > before.pins.length) {
    return REFUSED.pins;
  }

  const size = bytesOf(documentOf(after));
  return size > LIMITS.bytes && size > bytesOf(documentOf(before)) ? REFUSED.bytes : undefined;
}
