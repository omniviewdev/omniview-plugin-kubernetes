import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';

import { secretDetail } from './object';
import { secretRow } from './row';

// The page of one Secret: the type, how many keys it holds and whether it is immutable. The page NEVER shows what a Secret holds: not a value, and not the name of a key. It reads the object member by member
// (`./object.ts`: `secretDetail`) and never walks `data`; the count of keys is the list's own (`secretRow`). The annotations pass the shared rule that keeps a credential's value out of the data.

export const secretOverview = overviewModel((host): KindOverview => {
  const row = secretRow(host);
  const { metadata, immutable } = secretDetail(host);
  const { labels, annotations } = detailMeta(metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('type', 'Type', row.type, { mono: true }),
      textFact('keys', 'Keys', row.keys === undefined ? undefined : row.keys.toLocaleString('en-US')),
      textFact('immutable', 'Immutable', immutable === true ? 'Yes' : undefined),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
