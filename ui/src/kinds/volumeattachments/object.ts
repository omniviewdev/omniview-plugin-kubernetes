import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { flag, isObject, member, metadataOf, text, type ObjectMeta } from '../object';

// A VolumeAttachment asks one attacher to attach one PersistentVolume to one Node, and says whether it did.

export type VolumeAttachmentObject = {
  readonly metadata?: ObjectMeta;
  readonly attacher?: string;
  readonly volume?: string;
  readonly node?: string;
  readonly attached?: boolean;
  readonly attachError?: string;
  readonly detachError?: string;
};

function toVolumeAttachment(value: unknown): VolumeAttachmentObject {
  if (!isObject(value)) {
    return {};
  }

  const { spec, status } = value;
  return {
    metadata: metadataOf(value.metadata),
    attacher: text(member(spec, 'attacher')),
    volume: text(member(member(spec, 'source'), 'persistentVolumeName')),
    node: text(member(spec, 'nodeName')),
    attached: flag(member(status, 'attached')),
    attachError: text(member(member(status, 'attachError'), 'message')) || undefined,
    detachError: text(member(member(status, 'detachError'), 'message')) || undefined,
  };
}

/** The VolumeAttachment a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function volumeAttachmentObject(host: HostRecord): VolumeAttachmentObject {
  return toVolumeAttachment(host.record.body);
}
