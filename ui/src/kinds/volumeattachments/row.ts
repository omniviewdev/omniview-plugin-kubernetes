import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { volumeAttachmentObject } from './object';

/** What the list holds of one VolumeAttachment. A field the object does not hold is undefined. */
export type VolumeAttachmentRow = KindRow & {
  readonly attacher: string | undefined;
  readonly volume: string | undefined;
  readonly node: string | undefined;
  readonly attached: boolean | undefined;
  readonly attachError: string | undefined;
};

export const {
  row: volumeAttachmentRow,
  rows: volumeAttachmentRows,
  searchText: volumeAttachmentSearchText,
  record: volumeAttachmentRecord,
} = rowModel(
  (host): VolumeAttachmentRow => {
    const attachment = volumeAttachmentObject(host);
    return {
      ...identityOf(host, attachment, false),
      attacher: attachment.attacher,
      volume: attachment.volume,
      node: attachment.node,
      attached: attachment.attached,
      attachError: attachment.attachError,
    };
  },
  (row) => [row.name, row.attacher, row.volume, row.node],
  true,
);
