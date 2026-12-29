import { isObject } from '../kinds/object';

// How a document of the plugin's saved data is read, whatever its key: by its SHAPE alone. A document of a later version, or one that is not the shape of its version, is never interpreted and never written over; a count, a length or a size refuses
// nothing here, and a member that is not known is carried. The limits bind the writer (`Kind.refusal` in `store.ts`). Framework-free, and nothing here knows who keeps which document (`boundary.test.ts`).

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

/** The size of a value as the host's accessor counts it: the bytes of its JSON text. */
export const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
