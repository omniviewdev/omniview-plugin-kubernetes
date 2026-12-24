import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { cellFact, facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { statusCell } from '../display';
import { isObject, type Json } from '../object';

import { componentStatusRow } from './row';

// The page of one ComponentStatus: the health the API server reports for one part of the control plane, and that the API is deprecated.

const NOTHING: Json = {};

export const componentStatusOverview = overviewModel((host): KindOverview => {
  const row = componentStatusRow(host);
  const { labels, annotations } = detailMeta((isObject(host.record.body) ? host.record.body : NOTHING).metadata);
  return {
    state: row.status,
    createdAt: row.createdAt,
    details: facts(
      row.status === undefined ? undefined : cellFact('status', 'Status', statusCell(row.status, '')),
      textFact('message', 'Message', row.message, { wide: true }),
      textFact('error', 'Error', row.error, { wide: true }),
      textFact('api', 'API', 'Deprecated since Kubernetes 1.19', { tip: 'A managed control plane can report a component as unhealthy only because the API server cannot reach it.' }),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
