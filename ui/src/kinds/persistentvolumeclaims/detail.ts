import { conditionRows } from '../detail/conditions';
import { annotationModels, labelModels } from '../detail/metadata';
import { conditionInputs, detailMeta } from '../detail/object';
import { facts, overviewModel, refFact, tagsFact, textFact, type KindOverview } from '../detail/overview';
import { helmReleaseFact, managedByFact, ownerFact } from '../detail/provenance';
import { bytesText } from '../fields';
import { bodyOf, isObject, text, type Json } from '../object';
import { quantityOf } from '../quantity';

import { persistentVolumeClaimRow } from './row';

// The page of one PersistentVolumeClaim: its state is the list's word (`persistentVolumeClaimRow`), and its details are the volume it is bound to, its storage class, the capacity the volume gave it and what the
// claim asked for, its access modes and its volume mode, what it was made from (a snapshot or another claim), the provisioner that makes its volume and the Node a late binding chose, as the cluster annotates the claim. The volume,
// the class, the Node and the source are references: a link where the plugin has a page for the kind (a PersistentVolume, a StorageClass and a Node all have one).

/** The annotations the cluster writes on a claim: the driver that provisions its volume (the old key is the beta one), and the Node a claim of a class that binds late was placed on. */
const PROVISIONERS = ['volume.kubernetes.io/storage-provisioner', 'volume.beta.kubernetes.io/storage-provisioner'] as const;
const SELECTED_NODE = 'volume.kubernetes.io/selected-node';

const NOTHING: Json = {};

export const persistentVolumeClaimOverview = overviewModel((host, resolve): KindOverview => {
  const row = persistentVolumeClaimRow(host);
  const body = bodyOf(host);
  const { metadata, spec, status } = isObject(body) ? body : NOTHING;
  const meta = detailMeta(metadata);
  const claim = isObject(spec) ? spec : NOTHING;
  const origin = isObject(claim.dataSourceRef) ? claim.dataSourceRef : isObject(claim.dataSource) ? claim.dataSource : undefined;
  const originKind = origin === undefined ? undefined : text(origin.kind);
  const originName = origin === undefined ? undefined : text(origin.name);
  const provisioner = PROVISIONERS.map((key) => meta.annotations[key]).find((value) => value !== undefined);
  const selectedNode = meta.annotations[SELECTED_NODE];
  const observed = isObject(status) ? status : NOTHING;
  const requests = isObject(claim.resources) && isObject(claim.resources.requests) ? text(claim.resources.requests.storage) : undefined;
  const requested = quantityOf(requests);
  const modes = Array.isArray(claim.accessModes) ? claim.accessModes.flatMap((mode) => text(mode) ?? []) : [];
  return {
    state: row.status,
    createdAt: row.createdAt,
    details: facts(
      refFact('volume', 'Volume', row.volume === undefined ? undefined : { kind: 'PersistentVolume', name: row.volume }, { text: row.volume, resolve }),
      refFact('storageClass', 'Storage class', row.storageClass === undefined ? undefined : { kind: 'StorageClass', name: row.storageClass }, { text: row.storageClass, resolve }),
      textFact('capacity', 'Capacity', row.capacity === undefined ? undefined : bytesText(row.capacity)),
      textFact('requested', 'Requested', requested === undefined ? undefined : bytesText(requested)),
      tagsFact('accessModes', 'Access modes', modes.map((mode) => ({ key: mode }))),
      textFact('volumeMode', 'Volume mode', text(claim.volumeMode)),
      textFact('provisioner', 'Provisioner', provisioner),
      refFact('node', 'Selected node', selectedNode === undefined || selectedNode === '' ? undefined : { kind: 'Node', name: selectedNode }, { text: selectedNode, resolve }),
      textFact('source', 'Created from', originKind === undefined || originName === undefined ? undefined : `${originKind} ${originName}`),
      managedByFact(meta),
      helmReleaseFact(meta),
      ownerFact(meta, resolve),
    ),
    conditions: conditionRows(conditionInputs(observed.conditions)),
    labels: labelModels(meta.labels),
    annotations: annotationModels(meta.annotations),
  };
});
