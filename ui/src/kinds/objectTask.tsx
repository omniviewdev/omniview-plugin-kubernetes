import { IngressPaths, type IngressEntry } from './ingressAddresses';
import { ServiceForward } from './serviceForward';
import type { TaskProps } from './taskProps';
import { WorkloadTask, type WorkloadTaskProps } from './workloadTask';

export type ObjectTaskProps = WorkloadTaskProps | (TaskProps & { readonly scope: string; readonly task: 'forward'; readonly kind: 'Service'; readonly port: number })
  | (TaskProps & { readonly scope: string; readonly task: 'paths'; readonly kind: 'Ingress'; readonly entry: IngressEntry; readonly found: (paths: readonly string[]) => void });

/** Does one press on an object, for a page that is not the one of the object. */
export function ObjectTask(props: ObjectTaskProps) {
  return props.task === 'forward' ? <ServiceForward {...props} /> : props.task === 'paths' ? <IngressPaths {...props} /> : <WorkloadTask {...props} />;
}
