import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact, ownerFact } from '../detail/provenance';
import { isObject, text, type Json } from '../object';

import { ingressClassRow } from './row';

// The page of one IngressClass: the controller that serves it, whether it is the cluster's default, and the object its parameters name. Which Ingresses use it is not on the object: the host's Relationships section says it, under "Used by" (the `uses` edges the plugin declares from `spec.ingressClassName`).

const NOTHING: Json = {};

/** The annotation that makes a class the one an Ingress that names none gets. */
export const DEFAULT_CLASS = 'ingressclass.kubernetes.io/is-default-class';

export const ingressClassOverview = overviewModel((host, resolve): KindOverview => {
  const row = ingressClassRow(host);
  const body = host.record.body;
  const { metadata, spec } = isObject(body) ? body : NOTHING;
  const meta = detailMeta(metadata);
  const parameters = isObject(spec) && isObject(spec.parameters) ? spec.parameters : NOTHING;
  const kind = text(parameters.kind);
  const name = text(parameters.name);
  const group = text(parameters.apiGroup);
  const scope = text(parameters.scope);
  const namespace = text(parameters.namespace);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('controller', 'Controller', row.controller, { mono: true, wide: true }),
      textFact('default', 'Default class', meta.annotations[DEFAULT_CLASS] === 'true' ? 'Yes' : undefined, { tip: 'An Ingress that names no class is served by this one.' }),
      kind === undefined || name === undefined
        ? undefined
        : textFact('parameters', 'Parameters', `${kind} ${scope === 'Namespace' && namespace !== undefined ? `${namespace}/` : ''}${name}`, group === undefined || group === '' ? {} : { tip: `API group ${group}` }),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
