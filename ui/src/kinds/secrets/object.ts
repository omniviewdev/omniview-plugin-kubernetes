import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { flag, isObject, member, metadataOf, text, type ObjectMeta } from '../object';

// The part of a Secret that the list reads: its identity, its type and how many keys it has, and nothing that a key holds. This file reads those few members of the record's
// body and counts the entries of `data`.
//
// The plugin's backend sends no value of a Secret (pkg/plugin/resource/resourcers/projection.go): `data` holds one entry for each key, under the key's name, and the entry is `{ size }`, the size of the
// value in bytes; the annotation that holds the applied manifest (`last-applied-configuration`, values and all) is left out. So the entries counted here are keys and sizes. This file still never
// looks into an entry, so that what a backend should send by mistake would reach no row, and a test hands it a record whose
// entries throw when touched.

export type SecretObject = {
  readonly metadata?: ObjectMeta;
  readonly type?: string;
  /** How many keys `data` holds: zero when there is none (the API omits an empty map). Absent for a body that is not an object, or a `data` that is not a map. */
  readonly keys?: number;
};

/** The Secret a record holds. A body that is not a Secret gives an empty one, never an error: one odd object must not take the list down. */
export function secretObject({ record: { body } }: HostRecord): SecretObject {
  if (!isObject(body)) {
    return {};
  }

  const { metadata, type, data } = body;
  return {
    metadata: metadataOf(metadata),
    type: text(type),
    // The names of the keys are counted, and the values behind them are not touched.
    keys: data === undefined ? 0 : isObject(data) ? Object.keys(data).length : undefined,
  };
}

/** What the page of a Secret reads beyond the list: the metadata (labels and annotations) and whether the object is immutable. Both are taken member by member, and `data` is never touched. */
export type SecretDetail = {
  /** The `metadata`, for the shared rules of the labels and annotations. */
  readonly metadata: unknown;
  readonly immutable: boolean | undefined;
};

export function secretDetail({ record: { body } }: HostRecord): SecretDetail {
  return { metadata: member(body, 'metadata'), immutable: flag(member(body, 'immutable')) };
}
