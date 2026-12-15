import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

/** The namespace an object lives in, from the host's identity of it: empty for an object that lives in none. */
export const namespaceOf = ({ record }: HostRecord): string => record.reference.address.scope.find((entry) => entry.dimension === 'namespace')?.value ?? '';
