import type { KindDefinition } from '../definition';
import { isObject, type Json } from '../object';
import type { KindStatus } from '../status';

import { conditionRows } from './conditions';
import { annotationModels, labelModels } from './metadata';
import { conditionInputs, detailMeta } from './object';
import { facts, overviewModel, type KindOverview } from './overview';
import { managedByFact, ownerFact } from './provenance';

// The page of one object of a kind whose definition says nothing of one: what every object says of itself (its owner, its conditions, its labels and annotations), so that each kind has a page, and on it the YAML.

const NOTHING: Json = {};

/** `kind` with the plain page of one object where its definition has none. */
// The registry's kinds have their row type erased (`index.ts`).
// oxlint-disable-next-line typescript/no-explicit-any
export function withPage(kind: KindDefinition<any>): KindDefinition<any> {
  if (kind.detail !== undefined) return kind;

  const id = kind.kind.toLowerCase();
  return {
    ...kind,
    detail: {
      // A kind that says its plural for one object (Endpoints) keeps the ids of its two pages apart.
      page: id === kind.page ? `${id}-object` : id,
      identity: kind.namespaced ? ['namespace', 'name'] : ['name'],
      overview: overviewModel((host, resolve): KindOverview => {
        const row = kind.model.row(host) as { readonly status?: KindStatus; readonly createdAt: number | undefined };
        const body = host.record.body;
        const { metadata, status } = isObject(body) ? body : NOTHING;
        const meta = detailMeta(metadata);
        return {
          state: row.status,
          createdAt: row.createdAt,
          details: facts(ownerFact(meta, resolve), managedByFact(meta)),
          conditions: conditionRows(conditionInputs(isObject(status) ? status.conditions : undefined)),
          labels: labelModels(meta.labels),
          annotations: annotationModels(meta.annotations),
        };
      }),
    },
  };
}
