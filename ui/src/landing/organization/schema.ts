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
// WHERE THE REST WILL LIVE: the per-connection identities (tags, note, colour; the environment will join them) in their OWN key, `identities.v1` (`identities.ts`, built: it keeps this rule): with 1,024 connections and modest tags and notes they measure 286 to
// 514 KiB, which the cap of this document does not hold. The recent connections are in `recent.v1` (`recent.ts`, built: it keeps this rule, and reads and writes through the same engine, `store.ts`), the table's columns will be in `table.v1`, the import's
// marker in `migration.v1` (the plan's trigger for the import, `organization.v1` absent, is false after the first pin).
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
export const LIMITS = { pins: 1_024, key: 128, bytes: 256 * 1_024 } as const;

export type OrganizationV1 = {
  readonly version: typeof VERSION;
  /** The `pins` member as it was read, item by item and in its order: a key, or an item this build cannot read (kept as it was, never shown, never dropped). */
  readonly items: readonly unknown[];
  /** The connections pinned: the keys among the items, each once, in the order they were pinned. */
  readonly pins: readonly string[];
  /** The members of the document that this build has no meaning for (what a later slice adds to version 1): kept as they were read and written back as they were. */
  readonly carried: Readonly<Record<string, unknown>>;
};

/** An item of `pins` that this build can read: a connection's key as the host gives it, which is text and not empty. */
const isKey = (item: unknown): item is string => typeof item === 'string' && item !== '';

function make(carried: Readonly<Record<string, unknown>>, items: readonly unknown[]): OrganizationV1 {
  return { version: VERSION, items, pins: [...new Set(items.filter(isKey))], carried };
}

export const EMPTY: OrganizationV1 = make({}, []);

/** What admission makes of a stored value: an organization, or the reason it is not read (and so never written over). */
export type Admitted = { readonly kind: 'ready'; readonly organization: OrganizationV1 } | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/** What reading the document of one key by its SHAPE says (the rule of this file, for every key of the plugin's saved data): nothing stored, the document (the list under its `member` as it was, and every other member but its version as they were), or why it is not read. */
export type Read =
  | { readonly kind: 'empty' }
  | { readonly kind: 'document'; readonly items: readonly unknown[]; readonly carried: Readonly<Record<string, unknown>> }
  | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/** The same for a document whose `member` is a record by key and not a list: the record as it was, and every other member but its version as they were. */
export type ReadRecord =
  | { readonly kind: 'empty' }
  | { readonly kind: 'document'; readonly entries: Readonly<Record<string, unknown>>; readonly carried: Readonly<Record<string, unknown>> }
  | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/**
 * The document a stored value says, by its SHAPE, for a `member` that has the shape `shaped` says (`none` when it is not there). Nothing stored (`undefined`) is an empty document that may be written. An integer version after `version` is
 * `newer` whatever else the document says (it is not interpreted). Anything else that is not the shape of this version is `malformed`: no object (a stored `null` too), no `version`, a member that is there and is not the shape. No limit is read: a
 * count, a length or a size past what a writer may write is read as it is. A member this version does not know is carried.
 */
function readShaped<Held>(
  value: unknown,
  member: string,
  version: number,
  none: Held,
  shaped: (held: unknown) => held is Held,
):
  | { readonly kind: 'empty' }
  | { readonly kind: 'document'; readonly held: Held; readonly carried: Readonly<Record<string, unknown>> }
  | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' } {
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

/** The document a stored value says when its `member` is a list (`readShaped`): the list as it was, item by item. */
export function readDocument(value: unknown, member: string, version: number): Read {
  const read = readShaped<readonly unknown[]>(value, member, version, [], (held): held is readonly unknown[] => Array.isArray(held));
  return read.kind === 'document' ? { kind: 'document', items: read.held, carried: read.carried } : read;
}

/** The document a stored value says when its `member` is a record by key (`readShaped`): the record as it was, entry by entry. */
export function readRecordDocument(value: unknown, member: string, version: number): ReadRecord {
  const read = readShaped<Readonly<Record<string, unknown>>>(value, member, version, {}, isObject);
  return read.kind === 'document' ? { kind: 'document', entries: read.held, carried: read.carried } : read;
}

/**
 * The organization a stored value says (`readDocument`). An item of `pins` that is not a key is kept in `items` and is no pin; a repeated pin is one pin.
 */
export function admit(value: unknown): Admitted {
  const read = readDocument(value, 'pins', VERSION);
  if (read.kind === 'unreadable') {
    return read;
  }

  return { kind: 'ready', organization: read.kind === 'empty' ? EMPTY : make(read.carried, read.items) };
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

/** What a write says when a limit refuses it: one sentence for each. */
export const REFUSED = {
  key: 'That connection cannot be pinned.',
  pins: `You can pin at most ${LIMITS.pins.toLocaleString('en-US')} connections.`,
  bytes: 'Your saved organization is too large to add to.',
} as const;

/** What an operation answers: the organization it makes (`current` itself when there is nothing to change), or the sentence of why it cannot be done. */
export type Operation = (current: OrganizationV1) => OrganizationV1 | string;

/** Pins a connection, after the ones pinned. Pinned already: nothing to change. A key a writer may not write (empty, or past `LIMITS.key`) is a sentence. */
export const pin =
  (key: string): Operation =>
  (current) => {
    if (current.pins.includes(key)) {
      return current;
    }

    return isKey(key) && bytesOf(key) - 2 <= LIMITS.key ? make(current.carried, [...current.items, key]) : REFUSED.key;
  };

/** Unpins a connection: every copy of its key, and nothing else. Not pinned: nothing to change. */
export const unpin =
  (key: string): Operation =>
  (current) =>
    current.pins.includes(key) ? make(current.carried, current.items.filter((item) => item !== key)) : current;

/** Every operation, by name. `schema.test.ts` makes each one over a document that has members and items this build does not know and holds it to returning them as they were: an operation added later is added here, and so to that test. */
export const operations = { pin, unpin } as const;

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
