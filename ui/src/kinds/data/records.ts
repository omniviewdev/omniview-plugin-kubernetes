import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { hostRecord } from '../testing';

// Test support only: nothing in the page imports this file. The records of a ConfigMap and of a Secret as the host hands them over (a Secret's with a size for each key and no value, as the plugin's backend sends it).

export const CONNECTION = 'kind-a';

function withIdentity(host: HostRecord, uid: string, version: string): HostRecord {
  return { ...host, route: { connection: CONNECTION }, record: { ...host.record, reference: { ...host.record.reference, incarnation: uid }, sourceRevision: version } };
}

export type ConfigMapSpec = {
  readonly data?: Readonly<Record<string, string>>;
  readonly binaryData?: Readonly<Record<string, string>>;
  readonly immutable?: boolean;
  readonly uid?: string;
  readonly version?: string;
  readonly name?: string;
};

export function configMapRecord({ data, binaryData, immutable, uid = 'uid-settings', version = '7', name = 'settings' }: ConfigMapSpec = {}): HostRecord {
  const object = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name, namespace: 'shop', uid, resourceVersion: version },
    ...(data === undefined ? {} : { data }),
    ...(binaryData === undefined ? {} : { binaryData }),
    ...(immutable === undefined ? {} : { immutable }),
  };
  return withIdentity(hostRecord(object, `cm:${name}`, 'k8s:/configmaps'), uid, version);
}

export type SecretSpec = {
  /** The size of each key, as the plugin's backend sends it. */
  readonly sizes?: Readonly<Record<string, number>>;
  readonly type?: string;
  readonly immutable?: boolean;
  readonly uid?: string;
  readonly version?: string;
  readonly name?: string;
};

export function secretRecord({ sizes = {}, type = 'Opaque', immutable, uid = 'uid-credentials', version = '7', name = 'credentials' }: SecretSpec = {}): HostRecord {
  const object = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace: 'shop', uid, resourceVersion: version },
    type,
    data: Object.fromEntries(Object.entries(sizes).map(([key, size]) => [key, { size }])),
    ...(immutable === undefined ? {} : { immutable }),
  };
  return withIdentity(hostRecord(object, `secret:${name}`, 'k8s:/secrets'), uid, version);
}
