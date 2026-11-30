import { isObject } from '../../kinds/object';

// The person's organization of their connections, as this plugin keeps it in its own saved data (the landing plan, §5): ONE JSON document under one key, `organization.v1`, that only this plugin reads and writes. It holds what a
// kubeconfig cannot say (so far, which connections are pinned) and it is the person's: nothing of it is given to another plugin (`extensions/connection.ts` builds its facts from the host's connection alone, and a test holds them to
// their five keys). Framework-free, so every rule here is a test with no page.
//
// READING is ADMISSION. A value that comes out of the store is data of an unknown hand, so it is checked before anything draws it. A document of a later version, or one that is not what this version writes, is never interpreted and
// never written over: the pages show an empty organization, read-only, with one sentence, and what is stored stays as it is. WRITING is an OPERATION: a pure function of the document as it is when the write is made, so that a write that
// lost a race is made again on the document that won it (`store.ts`) and never sent again as it was read.

/** The key of the plugin's saved data that holds the document. */
export const ORGANIZATION_KEY = 'organization.v1';

const VERSION = 1;

/**
 * The most the document holds (the plan's §5.2). A key is a connection's id: this plugin's are at most 59 characters (`pkg/connid`), so 128 is room and no more. A write that would pass `bytes` is refused with a sentence, and the
 * host's own accessor refuses at twice that.
 */
export const LIMITS = { pins: 1_024, key: 128, bytes: 256 * 1_024 } as const;

export type OrganizationV1 = {
  readonly version: typeof VERSION;
  /** The pinned connections, by key, in the order they were pinned. A key that no connection has is kept, never dropped: a kubeconfig can be away for a while, and its connection comes back with the same key. */
  readonly pins: readonly string[];
  /** The members of the document that this build has no meaning for (what a later slice adds to version 1): kept as they were read and written back as they were, so that pinning with an older build loses no folder and no tag. */
  readonly carried: Readonly<Record<string, unknown>>;
};

export const EMPTY: OrganizationV1 = { version: VERSION, pins: [], carried: {} };

/** What admission makes of a stored value: an organization, or the reason it is not read (and so never written over). */
export type Admitted = { readonly kind: 'ready'; readonly organization: OrganizationV1 } | { readonly kind: 'unreadable'; readonly why: 'newer' | 'malformed' };

/** A connection's key as a document holds it: text, not empty, and short. */
const isKey = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= LIMITS.key;

/**
 * The organization a stored value says. Nothing stored (`undefined`) is an empty organization that may be written. A version after this one is `newer` whatever else the document says (it is not interpreted), and anything else
 * that is not exactly what this version writes is `malformed`: no object, no version 1, pins that are not a list of at most `LIMITS.pins` keys. A repeated pin is read once. A member this version does not know is carried.
 */
export function admit(value: unknown): Admitted {
  if (value === undefined) {
    return { kind: 'ready', organization: EMPTY };
  }

  if (!isObject(value)) {
    return { kind: 'unreadable', why: 'malformed' };
  }

  const { version, pins = [], ...carried } = value;
  if (typeof version === 'number' && Number.isInteger(version) && version > VERSION) {
    return { kind: 'unreadable', why: 'newer' };
  }

  if (version !== VERSION || !Array.isArray(pins) || pins.length > LIMITS.pins || !pins.every(isKey)) {
    return { kind: 'unreadable', why: 'malformed' };
  }

  return { kind: 'ready', organization: { version: VERSION, pins: [...new Set<string>(pins)], carried } };
}

/** What the page says when it cannot change what is stored: one sentence for each reason it could not be read. */
export const UNREADABLE: Readonly<Record<'newer' | 'malformed', string>> = {
  newer: 'Your saved organization was written by a newer version of this plugin, so it is shown empty and cannot be changed here.',
  malformed: 'Your saved organization could not be read, so it is shown empty and cannot be changed.',
};

/** The JSON that the store holds for an organization: its version and pins, and the members of a later slice as they were read. */
export const documentOf = ({ version, pins, carried }: OrganizationV1): Readonly<Record<string, unknown>> => ({ ...carried, version, pins });

/** What an operation answers: the organization it makes (`current` itself when there is nothing to change), or the sentence of why it cannot be done. */
export type Operation = (current: OrganizationV1) => OrganizationV1 | string;

/** Pins a connection, after the ones pinned. Pinned already: nothing to change. */
export const pin =
  (key: string): Operation =>
  (current) => {
    if (current.pins.includes(key)) {
      return current;
    }

    if (!isKey(key)) {
      return 'That connection cannot be pinned.';
    }

    return current.pins.length >= LIMITS.pins ? `You can pin at most ${LIMITS.pins.toLocaleString('en-US')} connections.` : { ...current, pins: [...current.pins, key] };
  };

/** Unpins a connection. Not pinned: nothing to change. */
export const unpin =
  (key: string): Operation =>
  (current) =>
    current.pins.includes(key) ? { ...current, pins: current.pins.filter((pinned) => pinned !== key) } : current;
