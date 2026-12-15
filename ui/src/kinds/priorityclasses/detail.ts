import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { bodyOf, isObject, type Json } from '../object';

import { priorityClassObject } from './object';
import { priorityClassRow } from './row';

// The page of one PriorityClass: the priority it gives, whether it is the default class (the one a Pod that names none gets), what a Pod of the class may do to a Pod of a lower one, and the words its author gave it. Which Pods and workloads
// name the class is the Used by card (`../../related/`), from the host's history: the page reads no list of Pods.

const NOTHING: Json = {};

export const priorityClassOverview = overviewModel((host): KindOverview => {
  const row = priorityClassRow(host);
  const { description } = priorityClassObject(host);
  const body = bodyOf(host);
  const { labels, annotations } = detailMeta((isObject(body) ? body : NOTHING).metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('value', 'Value', row.value?.toLocaleString('en-US'), { mono: true }),
      textFact('globalDefault', 'Global default', row.globalDefault === undefined ? undefined : row.globalDefault ? 'Yes' : 'No'),
      textFact('preemptionPolicy', 'Preemption policy', row.preemptionPolicy),
      textFact('description', 'Description', description === '' ? undefined : description, { wide: true }),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
