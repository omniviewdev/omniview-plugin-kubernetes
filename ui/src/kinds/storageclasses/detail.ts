import type { StatusSummaryItem } from '@omniviewdev/kit';

import type { KindCommands } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { bodyOf, isObject, type Json } from '../object';

import { storageClassRow } from './row';

// The page of one StorageClass: who provisions its volumes, what becomes of them when their claim goes, when they bind, whether a claim may grow, and whether it is the default class of the cluster (the
// annotation `storageclass.kubernetes.io/is-default-class`, or its beta spelling). The parameters are not shown: they are the provisioner's own and the page has no rule for them yet.

const NOTHING: Json = {};

const DEFAULT_CLASS = ['storageclass.kubernetes.io/is-default-class', 'storageclass.beta.kubernetes.io/is-default-class'];

export const storageClassOverview = overviewModel((host): KindOverview => {
  const row = storageClassRow(host);
  const body = bodyOf(host);
  const { metadata } = isObject(body) ? body : NOTHING;
  const { labels, annotations } = detailMeta(metadata);
  const isDefault = DEFAULT_CLASS.some((key) => annotations[key] === 'true');
  const summary: readonly StatusSummaryItem[] = row.provisioner === undefined ? [] : [{ text: row.provisioner }];
  return {
    state: undefined,
    createdAt: row.createdAt,
    summary,
    details: facts(
      textFact('provisioner', 'Provisioner', row.provisioner, { mono: true }),
      textFact('reclaimPolicy', 'Reclaim policy', row.reclaimPolicy),
      textFact('binding', 'Binding mode', row.binding),
      textFact('expansion', 'Volume expansion', row.expansion === undefined ? undefined : row.expansion ? 'Allowed' : 'Not allowed'),
      textFact('default', 'Default class', isDefault ? 'Yes' : undefined),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});

/** The commands of a StorageClass's header: Delete and the menu. Every one of them is offered unavailable (`../detail/commands.ts`). */
export function storageClassCommands(): KindCommands {
  return {
    danger: { id: 'delete', label: 'Delete' },
    menu: [{ id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }],
  };
}
