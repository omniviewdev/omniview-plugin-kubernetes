import type { StatusSummaryItem } from '@omniviewdev/kit';

import type { KindCommands } from '../definition';
import { annotationModels, labelModels } from '../detail/metadata';
import { detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { bytesText } from '../fields';
import { bodyOf, isObject, text, type Json } from '../object';

import { persistentVolumeRow } from './row';

// The page of one PersistentVolume: its state is the list's word (`persistentVolumeRow`), and its details are the capacity, the access modes, what becomes of the volume when its claim goes, the storage class,
// the claim that holds it, the volume mode and the kind of storage behind it. The class and the claim are references: a link where the plugin has a page for the kind (a StorageClass and a
// PersistentVolumeClaim have one). A claim whose reference leaves out its namespace or its name is plain text, as the list says it (`?/data`): there is no page to go to.

const NOTHING: Json = {};

/** The members of `spec` that name where the volume's storage is (`PersistentVolumeSource`): exactly one is set on a volume. Every other member of `spec` is a setting of the volume, not its source. */
const SOURCES = [
  'awsElasticBlockStore', 'azureDisk', 'azureFile', 'cephfs', 'cinder', 'csi', 'fc', 'flexVolume', 'flocker', 'gcePersistentDisk', 'glusterfs', 'hostPath', 'iscsi', 'local', 'nfs', 'photonPersistentDisk',
  'portworxVolume', 'quobyte', 'rbd', 'scaleIO', 'storageos', 'vsphereVolume',
] as const;

export const persistentVolumeOverview = overviewModel((host): KindOverview => {
  const row = persistentVolumeRow(host);
  const body = bodyOf(host);
  const { metadata, spec } = isObject(body) ? body : NOTHING;
  const { labels, annotations } = detailMeta(metadata);
  const volume = isObject(spec) ? spec : NOTHING;
  const modes = Array.isArray(volume.accessModes) ? volume.accessModes.flatMap((mode) => text(mode) ?? []) : [];
  const claimRef = isObject(volume.claimRef) ? volume.claimRef : NOTHING;
  const claimNamespace = text(claimRef.namespace);
  const claimName = text(claimRef.name);
  const claim = claimNamespace !== undefined && claimNamespace !== '' && claimName !== undefined && claimName !== '' ? { group: '', kind: 'PersistentVolumeClaim', name: claimName, namespace: claimNamespace } : undefined;
  const summary: readonly StatusSummaryItem[] = row.capacity === undefined ? [] : [{ text: bytesText(row.capacity) }];
  return {
    state: row.status,
    createdAt: row.createdAt,
    summary,
    details: facts(
      textFact('capacity', 'Capacity', row.capacity === undefined ? undefined : bytesText(row.capacity)),
      tagsFact('accessModes', 'Access modes', modes.map((mode) => ({ key: mode }))),
      textFact('reclaimPolicy', 'Reclaim policy', text(volume.persistentVolumeReclaimPolicy)),
      refFact('storageClass', 'Storage class', row.storageClass === undefined ? undefined : { group: 'storage.k8s.io', kind: 'StorageClass', name: row.storageClass }, { text: row.storageClass }),
      claim === undefined ? textFact('claim', 'Claim', row.claim) : refFact('claim', 'Claim', claim, { text: `${claim.namespace}/${claim.name}` }),
      textFact('volumeMode', 'Volume mode', text(volume.volumeMode)),
      textFact('source', 'Source type', SOURCES.find((source) => isObject(volume[source]))),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});

/** The commands of a volume's header: Delete and the menu. Every one of them is offered unavailable (`../detail/commands.ts`). */
export function persistentVolumeCommands(): KindCommands {
  return {
    danger: { id: 'delete', label: 'Delete' },
    menu: [{ id: 'events', label: 'Events' }, { id: 'copy-name', label: 'Copy name' }],
  };
}
