import { extensionRootOf, type HostRecord, type ResolvedResourceTarget, type ResourceReference } from '@omniviewdev/runtime/ui/v2';

/** A retained record can still be displayed, but only its own acquisition may supply an action. */
export function matchesAcquisition(host: HostRecord, { targetId, target }: ResolvedResourceTarget): boolean {
  const { address } = host.record.reference;
  return host.targetId === targetId && host.route.connection === target.route.connection &&
    address.provider === target.provider && address.authority === target.authority && address.type === target.type;
}

/** Match the native identity exactly, without reading or reconstructing it from the resource body. */
export function matchesNativeIdentity({ address, incarnation }: ResourceReference, name: string, namespace: string | undefined): boolean {
  const [entry] = address.scope;
  return address.provider === 'kubernetes' && !!address.authority && !!incarnation && !!name && address.id === name &&
    (namespace === undefined ? address.scope.length === 0 :
      !!namespace && address.scope.length === 1 && entry?.dimension === 'namespace' && entry.value === namespace);
}

/** Read the live witness on demand: the source can revoke it before React paints a change. A read that follows nothing (`followed: false`) publishes none. */
export function liveActionRecord(host: HostRecord, representation: string, name: string, namespace: string | undefined, followed = true): HostRecord | undefined {
  return host.record.representation.id === representation && matchesNativeIdentity(host.record.reference, name, namespace) &&
    (!followed || extensionRootOf(host) !== undefined) ? host : undefined;
}
