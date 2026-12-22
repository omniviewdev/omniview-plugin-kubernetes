import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { card, facts, overviewModel, presentSections, refFact, textFact, type KindOverview } from '../detail/overview';
import { helmRelease, helmReleaseFact, helmReleaseFacts, managedByFact, ownerFact } from '../detail/provenance';

import { secretDetail } from './object';
import { secretRow } from './row';

// The page of one Secret: the type, how many keys it holds and whether it is immutable, who made it and keeps it (its owner, the tool that manages it, the Helm release it belongs to or keeps), and, for the Secret of a service account's
// token, which account it is the token of. The page NEVER shows what a Secret holds: not a value, and not the name of a key. It reads the object member by member (`./object.ts`: `secretDetail`) and never walks `data`; the count of keys is the
// list's own (`secretRow`). The annotations pass the shared rule that keeps a credential's value out of the data. What a Secret's type says of its keys that only its value can tell (the certificate of a TLS Secret, the registries of a pull
// Secret) is not read here: no read of the plugin sends a value, and the page asks for it where it is shown.

/** The type of a Secret that holds a service account's token, and the annotation that names the account. */
const TOKEN_TYPE = 'kubernetes.io/service-account-token';
const TOKEN_ACCOUNT = 'kubernetes.io/service-account.name';

export const secretOverview = overviewModel((host, resolve): KindOverview => {
  const row = secretRow(host);
  const { metadata, immutable } = secretDetail(host);
  const meta = detailMeta(metadata);
  const account = row.type === TOKEN_TYPE ? meta.annotations[TOKEN_ACCOUNT] : undefined;
  const release = helmRelease(meta);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('type', 'Type', row.type, { mono: true }),
      textFact('keys', 'Keys', row.keys === undefined ? undefined : row.keys.toLocaleString('en-US')),
      textFact('immutable', 'Immutable', immutable === true ? 'Yes' : undefined),
      refFact('account', 'Service account', account === undefined || account === '' ? undefined : { kind: 'ServiceAccount', name: account, ...(meta.namespace === undefined ? {} : { namespace: meta.namespace }) }, { text: account, resolve }),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    // The Secret Helm keeps a release in says which release it is, from its labels.
    sections: presentSections(release === undefined ? undefined : card('helm', 'Helm release', helmReleaseFacts(release), { priority: 20 })),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
