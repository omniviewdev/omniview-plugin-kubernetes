import type { Value } from '@omniviewdev/runtime/ui/v1';

export type DiscoveredStatus = { readonly label: string; readonly role: 'healthy' | 'attention' | 'info' };

/** The conventional readiness condition or phase exposed by a discovered kind. */
export function discoveredStatus(body: Value | undefined): DiscoveredStatus | undefined {
  const status = body?.kind === 'map' ? body.value.status : undefined;
  if (status?.kind !== 'map') return undefined;
  const { conditions, phase } = status.value;
  if (conditions?.kind === 'list') {
    for (const condition of conditions.value) {
      if (condition.kind !== 'map') continue;
      const { type, status } = condition.value;
      if (type?.kind !== 'string' || (type.value !== 'Ready' && type.value !== 'Available') || status?.kind !== 'string') continue;
      if (status.value === 'True') return { label: type.value, role: 'healthy' };
      if (status.value === 'False') return { label: type.value === 'Ready' ? 'Not ready' : 'Unavailable', role: 'attention' };
    }
  }
  return phase?.kind === 'string' && phase.value !== '' ? { label: phase.value, role: 'info' } : undefined;
}
