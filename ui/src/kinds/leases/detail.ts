import { annotationModels, labelModels } from '../detail/metadata';
import { controllerOf, detailMeta } from '../detail/object';
import { facts, momentFact, overviewModel, refFact, textFact, type KindOverview } from '../detail/overview';
import { isObject, type Json } from '../object';

import { leaseRow } from './row';

// The page of one Lease: who holds it, since when, when it was last renewed and for how long a renewal holds.

const NOTHING: Json = {};

export const leaseOverview = overviewModel((host, resolve): KindOverview => {
  const row = leaseRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  const owner = controllerOf(meta.ownerReferences);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('holder', 'Holder', row.holder, { mono: true }),
      momentFact('acquired', 'Held since', row.acquiredAt),
      momentFact('renewed', 'Renewed', row.renewedAt),
      textFact('duration', 'Lease duration', row.duration === undefined ? undefined : `${row.duration.toLocaleString('en-US')}s`),
      textFact('transitions', 'Transitions', row.transitions?.toLocaleString('en-US')),
      refFact('owner', 'Owner', owner === undefined ? undefined : { kind: owner.kind, name: owner.name, namespace: meta.namespace }, { resolve }),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
