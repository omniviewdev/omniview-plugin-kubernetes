import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { CertificateSheet } from './CertificateSheet';
import { useInspectionRead } from './useInspectionRead';

/**
 * The certificate viewer for an object whose Overview did not need the backend's full description: a card that is drawn from the record's facts opens this, and the viewer asks the backend (`kubernetes.data-inspect.v1`, a `read` binding that
 * follows its object) when it is mounted and lets go of the read when it closes. Nothing is asked while no person has it open.
 */
export function InspectedSheet({ pluginID, record, sourceKey, object, onClose }: { readonly pluginID: string; readonly record: HostRecord | undefined; readonly sourceKey: string | undefined; readonly object: string; readonly onClose: () => void }) {
  const { read, retry } = useInspectionRead({ pluginID, record, enabled: true });
  return <CertificateSheet read={read} retry={retry} sourceKey={sourceKey} object={object} onClose={onClose} />;
}
