import { isObject } from '../../kinds/object';

// The person's organization of their connections, as this plugin keeps it in its own saved data (the landing plan, §5): ONE JSON document under one key, `organization.v1`, that only this plugin reads and writes. It holds what a
// kubeconfig cannot say (so far, which connections are pinned and in which folders) and it is the person's: nothing of it is given to another plugin (`extensions/connection.ts` builds its facts from the host's connection alone, and a test holds them to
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
 * What binds a WRITER and never a reader: at most `pins` connections pinned (each once); a key whose JSON text, without its quotes, is at most `key` bytes (this plugin's ids are at most 59 ASCII characters: `pkg/connid`); at most `folders` folders, each named in at most `name` characters and holding at most `members`
 * connections; the whole document at most `bytes` bytes of JSON text, which is what the host's accessor counts (it refuses at twice that). Pins alone stay far under that (`schema.test.ts` derives the worst case); folders can reach it. A write that
 * does not make the document larger than it was is allowed whatever it was: that is how a person unpins their way out of a document that a limit was passed in.
 */
export const LIMITS = { pins: 1_024, key: 128, bytes: 256 * 1_024, folders: 32, name: 80, members: 1_024 } as const;

export type OrganizationV1 = {
  readonly version: typeof VERSION;
  /** The `pins` member as it was read, item by item and in its order: a key, or an item this build cannot read (kept as it was, never shown, never dropped). */
  readonly items: readonly unknown[];
  /** The connections pinned: the keys among the items, each once, in the order they were pinned. */
  readonly pins: readonly string[];
  /** The `folders` member as it was read, item by item (an item this build cannot read is kept as it was, and is unavailable); absent when the document has none. */
  readonly stored: readonly unknown[] | undefined;
  /** The folders this build reads, in their order. A second folder of one id is as unavailable as an item that is no folder. */
  readonly folders: readonly Folder[];
  /** The members of the document that this build has no meaning for (what a later slice adds to version 1): kept as they were read and written back as they were. */
  readonly carried: Readonly<Record<string, unknown>>;
};

/** An item of `pins` that this build can read: a connection's key as the host gives it, which is text and not empty. */
const isKey = (item: unknown): item is string => typeof item === 'string' && item !== '';

/** What the host drops from the text it shows (`ui-next/shell/core/fields/text.ts`): control, format (bidirectional overrides, zero width, tags) and private-use characters and lone surrogates; but not ZWNJ and ZWJ, which Persian and emoji sequences are spelled with. */
const DROPPED = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;

/** Text as the host cleans the text it shows, in one form (NFC): runs of white space are one space, what is dropped is gone, trimmed. */
export const cleaned = (text: string): string => text.normalize('NFC').replace(/\s+/g, ' ').replace(DROPPED, '').replace(/ {2,}/g, ' ').trim();

/** A folder this build reads: its name as shown, the keys among its members, and the stored object and its members as stored, which a change writes back so that what this build does not know in either is kept. */
export type Folder = {
  readonly id: string;
  readonly name: string;
  readonly members: ReadonlySet<string>;
  readonly stored: Readonly<Record<string, unknown>>;
  readonly held: readonly unknown[];
};

/** A stored item of `folders` this build can read: an object with an id, a name with text in it and a list of members. */
function folderOf(item: unknown): Folder | undefined {
  if (!isObject(item)) {
    return undefined;
  }

  const { id, name, members } = item;
  return typeof id === 'string' && id !== '' && typeof name === 'string' && cleaned(name) !== '' && Array.isArray(members) ? { id, name: cleaned(name), members: new Set(members.filter(isKey)), stored: item, held: members } : undefined;
}

function make(carried: Readonly<Record<string, unknown>>, items: readonly unknown[], stored?: readonly unknown[]): OrganizationV1 {
  const folders = new Map<string, Folder>();
  for (const item of stored ?? []) {
    const folder = folderOf(item);
    if (folder !== undefined && !folders.has(folder.id)) {
      folders.set(folder.id, folder);
    }
  }

  return { version: VERSION, items, pins: [...new Set(items.filter(isKey))], stored, folders: [...folders.values()], carried };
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

  if (read.kind === 'empty') {
    return { kind: 'ready', organization: EMPTY };
  }

  const { folders, ...carried } = read.carried;
  return folders !== undefined && !Array.isArray(folders) ? { kind: 'unreadable', why: 'malformed' } : { kind: 'ready', organization: make(carried, read.held, folders) };
}

/** What the page says when it cannot change what is stored: one sentence for each reason it could not be read. */
export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved organization was written by a newer version of this plugin, so it is shown empty and cannot be changed here.',
  malformed: 'Your saved organization could not be read, so it is shown empty and cannot be changed.',
};

/** The JSON that the store holds for an organization: its version, pins and folders as they were read (and changed), and the members of a later slice as they were read. */
export const documentOf = ({ items, stored, carried }: OrganizationV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, pins: items, ...(stored === undefined ? {} : { folders: stored }) });

/** The size of a value as the host's accessor counts it: the bytes of its JSON text. */
export const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** What a write says when a limit refuses it: one sentence for each. */
export const REFUSED = {
  key: 'That connection cannot be pinned or put in a folder.',
  pins: `You can pin at most ${LIMITS.pins.toLocaleString('en-US')} connections.`,
  bytes: 'Your saved organization is too large to add to.',
  folder: 'That folder is not available.',
  name: `A folder needs a name of 1 to ${LIMITS.name} characters.`,
  duplicate: 'A folder with that name already exists.',
  folders: `You can create at most ${LIMITS.folders} folders.`,
  members: `A folder can hold at most ${LIMITS.members.toLocaleString('en-US')} connections.`,
} as const;

/** What an operation answers: the organization it makes (`current` itself when there is nothing to change), or the sentence of why it cannot be done. */
export type Operation = (current: OrganizationV1) => OrganizationV1 | string;

/** A key a writer may write: text that is not empty and, as JSON text without its quotes, at most `LIMITS.key` bytes. */
const writable = (key: string): boolean => isKey(key) && bytesOf(key) - 2 <= LIMITS.key;

/** Pins a connection, after the ones pinned. Pinned already: nothing to change. A key a writer may not write is a sentence. */
export const pin =
  (key: string): Operation =>
  (current) => {
    if (current.pins.includes(key)) {
      return current;
    }

    return writable(key) ? make(current.carried, [...current.items, key], current.stored) : REFUSED.key;
  };

/** Unpins a connection: every copy of its key, and nothing else. Not pinned: nothing to change. */
export const unpin =
  (key: string): Operation =>
  (current) =>
    current.pins.includes(key) ? make(current.carried, current.items.filter((item) => item !== key), current.stored) : current;

/** Creates a folder after the others, named as a tag is (`cleaned`) and holding `member` when one is given, in one change. A name another folder has, without regard to case, is refused. */
export const createFolder =
  (id: string, name: string, member?: string): Operation =>
  (current) => {
    const text = cleaned(name);
    if (text === '' || text.length > LIMITS.name) {
      return REFUSED.name;
    }

    if (current.folders.some((folder) => folder.name.toLowerCase() === text.toLowerCase())) {
      return REFUSED.duplicate;
    }

    return member !== undefined && !writable(member) ? REFUSED.key : make(current.carried, current.items, [...(current.stored ?? []), { id, name: text, members: member === undefined ? [] : [member] }]);
  };

/** Puts a connection in a folder this build reads, after its members, or takes every copy of it out. Already so: nothing to change. */
export const setMember =
  (id: string, key: string, member: boolean): Operation =>
  (current) => {
    const folder = current.folders.find((candidate) => candidate.id === id);
    if (folder === undefined) {
      return REFUSED.folder;
    }

    if (folder.members.has(key) === member) {
      return current;
    }

    const held = member ? [...folder.held, key] : folder.held.filter((item) => item !== key);
    return member && !writable(key) ? REFUSED.key : make(current.carried, current.items, current.stored?.map((item) => (item === folder.stored ? { ...folder.stored, members: held } : item)));
  };

/** Every operation, by name. `schema.test.ts` makes each one over a document that has members and items this build does not know and holds it to returning them as they were: an operation added later is added here, and so to that test. */
export const operations = { pin, unpin, createFolder, setMember } as const;

/**
 * Whether a write may be made: the limits bind the WRITER. A write that makes a count or the size pass its limit, and makes it larger than it was, is refused with its sentence. One that leaves each no larger than it was is always
 * allowed, even where it was past the limit already (a later build, an older one or another tool took it there), so that a person can unpin their way out. Answers nothing when the write may be made.
 */
export function refusal(before: OrganizationV1, after: OrganizationV1): string | undefined {
  if (after.pins.length > LIMITS.pins && after.pins.length > before.pins.length) {
    return REFUSED.pins;
  }

  if (after.folders.length > LIMITS.folders && after.folders.length > before.folders.length) {
    return REFUSED.folders;
  }

  for (const { id, members } of after.folders) {
    if (members.size > LIMITS.members && members.size > (before.folders.find((folder) => folder.id === id)?.members.size ?? 0)) {
      return REFUSED.members;
    }
  }

  const size = bytesOf(documentOf(after));
  return size > LIMITS.bytes && size > bytesOf(documentOf(before)) ? REFUSED.bytes : undefined;
}
