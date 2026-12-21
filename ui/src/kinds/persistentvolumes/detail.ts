import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { UsedByOf } from '../../related/plan';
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

/** The type of a PersistentVolumeClaim in the connection's catalog. */
const CLAIM_TYPE = 'k8s:/persistentvolumeclaims';

/**
 * The claim a volume is bound to, as the object says it (`spec.claimRef`): the object whose users the volume's Used by card shows, since a volume is used through its claim and the claim is what Pods mount. Only a volume that is Bound has one that exists: a
 * Released volume's claim is gone, a Pending or Available one is not yet bound to the claim that is reserved for it, and the history has no such object to read.
 */
export function persistentVolumeClaimOf(host: HostRecord): UsedByOf | undefined {
  const body = bodyOf(host);
  const { spec, status } = isObject(body) ? body : NOTHING;
  const claimRef = isObject(spec) && isObject(spec.claimRef) ? spec.claimRef : undefined;
  const name = claimRef === undefined ? undefined : text(claimRef.name);
  const namespace = claimRef === undefined ? undefined : text(claimRef.namespace);
  if (claimRef === undefined || !isObject(status) || status.phase !== 'Bound' || name === undefined || name === '' || namespace === undefined || namespace === '') {
    return undefined;
  }

  return { type: CLAIM_TYPE, name, namespace, uid: text(claimRef.uid), subject: `claim ${namespace}/${name}` };
}

/** The members of `spec` that name where the volume's storage is (`PersistentVolumeSource`): exactly one is set on a volume. Every other member of `spec` is a setting of the volume, not its source. */
const SOURCES = [
  'awsElasticBlockStore', 'azureDisk', 'azureFile', 'cephfs', 'cinder', 'csi', 'fc', 'flexVolume', 'flocker', 'gcePersistentDisk', 'glusterfs', 'hostPath', 'iscsi', 'local', 'nfs', 'photonPersistentDisk',
  'portworxVolume', 'quobyte', 'rbd', 'scaleIO', 'storageos', 'vsphereVolume',
] as const;

export const persistentVolumeOverview = overviewModel((host, resolve): KindOverview => {
  const row = persistentVolumeRow(host);
  const body = bodyOf(host);
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const { labels, annotations } = detailMeta(metadata);
  const volume = isObject(spec) ? spec : NOTHING;
  const modes = Array.isArray(volume.accessModes) ? volume.accessModes.flatMap((mode) => text(mode) ?? []) : [];
  const claimRef = isObject(volume.claimRef) ? volume.claimRef : NOTHING;
  const observed = isObject(status) ? status : NOTHING;
  const claimNamespace = text(claimRef.namespace);
  const claimName = text(claimRef.name);
  const claim = claimNamespace !== undefined && claimNamespace !== '' && claimName !== undefined && claimName !== '' ? { kind: 'PersistentVolumeClaim', name: claimName, namespace: claimNamespace } : undefined;
  return {
    state: row.status,
    createdAt: row.createdAt,
    details: facts(
      textFact('capacity', 'Capacity', row.capacity === undefined ? undefined : bytesText(row.capacity)),
      tagsFact('accessModes', 'Access modes', modes.map((mode) => ({ key: mode }))),
      textFact('reclaimPolicy', 'Reclaim policy', text(volume.persistentVolumeReclaimPolicy)),
      refFact('storageClass', 'Storage class', row.storageClass === undefined ? undefined : { kind: 'StorageClass', name: row.storageClass }, { text: row.storageClass, resolve }),
      claim === undefined ? textFact('claim', 'Claim', row.claim) : refFact('claim', 'Claim', claim, { text: `${claim.namespace}/${claim.name}`, resolve }),
      textFact('volumeMode', 'Volume mode', text(volume.volumeMode)),
      textFact('source', 'Source type', SOURCES.find((source) => isObject(volume[source]))),
      // Why a volume is Failed, or Released and not yet reclaimed, as the cluster says it.
      textFact('reason', 'Reason', text(observed.reason)),
      textFact('message', 'Message', text(observed.message), { wide: true }),
    ),
    conditions: [],
    labels: labelModels(labels),
    annotations: annotationModels(annotations),
  };
});
