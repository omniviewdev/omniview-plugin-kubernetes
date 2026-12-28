import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, textFact, type KindOverview } from '../detail/overview';
import { isObject, type Json } from '../object';

import { volumeAttachmentObject } from './object';
import { volumeAttachmentRow } from './row';

// The page of one VolumeAttachment: what is attached where and by whom, whether it is, and what went wrong.

const NOTHING: Json = {};

export const volumeAttachmentOverview = overviewModel((host, resolve): KindOverview => {
  const row = volumeAttachmentRow(host);
  const meta = detailMeta((isObject(host.record.body) ? host.record.body : NOTHING).metadata);
  return {
    state: undefined,
    createdAt: row.createdAt,
    details: facts(
      textFact('attacher', 'Attacher', row.attacher),
      refFact('volume', 'PersistentVolume', row.volume === undefined ? undefined : { kind: 'PersistentVolume', name: row.volume }, { text: row.volume, resolve }),
      refFact('node', 'Node', row.node === undefined ? undefined : { kind: 'Node', name: row.node }, { text: row.node, resolve }),
      textFact('attached', 'Attached', row.attached === undefined ? undefined : row.attached ? 'Yes' : 'No'),
      textFact('attachError', 'Attach error', row.attachError, { wide: true }),
      textFact('detachError', 'Detach error', volumeAttachmentObject(host).detachError, { wide: true }),
    ),
    conditions: [],
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
