import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, textFact, type KindOverview } from '../detail/overview';
import { isObject, type Json } from '../object';

import { csiDriverObject } from './object';
import { csiDriverRow } from './row';

// The page of one CSIDriver: what the cluster does for the volumes of the driver.

const NOTHING: Json = {};

const word = (value: boolean | undefined): string | undefined => (value === undefined ? undefined : value ? 'Yes' : 'No');

export const csiDriverOverview = overviewModel((host): KindOverview => {
  const row = csiDriverRow(host);
  const meta = detailMeta((isObject(host.record.body) ? host.record.body : NOTHING).metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('attach', 'Attach required', word(row.attach)),
      textFact('podInfo', 'Pod info on mount', word(row.podInfo)),
      textFact('storageCapacity', 'Storage capacity', word(row.storageCapacity)),
      textFact('fsGroup', 'Filesystem group policy', row.fsGroup),
      textFact('modes', 'Modes', row.modes?.join(', ')),
      textFact('audiences', 'Token audiences', csiDriverObject(host).audiences.join(', '), { wide: true }),
      textFact('republish', 'Requires republish', word(row.republish)),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
