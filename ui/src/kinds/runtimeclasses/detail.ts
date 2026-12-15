import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { bodyOf, isObject, type Json } from '../object';

import { runtimeClassRow } from './row';

// The page of one RuntimeClass: the handler the node's runtime runs the Pods of the class with, the overhead each of them is charged for it, and where they may be scheduled (the node selector and tolerations its `scheduling` states). Which Pods
// and workloads name the class is the Used by card (`../../related/`), from the host's history: the page reads no list of Pods.

const NOTHING: Json = {};

/** A resource list (`overhead.podFixed`) as `name quantity` words, in the object's order: the quantities as the API prints them. */
function resourcesText(value: unknown): string | undefined {
  if (!isObject(value)) {
    return undefined;
  }

  const entries = Object.entries(value).flatMap(([name, quantity]) => (typeof quantity === 'string' ? [`${name} ${quantity}`] : []));
  return entries.length === 0 ? undefined : entries.join(', ');
}

export const runtimeClassOverview = overviewModel((host): KindOverview => {
  const row = runtimeClassRow(host);
  const body = bodyOf(host);
  const { metadata, overhead, scheduling } = isObject(body) ? body : NOTHING;
  const { labels, annotations } = detailMeta(metadata);
  const placed = isObject(scheduling) ? scheduling : NOTHING;
  const selector = isObject(placed.nodeSelector) ? Object.entries(placed.nodeSelector).flatMap(([key, value]) => (typeof value === 'string' ? [{ key, value }] : [])) : [];
  const tolerations = Array.isArray(placed.tolerations) ? placed.tolerations.length : 0;
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('handler', 'Handler', row.handler, { mono: true }),
      textFact('overhead', 'Pod overhead', resourcesText(isObject(overhead) ? overhead.podFixed : undefined)),
      tagsFact('nodeSelector', 'Node selector', selector, { wide: true }),
      textFact('tolerations', 'Tolerations', tolerations === 0 ? undefined : tolerations.toLocaleString('en-US')),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
