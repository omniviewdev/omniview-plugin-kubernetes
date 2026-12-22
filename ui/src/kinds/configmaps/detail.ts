import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact, ownerFact } from '../detail/provenance';
import { bytesText } from '../fields';
import { bodyOf, flag, isObject, type Json } from '../object';

import { configMapRow } from './row';

// The page of one ConfigMap: what it says of the object a record holds, from the mock's `OVERVIEW.ConfigMap` (MOCK k8s-resource-definitions.js; K59). A ConfigMap has no state, so the header says none. The
// values of `data` and `binaryData` are NOT read here: the Keys and Size rows say how many keys there are and how many bytes they come to, both as the list derives them (`configMapRow`), and the page shows no value.

const NOTHING: Json = {};

export const configMapOverview = overviewModel((host, resolve): KindOverview => {
  const row = configMapRow(host);
  const body = bodyOf(host);
  const { metadata, immutable } = isObject(body) ? body : NOTHING;
  const meta = detailMeta(metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    // The Keys and Size rows were the line that led the first screen: `3 keys` and `1 KiB`, from the list's own count and size. An object that is not a ConfigMap has neither: no zero is made up for it. Only an object that says
    // `immutable: true` has the Immutable row: false, or no word at all, is a ConfigMap that can change.
    details: facts(
      textFact('keys', 'Keys', row.names === undefined || row.size === undefined ? undefined : row.names.length.toLocaleString('en-US')),
      textFact('size', 'Size', row.names === undefined || row.size === undefined ? undefined : bytesText(row.size)),
      textFact('immutable', 'Immutable', flag(immutable) === true ? 'Yes' : undefined),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
