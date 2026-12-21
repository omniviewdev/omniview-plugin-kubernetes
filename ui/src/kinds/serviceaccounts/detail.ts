import type { DetailListRow } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, listOf, overviewModel, presentSections, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact, ownerFact } from '../detail/provenance';
import { refCell } from '../display';
import { bodyOf, flag, isObject, objects, text, type Json } from '../object';

import { serviceAccountRow } from './row';

// The page of one ServiceAccount: whether its token is mounted by default, and the Secrets it names, each a reference to a Secret of its own namespace (a link: a Secret has a page): the ones its Pods pull images with, and the ones it lists
// as its tokens (the Secrets that held an account's token before the API made them on request; `secrets`). The page names the Secrets and reads none of them, and says nothing of what the account may do: that is the Permissions tab's, which
// reads it from the cluster.

const NOTHING: Json = {};

/** The Secrets a list of references names, once each, as the rows of a list: a link to each. */
const secretRows = (id: string, namespace: string | undefined, list: unknown, resolve: Resolve | undefined): readonly DetailListRow[] => {
  const names = [...new Set((objects(list) ?? []).flatMap((entry) => text(entry.name) ?? []))];
  return names.map((name) => ({ id: `${id}-${name}`, title: refCell({ kind: 'Secret', name, ...(namespace === undefined ? {} : { namespace }) }, name, 'No Secret', resolve) }));
};

export const serviceAccountOverview = overviewModel((host, resolve): KindOverview => {
  const row = serviceAccountRow(host);
  const body = bodyOf(host);
  const { metadata, secrets, imagePullSecrets, automountServiceAccountToken } = isObject(body) ? body : NOTHING;
  const meta = detailMeta(metadata);
  const automount = flag(automountServiceAccountToken);
  const stated = isObject(body);
  return {
    state: undefined,
    createdAt: row.createdAt,
    // The account's own setting, and the platform's when it states none (an object that is no account says nothing): a Pod can say otherwise (`spec.automountServiceAccountToken`), and its page says so.
    details: facts(
      textFact('automount', 'Automount token', !stated ? undefined : automount === false ? 'No' : 'Yes', stated && automount === undefined ? { tip: 'The account does not say: the token is mounted unless a Pod says otherwise.' } : {}),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    sections: presentSections(
      listOf('imagePullSecrets', 'Image pull secrets', secretRows('pull', meta.namespace, imagePullSecrets, resolve), { priority: 20 }),
      listOf('tokenSecrets', 'Token secrets', secretRows('token', meta.namespace, secrets, resolve), { priority: 22 }),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
