import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta, selectorOf } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { selectorItems } from '../detail/text';
import { bytesText } from '../fields';
import { isObject, type Json } from '../object';
import { quantityOf } from '../quantity';

import { csiStorageCapacityObject } from './object';
import { csiStorageCapacityRow } from './row';

// The page of one CSIStorageCapacity: the class, what is free, the largest volume and the part of the cluster it is said of.

const NOTHING: Json = {};

const size = (value: number | undefined): string | undefined => (value === undefined ? undefined : bytesText(value));

export const csiStorageCapacityOverview = overviewModel((host, resolve): KindOverview => {
  const row = csiStorageCapacityRow(host);
  const body = isObject(host.record.body) ? host.record.body : NOTHING;
  const meta = detailMeta(body.metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      refFact('storageClass', 'Storage class', row.storageClass === undefined ? undefined : { kind: 'StorageClass', name: row.storageClass }, { text: row.storageClass, resolve }),
      textFact('capacity', 'Capacity', size(row.capacity)),
      textFact('maximumVolumeSize', 'Maximum volume size', size(quantityOf(csiStorageCapacityObject(host).maximumVolumeSize))),
      tagsFact('nodeTopology', 'Node topology', selectorItems(selectorOf(body.nodeTopology)), { wide: true }),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
