import type { StatusSummaryItem } from '@omniviewdev/kit';

import type { KindCommands } from '../definition';
import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { bytesText } from '../fields';
import { bodyOf, isObject, text, type Json } from '../object';
import { quantityOf } from '../quantity';

import { persistentVolumeClaimRow } from './row';

// The page of one PersistentVolumeClaim: its state is the list's word (`persistentVolumeClaimRow`), and its details are the volume it is bound to, its storage class, the capacity the volume gave it and what the
// claim asked for, its access modes and its volume mode. The volume and the class are references: a link where the plugin has a page for the kind (a PersistentVolume and a StorageClass both have one).

const NOTHING: Json = {};

export const persistentVolumeClaimOverview = overviewModel((host): KindOverview => {
  const row = persistentVolumeClaimRow(host);
  const body = bodyOf(host);
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const { labels, annotations } = detailMeta(metadata);
  const claim = isObject(spec) ? spec : NOTHING;
  const observed = isObject(status) ? status : NOTHING;
  const requests = isObject(claim.resources) && isObject(claim.resources.requests) ? text(claim.resources.requests.storage) : undefined;
  const requested = quantityOf(requests);
  const modes = Array.isArray(claim.accessModes) ? claim.accessModes.flatMap((mode) => text(mode) ?? []) : [];
  const summary: readonly StatusSummaryItem[] = row.capacity === undefined ? [] : [{ text: bytesText(row.capacity) }];
  return {
    state: row.status,
    createdAt: row.createdAt,
    summary,
    details: facts(
      refFact('volume', 'Volume', row.volume === undefined ? undefined : { group: '', kind: 'PersistentVolume', name: row.volume }, { text: row.volume }),
      refFact('storageClass', 'Storage class', row.storageClass === undefined ? undefined : { group: 'storage.k8s.io', kind: 'StorageClass', name: row.storageClass }, { text: row.storageClass }),
      textFact('capacity', 'Capacity', row.capacity === undefined ? undefined : bytesText(row.capacity)),
      textFact('requested', 'Requested', requested === undefined ? undefined : bytesText(requested)),
      tagsFact('accessModes', 'Access modes', modes.map((mode) => ({ key: mode }))),
      textFact('volumeMode', 'Volume mode', text(claim.volumeMode)),
    ),
    conditions: conditionRows(conditionInputs(observed.conditions)),
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});

/** The commands of a claim's header: Delete and the menu. Every one of them is offered unavailable (`../detail/commands.ts`). */
export function persistentVolumeClaimCommands(): KindCommands {
  return {
    danger: { id: 'delete', label: 'Delete' },
    menu: [{ id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }],
  };
}
