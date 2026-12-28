import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { card, facts, overviewModel, presentSections, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { isObject, text, type Json } from '../object';

import { storageClassRow } from './row';

// The page of one StorageClass: who provisions its volumes, what becomes of them when their claim goes, when they bind, whether a claim may grow, and whether it is the default class of the cluster (the
// annotation `storageclass.kubernetes.io/is-default-class`, or its beta spelling), said either way: a class that is not the default says so. The parameters are the provisioner's own and are shown as it wrote them, one row each; the claims and
// volumes that use the class are not on the object: the host's Relationships section says them, under "Used by" (the `uses` edges the plugin declares from a claim's and a volume's `storageClassName`).

const NOTHING: Json = {};

const DEFAULT_CLASS = ['storageclass.kubernetes.io/is-default-class', 'storageclass.beta.kubernetes.io/is-default-class'];

export const storageClassOverview = overviewModel((host): KindOverview => {
  const row = storageClassRow(host);
  const body = host.record.body;
  const { metadata, parameters, mountOptions } = isObject(body) ? body : NOTHING;
  const { labels, annotations } = detailMeta(metadata);
  const isDefault = DEFAULT_CLASS.some((key) => annotations[key] === 'true');
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('provisioner', 'Provisioner', row.provisioner, { mono: true, wide: true }),
      textFact('reclaimPolicy', 'Reclaim policy', row.reclaimPolicy),
      textFact('binding', 'Binding mode', row.binding),
      textFact('expansion', 'Volume expansion', row.expansion === undefined ? undefined : row.expansion ? 'Allowed' : 'Not allowed'),
      textFact('default', 'Default class', isDefault ? 'Yes' : 'No'),
      tagsFact('mountOptions', 'Mount options', Array.isArray(mountOptions) ? mountOptions.flatMap((option) => text(option) ?? []).map((key) => ({ key })) : []),
    ),
    sections: presentSections(
      card(
        'parameters',
        'Parameters',
        isObject(parameters)
          ? Object.keys(parameters).sort().map((key) => textFact(key, key, text(parameters[key]), { mono: true }))
          : [],
        { placement: 'main', priority: 20 },
      ),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
