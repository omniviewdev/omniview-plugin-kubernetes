import type { StatusSummaryItem } from '@omniviewdev/kit';

import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, textFact, type DetailFact, type KindOverview } from '../detail/overview';
import { counted } from '../detail/text';
import { bodyOf, flag, isObject, objects, text, type Json } from '../object';

import { serviceAccountRow } from './row';

// The page of one ServiceAccount: whether its token is mounted by default, the Secrets it lists and the Secrets its Pods pull images with, each a reference to a Secret of its own namespace (a link: a Secret has a
// page). The page names the Secrets and reads none of them.

const NOTHING: Json = {};

export const serviceAccountOverview = overviewModel((host): KindOverview => {
  const row = serviceAccountRow(host);
  const body = bodyOf(host);
  const { metadata, secrets, imagePullSecrets, automountServiceAccountToken } = isObject(body) ? body : NOTHING;
  const { labels, annotations, namespace } = detailMeta(metadata);
  const names = (list: unknown): readonly string[] => (objects(list) ?? []).flatMap((entry) => text(entry.name) ?? []);
  const secretRefs = (id: string, label: string, list: unknown): readonly DetailFact[] =>
    names(list).flatMap((name, at) => refFact(`${id}-${at}`, label, { kind: 'Secret', name, namespace }, { text: name }) ?? []);
  const automount = flag(automountServiceAccountToken);
  const summary: readonly StatusSummaryItem[] = row.secrets === undefined ? [] : [{ text: counted(row.secrets, 'secret') }];
  return {
    state: undefined,
    createdAt: row.createdAt,
    summary,
    details: [
      ...facts(textFact('automount', 'Automount token', automount === undefined ? undefined : automount ? 'Yes' : 'No')),
      ...secretRefs('secret', 'Secret', secrets),
      ...secretRefs('imagePullSecret', 'Image pull secret', imagePullSecrets),
    ],
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
