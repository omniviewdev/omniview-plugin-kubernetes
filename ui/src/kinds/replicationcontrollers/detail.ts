import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, controllerOf, detailMeta, podTemplateOf } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { isObject, member, type Json } from '../object';

import { replicationControllerObject } from './object';
import { replicationControllerRow } from './row';

// The page of one ReplicationController: its replicas, owner, images, service account and selector, and its conditions.

const NOTHING: Json = {};

export const replicationControllerOverview = overviewModel((host, resolve): KindOverview => {
  const row = replicationControllerRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  const spec = isObject(body.spec) ? body.spec : NOTHING;
  const owner = controllerOf(meta.ownerReferences);
  const account = podTemplateOf(spec).serviceAccountName;
  return {
    state: row.status,
    createdAt: row.createdAt,
    details: facts(
      textFact('replicas', 'Replicas', row.desired === undefined || row.ready === undefined ? undefined : `${row.ready}/${row.desired} ready`),
      refFact('owner', 'Owner', owner === undefined ? undefined : { kind: owner.kind, name: owner.name, namespace: meta.namespace }, { resolve }),
      textFact('containers', 'Containers', row.containers?.join(', '), { wide: true }),
      textFact('images', 'Images', row.images?.join(', '), { mono: true, wide: true }),
      refFact('serviceAccount', 'Service account', account === undefined ? undefined : { kind: 'ServiceAccount', name: account, namespace: meta.namespace }, { text: account, resolve }),
      tagsFact('selector', 'Selector', Object.entries(replicationControllerObject(host).spec?.selector ?? {}).map(([key, value]) => ({ key, value })), { wide: true }),
    ),
    conditions: conditionRows(conditionInputs(member(body.status, 'conditions'))),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
